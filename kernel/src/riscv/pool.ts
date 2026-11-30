// Guest memory's page frames: one block of the machine's memory, 4 KiB
// frames in it counted by reference. A frame is a number; frame 0 is none,
// frame 1 is all zeros and never written (what untouched anonymous memory
// reads as).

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

export class Pool {
  readonly u8: Uint8Array;
  readonly u16: Uint16Array;
  readonly i32: Int32Array;
  readonly u32: Uint32Array;
  readonly frames: number;
  /** References to each frame: page tables' entries and files' page caches. */
  readonly refs: Int32Array;
  /** How much lower than it could be what address spaces have is, in bytes: mappings, stacks; and how much higher programs. */
  readonly slide = { mappings: 0, stack: 0, program: 0 };
  /** Frames given back, and where those never given out begin. */
  private readonly free: number[] = [];
  private next = 2;
  /** Frames in use. */
  used = 2;
  /** Frames kept for root, and how many aren't there now (those, or 0: whoever runs is root). */
  readonly reserve: number;
  floor = 0;

  constructor(readonly memory: HostMemory) {
    const b = memory.bytes;
    this.u8 = b;
    this.u16 = new Uint16Array(b.buffer, b.byteOffset, b.length >> 1);
    this.i32 = new Int32Array(b.buffer, b.byteOffset, b.length >> 2);
    this.u32 = new Uint32Array(b.buffer, b.byteOffset, b.length >> 2);
    this.frames = Math.floor(b.length / PAGE);
    this.reserve = Math.min(8192, this.frames >> 4);
    this.refs = new Int32Array(this.frames);
    this.refs[0] = this.refs[ZERO_FRAME] = 1;
    this.clear(ZERO_FRAME);
  }

  get available(): number {
    return this.frames - this.used;
  }
  /** What there is for whoever runs. */
  get room(): number {
    return Math.max(0, this.available - this.floor);
  }

  private clear(frame: number): void {
    this.i32.fill(0, frame << 10, (frame + 1) << 10);
  }

  /** A frame with one reference, its contents whatever they were. */
  alloc(): number {
    if (this.frames - this.used <= this.floor) throw new OutOfMemory("out of guest memory");
    let f = this.free.pop();
    if (f === undefined) {
      if (this.next >= this.frames) throw new OutOfMemory("out of guest memory");
      f = this.next++;
    }
    this.refs[f] = 1;
    this.used++;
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
    if (--this.refs[frame] === 0) {
      this.free.push(frame);
      this.used--;
    }
  }
}
