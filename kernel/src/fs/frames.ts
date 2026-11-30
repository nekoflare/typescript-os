// Where files' contents are: page frames. Where a client maps files (the POSIX kernel),
// they're all of one block of memory that it sees too, and it's lent frames of it for
// what else it keeps there; otherwise memory for them is taken as it's needed.

export const PAGE = 4096;
/** Frame 0 is none, and has what the block's agents tell each other; frame 1 is all zeros, for good. */
export const ZERO_FRAME = 1;
/** In frame 0, as 32-bit words: how many frames are free here. */
export const FREE_WORD = 0;
/** What goes from one agent to the other: data read and written, a megabyte of it at most. */
export const TRANSFER_FRAME = 2;
export const TRANSFER_BYTES = 1 << 20;
const FIRST = TRANSFER_FRAME + TRANSFER_BYTES / PAGE;

/** Frames whose memory is taken together. */
const PIECE = 256;

/** Memory to be taken as it's needed: so much in all. */
export type Supply = { bytes: number; take(bytes: number): Uint8Array | undefined };

export class Frames {
  readonly total: number;
  /** Frames kept for root. */
  readonly reserve: number;
  private readonly free: number[] = [];
  private next = FIRST;
  /** The memory, PIECE frames at a time, as far as it's there. */
  private readonly pieces: Uint8Array[] = [];
  private readonly words: Int32Array | null;
  private readonly supply: Supply | null;

  constructor(memory: Uint8Array | Supply) {
    if (memory instanceof Uint8Array) {
      this.supply = null;
      this.words = new Int32Array(memory.buffer, memory.byteOffset, PAGE / 4);
      this.total = Math.floor(memory.length / PAGE);
      for (let f = 0; f < this.total; f += PIECE) this.pieces.push(memory.subarray(f * PAGE, Math.min(memory.length, (f + PIECE) * PAGE)));
      this.clear(ZERO_FRAME);
    } else {
      this.supply = memory;
      this.words = null;
      this.total = Math.floor(memory.bytes / (PIECE * PAGE)) * PIECE;
    }
    this.reserve = Math.min(8192, this.total >> 4);
    this.publish();
  }
  get available(): number {
    return this.free.length + this.total - this.next;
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
    return new Uint8Array(first.buffer, first.byteOffset + TRANSFER_FRAME * PAGE, Math.min(length, TRANSFER_BYTES));
  }
  /** A frame, its contents whatever they were; 0 if there's none (but the `reserve`, if it isn't root's). */
  take(root: boolean): number {
    if (this.available <= (root ? 0 : this.reserve)) return 0;
    const f = this.free.pop() ?? this.fresh();
    this.publish();
    return f;
  }
  /** One that never was used; 0 if there's no memory for it. */
  private fresh(): number {
    const i = Math.floor(this.next / PIECE);
    if (this.supply !== null && this.pieces[i] === undefined) {
      const b = this.supply.take(PIECE * PAGE);
      if (b === undefined) return 0;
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
    const n = Math.max(0, Math.min(count, this.available - (root ? 0 : this.reserve)));
    const out = new Int32Array(n);
    for (let i = 0; i < n; i++) out[i] = this.free.pop() ?? this.fresh();
    this.publish();
    return out;
  }
  giveAll(frames: Int32Array): void {
    for (let i = 0; i < frames.length; i++) this.free.push(frames[i]);
    this.publish();
  }
  clear(frame: number): void {
    this.bytes(frame).fill(0);
  }
}
