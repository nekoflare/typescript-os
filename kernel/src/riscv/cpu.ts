// A hart's state: registers and what the JIT's code needs, in a block of
// host memory laid out as below (byte offsets), so that TypeScript and
// generated code see the same thing. One per thread.
import type { HostMemory, Pool } from "./pool";
import { CHANGES } from "./space";
import type { AddressSpace } from "./space";

export const CTX_X = 0;
export const CTX_F = 0x100;
export const CTX_V = 0x200;
/** Where it is: the next instruction to run. */
export const CTX_PC = 0x400;
/** For generated code (jit.ts): the address it came back about, where it goes on, and what it may still do. */
export const CTX_ADDR = 0x410;
export const CTX_RESUME = 0x418;
export const CTX_FUEL = 0x420;
export const CTX_MXCSR = 0x424;
export const CTX_HOST_MXCSR = 0x428;
export const CTX_FRM = 0x42c;
export const CTX_FFLAGS = 0x430;
export const CTX_VTYPE = 0x434;
export const CTX_VL = 0x438;
export const CTX_VSTART = 0x43c;
export const CTX_VXRM = 0x440;
export const CTX_VXSAT = 0x444;
/** The reservation LR made: its address and whether there is one. */
export const CTX_RESERVED = 0x448;
export const CTX_RESERVED_VALID = 0x44c;
export const CTX_HOST_SP = 0x450;
/** Generated code's caches (jit.ts): entries of a tag and a value, 8 bytes each. */
export const CACHE_ENTRIES = 4096;
export const JUMP_ENTRIES = 4096;
export const CTX_TLB_READ = 0x800;
export const CTX_TLB_WRITE = CTX_TLB_READ + 16 * CACHE_ENTRIES;
export const CTX_JUMPS = CTX_TLB_WRITE + 16 * CACHE_ENTRIES;
export const CTX_BYTES = CTX_JUMPS + 16 * JUMP_ENTRIES;
/** Where the registers and what goes with them end. */
export const CTX_STATE_BYTES = CTX_TLB_READ;

/** Why a hart stopped. */
export const enum Exit {
  /** It ran as long as it was allowed to. */
  Fuel,
  /** At an ecall: pc is its address. */
  Ecall,
  Ebreak,
  /** An instruction there isn't. */
  Illegal,
  /** A memory access that can't be done (faultAddr, faultAccess, faultKind). */
  Fault,
  /** A misaligned atomic access. */
  Misaligned,
}

export const VLEN = 128;
export const VLENB = VLEN / 8;

/** VLMAX for a vtype; 0 if there's no such vtype (vill among them). */
export function vectorLength(vtype: number): number {
  const s = (vtype >> 3) & 7;
  const l = vtype & 7;
  if (vtype >>> 8 !== 0 || s > 3 || l === 4) return 0;
  const lmul8 = l < 4 ? 8 << l : 8 >> (8 - l);
  // Elements must fit: SEW <= LMUL * ELEN for fractional LMUL.
  if (lmul8 < 8 && (8 << s) * 8 > lmul8 * 64) return 0;
  return (16 * lmul8) / (8 << s);
}
/** vtype when it's none there is. */
export const VILL = 0x80000000 | 0;

/** Contexts, from blocks of host memory; given back to be used again. */
export class ContextArena {
  private readonly free: { memory: HostMemory; offset: number }[] = [];
  constructor(private readonly allocate: (bytes: number) => HostMemory) {}
  take(): { memory: HostMemory; offset: number } {
    if (this.free.length === 0) {
      const memory = this.allocate(16 * CTX_BYTES);
      for (let i = 0; i < 16; i++) this.free.push({ memory, offset: i * CTX_BYTES });
    }
    const c = this.free.pop()!;
    const b = c.memory.bytes;
    b.fill(0, c.offset, c.offset + CTX_BYTES);
    return c;
  }
  give(c: { memory: HostMemory; offset: number }): void {
    this.free.push(c);
  }
}

const TLB_SIZE = 256;

export class Cpu {
  /** The whole context, and the registers in it. */
  readonly ctx: Int32Array;
  readonly x: Int32Array;
  /** Float registers: their bits, and as singles (even elements) and doubles. */
  readonly f: Int32Array;
  readonly f32: Float32Array;
  readonly f64: Float64Array;
  readonly v8: Uint8Array;
  readonly context: { memory: HostMemory; offset: number };

  // The interpreter's TLBs: [page number, frame], by the page number's low bits.
  readonly tlbRead = new Int32Array(2 * TLB_SIZE);
  readonly tlbWrite = new Int32Array(2 * TLB_SIZE);
  /** The space's version the TLBs (and the JIT's) are right for, and its codeVersion the jump cache is. */
  version = 0;
  codeVersion = 0;
  /** The JIT's epoch the jump cache is right for (jit.ts). */
  epoch = 0;

  // The last fault.
  faultAddr = 0;
  /** Above the address space: the address's high half (faults are then always "unmapped"). */
  faultHigh = 0;
  faultAccess = 0;
  faultKind = 0;

  /** The two halves of what slowLoad read. */
  lo = 0;
  hi = 0;

  /** The instruction budget an interpreter run has left. */
  fuel = 0;

  constructor(
    readonly pool: Pool,
    public space: AddressSpace,
    private readonly arena: ContextArena,
  ) {
    const c = arena.take();
    this.context = c;
    const buffer = c.memory.bytes.buffer;
    const at = c.memory.bytes.byteOffset + c.offset;
    this.ctx = new Int32Array(buffer, at, CTX_BYTES >> 2);
    this.x = new Int32Array(buffer, at + CTX_X, 64);
    this.f = new Int32Array(buffer, at + CTX_F, 64);
    this.f32 = new Float32Array(buffer, at + CTX_F, 64);
    this.f64 = new Float64Array(buffer, at + CTX_F, 32);
    this.v8 = new Uint8Array(buffer, at + CTX_V, 512);
    this.ctx[CTX_VTYPE >> 2] = VILL;
  }

  release(): void {
    this.arena.give(this.context);
  }

  get pc(): number {
    return this.ctx[CTX_PC >> 2] >>> 0;
  }
  /** (Instructions begin at even addresses.) */
  set pc(v: number) {
    this.ctx[CTX_PC >> 2] = v & ~1;
    this.ctx[(CTX_PC >> 2) + 1] = 0;
  }

  /** Register `r` as an address: at most 2^53, whatever is above. */
  reg(r: number): number {
    return (this.x[2 * r] >>> 0) + (this.x[2 * r + 1] >>> 0) * 4294967296;
  }
  setReg(r: number, value: number): void {
    this.x[2 * r] = value % 4294967296;
    this.x[2 * r + 1] = Math.floor(value / 4294967296);
  }

  /** Makes the TLBs right for the space as it is now. */
  sync(): void {
    if (this.version !== this.space.version) this.forget();
    if (this.codeVersion !== this.space.codeVersion) {
      this.codeVersion = this.space.codeVersion;
      this.ctx.fill(-1, CTX_JUMPS >> 2, CTX_BYTES >> 2);
    }
  }

  /** Takes what changed in the space since the last time out of the TLBs. */
  private forget(): void {
    const space = this.space;
    const now = space.version;
    const changes = space.changes;
    let pages = 0;
    for (let v = this.version + 1; v <= now && pages <= 64; v++) pages += now - v >= CHANGES ? 100 : changes[((v & (CHANGES - 1)) << 1) + 1] - changes[(v & (CHANGES - 1)) << 1];
    if (this.version === 0 || pages > 64) {
      this.tlbRead.fill(-1);
      this.tlbWrite.fill(-1);
      this.ctx.fill(-1, CTX_TLB_READ >> 2, CTX_JUMPS >> 2);
    } else
      for (let v = this.version + 1; v <= now; v++) {
        const i = (v & (CHANGES - 1)) << 1;
        for (let vpn = changes[i]; vpn < changes[i + 1]; vpn++) {
          const t = (vpn & (TLB_SIZE - 1)) << 1;
          this.tlbRead[t] = this.tlbWrite[t] = -1;
          const j = (vpn & (CACHE_ENTRIES - 1)) << 2;
          this.ctx[(CTX_TLB_READ >> 2) + j] = this.ctx[(CTX_TLB_WRITE >> 2) + j] = -1;
        }
      }
    this.version = now;
  }

  /**
   * Puts back a vector state that came from the program. Only one the
   * instructions could have made: generated code counts on that.
   */
  restoreVector(vtype: number, vl: number, vstart: number): void {
    const c = this.ctx;
    const max = vectorLength(vtype);
    c[CTX_VTYPE >> 2] = max === 0 ? VILL : vtype;
    c[CTX_VL >> 2] = Math.min(Math.max(0, vl), max);
    c[CTX_VSTART >> 2] = max === 0 ? 0 : vstart & (VLEN - 1);
  }

  /** A copy of another hart's registers. */
  copyRegisters(from: Cpu): void {
    this.ctx.set(from.ctx.subarray(0, CTX_STATE_BYTES >> 2));
  }

  fail(addr: number, high: number, access: number, kind: number): void {
    this.faultAddr = addr;
    this.faultHigh = high;
    this.faultAccess = access;
    this.faultKind = kind;
  }
}

export { TLB_SIZE };
