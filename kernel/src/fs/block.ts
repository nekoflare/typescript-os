// What a driver for a filesystem on a disk is made with: the disk's blocks, kept in
// memory, which it reads and writes as if they were all there (it throws a Wait where
// they aren't, as vnode.ts says); files whose pages go straight from the disk to memory
// and back, of which it only says where they are; and its vnodes.
import type { BlockDevice } from "./driver";
import { PAGE } from "./frames";
import type { Keeper } from "./frames";
import { Directory, RegularFile, Wait, settle } from "./vnode";
import type { FileSystem, Vnode } from "./vnode";

/** A filesystem's vnodes by their numbers there: one for each, as long as that matters to anybody. */
export class VnodeCache {
  private readonly vnodes = new Map<number, Vnode>();
  constructor(private readonly limit = 4096) {}

  /** The vnode, made if it isn't there (which may throw a Wait). */
  get(ino: number, make: () => Vnode): Vnode {
    const v = this.vnodes.get(ino) ?? make();
    // (The one asked for last is the last to go.)
    this.vnodes.delete(ino);
    this.vnodes.set(ino, v);
    if (this.vnodes.size > this.limit) this.trim(v);
    return v;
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
  private trim(but: Vnode): void {
    let left = this.vnodes.size - Math.floor(this.limit * 0.9);
    // (Directories are what others are in.)
    const needed = new Set<Vnode>([but]);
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

// ------------------------------------------------------------ blocks

/** Blocks a cache keeps at least: more than any one method of a driver's needs at once (or it would never have them all). */
const LIMIT_MIN = 256;
/** The most that's read or written in one request, in bytes. */
const REQUEST_MAX = 1 << 20;

type Cached = {
  data: Uint8Array;
  /** Which change of the cache's was its last. */ gen: number;
};

export class BlockCache {
  private readonly limit: number;
  private readonly blocks = new Map<number, Cached>();
  private readonly coming = new Map<number, Promise<void>>();
  private readonly changes = new Set<number>();
  private gen = 0;
  /** A block that couldn't be read: why, for whoever asks next. */
  private failed: unknown = null;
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

  private check(): void {
    if (this.failed === null) return;
    const e = this.failed;
    this.failed = null;
    throw e;
  }
  /** A block's bytes: to look at, or (changed() tells of it) to change. */
  get(block: number): Uint8Array {
    this.check();
    const c = this.blocks.get(block);
    if (c === undefined)
      throw new Wait(this.coming.get(block) ?? this.fetch(block, 1));
    // (The one looked at last is the last to go.)
    this.blocks.delete(block);
    this.blocks.set(block, c);
    return c.data;
  }
  /** Blocks from `block` on, all there: throws a Wait (for all that aren't, at once) until they are. */
  need(block: number, count: number): void {
    this.check();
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
          for (let i = 0; i < count; i++)
            if (this.coming.get(block + i) === p) this.coming.delete(block + i);
          this.failed = e;
        },
      );
    for (let i = 0; i < count; i++) this.coming.set(block + i, p);
    return p;
  }
  private trim(): void {
    if (this.blocks.size <= this.limit) return;
    for (const b of this.blocks.keys()) {
      if (this.blocks.size <= this.limit) return;
      if (!this.changes.has(b)) this.blocks.delete(b);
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
    return data;
  }
  /** It isn't the driver's any more: what it was isn't written. */
  forget(block: number): void {
    this.blocks.delete(block);
    this.coming.delete(block);
    this.changes.delete(block);
  }
  /** Whether something was changed that isn't written yet. */
  get dirty(): boolean {
    return this.changes.size > 0;
  }
  /** Writes what was changed (blocks in a row together), and settles once the device has it for good. */
  async write(): Promise<void> {
    const size = this.blockSize;
    const todo = [...this.changes].sort((a, b) => a - b);
    const writes: Promise<void>[] = [];
    for (let i = 0; i < todo.length;) {
      let n = 1;
      while (
        i + n < todo.length &&
        todo[i + n] === todo[i] + n &&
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
      writes.push(
        this.device.write(todo[i] * this.per, data).then(() => {
          for (let k = 0; k < n; k++)
            if (this.blocks.get(todo[first + k])?.gen === gens[k])
              this.changes.delete(todo[first + k]);
        }),
      );
      i += n;
    }
    await Promise.all(writes);
    await this.device.flush();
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

/** Pages on their way: it never fails, but leaves why it did (BlockFile.failure). */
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
  private writer: Promise<void> | null = null;
  private failure: unknown = null;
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
  protected get unit(): number {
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
    if (this.failure !== null) {
      const e = this.failure;
      this.failure = null;
      throw e;
    }
    const end = Math.ceil(this.size / PAGE);
    const to = Math.min(first + count, end);
    this.fetch(first, to, first + need);
    this.readAhead(first, count, end);
    const waits = new Set<Promise<void>>();
    for (let p = first; p < Math.min(first + need, end); p++) {
      if (this.frame(p) !== 0) continue;
      const c = this.coming.get(p);
      if (c === undefined) break;
      waits.add(c.ready);
    }
    if (waits.size > 0) throw new Wait(Promise.all(waits));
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
      if (!this.start(p, n, p < must)) return;
      p += n;
    }
  }
  /** Starts reading pages p to p + n, as many as there are frames for: whether that's all. */
  private start(p: number, n: number, must: boolean): boolean {
    const { frames } = this.fs;
    const bs = this.device.blockSize;
    const known = Math.min(this.known, this.size);
    const length = Math.min(n * PAGE, Math.ceil((known - p * PAGE) / bs) * bs);
    const extents = length > 0 ? this.extents(p * PAGE, length) : [];
    const got: number[] = [];
    const was = this.busy;
    this.busy = true;
    while (got.length < n) {
      // (What's read ahead isn't worth what's kept for root.)
      const f = frames.take(must);
      if (f === 0) break;
      frames.clear(f);
      got.push(f);
    }
    this.busy = was;
    if (got.length === 0) return false;
    const reads: Promise<void>[] = [];
    let pos = 0;
    for (const x of extents) {
      const length = Math.min(x.length, got.length * PAGE - pos);
      if (length <= 0) break;
      if (x.at >= 0) {
        const at = pos;
        reads.push(
          this.device
            .read(x.at / bs, Math.ceil(length / bs))
            .then((data) => this.scatter(got, at, data)),
        );
      }
      pos += x.length;
    }
    const arrived = (): void => {
      const end = this.size;
      const valid = Math.min(known, end);
      for (let i = 0; i < got.length; i++) {
        const q = p + i;
        const mine = fetch === null || this.coming.get(q) === fetch;
        if (fetch !== null && mine) this.coming.delete(q);
        if (!mine || q * PAGE >= end || this.dead) {
          frames.give(got[i]);
          continue;
        }
        if (valid < (q + 1) * PAGE)
          frames.bytes(got[i], Math.max(0, valid - q * PAGE)).fill(0);
        this.place(q, got[i]);
      }
      if (frames.keepers.delete(this)) frames.keepers.add(this);
    };
    let fetch: Fetch | null = null;
    if (reads.length === 0) arrived();
    else {
      const f: Fetch = {
        ready: Promise.all(reads).then(arrived, (e: unknown) => {
          for (let i = 0; i < got.length; i++) {
            if (this.coming.get(p + i) === f) this.coming.delete(p + i);
            frames.give(got[i]);
          }
          this.failure = e;
        }),
      };
      fetch = f;
      for (let i = 0; i < got.length; i++) this.coming.set(p + i, f);
    }
    return got.length === n;
  }
  protected override place(i: number, frame: number): void {
    this.coming.delete(i);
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
    if (frames.dirty > frames.total * DIRTY_SOON) {
      const cleaned = frames.clean();
      if (cleaned !== null && frames.dirty > frames.total * DIRTY_MAX)
        throw new Wait(cleaned);
    }
    this.allocate(first, count, size, root);
  }
  protected override dirty(index: number, mapped: boolean): void {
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
    if (this.changedPages.size > 0) return;
    this.fs.frames.changed.delete(this);
    this.fs.changedFiles.delete(this);
  }
  writeBack(): Promise<void> {
    if (this.writer !== null) return this.writer;
    const w = this.writeAll()
      // (What can't be written is lost: whoever syncs hears of it.)
      .catch((e: unknown) => {
        this.fs.failure = e;
        throw e;
      })
      .finally(() => {
        this.writer = null;
      });
    w.catch(() => {});
    return (this.writer = w);
  }
  private async writeAll(): Promise<void> {
    await null;
    const todo = [...new Set([...this.changedPages, ...this.mappedPages])].sort(
      (a, b) => a - b,
    );
    for (let i = 0; i < todo.length && !this.dead;) {
      let n = 1;
      while (i + n < todo.length && n < RUN && todo[i + n] === todo[i] + n) n++;
      await this.writeRun(todo[i], n);
      i += n;
    }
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
      await Promise.all(writes);
    } finally {
      for (const q of pages) this.leaving.delete(q);
    }
  }
  /** Does something once nothing of it is being written. */
  protected afterWrites(f: () => void): void {
    if (this.writer === null) f();
    else void this.writer.then(f, f);
  }

  // ---- what's kept in memory

  protected override beforeCut(): void {
    if (this.writer !== null) throw new Wait(this.writer);
  }
  protected override came(): void {
    if (this.mapped > 0) return;
    this.fs.frames.spared(1);
    this.fs.frames.keepers.add(this);
  }
  protected override went(index: number): void {
    this.mappedPages.delete(index);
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
  evict(count: number): number {
    if (this.mapped > 0 || this.busy) return 0;
    let n = 0;
    for (const p of this.present()) {
      if (n >= count) break;
      if (this.changedPages.has(p) || this.leaving.has(p)) continue;
      this.forget(p);
      n++;
    }
    return n;
  }
  /** What's here, or on its way, isn't what it's kept as any more (but for what was changed here). */
  protected refetch(): void {
    this.coming.clear();
    this.evict(Infinity);
  }
  protected override drop(from: number): void {
    for (const p of [...this.coming.keys()])
      if (p >= from) this.coming.delete(p);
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
