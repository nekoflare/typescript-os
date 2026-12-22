// A thread's registers, in a block of memory laid out as platform/user.h has
// it, and running it. What an architecture calls them is here, and nowhere
// above: calls have arguments and a result, a program has a stack pointer.
import type { HostMemory } from "./pool";
import type { AddressSpace } from "./space";

/** Why a thread stopped running (platform/user.h's JSOS_USER_*). */
export const enum Exit {
  /** It ran for as long as it was allowed to, or somebody else wants to. */
  Interrupted,
  /** It's at a system call. */
  Call,
  /** It can't reach memory as it wants to. */
  Fault,
  /** An exception of the architecture's. */
  Exception,
}

const TP = 272;
const CODE = 284;
const ADDRESS = 288;
const ERROR = 296;
const QUICK = 304;
/** x86-64: FS's and GS's bases, the LDT, and the segment registers (CS, SS, DS, ES, FS, GS). */
const BASES = 312;
const LDT = 328;
const SEGMENTS = 340;
const FP = 512;
const CONTEXTS = 16;

// Registers, by their places: calls' numbers and arguments, what comes back of one.
const ARGUMENTS =
  __JSOS_USER_ARCH__ === "x86_64" ? [7, 6, 2, 1, 8, 9] : [0, 1, 2, 3, 4, 5];
const NUMBER = __JSOS_USER_ARCH__ === "x86_64" ? 0 : 8;
const ERRNO = __JSOS_USER_ARCH__ === "x86_64" ? 10 : 1;
const SP = __JSOS_USER_ARCH__ === "x86_64" ? 4 : 31;
const PC = __JSOS_USER_ARCH__ === "x86_64" ? 16 : 32;
const FLAGS = __JSOS_USER_ARCH__ === "x86_64" ? 17 : 33;
/** How many there are, the program counter and the flags included. */
export const REGISTERS = __JSOS_USER_ARCH__ === "x86_64" ? 18 : 34;
/** Bytes of the instruction that makes a call. */
const CALL_BYTES = __JSOS_USER_ARCH__ === "x86_64" ? 2 : 4;
/** What a program's flags may be, and always are. */
const FLAGS_MASK = __JSOS_USER_ARCH__ === "x86_64" ? 0x40dd5 : 0xf0000000 | 0;
const FLAGS_SET = __JSOS_USER_ARCH__ === "x86_64" ? 0x202 : 0;

/** Space below the stack pointer that's the program's all the same. */
export const RED_ZONE = __JSOS_USER_ARCH__ === "x86_64" ? 128 : 0;

/** Contexts, from blocks of memory; given back to be used again. */
export class ContextArena {
  private readonly free: { memory: HostMemory; offset: number }[] = [];
  constructor(
    private readonly allocate: (bytes: number) => HostMemory,
    /** What one takes: the machine's (a multiple of 64: x86-64's XSAVE area is aligned so). */
    readonly bytes: number,
  ) {
    if (bytes <= FP || bytes % 64 !== 0)
      throw new Error(`a context of ${bytes} bytes`);
  }
  take(): { memory: HostMemory; offset: number } {
    if (this.free.length === 0) {
      const memory = this.allocate(CONTEXTS * this.bytes);
      for (let i = 0; i < CONTEXTS; i++)
        this.free.push({ memory, offset: i * this.bytes });
    }
    const c = this.free.pop()!;
    c.memory.bytes.fill(0, c.offset, c.offset + this.bytes);
    return c;
  }
  give(c: { memory: HostMemory; offset: number }): void {
    this.free.push(c);
  }
}

export class Cpu {
  /**
   * The whole context; its registers, two words each; those of the FPU and
   * the vectors (x86-64: an XSAVE area as big as the CPU's state takes,
   * aarch64: q0-q31, FPCR and FPSR).
   */
  private readonly ctx: Int32Array;
  readonly x: Int32Array;
  readonly fp: Uint8Array;
  /**
   * x86-64: FS's and GS's bases as they are, 8 bytes each (FS's is the
   * thread pointer while FS is null); the segment registers, CS, SS, DS, ES,
   * FS and GS (CS and SS 0: its 64-bit code and its stack), which the
   * machine checks before they're loaded.
   */
  readonly bases: Uint8Array;
  readonly segments: Uint16Array;
  /** Where the context is. */
  readonly lo: number;
  readonly hi: number;
  private readonly context: { memory: HostMemory; offset: number };

  constructor(
    public space: AddressSpace,
    private readonly arena: ContextArena,
  ) {
    const c = arena.take();
    this.context = c;
    const { bytes, lo, hi } = c.memory;
    const at = bytes.byteOffset + c.offset;
    this.ctx = new Int32Array(bytes.buffer, at, arena.bytes >> 2);
    this.x = new Int32Array(bytes.buffer, at, 2 * REGISTERS);
    this.bases = new Uint8Array(bytes.buffer, at + BASES, 16);
    this.segments = new Uint16Array(bytes.buffer, at + SEGMENTS, 6);
    this.fp = new Uint8Array(
      bytes.buffer,
      at + FP,
      __JSOS_USER_ARCH__ === "x86_64" ? arena.bytes - FP : 528,
    );
    this.lo = (lo + c.offset) >>> 0;
    this.hi = hi + (lo + c.offset > 0xffffffff ? 1 : 0);
    this.reset();
  }
  release(): void {
    this.arena.give(this.context);
  }
  /** As a program starts. */
  reset(): void {
    this.ctx.fill(0);
    this.flags = 0;
    this.resetFp();
  }
  /** Its FPU's and vectors' registers as a program starts. */
  resetFp(): void {
    this.fp.fill(0);
    // (MXCSR: no exceptions. XSAVE's header says every other state is as it starts.)
    if (__JSOS_USER_ARCH__ === "x86_64")
      ((this.fp[24] = 0x80), (this.fp[25] = 0x1f));
  }

  /** Register `r`: at most 2^53, whatever is above. */
  reg(r: number): number {
    return (this.x[2 * r] >>> 0) + (this.x[2 * r + 1] >>> 0) * 4294967296;
  }
  private setReg(r: number, value: number): void {
    this.x[2 * r] = value % 4294967296;
    this.x[2 * r + 1] = Math.floor(value / 4294967296);
    this.ctx[QUICK >> 2] = 0;
  }
  get pc(): number {
    return this.reg(PC);
  }
  set pc(v: number) {
    this.setReg(PC, v);
  }
  get sp(): number {
    return this.reg(SP);
  }
  set sp(v: number) {
    this.setReg(SP, v);
  }
  /** The thread pointer (x86-64: FS's base, FS null). */
  set tp(v: number) {
    const lo = v % 4294967296;
    const hi = Math.floor(v / 4294967296);
    this.ctx[TP >> 2] = lo;
    this.ctx[(TP >> 2) + 1] = hi;
    if (__JSOS_USER_ARCH__ === "x86_64") {
      this.ctx[BASES >> 2] = lo;
      this.ctx[(BASES >> 2) + 1] = hi;
      this.segments[4] = 0;
    }
  }
  get tp(): number {
    return (
      (this.ctx[TP >> 2] >>> 0) + (this.ctx[(TP >> 2) + 1] >>> 0) * 4294967296
    );
  }
  /** x86-64: GS's base, GS null. */
  set gsBase(v: number) {
    this.ctx[(BASES >> 2) + 2] = v % 4294967296;
    this.ctx[(BASES >> 2) + 3] = Math.floor(v / 4294967296);
    this.segments[5] = 0;
  }
  /** x86-64: as a signal's handler starts: its 64-bit code and stack, DS and ES null, FS's base the thread pointer. */
  enterHandler(): void {
    this.segments.fill(0, 0, 4);
    this.tp = this.tp;
  }
  /**
   * x86-64: the segments a signal's frame says, CS, SS, DS, ES, FS and GS,
   * and FS's and GS's bases (16 bytes), as the machine checks them when
   * they're loaded. FS's base is the thread pointer if FS is null.
   */
  restoreSegments(selectors: number[], bases: Uint8Array): void {
    this.segments.set(selectors);
    this.bases.set(bases);
    if (!(selectors[4] & ~3)) {
      this.ctx[TP >> 2] = this.ctx[BASES >> 2];
      this.ctx[(TP >> 2) + 1] = this.ctx[(BASES >> 2) + 1];
    }
    this.ctx[QUICK >> 2] = 0;
  }
  /** x86-64: the LDT it uses, where this kernel has it (0: none). */
  setLdt(lo: number, hi: number): void {
    this.ctx[LDT >> 2] = lo;
    this.ctx[(LDT >> 2) + 1] = hi;
  }
  /** The flags it may have. */
  set flags(v: number) {
    this.x[2 * FLAGS] = (v & FLAGS_MASK) | FLAGS_SET;
    this.x[2 * FLAGS + 1] = 0;
    this.ctx[QUICK >> 2] = 0;
  }
  get flags(): number {
    return this.x[2 * FLAGS];
  }

  // ------------------------------------------------------------ calls

  /** The number of the call it's at. */
  get number(): number {
    return this.reg(NUMBER);
  }
  /** Where argument i of a call is, in x. */
  argument(i: number): number {
    return 2 * ARGUMENTS[i];
  }
  /** The argument of a function that's entered next. */
  setArgument(i: number, value: number): void {
    this.setReg(ARGUMENTS[i], value);
  }
  /** A call's result, and the number of its error, or 0: it goes on after it. */
  setResult(value: number | bigint, errno: number): void {
    const { x } = this;
    if (typeof value === "bigint") {
      x[0] = Number(value & 0xffffffffn) | 0;
      x[1] = Number((value >> 32n) & 0xffffffffn) | 0;
    } else {
      const hi = Math.floor(value / 4294967296);
      x[0] = value - hi * 4294967296;
      x[1] = hi;
    }
    x[2 * ERRNO] = errno;
    x[2 * ERRNO + 1] = 0;
    this.pc += CALL_BYTES;
    if (__JSOS_USER_ARCH__ === "x86_64") {
      // (sysexit takes these two for where it goes: they're that on any other way out, too.)
      x[2] = x[8];
      x[3] = x[9];
      x[4] = x[32];
      x[5] = x[33];
      this.ctx[QUICK >> 2] = 1;
    }
  }

  // ------------------------------------------------------------ running

  /** What an access that failed was for (Access), or an exception's number. */
  get code(): number {
    return this.ctx[CODE >> 2];
  }
  /** An exception's error code (x86-64's; aarch64's syndrome). */
  get error(): number {
    return this.ctx[ERROR >> 2] >>> 0;
  }
  /** Where: at most 2^53, whatever is above. */
  get address(): number {
    return (
      (this.ctx[ADDRESS >> 2] >>> 0) +
      (this.ctx[(ADDRESS >> 2) + 1] >>> 0) * 4294967296
    );
  }

  /** A copy of another's registers. */
  copyRegisters(from: Cpu): void {
    this.ctx.set(from.ctx);
    this.ctx[QUICK >> 2] = 0;
  }
  /** Its general registers, the program counter and the flags, as they are. */
  registers(): Uint8Array {
    return new Uint8Array(
      this.x.buffer,
      this.x.byteOffset,
      8 * REGISTERS,
    ).slice();
  }
  /**
   * Puts back registers that came from the program: only what they may be.
   * (What of the FPU's the CPU can't load is made right as it's run,
   * platform/x86_64/fpu.c, or the program hears of it.) No `fp`: as it starts.
   */
  restore(registers: Uint8Array, fp: Uint8Array | null): void {
    new Uint8Array(this.x.buffer, this.x.byteOffset, 8 * REGISTERS).set(
      registers,
    );
    this.flags = this.flags;
    if (fp === null) this.resetFp();
    else this.fp.set(fp);
  }
}
