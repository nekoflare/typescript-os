// Programs' memory's page frames: 4 KiB frames, counted by reference, of the block of memory
// the filesystem keeps files in, which lends them. A frame is a number; frame 0 is none,
// frame 1 is all zeros and never written (what untouched anonymous memory reads as).
// Files' own frames are mapped too: those are the filesystem's, whatever refers to them.
// Page tables are frames like others.

export const PAGE = 4096;
/** A frame's 32-bit words. */
export const WORDS = PAGE / 4;
export const ZERO_FRAME = 1;

/** Memory the machine knows by its address: the frames, the threads' contexts. */
export type HostMemory = {
  bytes: Uint8Array;
  /** The address of the first byte, as this kernel has it, in two unsigned halves; and the physical one. */
  lo: number;
  hi: number;
  phys: number;
};

export class OutOfMemory extends Error {}

/** Whose frames they are. */
export interface FrameSource {
  readonly memory: HostMemory;
  /** Up to so many frames; what's kept for root only where it's root's. */
  lend(count: number, root: boolean): Int32Array;
  give(frames: Int32Array): void;
  /** How many there are that aren't lent. */
  free(): number;
  /** There are none: whether some may have been given up for it. */
  short?(): boolean;
}

/** Frames asked for at once, and how many given back to the pool are kept in it. */
const LEND = 256;
const KEEP = 4096;
/** References to a frame of the filesystem's: it isn't the pool's to free. */
const OWNED = 1 << 28;

export class Pool {
  readonly memory: HostMemory;
  readonly u8: Uint8Array;
  readonly u32: Uint32Array;
  readonly i32: Int32Array;
  readonly frames: number;
  /** The first frame's physical address, in frames. */
  readonly first: number;
  /** References to each frame: page tables' entries, and what shared memory is made of. */
  readonly refs: Int32Array;
  /** Frames whose contents are what's run where they are. */
  private readonly run: Uint8Array;
  /** Frames it has that aren't in use. */
  private readonly free: number[] = [];
  /** Frames kept for root, and how many aren't there now (those, or 0: whoever runs is root). */
  readonly reserve: number;
  floor = 0;

  constructor(
    private readonly source: FrameSource,
    /** A frame that was written is about to be run. */
    private readonly code: (lo: number, hi: number) => void = () => {},
  ) {
    this.memory = source.memory;
    const b = this.memory.bytes;
    this.u8 = b;
    // (It may be more than 32 bits can count: no shifts.)
    const words = Math.floor(b.length / 4);
    this.i32 = new Int32Array(b.buffer, b.byteOffset, words);
    this.u32 = new Uint32Array(b.buffer, b.byteOffset, words);
    this.frames = Math.floor(b.length / PAGE);
    this.first = this.memory.phys / PAGE;
    this.reserve = Math.min(8192, this.frames >> 4);
    this.refs = new Int32Array(this.frames);
    this.run = new Uint8Array(this.frames);
    this.refs[0] = this.refs[ZERO_FRAME] = 1;
  }

  get available(): number {
    return this.free.length + this.source.free();
  }
  /** What there is for whoever runs. */
  get room(): number {
    let n = this.available - this.floor;
    while (n <= 0 && this.source.short?.()) n = this.available - this.floor;
    if (n <= 0 || (this.free.length === 0 && !this.refill())) return 0;
    return n;
  }
  private refill(): boolean {
    do
      for (const f of this.source.lend(LEND, this.floor === 0))
        this.free.push(f);
    while (this.free.length === 0 && this.source.short?.());
    return this.free.length > 0;
  }

  private clear(frame: number): void {
    this.i32.fill(0, frame * WORDS, (frame + 1) * WORDS);
  }

  /** A frame with one reference, its contents whatever they were. */
  alloc(): number {
    if (this.room === 0) throw new OutOfMemory("out of guest memory");
    const f = this.free.pop()!;
    this.refs[f] = 1;
    this.run[f] = 0;
    return f;
  }
  allocZeroed(): number {
    const f = this.alloc();
    this.clear(f);
    return f;
  }
  /** A copy of `frame`, with one reference. */
  copy(frame: number): number {
    const f = this.alloc();
    this.i32.copyWithin(f * WORDS, frame * WORDS, (frame + 1) * WORDS);
    return f;
  }
  ref(frame: number): void {
    this.refs[frame]++;
  }
  unref(frame: number): void {
    if (frame === ZERO_FRAME) return;
    if (--this.refs[frame] !== 0) return;
    this.free.push(frame);
    if (this.free.length > KEEP)
      this.source.give(Int32Array.from(this.free.splice(KEEP / 2)));
  }

  /** Frames a device reads and writes where they are, whatever's mapped there: how often each. Each time is a reference, too. */
  private readonly pins = new Map<number, number>();
  pin(frame: number): void {
    this.pins.set(frame, this.pinned(frame) + 1);
  }
  unpin(frame: number): void {
    const n = this.pinned(frame) - 1;
    if (n > 0) this.pins.set(frame, n);
    else this.pins.delete(frame);
  }
  pinned(frame: number): number {
    return this.pins.get(frame) ?? 0;
  }
  /** Whether a frame is this pool's, and not the filesystem's. */
  mine(frame: number): boolean {
    return this.refs[frame] < OWNED;
  }

  /** Where a frame is, as the machine's intrinsics want it: the lower half of its address, and the upper one. */
  lo(frame: number): number {
    return (this.memory.lo + frame * PAGE) % 4294967296;
  }
  hi(frame: number): number {
    return (
      this.memory.hi + Math.floor((this.memory.lo + frame * PAGE) / 4294967296)
    );
  }
  /** It's about to be run as it is. */
  runs(frame: number): void {
    if (this.run[frame] !== 0) return;
    this.run[frame] = 1;
    this.code(this.lo(frame), this.hi(frame));
  }
  /** It was written, or will be. */
  wrote(frame: number): void {
    this.run[frame] = 0;
  }

  /** A frame is the filesystem's: whether that wasn't known. */
  own(frame: number): boolean {
    if (this.refs[frame] >= OWNED) return false;
    this.refs[frame] = OWNED;
    this.run[frame] = 0;
    return true;
  }
  /** It isn't used here any more. */
  disown(frame: number): void {
    this.refs[frame] = 0;
  }
}
