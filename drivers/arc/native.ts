// The driver's end of @/gpu/native: what clients in other agents (the POSIX
// kernel, for programs) may do with the GPU, carried out with this driver's
// queues, spaces and memory. A client's numbers are checked there; here,
// what it asks for: no address but its spaces', no index of PAT's that isn't
// allowed, no engine that isn't programs'.
import { address } from "@/hw/pci/pci";
import { addNativeGpu } from "@/gpu/native/gpu";
import type { NativeOps } from "@/gpu/native/gpu";
import type { Picture } from "@/gpu/native/protocol";
import {
  COMPUTE as KIND_COMPUTE,
  COPY as KIND_COPY,
  RENDER as KIND_RENDER,
} from "@/gpu/native/protocol";
import type {
  Bind,
  CopyRows,
  Kind,
  NativeFacts,
  QueueOptions,
  Range,
} from "@/gpu/native/protocol";
import {
  PAT_CACHED,
  PAT_UNCACHED_COMPRESSED,
  patAllowed,
  patCoherent,
} from "./cache";
import { COPIER_ASID, cut, partOf } from "./copy";
import type { Display } from "./display/display";
import { COMPUTE, COPY, RENDER, topologyOf } from "./engines";
import type { Priority } from "./guc/guc";
import type { Gpu, Queue } from "./queue";
import { openSpace } from "./space";
import type { Space } from "./space";
import { ArcError } from "./types";
import type { Block, Mapped, Piece } from "./types";

const PAGE = 4096;
const MIB = 1024 * 1024;
const BIG = 2 * MIB;
/** Addresses have 48 bits. */
const VA_END = 2 ** 48;
/** Video memory that clients don't get: for page tables and contexts. */
const RESERVE = 128 * MIB;
/** Address spaces' numbers in the TLB are 1 to this (xe/xe_vm.c:1832), below the copier's; each is used again as late as can be. */
const ASIDS = COPIER_ASID - 1;

const KINDS: readonly (readonly [Kind, number])[] = [
  [KIND_RENDER, RENDER],
  [KIND_COPY, COPY],
  [KIND_COMPUTE, COMPUTE],
];

/** A stretch of a space's addresses, and what's there. */
type Bound = {
  va: number;
  end: number;
  /** Null: it's read as 0. */
  buffer: Memory | null;
  offset: number;
  pat: number;
  write: boolean;
};
type Memory = {
  readonly pieces: readonly Piece[];
  /** Video memory it was given; none if it's the machine's. */
  readonly blocks: readonly Block[];
  readonly size: number;
  /** Where it was bound, and may be still. */
  readonly spaces: Set<Addresses>;
  /** Where the display reads it, once it was shown. */
  mapped: Mapped | null;
};

/** An address space, and what's bound in it: in order, and nothing twice. */
class Addresses {
  bound: Bound[] = [];
  /** Up with every change that a queue's next job has to empty the engine's TLB for. */
  changes = 0;
  /** Why nothing's to be run in it any more. */
  broken: string | null = null;
  readonly queues = new Set<Opened>();
  constructor(readonly space: Space) {}

  /** The first that ends after `va`. */
  private first(va: number): number {
    let [low, high] = [0, this.bound.length];
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.bound[middle].end > va) high = middle;
      else low = middle + 1;
    }
    return low;
  }
  /** [va, end) is `now`'s, or nobody's: what was there, cut to that. */
  put(va: number, end: number, now: Bound | null): Bound[] {
    const from = this.first(va);
    let to = from;
    const was: Bound[] = [];
    const left: Bound[] = [];
    for (; to < this.bound.length && this.bound[to].va < end; to++) {
      const b = this.bound[to];
      was.push(clip(b, Math.max(b.va, va), Math.min(b.end, end)));
      if (b.va < va) left.push(clip(b, b.va, va));
    }
    if (now !== null) left.push(now);
    const last = this.bound[to - 1];
    if (to > from && last.end > end) left.push(clip(last, end, last.end));
    this.bound.splice(from, to - from, ...left);
    return was;
  }
}
const clip = (b: Bound, va: number, end: number): Bound => ({
  ...b,
  va,
  end,
  offset: b.offset + (va - b.va),
});

type Opened = {
  readonly queue: Queue;
  readonly in: Addresses;
  /** Its space's `changes` at its last job. */
  seen: number;
  readonly banned: (why: string) => void;
};

/** Numbered things of one kind. */
class Table<T> {
  private readonly all = new Map<number, T>();
  private last = 0;
  constructor(private readonly what: string) {}
  add(t: T): number {
    this.all.set(++this.last, t);
    return this.last;
  }
  get(n: number): T {
    const t = this.all.get(n);
    if (t === undefined) throw new ArcError(`no ${this.what} ${n}`);
    return t;
  }
  take(n: number): T {
    const t = this.get(n);
    this.all.delete(n);
    return t;
  }
}

class Native implements NativeOps {
  readonly facts: NativeFacts;
  readonly screen: NativeOps["screen"];
  private readonly spaces = new Table<Addresses>("address space");
  private readonly memory = new Table<Memory>("buffer");
  private readonly queues = new Table<Opened>("queue");
  private lastAsid = 0;
  private readonly asids = new Set<number>();
  private bytes = 0;

  constructor(
    private readonly g: Gpu,
    private readonly display: Display | null,
  ) {
    this.screen =
      display === null
        ? null
        : {
            show: (n, p) => this.show(n, p),
            hide: () => display.hidePicture(),
          };
    const { card, guc, engines } = g;
    const { facts, vram, dev } = card;
    const t = topologyOf(card);
    const total = Math.max(0, vram.free - RESERVE);
    this.facts = {
      device: dev.pci!.deviceId,
      revision: facts.revision,
      subsystem: [...facts.subsystem],
      gmdid: facts.graphics,
      pci: address(dev.pci!),
      clockHz: t.clockHz,
      vram: { total, visible: Math.min(total, facts.bar2.size) },
      engines: engines
        .filter((e) => e.use === "programs")
        .map((e) => ({
          kind: KINDS.find(([, c]) => c === e.gucClass)![0],
          instance: e.logical,
        })),
      topology: {
        geometry: t.geometry,
        compute: t.compute,
        eus: t.eus,
        nodes: t.nodes,
        banks: t.banks,
      },
      table: guc.table,
      submission: [...guc.file.submission],
    };
  }

  // ------------------------------------------------------------ spaces

  async space(scratch: boolean): Promise<number> {
    this.usable();
    if (this.asids.size >= ASIDS) throw new RangeError("too many spaces");
    do this.lastAsid = (this.lastAsid % ASIDS) + 1;
    while (this.asids.has(this.lastAsid));
    const s = openSpace(this.g.card, { asid: this.lastAsid, scratch });
    this.asids.add(s.asid);
    return this.spaces.add(new Addresses(s));
  }
  async endSpace(n: number): Promise<void> {
    const s = this.spaces.take(n);
    s.broken ??= "it was ended";
    // (Whoever says so has ended its queues.)
    await Promise.all([...s.queues].map((q) => q.queue.end()));
    this.usable();
    const tables = s.space.end();
    s.bound = [];
    await this.forgotten(tables);
    this.asids.delete(s.space.asid);
  }
  /** Tables that aren't used any more, and the pages that aren't mapped any more: nobody's once it resolves. */
  private async forgotten(tables: readonly Block[]): Promise<void> {
    await this.g.forget();
    for (const t of tables) this.g.card.vram.give(t);
  }
  private usable(): void {
    if (this.g.lost !== null) throw new ArcError(this.g.lost);
  }

  async bind(n: number, binds: readonly Bind[]): Promise<void> {
    this.usable();
    const s = this.spaces.get(n);
    if (s.broken !== null) throw new ArcError(s.broken);
    // All that can be wrong with them is looked at before any is done.
    const all = binds.map((b) => this.checked(b));
    const tables: Block[] = [];
    /** What was where something else is now. */
    const before: { va: number; end: number; was: Bound[] }[] = [];
    let gone = false;
    let failed: unknown = null;
    for (const b of all) {
      try {
        tables.push(...this.lead(s, b.va, b.end, b.to));
      } catch (e) {
        failed = e;
        break;
      }
      const was = s.put(b.va, b.end, b.to);
      if (was.length > 0) gone = true;
      if (b.to?.buffer) b.to.buffer.spaces.add(s);
      before.push({ va: b.va, end: b.end, was });
    }
    if (failed !== null) {
      // None of them: what was there is there again.
      for (const { va, end, was } of before.reverse())
        try {
          tables.push(...this.lead(s, va, end, null));
          s.put(va, end, null);
          for (const w of was) {
            tables.push(...this.lead(s, w.va, w.end, w));
            s.put(w.va, w.end, w);
          }
        } catch (e) {
          this.spoil(s, `its addresses are lost: ${text(e)}`);
          break;
        }
      gone ||= before.length > 0;
    }
    if (gone || tables.length > 0) {
      // Something led elsewhere: until the TLB has forgotten that, whatever
      // was there may still be written.
      s.space.stale = false;
      await this.forgotten(tables);
    } else if (s.space.stale) {
      // Only what read as 0 has become something: the engine's own word
      // before the next batch does (xe/xe_pt.c:2166).
      s.space.stale = false;
      s.changes++;
    }
    if (failed !== null) throw failed;
  }

  /** What a client asks for, or why it can't be. */
  private checked(b: Bind): { va: number; end: number; to: Bound | null } {
    const end = b.va + b.size;
    if (
      !(b.va >= 0 && b.size > 0 && end <= VA_END) ||
      b.va % PAGE !== 0 ||
      b.size % PAGE !== 0
    )
      throw new ArcError(`no addresses are ${b.va} to ${end}`);
    if (b.what === "none") return { va: b.va, end, to: null };
    if (!patAllowed(b.pat)) throw new ArcError(`PAT ${b.pat} isn't allowed`);
    const at = { va: b.va, end, write: b.write === true };
    if (b.what === "null")
      return {
        ...at,
        to: { ...at, buffer: null, offset: 0, pat: PAT_CACHED },
      };
    const { offset } = b.what;
    const m = this.memory.get(b.what.buffer);
    if (!(offset >= 0 && offset % PAGE === 0 && offset + b.size <= m.size))
      throw new ArcError(`${offset} isn't in a buffer of ${m.size} bytes`);
    // The CPUs cache the machine's memory: one that isn't coherent with them
    // would read what was there before, another's perhaps. (Linux refuses
    // it: xe/xe_vm.c:3742; here it's only slower than was asked for.)
    const system = m.blocks.length === 0;
    const pat = system && !patCoherent(b.pat) ? PAT_CACHED : b.pat;
    return { ...at, to: { ...at, buffer: m, offset, pat } };
  }
  /** The tables say so. */
  private lead(
    s: Addresses,
    va: number,
    end: number,
    to: Bound | null,
  ): Block[] {
    const size = end - va;
    if (to === null) return s.space.unbind(va, size);
    const pieces =
      to.buffer === null
        ? "null"
        : cut(to.buffer.pieces, to.offset, size, partOf);
    return s.space.bind(va, pieces, size, {
      pat: to.pat,
      write: to.write,
      atomics: true,
    });
  }
  /** Nothing's run there any more. */
  private spoil(s: Addresses, why: string): void {
    s.broken = why;
    for (const q of s.queues) {
      void q.queue.end();
      q.banned(why);
    }
  }

  // ----------------------------------------------------------- memory

  async make(size: number): Promise<{ buffer: number; ranges: Range[] }> {
    this.usable();
    const { vram, facts } = this.g.card;
    const { copier } = this.g;
    if (copier === null) throw new ArcError("nobody clears memory yet");
    if (size > vram.free - RESERVE)
      throw new RangeError(`no ${size} bytes of video memory`);
    const blocks: Block[] = [];
    const giveBack = (): void => {
      if (this.g.lost === null) for (const b of blocks) vram.give(b);
    };
    const take = (bytes: number): void => {
      try {
        blocks.push(
          vram.take(bytes, bytes < 65536 ? PAGE : 65536, "a program's"),
        );
      } catch (e) {
        if (!(e instanceof RangeError) || bytes <= BIG) throw e;
        const half = Math.ceil(bytes / 2 / BIG) * BIG;
        take(half);
        take(bytes - half);
      }
    };
    try {
      take(size);
      const pieces = blocks.map((b) => ({
        at: b.at,
        size: b.size,
        system: false,
      }));
      await Promise.all(pieces.map((p) => copier.fill(p, 0)));
      this.usable();
      this.bytes += size;
      const buffer = this.memory.add({
        pieces,
        blocks,
        size,
        spaces: new Set(),
        mapped: null,
      });
      return {
        buffer,
        ranges: pieces.map((p) => ({
          phys: facts.bar2.address + p.at,
          length: p.size,
        })),
      };
    } catch (e) {
      giveBack();
      throw e;
    }
  }
  adopt(ranges: readonly Range[]): number {
    this.usable();
    let size = 0;
    const pieces = ranges.map(({ phys, length }): Piece => {
      if (
        !(phys >= 0 && length > 0 && phys + length <= 2 ** 46) ||
        phys % PAGE !== 0 ||
        length % PAGE !== 0
      )
        throw new ArcError(`${length} bytes at ${phys} aren't pages`);
      size += length;
      return { at: phys, size: length, system: true };
    });
    if (size === 0) throw new ArcError("a buffer of nothing");
    return this.memory.add({
      ...{ pieces, blocks: [], size },
      ...{ spaces: new Set(), mapped: null },
    });
  }
  async free(n: number): Promise<void> {
    const m = this.memory.take(n);
    this.usable();
    const { mapped } = m;
    if (mapped !== null) {
      m.mapped = null;
      await this.display!.forget(mapped);
      await this.g.card.ggtt.unmap(mapped);
      this.usable();
    }
    const tables: Block[] = [];
    for (const s of m.spaces)
      for (const b of s.bound.filter((x) => x.buffer === m)) {
        tables.push(...this.lead(s, b.va, b.end, null));
        s.put(b.va, b.end, null);
        s.space.stale = false;
      }
    // (Also if it's bound nowhere: the copier's windows may have shown it.)
    await this.forgotten(tables);
    for (const b of m.blocks) this.g.card.vram.give(b);
    if (m.blocks.length > 0) this.bytes -= m.size;
  }
  used(): number {
    return this.bytes;
  }

  // ----------------------------------------------------------- the screen

  private async show(n: number, p: Picture): Promise<void> {
    this.usable();
    const m = this.memory.get(n);
    const { width, height, stride } = p;
    if (
      ![width, height, stride].every(Number.isInteger) ||
      !(width >= 1 && height >= 1 && stride >= width * 4) ||
      stride % 64 !== 0 ||
      stride * height > m.size
    )
      throw new ArcError(
        `no picture is ${width}x${height}, ${stride} bytes a row, in ${m.size}`,
      );
    if (m.blocks.length === 0) throw new ArcError("only video memory is shown");
    m.mapped ??= this.g.card.ggtt.map(
      m.pieces,
      "display",
      `a picture for the screen, ${width}x${height}`,
    );
    await this.display!.showPicture({
      ...{ mapped: m.mapped, width, height, stride },
    });
  }

  // ----------------------------------------------------------- queues

  async queue(
    space: number,
    kind: Kind,
    o: QueueOptions,
    banned: (why: string) => void,
  ): Promise<number> {
    this.usable();
    const s = this.spaces.get(space);
    if (s.broken !== null) throw new ArcError(s.broken);
    const gucClass = KINDS.find(([k]) => k === kind)?.[1];
    const e = this.g.engines.find(
      (x) =>
        x.use === "programs" &&
        x.gucClass === gucClass &&
        x.logical === o.instance,
    );
    if (e === undefined)
      throw new ArcError(`programs have no engine ${kind}:${o.instance}`);
    // 0 is the driver's own.
    const priority = Math.min(3, Math.max(1, Math.trunc(o.priority) || 0));
    const queue = await this.g.open(e, s.space, {
      priority: priority as Priority,
      user: true,
      noStateCacheFix: o.noStateCacheFix === true && e.gucClass === RENDER,
    });
    if (s.broken !== null) {
      // (The space ended meanwhile.)
      await queue.end();
      throw new ArcError(s.broken);
    }
    const q: Opened = { queue, in: s, seen: -1, banned };
    queue.onBanned = banned;
    s.queues.add(q);
    return this.queues.add(q);
  }
  async endQueue(n: number): Promise<void> {
    const q = this.queues.take(n);
    await q.queue.end();
    q.in.queues.delete(q);
  }
  run(n: number, batch: number | null): Promise<void> {
    const q = this.queues.get(n);
    if (q.in.broken !== null) throw new ArcError(q.in.broken);
    if (batch !== null && !(batch >= 0 && batch < VA_END && batch % 8 === 0))
      throw new ArcError(`no batch is at ${batch}`);
    const flushTlb = q.seen !== q.in.changes;
    q.seen = q.in.changes;
    return q.queue.submit({ batch, ggtt: false, flushTlb });
  }

  async copy(from: number, to: number, r: CopyRows): Promise<void> {
    this.usable();
    const { copier } = this.g;
    if (copier === null) throw new ArcError("nobody copies yet");
    const a = this.memory.get(from);
    const b = this.memory.get(to);
    const compressed = r.pat === PAT_UNCACHED_COMPRESSED;
    if (compressed && a.blocks.length === 0)
      throw new ArcError("only video memory is compressed");
    await copier.rows(
      { pieces: a.pieces, offset: r.offset, stride: r.stride },
      { pieces: b.pieces, offset: r.toOffset, stride: r.toStride },
      r.width,
      r.height,
      compressed,
    );
  }
}

const text = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** Step `native`: there's a GPU of the kind "xe" from now on. What's returned says that there isn't any more: the GPU is given up with it, as its clients take back memory of theirs then. `display`: null if the screen isn't the driver's. */
export function serveNative(
  g: Gpu,
  display: Display | null = null,
): (why: string) => void {
  const n = new Native(g, display);
  const { facts } = n;
  const gone = addNativeGpu(g.card.dev, n);
  g.card.log.say(
    `programs may draw with it: ${Math.floor(facts.vram.total / MIB)} MiB, ${facts.engines.length} engines`,
  );
  return (why) => {
    g.giveUp(why);
    // (What fb.c has is there before anybody draws into it again.)
    display?.hidePicture();
    gone(why);
  };
}
