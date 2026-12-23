// What a driver for a filesystem on a disk is made with: the disk's blocks, kept in
// memory, which it reads and writes as if they were all there (it throws a Wait where
// they aren't, as vnode.ts says); files whose pages go straight from the disk to memory
// and back, of which it only says where they are; and its vnodes.
import type { BlockDevice } from "./driver";
import { FsError } from "./errors";
import { PAGE } from "./frames";
import type { Keeper } from "./frames";
import { Directory, RegularFile, Wait, now, settle } from "./vnode";
import type { FileSystem, Vnode } from "./vnode";

/** A filesystem's vnodes by their numbers there: one for each, as long as that matters to anybody. */
export class VnodeCache {
  private readonly vnodes = new Map<number, Vnode>();
  /** It's about to be looked for some that can go. */
  private trimming = false;
  constructor(private readonly limit = 4096) {}

  /** The vnode, made if it isn't there (which may throw a Wait). */
  get(ino: number, make: () => Vnode): Vnode {
    const v = this.vnodes.get(ino) ?? make();
    // (The one asked for last is the last to go.)
    this.vnodes.delete(ino);
    this.vnodes.set(ino, v);
    // (Once the call that this is for is over, or waits: until then it may be using any of them.)
    if (this.vnodes.size > this.limit && !this.trimming) {
      this.trimming = true;
      queueMicrotask(() => {
        this.trimming = false;
        this.trim();
      });
    }
    return v;
  }
  /** Those there are now. */
  all(): Vnode[] {
    return [...this.vnodes.values()];
  }
  has(ino: number): boolean {
    return this.vnodes.has(ino);
  }
  /** The one there is, if there's one. */
  peek(ino: number): Vnode | undefined {
    return this.vnodes.get(ino);
  }
  /** It's no more. */
  delete(ino: number): void {
    this.vnodes.delete(ino);
  }
  private trim(): void {
    let left = this.vnodes.size - Math.floor(this.limit * 0.9);
    // (Directories are what others are in.)
    const needed = new Set<Vnode>();
    for (const v of this.vnodes.values()) {
      for (const d of v.parents) needed.add(d);
      if (v instanceof Directory) needed.add(v.parent);
    }
    for (const [ino, v] of this.vnodes) {
      if (left <= 0) return;
      if (
        v.holds > 0 ||
        v.watchers !== null ||
        v.nlink <= 0 ||
        v.pinned ||
        needed.has(v)
      )
        continue;
      if (v instanceof Directory && (v.mountedHere !== null || v.fs.root === v))
        continue;
      if (v instanceof RegularFile && !v.idle) continue;
      if (v instanceof BlockFile) v.evict(Infinity);
      this.vnodes.delete(ino);
      left--;
    }
  }
}

/** Settles once all of them have: with the first failure, if there's one. */
async function allDone(all: Promise<unknown>[]): Promise<void> {
  for (const r of await Promise.allSettled(all))
    if (r.status === "rejected") throw r.reason;
}

/** How long it's remembered what couldn't be read (ms): whoever asks later has it read again. */
const FAILURE_KEPT = 10000;

/** What couldn't be read, by its number, and why: told once, to who asks for that next. */
class Failures {
  private readonly all = new Map<number, { why: unknown; at: number }>();

  add(n: number, why: unknown): void {
    const at = now();
    // (The oldest come first.)
    for (const [k, f] of this.all) {
      if (Math.abs(at - f.at) <= FAILURE_KEPT) break;
      this.all.delete(k);
    }
    this.all.delete(n);
    this.all.set(n, { why, at });
  }
  delete(n: number): void {
    this.all.delete(n);
  }
  /** Those from `from` on are nobody's any more. */
  drop(from: number): void {
    for (const n of this.all.keys()) if (n >= from) this.all.delete(n);
  }
  /** The first of those that couldn't be read, of `count` from `first` on (-1: none). */
  find(first: number, count: number): number {
    if (this.all.size === 0) return -1;
    for (let n = first; n < first + count; n++) {
      const f = this.all.get(n);
      if (f !== undefined && Math.abs(now() - f.at) <= FAILURE_KEPT) return n;
    }
    return -1;
  }
  /** Tells of one, and forgets it. */
  tell(n: number): never {
    const { why } = this.all.get(n)!;
    this.all.delete(n);
    throw why;
  }
}

/** A disk as a filesystem has it: whether something was written that it wasn't told to keep yet is noted. */
export class NotedDevice implements BlockDevice {
  unflushed = false;
  /** And it couldn't keep it when it was told to: it's told again when somebody asks for a sync, not over and over by itself. */
  private refused = false;
  private flushing: Promise<void> = Promise.resolve();

  constructor(private readonly disk: BlockDevice) {}
  get number(): number | undefined {
    return this.disk.number;
  }
  get blockSize(): number {
    return this.disk.blockSize;
  }
  get blocks(): number {
    return this.disk.blocks;
  }
  get readOnly(): boolean {
    return this.disk.readOnly ?? false;
  }
  get gone(): boolean {
    return this.disk.gone ?? false;
  }
  read(block: number, count: number): Promise<Uint8Array> {
    return this.disk.read(block, count);
  }
  async write(block: number, data: Uint8Array): Promise<void> {
    this.unflushed = true;
    this.refused = false;
    await this.disk.write(block, data);
    // (A flush meanwhile wasn't of this.)
    this.unflushed = true;
    this.refused = false;
  }
  /** It's to be told to keep something, unasked. */
  get due(): boolean {
    return this.unflushed && !this.refused;
  }
  /** Tells it to keep what was written, if something was. */
  flush(): Promise<void> {
    if (!this.unflushed) return this.flushing;
    this.unflushed = this.refused = false;
    this.flushing = this.disk.flush().catch((e: unknown) => {
      // (What was written meanwhile wasn't refused.)
      this.refused = !this.unflushed;
      this.unflushed = true;
      throw e;
    });
    this.flushing.catch(() => {});
    return this.flushing;
  }
}

// ------------------------------------------------------------ blocks

/** Blocks a cache keeps at least: more than any one method of a driver's needs at once (or it would never have them all). */
const LIMIT_MIN = 256;
/** And the most it's made to keep for something that needs more, in bytes. */
const ROOM_MAX = 64 << 20;
/** The most that's read or written in one request, in bytes. */
const REQUEST_MAX = 1 << 20;

type Cached = {
  data: Uint8Array;
  /** Which change of the cache's was its last. */ gen: number;
};

export class BlockCache {
  private limit: number;
  private readonly blocks = new Map<number, Cached>();
  private readonly coming = new Map<number, Promise<void>>();
  private readonly changes = new Set<number>();
  private gen = 0;
  private readonly failures = new Failures();
  /** Blocks being written: when that's over. And the last writing there was. */
  private readonly leaving = new Map<number, Promise<void>>();
  private last: Promise<void> = Promise.resolve();
  /** Of the device's, in one of these. */
  private readonly per: number;

  constructor(
    readonly device: BlockDevice,
    /** How big one is: the device's, or so many of those. */
    readonly blockSize = device.blockSize,
    /** Blocks it keeps (but for those that were changed, which it keeps until they're written). */
    limit = 4096,
  ) {
    this.per = blockSize / device.blockSize;
    this.limit = Math.max(LIMIT_MIN, limit);
  }

  /** Something needs so many blocks at once: they can all be there. */
  room(count: number): void {
    const limit = LIMIT_MIN + Math.ceil(count * 1.02);
    if (limit <= this.limit) return;
    if (limit * this.blockSize > ROOM_MAX)
      throw new FsError("EIO", `${count} blocks are too many at once`);
    this.limit = limit;
  }
  private check(block: number, count: number): void {
    const n = this.failures.find(block, count);
    if (n >= 0) this.failures.tell(n);
  }
  /** A block's bytes: to look at, or (changed() tells of it) to change. */
  get(block: number): Uint8Array {
    const c = this.blocks.get(block);
    if (c === undefined) {
      this.check(block, 1);
      throw new Wait(this.coming.get(block) ?? this.fetch(block, 1));
    }
    // (The one looked at last is the last to go.)
    this.blocks.delete(block);
    this.blocks.set(block, c);
    return c.data;
  }
  /** Blocks from `block` on, all there: throws a Wait (for all that aren't, at once) until they are. */
  need(block: number, count: number): void {
    this.check(block, count);
    const p = this.missing(block, count);
    if (p !== null) throw new Wait(p);
  }
  /** Reads what of those isn't there or coming, a request for each stretch; what that's waited for (null: they're all there). */
  private missing(block: number, count: number): Promise<unknown> | null {
    const waits = new Set<Promise<void>>();
    let run = -1;
    const end = block + count;
    for (let b = block; b <= end; b++) {
      const absent = b < end && !this.blocks.has(b) && !this.coming.has(b);
      if (absent) {
        if (run < 0) run = b;
        if ((b + 1 - run) * this.blockSize < REQUEST_MAX) continue;
      }
      if (run >= 0) {
        waits.add(this.fetch(run, absent ? b + 1 - run : b - run));
        run = -1;
      }
      if (b < end && !absent) {
        const c = this.coming.get(b);
        if (c !== undefined) waits.add(c);
      }
    }
    return waits.size === 0 ? null : Promise.all(waits);
  }
  private fetch(block: number, count: number): Promise<void> {
    const size = this.blockSize;
    const p: Promise<void> = this.device
      .read(block * this.per, count * this.per)
      .then(
        (data) => {
          for (let i = 0; i < count; i++) {
            if (this.coming.get(block + i) !== p) continue;
            this.coming.delete(block + i);
            this.failures.delete(block + i);
            // (A block written whole meanwhile is newer than what was read.)
            if (!this.blocks.has(block + i))
              this.blocks.set(block + i, {
                data: data.slice(i * size, (i + 1) * size),
                gen: 0,
              });
          }
          this.trim();
        },
        (e: unknown) => {
          for (let i = 0; i < count; i++) {
            if (this.coming.get(block + i) !== p) continue;
            this.coming.delete(block + i);
            this.failures.add(block + i, e);
          }
        },
      );
    for (let i = 0; i < count; i++) this.coming.set(block + i, p);
    return p;
  }
  private trim(): void {
    let over = this.blocks.size - this.changes.size - this.limit;
    if (over <= 0) return;
    for (const b of this.blocks.keys()) {
      if (this.changes.has(b)) continue;
      this.blocks.delete(b);
      if (--over <= 0) return;
    }
  }
  /** A block's bytes were changed. */
  changed(block: number): void {
    const c = this.blocks.get(block);
    if (c === undefined) return;
    c.gen = ++this.gen;
    this.changes.add(block);
  }
  /** A block that will be written whole: it needn't be read. It's zeros so far. */
  blank(block: number): Uint8Array {
    const data = new Uint8Array(this.blockSize);
    this.blocks.set(block, { data, gen: ++this.gen });
    this.changes.add(block);
    this.failures.delete(block);
    return data;
  }
  /** It isn't the driver's any more: what it was isn't written. (If it's being written, it can't be anything else before that's over: beingWritten().) */
  forget(block: number): void {
    this.blocks.delete(block);
    this.coming.delete(block);
    this.changes.delete(block);
    this.failures.delete(block);
  }
  /** If some of those blocks are being written, when they aren't any more. */
  beingWritten(block: number, count = 1): Promise<void> | null {
    if (this.leaving.size === 0) return null;
    for (let b = block; b < block + count; b++) {
      const p = this.leaving.get(b);
      if (p !== undefined) return p;
    }
    return null;
  }
  /** Whether a block was, and isn't written yet. */
  isChanged(block: number): boolean {
    return this.changes.has(block);
  }
  /** Whether something was changed that isn't written yet. */
  get dirty(): boolean {
    return this.changes.size > 0;
  }
  /** Writes come one after the other: of two versions of a block, the older one can't be the last. */
  private inTurn(write: () => Promise<void>): Promise<void> {
    const p = this.last
      .catch(() => {})
      .then(write)
      .then(() => this.device.flush());
    p.catch(() => {});
    return (this.last = p);
  }
  /** Writes a block's bytes as they're given, ahead of what's changed, and settles once the device has them for good. */
  writeNow(block: number, data: Uint8Array): Promise<void> {
    return this.inTurn(() => this.device.write(block * this.per, data));
  }
  /**
   * Writes what was changed (blocks in a row together), as it is now, and settles once the
   * device has it for good. Blocks may be of several steps: those of one are there for good
   * before any of the next is written (or as far as they can be: it fails at the end).
   */
  async write(step: (block: number) => number = () => 0): Promise<void> {
    const size = this.blockSize;
    const steps = new Map([...this.changes].map((b) => [b, step(b)]));
    const todo = [...steps.keys()].sort(
      (a, b) => steps.get(a)! - steps.get(b)! || a - b,
    );
    const writes: { step: number; go: () => Promise<void> }[] = [];
    for (let i = 0; i < todo.length;) {
      let n = 1;
      while (
        i + n < todo.length &&
        todo[i + n] === todo[i] + n &&
        steps.get(todo[i + n]) === steps.get(todo[i]) &&
        (n + 1) * size <= REQUEST_MAX
      )
        n++;
      const data = new Uint8Array(n * size);
      const gens: number[] = [];
      for (let k = 0; k < n; k++) {
        const c = this.blocks.get(todo[i + k])!;
        data.set(c.data, k * size);
        gens.push(c.gen);
      }
      const first = i;
      const go = async (): Promise<void> => {
        await this.device.write(todo[first] * this.per, data);
        for (let k = 0; k < n; k++)
          if (this.blocks.get(todo[first + k])?.gen === gens[k])
            this.changes.delete(todo[first + k]);
      };
      writes.push({ step: steps.get(todo[first])!, go });
      i += n;
    }
    const over = this.inTurn(async () => {
      let failure: { why: unknown } | null = null;
      for (let i = 0; i < writes.length;) {
        const of = writes[i].step;
        if (i > 0) await this.device.flush();
        const now: Promise<void>[] = [];
        for (; i < writes.length && writes[i].step === of; i++)
          now.push(writes[i].go());
        await allDone(now).catch((why: unknown) => (failure ??= { why }));
      }
      if (failure !== null) throw (failure as { why: unknown }).why;
    });
    for (const b of todo) this.leaving.set(b, over);
    try {
      await over;
    } finally {
      for (const b of todo)
        if (this.leaving.get(b) === over) this.leaving.delete(b);
    }
    this.trim();
  }
}

// ------------------------------------------------------------ files

/** Where a stretch of a file is on its device, in bytes (-1: nowhere, it's zeros). */
export type Extent = { at: number; length: number };

/** Pages read ahead of somebody who reads on: so many at first, twice as many each time, so many at the most. */
const AHEAD_MIN = 16;
const AHEAD_MAX = 256;
/** Pages read or written together. */
const RUN = REQUEST_MAX / PAGE;
/** Of all memory for files, how much may be changed pages before they're written, and before that's waited for. */
const DIRTY_SOON = 0.2;
const DIRTY_MAX = 0.4;
/** And of at most so many pages (1.5 GB): a slow disk would take minutes for what fits in more, as the system ends. */
const DIRTY_OF = (1536 << 20) / PAGE;

/** Pages on their way: it never fails, but leaves why it did (BlockFile.failures). */
type Fetch = { ready: Promise<void> };

/**
 * A file that's kept on a device: its pages are read from there as they're asked for
 * (and those after them, for whoever reads on), and written back later, or where memory
 * is short. The driver says where they are, and finds a place for new ones.
 */
export abstract class BlockFile extends RegularFile implements Keeper {
  private readonly coming = new Map<number, Fetch>();
  /** Pages that aren't as they're kept; those that may be written where they're mapped; those being written. */
  private readonly changedPages = new Set<number>();
  private readonly mappedPages = new Set<number>();
  private readonly leaving = new Set<number>();
  /** Pages that came for somebody who hasn't seen them yet. */
  private readonly awaited = new Set<number>();
  /** Its pages being written, and once more after that. */
  private writer: Promise<void> | null = null;
  private later: Promise<void> | null = null;
  /** Why some couldn't be, the last time. */
  private problem: unknown = null;
  /** Pages that couldn't be read. */
  private readonly failures = new Failures();
  private dead = false;
  /** Where whoever reads on would, how far ahead of that is read, and up to where it was. */
  private next = 0;
  private window = 0;
  private aheadEnd = 0;

  constructor(
    fs: FileSystem,
    readonly device: BlockDevice,
    mode: number,
    uid: number,
    gid: number,
  ) {
    super(fs, mode, uid, gid);
  }

  // ---- For a driver to say

  /** Where bytes `pos` to `pos + length` of it are (blocks of the device's, all before the end of the last one it has), in order. */
  protected abstract extents(pos: number, length: number): Extent[];
  /** Finds places for what hasn't one of pages `first` to `first + count`, which are to be written, the file being `size` long then. */
  protected abstract allocate(
    first: number,
    count: number,
    size: number,
    root: boolean,
  ): void;
  /** How much of it is as it's kept (the rest is zeros, whatever there is in its place). */
  protected get known(): number {
    return this.size;
  }
  /** What's written is so many bytes together: a block of its filesystem's. */
  protected override get unit(): number {
    return this.device.blockSize;
  }
  /** What's after `pos` is about to be written; what's before `end` is being; everything was. */
  protected before?(pos: number): Promise<void>;
  protected wrote?(end: number): void;
  protected after?(): Promise<void>;

  // ---- reading

  protected override get kept(): boolean {
    return true;
  }
  get resident(): number {
    return this.frameCount;
  }
  protected override bring(first: number, count: number, need: number): number {
    const bad = this.failures.find(first, need);
    if (bad === first) this.failures.tell(bad);
    // (Those before one that can't be read can be had.)
    if (bad > first) count = need = bad - first;
    const end = Math.ceil(this.size / PAGE);
    const to = Math.min(first + count, end);
    const was = this.busy;
    this.busy ??= { from: first, to: first + count };
    try {
      this.fetch(first, to, first + need);
      if (bad < 0) this.readAhead(first, count, end);
    } finally {
      this.busy = was;
    }
    const waits = new Set<Promise<void>>();
    for (let p = first; p < Math.min(first + need, end); p++) {
      if (this.frame(p) !== 0) continue;
      const c = this.coming.get(p);
      if (c === undefined) break;
      waits.add(c.ready);
    }
    if (waits.size > 0) {
      // (What's here already is waited for with the rest.)
      for (let p = first; p < Math.min(first + need, end); p++)
        if (this.frame(p) !== 0) this.awaited.add(p);
      throw new Wait(Promise.all(waits));
    }
    if (this.awaited.size > 0)
      for (let p = first; p < first + need; p++) this.awaited.delete(p);
    let here = 0;
    while (first + here < to && this.frame(first + here) !== 0) here++;
    return here;
  }
  private readAhead(first: number, count: number, end: number): void {
    const last = first + count;
    if (first !== this.next) {
      // (The same again, after a Wait, is no news.)
      if (last === this.next) return;
      this.window = 0;
      this.aheadEnd = this.next = last;
      return;
    }
    this.next = last;
    if (last + (this.window >> 1) < this.aheadEnd || last >= end) return;
    this.window = Math.min(AHEAD_MAX, Math.max(AHEAD_MIN, this.window * 2));
    const from = Math.max(last, this.aheadEnd);
    this.aheadEnd = Math.min(end, last + this.window);
    try {
      this.fetch(from, this.aheadEnd, from);
    } catch {
      // (Where they are isn't known yet, or never will be: whoever wants them will see.)
    }
  }
  /** Starts reading what of pages `from` to `to` isn't here or on its way, those before `must` whatever it takes. */
  private fetch(from: number, to: number, must: number): void {
    for (let p = from; p < to;) {
      if (this.frame(p) !== 0 || this.coming.has(p)) {
        p++;
        continue;
      }
      let n = 1;
      while (
        p + n < to &&
        n < RUN &&
        this.frame(p + n) === 0 &&
        !this.coming.has(p + n)
      )
        n++;
      if (!this.start(p, n, Math.max(0, Math.min(n, must - p)))) return;
      p += n;
    }
  }
  /** Starts reading pages p to p + n (the first `wanted` of them are waited for), as many as there are frames for: whether that's all. */
  private start(p: number, n: number, wanted: number): boolean {
    const { frames } = this.fs;
    const bs = this.device.blockSize;
    const known = Math.min(this.known, this.size);
    const length = Math.min(n * PAGE, Math.ceil((known - p * PAGE) / bs) * bs);
    const extents = length > 0 ? this.extents(p * PAGE, length) : [];
    const got: number[] = [];
    while (got.length < n) {
      // (What's read ahead isn't worth what's kept for root.)
      const f = frames.take(wanted > 0);
      if (f === 0) break;
      frames.clear(f);
      got.push(f);
    }
    if (got.length === 0) return false;
    /** Reads bytes `from` to `to` of these, where they're somewhere. */
    const read = (from: number, to: number): Promise<void>[] => {
      const reads: Promise<void>[] = [];
      let pos = 0;
      for (const x of extents) {
        const lo = Math.max(pos, from);
        const hi = Math.min(pos + x.length, to);
        if (x.at >= 0 && lo < hi)
          reads.push(
            this.device
              .read((x.at + lo - pos) / bs, Math.ceil((hi - lo) / bs))
              .then((data) => this.scatter(got, lo, data)),
          );
        pos += x.length;
      }
      return reads;
    };
    const arrived = (there: number): void => {
      const end = this.size;
      const valid = Math.min(known, end);
      for (let i = 0; i < got.length; i++) {
        const q = p + i;
        const mine = fetch === null || this.coming.get(q) === fetch;
        if (fetch !== null && mine) this.coming.delete(q);
        if (i >= there || !mine || q * PAGE >= end || this.dead) {
          frames.give(got[i]);
          continue;
        }
        if (valid < (q + 1) * PAGE)
          frames.bytes(got[i], Math.max(0, valid - q * PAGE)).fill(0);
        this.place(q, got[i]);
        if (i < wanted && fetch !== null) this.awaited.add(q);
      }
      if (frames.keepers.delete(this)) frames.keepers.add(this);
    };
    /** Some of it can't be read: of what's waited for, what comes before that is read by itself. (What was only read ahead is nobody's yet.) */
    const failed = async (e: unknown): Promise<void> => {
      const last = Math.min(wanted, got.length);
      let there = 0;
      try {
        if (got.length > 1)
          for (; there < last; there++)
            await allDone(read(there * PAGE, (there + 1) * PAGE));
      } catch (x) {
        e = x;
      }
      if (there < last && this.coming.get(p + there) === fetch)
        this.failures.add(p + there, e);
      arrived(there);
    };
    let fetch: Fetch | null = null;
    const reads = read(0, got.length * PAGE);
    if (reads.length === 0) arrived(got.length);
    else {
      const f: Fetch = {
        ready: allDone(reads).then(() => arrived(got.length), failed),
      };
      fetch = f;
      for (let i = 0; i < got.length; i++) this.coming.set(p + i, f);
      frames.arrives(f.ready);
    }
    return got.length === n;
  }
  protected override place(i: number, frame: number): void {
    this.coming.delete(i);
    this.failures.delete(i);
    super.place(i, frame);
  }
  /** Puts bytes into frames that are in a row, from `pos` on. */
  private scatter(frames: number[], pos: number, data: Uint8Array): void {
    for (let i = 0; i < data.length;) {
      const k = Math.floor((pos + i) / PAGE);
      if (k >= frames.length) return;
      const off = (pos + i) % PAGE;
      const n = Math.min(PAGE - off, data.length - i);
      this.fs.frames
        .bytes(frames[k], off, off + n)
        .set(data.subarray(i, i + n));
      i += n;
    }
  }

  // ---- writing

  protected override reserve(
    first: number,
    count: number,
    size: number,
    root: boolean,
  ): void {
    const { frames } = this.fs;
    const most = Math.min(frames.total, DIRTY_OF);
    if (frames.dirty > most * DIRTY_SOON) {
      const must = frames.dirty > most * DIRTY_MAX;
      const cleaned = frames.clean(must);
      if (cleaned !== null && must) throw new Wait(cleaned);
    }
    this.allocate(first, count, size, root);
  }
  protected override dirty(index: number, mapped: boolean): void {
    if (this.fs.over) return;
    if (mapped) {
      this.mappedPages.add(index);
      this.fs.mappedFiles.add(this);
    }
    if (this.changedPages.has(index)) return;
    this.changedPages.add(index);
    this.fs.frames.dirty++;
    this.fs.frames.changed.add(this);
    this.fs.changedFiles.add(this);
  }
  private cleaned(index: number): void {
    if (this.changedPages.delete(index)) this.fs.frames.dirty--;
    this.unlist();
  }
  /** It's no changed file any more once all that was is written. */
  private unlist(): void {
    if (this.changedPages.size > 0 || this.writer !== null) return;
    this.problem = null;
    this.fs.frames.changed.delete(this);
    this.fs.changedFiles.delete(this);
  }
  /** Pages of it were changed, and aren't being written. */
  protected get altered(): boolean {
    return this.changedPages.size > 0;
  }
  get underway(): Promise<void> | null {
    return this.writer;
  }
  get failing(): boolean {
    return this.problem !== null;
  }
  giveUp(): void {
    if (this.altered && this.failing) this.fs.failure ??= this.problem;
    this.problem = null;
    for (const p of [...this.changedPages]) this.cleaned(p);
    if (!this.fs.over) return;
    this.mappedPages.clear();
    this.fs.mappedFiles.delete(this);
  }
  writeBack(): Promise<void> {
    if (this.fs.over) return Promise.resolve();
    if (this.writer !== null) {
      // (That one looked for what to write as it began.)
      const again = (): Promise<void> => {
        this.later = null;
        return this.writeBack();
      };
      if (this.later === null) {
        this.later = this.writer.then(again, again);
        this.later.catch(() => {});
      }
      return this.later;
    }
    const w = this.writeAll()
      .then(
        () => {
          this.problem = null;
        },
        (e: unknown) => {
          this.problem = e;
          throw e;
        },
      )
      .finally(() => {
        this.writer = null;
        this.unlist();
      });
    w.catch(() => {});
    this.fs.frames.changed.add(this);
    this.fs.changedFiles.add(this);
    return (this.writer = w);
  }
  private async writeAll(): Promise<void> {
    await null;
    const todo = [...new Set([...this.changedPages, ...this.mappedPages])].sort(
      (a, b) => a - b,
    );
    if (todo.length > 0) await this.fs.begin();
    const problems: unknown[] = [];
    for (let i = 0; i < todo.length && !this.dead && !this.fs.over;) {
      let n = 1;
      while (i + n < todo.length && n < RUN && todo[i + n] === todo[i] + n) n++;
      await this.writeRun(todo[i], n).catch((e: unknown) => problems.push(e));
      i += n;
    }
    if (problems.length > 0) throw problems[0];
    if (!this.dead) await this.after?.();
  }
  private async writeRun(p: number, n: number): Promise<void> {
    await this.before?.(p * PAGE);
    const { frames } = this.fs;
    const bs = this.device.blockSize;
    const pages: number[] = [];
    let writes: Promise<void>[] = [];
    // (What's written is as it is when it's found where: all at once.)
    await settle(() => {
      const end = Math.min(this.size, (p + n) * PAGE);
      if (this.dead || end <= p * PAGE) return;
      const extents = this.extents(
        p * PAGE,
        Math.ceil((end - p * PAGE) / this.unit) * this.unit,
      );
      for (let q = p; q * PAGE < end; q++) if (this.frame(q) === 0) return;
      for (let q = p; q * PAGE < end; q++) {
        this.cleaned(q);
        this.leaving.add(q);
        pages.push(q);
      }
      let pos = p * PAGE;
      writes = [];
      for (const x of extents) {
        // (What has no place was never written: it's zeros.)
        if (x.at >= 0) {
          const data = new Uint8Array(x.length);
          for (let i = 0; i < x.length && pos + i < end;) {
            const off = (pos + i) % PAGE;
            const k = Math.min(PAGE - off, x.length - i, end - pos - i);
            data.set(
              frames.bytes(
                this.frame(Math.floor((pos + i) / PAGE)),
                off,
                off + k,
              ),
              i,
            );
            i += k;
          }
          writes.push(this.device.write(x.at / bs, data));
        }
        pos += x.length;
      }
      this.wrote?.(end);
    });
    try {
      await allDone(writes);
    } catch (e) {
      // (They're to be written again.)
      for (const q of pages) if (this.frame(q) !== 0) this.dirty(q, false);
      throw e;
    } finally {
      for (const q of pages) this.leaving.delete(q);
    }
  }
  /** Settles once nothing of it is being written. */
  protected async written(): Promise<void> {
    while (this.writer !== null) await this.writer.catch(() => {});
  }

  // ---- what's kept in memory

  protected override beforeCut(): void {
    if (this.writer !== null) throw new Wait(this.writer);
  }
  protected override beforeGrowth(size: number, root: boolean): void {
    const last = Math.ceil(this.size / PAGE) - 1;
    if (this.mappedPages.has(last)) this.allocate(last, 1, size, root);
  }
  protected override came(): void {
    if (this.mapped > 0) return;
    this.fs.frames.spared(1);
    this.fs.frames.keepers.add(this);
  }
  protected override went(index: number): void {
    this.mappedPages.delete(index);
    this.awaited.delete(index);
    this.cleaned(index);
    if (this.mapped > 0) return;
    this.fs.frames.spared(-1);
    if (this.frameCount === 0) this.fs.frames.keepers.delete(this);
  }
  protected override mappedChanged(): void {
    const { frames } = this.fs;
    frames.spared(this.mapped > 0 ? -this.frameCount : this.frameCount);
    if (this.mapped > 0) {
      frames.keepers.delete(this);
      return;
    }
    if (this.frameCount > 0) frames.keepers.add(this);
    // (What was written there last wasn't noticed.)
    for (const p of [...this.mappedPages])
      if (this.frame(p) !== 0) this.dirty(p, false);
    this.mappedPages.clear();
    this.fs.mappedFiles.delete(this);
  }
  evict(count: number, awaited = true): number {
    if (this.mapped > 0) return 0;
    const { from, to } = this.busy ?? { from: 0, to: 0 };
    let n = 0;
    for (const p of this.present()) {
      if (n >= count) break;
      if (p >= from && p < to) continue;
      if (this.changedPages.has(p) || this.leaving.has(p)) continue;
      if (!awaited && this.awaited.has(p)) continue;
      this.forget(p);
      n++;
    }
    return n;
  }
  /** What's here, or on its way, isn't what it's kept as any more (but for what was changed here). */
  protected refetch(): void {
    this.coming.clear();
    this.failures.drop(0);
    this.evict(Infinity);
  }
  protected override drop(from: number): void {
    for (const p of [...this.coming.keys()])
      if (p >= from) this.coming.delete(p);
    this.failures.drop(from);
    super.drop(from);
  }
  override get idle(): boolean {
    return (
      super.idle &&
      this.changedPages.size === 0 &&
      this.coming.size === 0 &&
      this.writer === null
    );
  }
  protected override destroy(): void {
    this.dead = true;
    super.destroy();
    this.fs.mappedFiles.delete(this);
  }
}
