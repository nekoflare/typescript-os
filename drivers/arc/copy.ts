// Copies and fills by the driver's own copy engine, bcs8 (xe/xe_migrate.c):
// MEM_COPY and MEM_SET. It has an address space with all of video memory
// that's ours at 256 GiB, and again after it as what may be compressed is
// read (PAT 12), and windows for the machine's memory, whose entries the CPU
// writes.
//
// The first is written back (PAT 2), as Linux's is (xe/xe_migrate.c:248), and
// not uncached: from the step `l2` on what the CPU writes, and what programs
// draw, may still be in the L2, and this goes through it, too.
import { PAT_CACHED, PAT_UNCACHED_COMPRESSED } from "./cache";
import { PREFETCH } from "./golden";
import type { Gpu, Queue } from "./queue";
import { lower, MI_BATCH_BUFFER_END, upper } from "./ring";
import { openSpace } from "./space";
import type { Space } from "./space";
import { ArcError } from "./types";
import type { Block, Piece } from "./types";

const PAGE = 4096;
/** The copier's number in the TLB: none that programs get (native.ts). (Not 0, which GuC is never told of by Linux.) */
export const COPIER_ASID = 2 ** 20 - 1;
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
/** Where video memory is in the copier's space, and where it is again, to be read as it may be compressed. */
export const LINEAR_AT = 256 * GIB;
export const COMPRESSED_AT = LINEAR_AT + 12 * GIB;
/** Windows for the machine's memory: one for each side of a copy that has any. */
const WINDOWS_AT = 2 * GIB;
const WINDOWS = 4;
const WINDOW = 32 * MIB;
/** What one command does at the most: about 1 ms (MAX_PREEMPTDISABLE_TRANSFER, xe/xe_migrate.c:88). */
export const COMMAND_MOST = 8 * MIB;
/** Batches: a page each, of which a job's commands leave PREFETCH. */
const BATCHES = 16;
const COMMANDS = 64;
/** Fields of 16 bits; Linux keeps to that, too (xe/xe_migrate.c:795). */
const FIELD_MOST = 65535;

const MEM_COPY = 0x56800008;
const COPY_PAGES = 1 << 19;
const COPY_ROWS = 1 << 17;
/** In these, a size is in pieces of 256 bytes. */
const COPY_PAGE = 256;
/** MOCS index 3 (uncached), for the source and the destination. */
const COPY_MOCS = 0x30000018;
const MEM_SET_ROWS = 0x56c20005;
const SET_MOCS = 0x18;

/** Buffer memory, and where in it a picture's rows are. */
export type Rows = {
  readonly pieces: readonly Piece[];
  readonly offset: number;
  readonly stride: number;
};

export interface Copier {
  /** With one byte, all of it, whole pages. How programs' memory is cleared, always: the state of compression goes, too. */
  fill(to: Piece, byte: number): Promise<void>;
  /** As much as `from` has: whole pages. `compressed`: it's video memory that a program may have compressed. */
  copy(
    from: readonly Piece[],
    to: readonly Piece[],
    compressed?: boolean,
  ): Promise<void>;
  /** `width` bytes of each of `height` rows, between linear pictures that don't overlap. */
  rows(
    from: Rows,
    to: Rows,
    width: number,
    height: number,
    compressed?: boolean,
  ): Promise<void>;
  /** The card takes MEM_COPY's strides the other way round than copyWords has them (testCopies finds out): from then on they're given so. */
  swapStrides(): void;
}

/** MEM_COPY's ten words and MEM_SET's seven, as the simulator's cases have them, too. */
export function copyWords(
  from: number,
  fromStride: number,
  to: number,
  toStride: number,
  width: number,
  height: number,
): number[] {
  const size = width * height;
  // Rows without anything between them are one stretch.
  const pages =
    fromStride === width &&
    toStride === width &&
    size % COPY_PAGE === 0 &&
    from % COPY_PAGE === 0 &&
    to % COPY_PAGE === 0;
  const first = pages ? size / COPY_PAGE : width;
  for (const [what, n] of [
    ["width", first],
    ["height", height],
    ["stride", fromStride],
    ["stride", toStride],
  ] as const)
    if (!Number.isInteger(n) || n < 1 || n > FIELD_MOST)
      throw new RangeError(`MEM_COPY: a ${what} of ${n}`);
  if (width > fromStride || width > toStride)
    throw new RangeError("MEM_COPY: rows that overlap");
  return [
    MEM_COPY | (pages ? COPY_PAGES : COPY_ROWS),
    first - 1,
    height - 1,
    fromStride - 1,
    toStride - 1,
    lower(from),
    upper(from),
    lower(to),
    upper(to),
    COPY_MOCS,
  ];
}
export function fillWords(to: number, size: number, byte: number): number[] {
  if (!(size > 0 && size <= COMMAND_MOST && size % PAGE === 0))
    throw new RangeError(`MEM_SET: ${size} bytes`);
  return [
    MEM_SET_ROWS,
    PAGE - 1,
    size / PAGE - 1,
    PAGE - 1,
    lower(to),
    upper(to),
    ((byte << 24) | SET_MOCS) >>> 0,
  ];
}

/** A stretch of the copier's addresses. */
type Span = { readonly va: number; readonly size: number };

/** Those stretches from `offset` on, `size` bytes. */
export function cut<T extends { size: number }>(
  all: readonly T[],
  offset: number,
  size: number,
  part: (t: T, offset: number, size: number) => T,
): T[] {
  const out: T[] = [];
  for (const t of all) {
    if (size === 0) break;
    if (offset >= t.size) {
      offset -= t.size;
      continue;
    }
    const n = Math.min(size, t.size - offset);
    out.push(part(t, offset, n));
    offset = 0;
    size -= n;
  }
  if (size !== 0) throw new RangeError("past the memory's end");
  return out;
}
export const partOf = (p: Piece, offset: number, size: number): Piece => ({
  at: p.at + offset,
  size,
  system: p.system,
});
const total = (pieces: readonly { size: number }[]): number =>
  pieces.reduce((n, p) => n + p.size, 0);

/** So many of something, handed out in the order they're asked for. */
class Few {
  private readonly free: number[];
  private readonly waiting: { n: number; go: (got: number[]) => void }[] = [];
  constructor(count: number) {
    this.free = Array.from({ length: count }, (_, i) => i);
  }
  /** All `n` at once, or none yet: so nobody holds one and waits for another. */
  take(n: number): Promise<number[]> {
    return new Promise((go) => {
      this.waiting.push({ n, go });
      this.next();
    });
  }
  give(back: readonly number[]): void {
    this.free.push(...back);
    this.next();
  }
  private next(): void {
    while (this.waiting.length > 0 && this.waiting[0].n <= this.free.length) {
      const { n, go } = this.waiting.shift()!;
      go(this.free.splice(0, n));
    }
  }
}

/** Rows of a picture that go at once: on both sides, the pages they're in, and how far into those they begin. */
export type Part = {
  readonly sides: readonly {
    readonly pieces: readonly Piece[];
    readonly skip: number;
    readonly stride: number;
  }[];
  readonly width: number;
  readonly height: number;
};

/** What Copier.rows() does one by one, each less than a window on either side. A row may be as wide as the memory is: a buffer is written as one. */
export function partsOf(
  from: Rows,
  to: Rows,
  width: number,
  height: number,
): Part[] {
  whole(from.pieces);
  whole(to.pieces);
  for (const r of [from, to]) {
    if (
      !(width >= 1 && height >= 1 && r.offset >= 0 && r.stride >= width) ||
      ![width, height, r.offset, r.stride].every(Number.isSafeInteger)
    )
      throw new RangeError("rows that make no sense");
    if (r.offset + r.stride * (height - 1) + width > total(r.pieces))
      throw new RangeError("rows past the memory's end");
  }
  const parts: Part[] = [];
  for (let x = 0; x < width; x += COMMAND_MOST) {
    const across = Math.min(COMMAND_MOST, width - x);
    // So many rows at a time that both sides fit into a window, wherever in
    // a page they begin. (One does, whatever its stride.)
    const most = Math.min(
      FIELD_MOST,
      Math.floor((WINDOW - 2 * PAGE) / Math.max(from.stride, to.stride)) || 1,
      Math.floor(COMMAND_MOST / across),
    );
    for (let y = 0; y < height; y += most) {
      const down = Math.min(most, height - y);
      const sides = [from, to].map((r) => {
        const at = r.offset + y * r.stride + x;
        const start = at - (at % PAGE);
        const last = at + (down - 1) * r.stride + across;
        const size = Math.ceil(last / PAGE) * PAGE - start;
        return {
          skip: at - start,
          stride: r.stride,
          pieces: cut(r.pieces, start, size, partOf),
        };
      });
      parts.push({ sides, width: across, height: down });
    }
  }
  return parts;
}

/**
 * MEM_COPYs of a part, whose sides are at `spans`: one if each is one
 * stretch; else one for those rows that are, and what's left of the others a
 * stretch at a time. So are all rows that are wider, or further apart, than
 * the command has room to say. `swapped`: swapStrides().
 */
export function rowCommands(
  { sides, width, height }: Part,
  spans: readonly (readonly Span[])[],
  swapped = false,
): number[][] {
  const commands: number[][] = [];
  const place = (side: number, at: number): { va: number; left: number } => {
    for (const s of spans[side]) {
      if (at < s.size) return { va: s.va + at, left: s.size - at };
      at -= s.size;
    }
    throw new RangeError("past the memory's end");
  };
  const { stride: a, skip: skipA } = sides[0];
  const { stride: b, skip: skipB } = sides[1];
  // (No row is wider than its stride.)
  const said = Math.max(a, b) <= FIELD_MOST;
  for (let y = 0; y < height;) {
    const from = place(0, skipA + y * a);
    const to = place(1, skipB + y * b);
    // How many rows are whole in both stretches.
    const fit = (left: number, stride: number): number =>
      left < width ? 0 : 1 + Math.floor((left - width) / stride);
    const n = Math.min(height - y, fit(from.left, a), fit(to.left, b));
    if (n > 0 && said) {
      const [one, two] = swapped ? [b, a] : [a, b];
      commands.push(copyWords(from.va, one, to.va, two, width, n));
      y += n;
      continue;
    }
    for (let x = 0; x < width;) {
      const f = place(0, skipA + y * a + x);
      const t = place(1, skipB + y * b + x);
      const left = Math.min(width - x, f.left, t.left);
      // What's too long for a row is as many of a page as there are in it.
      const [part, rows] =
        left > FIELD_MOST ? [PAGE, Math.floor(left / PAGE)] : [left, 1];
      commands.push(copyWords(f.va, part, t.va, part, part, rows));
      x += part * rows;
    }
    y++;
  }
  return commands;
}

class BlitCopier implements Copier {
  private readonly windows = new Few(WINDOWS);
  private readonly batches = new Few(BATCHES);
  private swapped = false;

  constructor(
    private readonly g: Gpu,
    private readonly space: Space,
    private readonly queue: Queue,
    private readonly block: Block,
    private readonly words: Uint32Array,
  ) {}

  swapStrides(): void {
    this.swapped = true;
  }

  async fill(to: Piece, byte: number): Promise<void> {
    whole([to]);
    await this.through([[to]], true, (spans) => {
      const commands: number[][] = [];
      for (const s of spans[0])
        for (let at = 0; at < s.size; at += COMMAND_MOST)
          commands.push(
            fillWords(s.va + at, Math.min(COMMAND_MOST, s.size - at), byte),
          );
      return commands;
    });
  }

  async copy(
    from: readonly Piece[],
    to: readonly Piece[],
    compressed = false,
  ): Promise<void> {
    whole(from);
    whole(to);
    const size = total(from);
    if (total(to) < size) throw new RangeError("a copy into less than it is");
    const target = cut(to, 0, size, partOf);
    await this.through([from, target], compressed, ([a, b]) => {
      const commands: number[][] = [];
      let [i, j, x, y] = [0, 0, 0, 0];
      while (i < a.length) {
        const n = Math.min(a[i].size - x, b[j].size - y, COMMAND_MOST);
        commands.push(
          copyWords(a[i].va + x, PAGE, b[j].va + y, PAGE, PAGE, n / PAGE),
        );
        if ((x += n) === a[i].size) [i, x] = [i + 1, 0];
        if ((y += n) === b[j].size) [j, y] = [j + 1, 0];
      }
      return commands;
    });
  }

  async rows(
    from: Rows,
    to: Rows,
    width: number,
    height: number,
    compressed = false,
  ): Promise<void> {
    const jobs = partsOf(from, to, width, height).map((p) =>
      this.through(
        p.sides.map((s) => s.pieces),
        compressed,
        (spans) => rowCommands(p, spans, this.swapped),
      ),
    );
    await Promise.all(jobs);
  }

  /**
   * Jobs for memory that may be anywhere: the machine's comes into windows,
   * so much of it at a time as fits; `commands` makes the work of what there
   * is of each side then. The last side is written, those before are read.
   */
  private async through(
    sides: readonly (readonly Piece[])[],
    compressed: boolean,
    commands: (spans: Span[][]) => number[][],
  ): Promise<void> {
    const size = Math.max(...sides.map(total));
    const system = sides.map((s) => s.some((p) => p.system));
    if (sides.some((s, i) => system[i] && s.some((p) => !p.system)))
      throw new RangeError("memory of both kinds at once");
    const needed = system.filter((x) => x).length;
    // (Rows are never more than a window: partsOf() sees to that.)
    const step = needed > 0 ? WINDOW : size;
    for (let offset = 0; offset < size; offset += step) {
      const windows = needed > 0 ? await this.windows.take(needed) : [];
      const used: number[] = [];
      try {
        const spans = sides.map((all, i): Span[] => {
          const n = Math.min(step, total(all) - offset);
          const pieces = cut(all, offset, n, partOf);
          const written = i === sides.length - 1;
          if (!system[i]) {
            const at = compressed && !written ? COMPRESSED_AT : LINEAR_AT;
            return joined(pieces.map((p) => ({ va: at + p.at, size: p.size })));
          }
          const va = WINDOWS_AT + windows[used.length] * WINDOW;
          this.g.retire(
            this.space.bind(va, pieces, n, {
              pat: PAT_CACHED,
              write: written,
              atomics: false,
            }),
          );
          used.push(va);
          return [{ va, size: n }];
        });
        const all = commands(spans);
        const jobs: Promise<void>[] = [];
        for (let i = 0; i < all.length; i += COMMANDS)
          jobs.push(this.send(all.slice(i, i + COMMANDS), needed > 0));
        await Promise.all(jobs);
      } finally {
        // What a window showed isn't reachable any more once the TLB has
        // forgotten it: whoever gives that memory back asks for it. (If a
        // job failed the GPU is lost, and nothing goes on.)
        if (this.g.lost === null)
          for (const va of used) this.g.retire(this.space.unbind(va, WINDOW));
        this.windows.give(windows);
      }
    }
  }

  /** One job, as soon as there's a page for its batch; done when it is. */
  private async send(
    commands: readonly number[][],
    flushTlb: boolean,
  ): Promise<void> {
    const [i] = await this.batches.take(1);
    try {
      let at = (i * PAGE) / 4;
      for (const c of commands) {
        this.words.set(c, at);
        at += c.length;
      }
      this.words[at] = MI_BATCH_BUFFER_END;
      await this.queue.submit({
        batch: LINEAR_AT + this.block.at + i * PAGE,
        ggtt: false,
        flushTlb,
      });
    } finally {
      this.batches.give([i]);
    }
  }
}

/** Neighbours that follow each other are one. */
function joined(all: readonly Span[]): Span[] {
  const out: { va: number; size: number }[] = [];
  for (const s of all) {
    const last = out[out.length - 1];
    if (last !== undefined && last.va + last.size === s.va) last.size += s.size;
    else out.push({ ...s });
  }
  return out;
}

function whole(pieces: readonly Piece[]): void {
  if (pieces.length === 0) throw new RangeError("no memory at all");
  for (const p of pieces)
    if (!(p.at >= 0 && p.size > 0) || p.at % PAGE !== 0 || p.size % PAGE !== 0)
      throw new RangeError(
        `memory that isn't whole pages (${p.at}, ${p.size})`,
      );
}

/** Needs the engines' first contexts (golden.ts), and that nobody else's bcs8 is. */
export async function openCopier(g: Gpu): Promise<Copier> {
  const { card } = g;
  const { vram } = card;
  const e = g.engines.find((x) => x.use === "driver");
  if (e === undefined) throw new ArcError("no copy engine of the driver's own");
  if (vram.limit > 12 * GIB)
    throw new ArcError(`${vram.limit} bytes of video memory`);
  const space = openSpace(card, { asid: COPIER_ASID, scratch: false });
  const all = [{ at: 0, size: vram.limit, system: false }];
  g.retire(
    space.bind(LINEAR_AT, all, vram.limit, {
      pat: PAT_CACHED,
      write: true,
      atomics: false,
    }),
  );
  g.retire(
    space.bind(COMPRESSED_AT, all, vram.limit, {
      pat: PAT_UNCACHED_COMPRESSED,
      write: false,
      atomics: false,
    }),
  );
  const block = vram.take(BATCHES * PAGE, PAGE, "copies' batches");
  vram.clear(block);
  const queue = await g.open(e, space, { priority: 0, user: false });
  const copier = new BlitCopier(g, space, queue, block, vram.words(block));
  g.copier = copier;
  return copier;
}
