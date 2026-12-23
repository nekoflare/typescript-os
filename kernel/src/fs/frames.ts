// Where files' contents are: page frames. Where a client maps files (the POSIX kernel),
// they're all of one block of memory that it sees too, and it's lent frames of it for
// what else it keeps there; otherwise memory for them is taken as it's needed.

export const PAGE = 4096;
/** Frame 0 is none, and has what the block's agents tell each other; frame 1 is all zeros, for good. */
export const ZERO_FRAME = 1;
/** In frame 0, as 32-bit words: how many frames are free here, and how many READYs were posted. */
export const FREE_WORD = 0;
export const READY_WORD = 1;
/** What goes from one agent to the other: data read and written, a megabyte of it at most. */
export const TRANSFER_FRAME = 2;
export const TRANSFER_BYTES = 1 << 20;
const FIRST = TRANSFER_FRAME + TRANSFER_BYTES / PAGE;

const MIB = 1 << 20;
/**
 * How big the block is that files and programs share, on a machine with
 * `memory` bytes of which the `largest` piece is what's allocated from: less
 * than half of that, or of all, up to 1.5 GB, where it's in pieces. At the
 * most just under 16 GiB: its 32-bit words are elements of a typed array
 * (page tables' entries: posix/space.ts), whose index is below 2^32 - 1.
 */
export function blockBytes(memory: number, largest: number): number {
  const bytes = Math.max(
    Math.min(1536 * MIB, memory * 0.45),
    Math.min(largest * 0.45, 2 ** 34 - MIB),
  );
  return Math.floor(bytes / PAGE) * PAGE;
}

/** Frames whose memory is taken together. */
const PIECE = 256;

/** Memory to be taken as it's needed: so much in all. */
export type Supply = {
  bytes: number;
  take(bytes: number): Uint8Array | undefined;
};

/** A file whose pages are kept elsewhere too (block.ts), so that memory can do without those that are there as they are here. */
export interface Keeper {
  /** Forgets up to `count` pages that are kept elsewhere as they are: how many. (`awaited`: also those that somebody waits for, who hasn't seen them yet.) */
  evict(count: number, awaited?: boolean): number;
  /** Writes the pages that changed to where they're kept (all that did until it's asked): it rejects if some couldn't be, which are still changed then. */
  writeBack(): Promise<void>;
  /** Settles when what's being written of it now is (null: nothing is). */
  readonly underway: Promise<void> | null;
  /** The last time, some of its pages couldn't be written. */
  readonly failing: boolean;
  /** What couldn't be written is lost: those pages count as kept. */
  giveUp(): void;
  /** Pages it has in memory. */
  readonly resident: number;
}

/** Promise jobs it takes, at the most, until who waits for pages has made his call again. */
const TURNS = 8;
/** Pages that are looked for at once, when there's no free frame. */
const RECLAIM = 64;

export class Frames {
  total = 0;
  /** Frames kept for root. */
  reserve = 0;
  private readonly free: number[] = [];
  private next = FIRST;
  /** The memory, PIECE frames at a time, as far as it's there. */
  private readonly pieces: Uint8Array[] = [];
  private words: Int32Array | null = null;
  private supply: Supply | null = null;

  /** Files with pages that are kept elsewhere too, the one something was read of longest ago first; and those of them with pages that changed, or that are being written. */
  readonly keepers = new Set<Keeper>();
  readonly changed = new Set<Keeper>();
  /** Reads into frames that are in no file yet: they can't go before that's done. */
  readonly arriving = new Set<Promise<void>>();
  /** Such pages (those of files that are mapped aside), and how many of all changed. */
  private spare = 0;
  dirty = 0;

  constructor(memory: Uint8Array | Supply | null = null) {
    if (memory !== null) this.start(memory);
  }
  /** The memory there is, where that wasn't known from the start. */
  start(memory: Uint8Array | Supply): void {
    if (memory instanceof Uint8Array) {
      this.supply = null;
      this.words = new Int32Array(memory.buffer, memory.byteOffset, PAGE / 4);
      this.total = Math.floor(memory.length / PAGE);
      for (let f = 0; f < this.total; f += PIECE)
        this.pieces.push(
          memory.subarray(
            f * PAGE,
            Math.min(memory.length, (f + PIECE) * PAGE),
          ),
        );
      this.clear(0);
      this.clear(ZERO_FRAME);
    } else {
      this.supply = memory;
      this.words = null;
      this.total = Math.floor(memory.bytes / (PIECE * PAGE)) * PIECE;
    }
    this.reserve = Math.min(8192, this.total >> 4);
    this.publish();
  }
  /** Frames nothing is in. */
  private get unused(): number {
    return this.free.length + Math.max(0, this.total - this.next);
  }
  /** Those, and those whose pages could go. */
  get available(): number {
    return this.unused + this.spare;
  }
  /** So many more pages (or less) could go. */
  spared(delta: number): void {
    this.spare += delta;
    this.publish();
  }
  /** Forgets pages that are kept elsewhere as they are: whether there were any. */
  private reclaim(count: number): boolean {
    // (Many who wait would take each other's pages for ever: so what somebody waits for
    // goes only when nothing's on its way, and then whoever took it has his.)
    return (
      this.forget(count, false) ||
      (this.arriving.size === 0 && this.forget(count, true))
    );
  }
  private forget(count: number, awaited: boolean): boolean {
    let n = 0;
    let left = this.keepers.size;
    for (const k of this.keepers) {
      if (n >= count || left-- <= 0) break;
      // (What it keeps comes to the end of the line.)
      this.keepers.delete(k);
      n += k.evict(count - n, awaited);
      if (k.resident > 0) this.keepers.add(k);
    }
    return n > 0;
  }
  /**
   * Writes pages that changed, so that they can go: what to wait for, which may be what's
   * on its way already (null: there's nothing). Where there `must` be some, what can't be
   * written is given up, once there's nothing else.
   */
  clean(must = true): Promise<void> | null {
    let leaving: Promise<void> | null = null;
    let failing: Keeper | null = null;
    for (const k of this.changed) {
      if (k.underway !== null) leaving ??= k.underway;
      else if (k.failing) failing ??= k;
      else return k.writeBack();
    }
    for (const p of this.arriving) leaving ??= p;
    if (leaving !== null || failing === null || !must) return leaving;
    failing.giveUp();
    return Promise.resolve();
  }
  /** Pages are on their way into frames, until that settles. */
  arrives(ready: Promise<void>): void {
    const seen = async (): Promise<void> => {
      await ready;
      // (Who waits for them has the first turn.)
      for (let i = 0; i < TURNS; i++) await null;
    };
    const over = seen().finally(() => void this.arriving.delete(over));
    this.arriving.add(over);
  }
  /** A READY was posted: whoever runs programs looks for it. */
  posted(): void {
    if (this.words !== null) this.words[READY_WORD]++;
  }
  private publish(): void {
    if (this.words !== null) this.words[FREE_WORD] = this.available;
  }
  /** Some of a frame's bytes. */
  bytes(frame: number, from = 0, to = PAGE): Uint8Array {
    const at = (frame % PIECE) * PAGE;
    return this.pieces[Math.floor(frame / PIECE)].subarray(at + from, at + to);
  }
  /** The transfer area. */
  transfer(length: number): Uint8Array {
    if (this.supply !== null) throw new Error("nobody shares this memory");
    const first = this.pieces[0];
    return new Uint8Array(
      first.buffer,
      first.byteOffset + TRANSFER_FRAME * PAGE,
      Math.min(length, TRANSFER_BYTES),
    );
  }
  /** A frame, its contents whatever they were; 0 if there's none (but the `reserve`, if it isn't root's). */
  take(root: boolean): number {
    if (this.available <= (root ? 0 : this.reserve)) return 0;
    let f = this.free.pop() ?? this.fresh();
    if (f === 0 && this.reclaim(RECLAIM)) f = this.free.pop() ?? 0;
    this.publish();
    return f;
  }
  /** One that never was used; 0 if there's no memory for it. */
  private fresh(): number {
    if (this.next >= this.total) return 0;
    const i = Math.floor(this.next / PIECE);
    if (this.supply !== null && this.pieces[i] === undefined) {
      const b = this.supply.take(PIECE * PAGE);
      if (b === undefined) {
        // (The machine has no more: what there is is all.)
        this.total = this.next;
        this.reserve = Math.min(this.reserve, this.total >> 4);
        return 0;
      }
      this.pieces[i] = b;
    }
    return this.next++;
  }
  give(frame: number): void {
    this.free.push(frame);
    this.publish();
  }
  /** Many at once, as many as there are; what's kept for root stays. */
  lend(count: number, root: boolean): Int32Array {
    let n = Math.max(
      0,
      Math.min(count, this.available - (root ? 0 : this.reserve)),
    );
    if (n > this.unused) this.reclaim(n - this.unused);
    n = Math.min(n, this.unused);
    const out = new Int32Array(n);
    let got = 0;
    while (got < n && (out[got] = this.free.pop() ?? this.fresh()) !== 0) got++;
    this.publish();
    return got < n ? out.slice(0, got) : out;
  }
  giveAll(frames: Int32Array): void {
    for (let i = 0; i < frames.length; i++) this.free.push(frames[i]);
    this.publish();
  }
  clear(frame: number): void {
    this.bytes(frame).fill(0);
  }
}
