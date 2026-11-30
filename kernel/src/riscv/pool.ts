// Guest memory's page frames: 4 KiB frames, counted by reference, of the block of memory
// the filesystem keeps files in, which lends them. A frame is a number; frame 0 is none,
// frame 1 is all zeros and never written (what untouched anonymous memory reads as).
// Files' own frames are mapped too: those are the filesystem's, whatever refers to them.

export const PAGE = 4096;
export const ZERO_FRAME = 1;

/** Memory the emulator's code may reach by its address: the frames, the threads' contexts and the JIT's code. */
export type HostMemory = {
  bytes: Uint8Array;
  /** The address of the first byte, in two unsigned halves. */
  lo: number;
  hi: number;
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
  readonly u16: Uint16Array;
  readonly i32: Int32Array;
  readonly u32: Uint32Array;
  readonly frames: number;
  /** References to each frame: page tables' entries, and what shared memory is made of. */
  readonly refs: Int32Array;
  /** How much lower than it could be what address spaces have is, in bytes: mappings, stacks; and how much higher programs. */
  readonly slide = { mappings: 0, stack: 0, program: 0 };
  /** Frames it has that aren't in use. */
  private readonly free: number[] = [];
  /** Frames kept for root, and how many aren't there now (those, or 0: whoever runs is root). */
  readonly reserve: number;
  floor = 0;

  constructor(private readonly source: FrameSource) {
    this.memory = source.memory;
    const b = this.memory.bytes;
    this.u8 = b;
    this.u16 = new Uint16Array(b.buffer, b.byteOffset, b.length >> 1);
    this.i32 = new Int32Array(b.buffer, b.byteOffset, b.length >> 2);
    this.u32 = new Uint32Array(b.buffer, b.byteOffset, b.length >> 2);
    this.frames = Math.floor(b.length / PAGE);
    this.reserve = Math.min(8192, this.frames >> 4);
    this.refs = new Int32Array(this.frames);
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
    do for (const f of this.source.lend(LEND, this.floor === 0)) this.free.push(f);
    while (this.free.length === 0 && this.source.short?.());
    return this.free.length > 0;
  }

  private clear(frame: number): void {
    this.i32.fill(0, frame << 10, (frame + 1) << 10);
  }

  /** A frame with one reference, its contents whatever they were. */
  alloc(): number {
    if (this.room === 0) throw new OutOfMemory("out of guest memory");
    const f = this.free.pop()!;
    this.refs[f] = 1;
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
    this.i32.copyWithin(f << 10, frame << 10, (frame + 1) << 10);
    return f;
  }
  ref(frame: number): void {
    this.refs[frame]++;
  }
  unref(frame: number): void {
    if (frame === ZERO_FRAME) return;
    if (--this.refs[frame] !== 0) return;
    this.free.push(frame);
    if (this.free.length > KEEP) this.source.give(Int32Array.from(this.free.splice(KEEP / 2)));
  }

  /** A frame is the filesystem's: whether that wasn't known. */
  own(frame: number): boolean {
    if (this.refs[frame] >= OWNED) return false;
    this.refs[frame] = OWNED;
    return true;
  }
  /** It isn't used here any more. */
  disown(frame: number): void {
    this.refs[frame] = 0;
  }
}
