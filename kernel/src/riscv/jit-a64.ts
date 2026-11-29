// The JIT's code generator for AArch64 hosts (ARMv8.0).
//
// Guest registers in host registers: PINNED. x28 is the context, x26 and x27
// its TLBs, w25 the fuel; x0 to x3, x16 and x17 are scratch, and x30, where
// calls leave the address of the words after them. x18 and x29 are left
// alone. FPCR has the default NaN, which is RISC-V's, so nothing has to be
// done about NaNs; FPSR collects the exceptions (and, as QC, saturation).
// One thing differs from RISC-V: ARM finds out whether a result is tiny
// before rounding it, so one rounded up to the least normal number
// underflows.
import { CACHE_ENTRIES, CTX_ADDR, CTX_F, CTX_FFLAGS, CTX_FRM, CTX_FUEL, CTX_HOST_MXCSR, CTX_JUMPS, CTX_MXCSR, CTX_RESERVED, CTX_RESERVED_VALID, CTX_RESUME, CTX_TLB_READ, CTX_TLB_WRITE, CTX_V, CTX_VL, CTX_VSTART, CTX_VTYPE, CTX_VXSAT, CTX_X, JUMP_ENTRIES, VLENB } from "./cpu";
import * as a from "./a64";
import { Cc, ZR } from "./a64";
import { immB, immI, immJ, immS } from "./decode";
import { Host, INTERPRET_LOOKUP, MAX_GUARDS, MISS_ATOMIC, MISS_FIRST, MISS_WRITE, Tail, What, tail } from "./jit";
import type { HostMemory } from "./pool";

const FUEL = 25;
const TLB_READ = 26;
const TLB_WRITE = 27;
const CTX = 28;
const LR = 30;

/** Here generated code leaves FPSR. */
const CTX_FPSR = 0x458;
/** Constants of 16 bytes: for each SEW, the bit of a mask each element is about; which byte of a mask each byte is about. */
const CTX_WEIGHTS = 0x480;
const CTX_SPREAD = 0x4c0;

/** The host register a guest register is in, or -1. */
const PINNED = new Int32Array(32).fill(-1);
PINNED[1] = 4; // ra
PINNED[2] = 5; // sp
PINNED[8] = 6; // s0
PINNED[9] = 7; // s1
for (let i = 0; i < 8; i++) PINNED[10 + i] = 8 + i; // a0 to a7
PINNED[5] = 19; // t0
PINNED[6] = 20; // t1
PINNED[18] = 21; // s2
PINNED[19] = 22; // s3
PINNED[20] = 23; // s4
PINNED[28] = 24; // t3

const xat = (r: number): number => CTX_X + 8 * r;
const fat = (r: number): number => CTX_F + 8 * r;
const vat = (r: number): number => CTX_V + 16 * r;

// Loads by funct3, and stores by size, with a register offset.
const LOADS = [0x38a06800, 0x78a06800, 0xb8a06800, 0xf8606800, 0x38606800, 0x78606800, 0xb8606800];
const STORES = [0x38206800, 0x78206800, 0xb8206800, 0xf8206800];
const LDR_Q_INDEXED = 0x3ce06800;
const STR_Q_INDEXED = 0x3ca06800;

const FPCR = 0x4400;
const FPSR = 0x4420;
/** FPCR: the default NaN, rounding to nearest. */
const FPCR_GUEST = 1 << 25;

export class A64 extends Host {
  readonly missAfter = 12;
  // Offsets of the code every block uses.
  private exit = 0;
  private readonly stubs: number[] = [];

  initialize(c: Int32Array): void {
    c[CTX_MXCSR >> 2] = FPCR_GUEST;
    c[CTX_FPSR >> 2] = 0;
    for (let size = 0; size < 4; size++)
      for (let i = 0; i < 16; i += 4) {
        let w = 0;
        for (let k = 0; k < 4; k++) if ((i + k) % (1 << size) === 0) w |= (1 << (((i + k) >> size) & 7)) << (8 * k);
        c[(CTX_WEIGHTS + 16 * size + i) >> 2] = w;
      }
    for (let i = 0; i < 4; i++) c[(CTX_SPREAD >> 2) + i] = i < 2 ? 0 : 0x01010101;
  }
  takeFlags(c: Int32Array): void {
    const f = c[CTX_FPSR >> 2];
    if (f === 0) return;
    c[CTX_FFLAGS >> 2] |= (f & 1 ? 16 : 0) | (f & 2 ? 8 : 0) | (f & 4 ? 4 : 0) | (f & 8 ? 2 : 0) | (f & 16 ? 1 : 0);
    if (f & (1 << 27)) c[CTX_VXSAT >> 2] = 1;
  }
  position(): number {
    return a.pos;
  }
  seek(to: number): void {
    a.seek(to);
  }
  room(): number {
    return a.room();
  }
  patch(site: number, to: number): void {
    a.redirect(site, to);
  }
  interpretCall(pc: number, info: number): number {
    a.bl(this.stubs[What.Interpret]);
    const at = a.pos;
    a.word(pc);
    a.word(info);
    return at;
  }

  // ------------------------------------------------------------ common code

  begin(memory: HostMemory): void {
    a.begin(memory);
    // int32_t entry(context): goes to CTX_RESUME.
    a.push(29, 30);
    a.word(0x910003fd); // mov x29, sp
    for (let r = 19; r < 29; r += 2) a.push(r, r + 1);
    a.mov(CTX, 0);
    a.mrs(1, FPCR);
    a.at(a.STR32, 1, CTX, CTX_HOST_MXCSR, 4);
    a.at(a.LDR32, 1, CTX, CTX_MXCSR, 4);
    a.msr(FPCR, 1);
    a.msr(FPSR, ZR);
    a.addImm(TLB_READ, CTX, CTX_TLB_READ);
    a.addImm(TLB_WRITE, CTX, CTX_TLB_WRITE);
    a.at(a.LDR32, FUEL, CTX, CTX_FUEL, 4);
    a.adr(1, 0);
    a.at(a.LDR32, 0, CTX, CTX_RESUME, 4);
    a.rrr(a.ADD, 0, 0, 1);
    for (let r = 1; r < 32; r++) if (PINNED[r] >= 0) a.at(a.LDR, PINNED[r], CTX, xat(r), 8);
    a.br(0);
    // With What in x0.
    this.exit = a.pos;
    for (let r = 1; r < 32; r++) if (PINNED[r] >= 0) a.at(a.STR, PINNED[r], CTX, xat(r), 8);
    a.at(a.STR32, FUEL, CTX, CTX_FUEL, 4);
    a.mrs(1, FPSR);
    a.at(a.STR32, 1, CTX, CTX_FPSR, 4);
    a.at(a.LDR32, 1, CTX, CTX_HOST_MXCSR, 4);
    a.msr(FPCR, 1);
    for (let r = 27; r >= 19; r -= 2) a.pop(r, r + 1);
    a.pop(29, 30);
    a.ret();
    // Called: CTX_RESUME is the offset of what follows the call, CTX_ADDR x0.
    for (const what of [What.Miss, What.Interpret, What.Chain, What.Guard, What.Fuel, What.Ecall]) {
      this.stubs[what] = a.pos;
      a.at(a.STR, 0, CTX, CTX_ADDR, 8);
      a.adr(1, 0);
      a.rrr(a.SUB, 1, LR, 1);
      a.at(a.STR32, 1, CTX, CTX_RESUME, 4);
      a.movImm(0, what, 0);
      a.b(this.exit);
    }
    // Jumped to. What isn't in its place in the jump cache may be in its other one.
    for (const what of [What.Lookup, What.FuelAt]) {
      this.stubs[what] = a.pos;
      if (what === What.Lookup) {
        a.eorRight(1, 0, 0, 12);
        a.bitfield(false, 1, 1, 1, 12);
        a.logical(a.EORI, 1, 1, a.bitmask(1, 0));
        this.jumpEntry();
        const not = this.ifJumpEntry();
        a.land(not);
      }
      a.at(a.STR, 0, CTX, CTX_ADDR, 8);
      a.movImm(0, what, 0);
      a.b(this.exit);
    }
  }

  /** x1 = the jump cache's entry number x1. */
  private jumpEntry(): void {
    a.shifted(a.ADD, 1, CTX, 1, 4);
    a.addImm(1, 1, CTX_JUMPS & ~4095);
  }
  /** Jumps by the jump cache's entry at x1 if it's of x0: else to what's returned. */
  private ifJumpEntry(): number {
    a.at(a.LDR, 2, 1, CTX_JUMPS & 4095, 8);
    a.cmp(2, 0);
    const not = a.bccLater(Cc.Ne);
    a.at(a.LDR, 2, 1, (CTX_JUMPS & 4095) + 8, 8);
    a.br(2);
    return not;
  }

  // ------------------------------------------------------------ jumps

  jump(ins: number): void {
    const rd = (ins >>> 7) & 31;
    if (ins === 0x73) {
      a.bl(this.stubs[What.Ecall]);
      a.word(this.pc);
      return;
    }
    if (((ins >>> 2) & 31) === 27) {
      if (rd !== 0) this.constant(rd, this.next | 0, 0);
      this.jumpTo((this.pc + immJ(ins)) >>> 0);
      return;
    }
    this.address((ins >>> 15) & 31, immI(ins));
    a.logical(a.ANDI, 0, 0, a.bitmask(-2, -1));
    if (rd !== 0) this.constant(rd, this.next | 0, 0);
    this.computed();
  }

  /** Jumps to the address in x0. */
  private computed(): void {
    a.subsImm32(FUEL, FUEL, this.length);
    const fuel = a.bccLater(Cc.Pl);
    a.b(this.stubs[What.FuelAt]);
    a.land(fuel);
    a.bitfield(false, 1, 0, 1, 12);
    this.jumpEntry();
    const not = this.ifJumpEntry();
    a.land(not);
    a.b(this.stubs[What.Lookup]);
  }

  /** Jumps to a known address. */
  jumpTo(target: number): void {
    if (target < this.code.start || target >= this.code.end) {
      a.movImm(0, target | 0, 0);
      this.computed();
      return;
    }
    if (target <= this.pc) {
      // Back: the block's instructions are counted.
      a.subsImm32(FUEL, FUEL, this.length);
      tail(this, Tail.Fuel, a.bccLater(Cc.Mi), target, 0);
    }
    const to = this.code.get(target);
    if (to !== 0) a.b(to);
    else tail(this, Tail.Chain, a.bLater(), target, 0);
  }

  /** Leaves the instruction to the interpreter if `cc`. */
  private interpretIf(cc: Cc): void {
    tail(this, Tail.Interpret, a.bccLater(cc), 0, 0);
  }

  tails(): void {
    for (let i = 0; i < this.tailCount; i++) {
      const at = this.tailAt[i];
      a.land(at);
      switch (this.tailKind[i]) {
        case Tail.Miss:
          a.bl(this.stubs[What.Miss]);
          a.word(this.tailPc[i]);
          a.word(this.tailArg[i]);
          a.b(this.tailBack[i]);
          a.b(this.tailAfter[i]);
          break;
        case Tail.Interpret:
          a.bl(this.stubs[What.Interpret]);
          a.word(this.tailPc[i]);
          a.word(1);
          a.b(this.tailAfter[i]);
          break;
        case Tail.InterpretLookup:
          a.bl(this.stubs[What.Interpret]);
          a.word(this.tailPc[i]);
          a.word(1 | INTERPRET_LOOKUP);
          break;
        case Tail.Chain:
          a.bl(this.stubs[What.Chain]);
          a.word(this.tailArg[i]);
          a.word(at);
          a.word(this.code.number);
          break;
        case Tail.Guard:
          a.bl(this.stubs[What.Guard]);
          a.word(this.tailPc[i]);
          a.word(at);
          a.word(this.code.number);
          a.word(this.tailArg[i]);
          break;
        case Tail.Fuel:
          a.bl(this.stubs[What.Fuel]);
          a.word(this.tailArg[i]);
          break;
      }
    }
  }

  // ------------------------------------------------------------ registers

  /** A host register that has register `r`: its own, the zero register, or `scratch`. */
  private src(r: number, scratch: number): number {
    if (r === 0) return ZR;
    const h = PINNED[r];
    if (h >= 0) return h;
    a.at(a.LDR, scratch, CTX, xat(r), 8);
    return scratch;
  }
  /** Where to compute register `rd`: its host register or x0. Then done(). */
  private dest(rd: number): number {
    const h = PINNED[rd];
    return h >= 0 ? h : 0;
  }
  /** Register `rd` is what's in `host`. */
  private done(rd: number, host: number): void {
    if (rd === 0) return;
    const h = PINNED[rd];
    if (h >= 0) a.mov(h, host);
    else a.at(a.STR, host, CTX, xat(rd), 8);
  }
  private constant(rd: number, lo: number, hi: number): void {
    const h = PINNED[rd];
    if (h >= 0) a.movImm(h, lo, hi);
    else if ((lo | hi) === 0) a.at(a.STR, ZR, CTX, xat(rd), 8);
    else {
      // (Not x0, where a jump's target may be.)
      a.movImm(16, lo, hi);
      a.at(a.STR, 16, CTX, xat(rd), 8);
    }
  }
  private move(rd: number, rs: number): void {
    if (rd !== rs) this.done(rd, this.src(rs, 0));
  }
  /** d = register rs1 + imm (rs1 isn't x0, or d isn't needed to be a sum). */
  private sum(d: number, rs1: number, imm: number): void {
    if (rs1 === 0) a.movImm(d, imm, imm >> 31);
    else a.addImm(d, this.src(rs1, d), imm);
  }
  /** x0 = register rs1 + imm. */
  private address(rs1: number, imm: number): void {
    this.sum(0, rs1, imm);
  }
  /** Moves rd's low 32 bits, sign-extended, from w0. */
  private word(rd: number, from: number): void {
    const d = this.dest(rd);
    a.sxtw(d, from);
    this.done(rd, d);
  }

  // ------------------------------------------------------------ memory

  /**
   * Makes x0 the guest's address of the `size` bytes at register rs1 + imm
   * and x3 what to add to it for the host's (x1, x2 and x17 change too), or
   * misses.
   */
  private access(rs1: number, imm: number, size: number, flags: number): void {
    const again = a.pos;
    this.address(rs1, imm);
    a.bitfield(false, 1, 0, 12, 23);
    a.shifted(a.ADD, 1, flags & MISS_WRITE ? TLB_WRITE : TLB_READ, 1, 4);
    a.ldp(2, 3, 1, 0);
    // All of it in the page, or no match; aligned as well, if atomic.
    let from = 0;
    if (size !== 1 && !(flags & MISS_ATOMIC)) {
      a.addImm(17, 0, size - 1);
      from = 17;
    }
    a.logical(a.ANDI, 17, from, a.bitmask(flags & MISS_ATOMIC ? -4096 | (size - 1) : -4096, -1));
    a.cmp(2, 17);
    tail(this, Tail.Miss, a.bccLater(Cc.Ne), size | flags, again);
  }

  private load(ins: number): boolean {
    const f3 = (ins >>> 12) & 7;
    const rd = (ins >>> 7) & 31;
    if (f3 === 7) return false;
    this.access((ins >>> 15) & 31, immI(ins), 1 << (f3 & 3), 0);
    const d = this.dest(rd);
    a.indexed(LOADS[f3], d, 0, 3);
    this.done(rd, d);
    return true;
  }
  private save(ins: number): boolean {
    const f3 = (ins >>> 12) & 7;
    if (f3 > 3) return false;
    this.access((ins >>> 15) & 31, immS(ins), 1 << f3, MISS_WRITE);
    a.indexed(STORES[f3], this.src((ins >>> 20) & 31, 1), 0, 3);
    return true;
  }

  private atomic(ins: number): boolean {
    const f3 = (ins >>> 12) & 7;
    const f5 = ins >>> 27;
    const rd = (ins >>> 7) & 31;
    const rs1 = (ins >>> 15) & 31;
    const rs2 = (ins >>> 20) & 31;
    if (f3 !== 2 && f3 !== 3) return false;
    const size = 1 << f3;
    const wide = f3 === 3;
    if (f5 === 2) {
      if (rs2 !== 0) return false;
      this.access(rs1, 0, size, MISS_ATOMIC);
      a.indexed(LOADS[f3], 2, 0, 3);
      a.at(a.STR32, 0, CTX, CTX_RESERVED, 4);
      a.movImm(1, 1, 0);
      a.at(a.STR32, 1, CTX, CTX_RESERVED_VALID, 4);
      this.done(rd, 2);
      return true;
    }
    if (f5 === 3) {
      a.at(a.LDR32, 1, CTX, CTX_RESERVED_VALID, 4);
      const no = a.cbLater(false, 1, false);
      a.at(a.LDR32, 1, CTX, CTX_RESERVED, 4);
      a.cmp(this.src(rs1, 0), 1, false);
      const no2 = a.bccLater(Cc.Ne);
      this.access(rs1, 0, size, MISS_WRITE | MISS_ATOMIC);
      a.indexed(STORES[f3], this.src(rs2, 1), 0, 3);
      a.at(a.STR32, ZR, CTX, CTX_RESERVED_VALID, 4);
      if (rd !== 0) this.constant(rd, 0, 0);
      const end = a.bLater();
      a.land(no);
      a.land(no2);
      a.at(a.STR32, ZR, CTX, CTX_RESERVED_VALID, 4);
      if (rd !== 0) this.constant(rd, 1, 0);
      a.land(end);
      return true;
    }
    if (f5 !== 1 && (f5 & 3) !== 0) return false;
    this.access(rs1, 0, size, MISS_WRITE | MISS_ATOMIC);
    // x2: what's there; x1: the operand, then the result.
    a.indexed(LOADS[f3], 2, 0, 3);
    let o = this.src(rs2, 1);
    if (!wide && o !== ZR) {
      a.sxtw(1, o);
      o = 1;
    }
    switch (f5) {
      case 0x01:
        a.mov(1, o);
        break;
      case 0x00:
        a.rrr(a.ADD, 1, o, 2);
        break;
      case 0x04:
        a.rrr(a.EOR, 1, o, 2);
        break;
      case 0x0c:
        a.rrr(a.AND, 1, o, 2);
        break;
      case 0x08:
        a.rrr(a.ORR, 1, o, 2);
        break;
      default:
        a.cmp(2, o);
        a.csel(1, 2, o, f5 === 0x10 ? Cc.Lt : f5 === 0x14 ? Cc.Gt : f5 === 0x18 ? Cc.Lo : Cc.Hi);
    }
    a.indexed(STORES[f3], 1, 0, 3);
    this.done(rd, 2);
    return true;
  }

  // ------------------------------------------------------------ instructions

  instruction(ins: number): boolean {
    const rd = (ins >>> 7) & 31;
    const rs1 = (ins >>> 15) & 31;
    switch ((ins >>> 2) & 31) {
      case 0:
        return this.load(ins);
      case 8:
        return this.save(ins);
      case 4:
        return this.opImm(ins, rd, rs1, (ins >>> 12) & 7, immI(ins));
      case 12:
        return this.op(rd, rs1, (ins >>> 20) & 31, (ins >>> 12) & 7, ins >>> 25);
      case 6:
        return this.opImm32(ins, rd, rs1, (ins >>> 12) & 7, immI(ins));
      case 14:
        return this.op32(rd, rs1, (ins >>> 20) & 31, (ins >>> 12) & 7, ins >>> 25);
      case 24:
        return this.branch(ins);
      case 13:
        if (rd !== 0) this.constant(rd, ins & -4096, ins >> 31);
        return true;
      case 5: {
        const imm = ins & -4096;
        const lo = (this.pc + imm) | 0;
        if (rd !== 0) this.constant(rd, lo, (imm >> 31) + (lo >>> 0 < imm >>> 0 ? 1 : 0));
        return true;
      }
      case 11:
        return this.atomic(ins);
      case 3:
        // Fences: there's one thread of execution.
        return ((ins >>> 12) & 7) === 0;
      case 1: {
        // flw, fld
        const f3 = (ins >>> 12) & 7;
        if (f3 === 0 || f3 > 4) return this.vector(ins);
        if (f3 !== 2 && f3 !== 3) return false;
        this.access(rs1, immI(ins), 1 << f3, 0);
        a.indexed(LOADS[f3 === 3 ? 3 : 6], 1, 0, 3);
        if (f3 === 3) {
          a.at(a.STR, 1, CTX, fat(rd), 8);
          this.boxed &= ~(1 << rd);
        } else this.single(rd, 1);
        return true;
      }
      case 9: {
        // fsw, fsd
        const f3 = (ins >>> 12) & 7;
        if (f3 === 0 || f3 > 4) return this.vector(ins);
        if (f3 !== 2 && f3 !== 3) return false;
        this.access(rs1, immS(ins), 1 << f3, MISS_WRITE);
        a.at(a.LDR, 1, CTX, fat((ins >>> 20) & 31), 8);
        a.indexed(STORES[f3], 1, 0, 3);
        return true;
      }
      case 16:
      case 17:
      case 18:
      case 19:
        return this.fused(ins);
      case 20:
        return this.float(ins);
      case 21:
        return this.vector(ins);
      case 28: {
        // csrr of vl and vlenb
        const csr = ins >>> 20;
        if (((ins >>> 12) & 7) !== 2 || rs1 !== 0 || (csr !== 0xc20 && csr !== 0xc22)) return false;
        if (rd === 0) return true;
        if (csr === 0xc22) this.constant(rd, VLENB, 0);
        else {
          const d = this.dest(rd);
          a.at(a.LDR32, d, CTX, CTX_VL, 4);
          this.done(rd, d);
        }
        return true;
      }
    }
    return false;
  }

  private branch(ins: number): boolean {
    const f3 = (ins >>> 12) & 7;
    const rs1 = (ins >>> 15) & 31;
    const rs2 = (ins >>> 20) & 31;
    if (f3 === 2 || f3 === 3) return false;
    const target = (this.pc + immB(ins)) >>> 0;
    // Jumps over the jump if it isn't taken (its range is the greater one).
    let over: number;
    if (rs2 === 0 && rs1 !== 0 && f3 < 2) over = a.cbLater(f3 === 0, this.src(rs1, 0));
    else if (rs2 === 0 && rs1 !== 0 && f3 < 6) over = a.tbSignLater(f3 === 5, this.src(rs1, 0));
    else {
      const l = this.src(rs1, 0);
      a.cmp(l, this.src(rs2, 1));
      over = a.bccLater((f3 === 0 ? Cc.Eq : f3 === 1 ? Cc.Ne : f3 === 4 ? Cc.Lt : f3 === 5 ? Cc.Ge : f3 === 6 ? Cc.Lo : Cc.Hs) ^ 1);
    }
    this.jumpTo(target);
    a.land(over);
    return true;
  }

  /** rd = whether the condition holds. */
  private flag(rd: number, cc: Cc): void {
    const d = this.dest(rd);
    a.cset(d, cc);
    this.done(rd, d);
  }

  private opImm(ins: number, rd: number, rs1: number, f3: number, imm: number): boolean {
    const k = imm & 63;
    const top = ins >>> 26;
    // (Which there are, before anything else.)
    if (f3 === 1 && top !== 0 && top !== 0x0a && top !== 0x12 && top !== 0x1a && !(top === 0x18 && (k < 3 || k === 4 || k === 5))) return false;
    if (f3 === 5 && top !== 0 && top !== 0x10 && top !== 0x18 && top !== 0x12 && !(top === 0x0a && k === 7) && !(top === 0x1a && k === 0x38)) return false;
    if (rd === 0) return true;
    const d = this.dest(rd);
    switch (f3) {
      case 0:
        if (rs1 === 0) this.constant(rd, imm, imm >> 31);
        else if (imm === 0) this.move(rd, rs1);
        else {
          this.sum(d, rs1, imm);
          this.done(rd, d);
        }
        return true;
      case 2:
      case 3:
        if (rs1 === 0) this.constant(rd, f3 === 2 ? (0 < imm ? 1 : 0) : imm !== 0 ? 1 : 0, 0);
        else {
          a.cmpImm(this.src(rs1, 0), imm);
          this.flag(rd, f3 === 2 ? Cc.Lt : Cc.Lo);
        }
        return true;
      case 4:
      case 6:
      case 7: {
        const n = this.src(rs1, 0);
        const fields = a.bitmask(imm, imm >> 31);
        if (f3 === 4 && imm === -1) a.rrr(a.ORN, d, ZR, n);
        else if (fields >= 0 && n !== ZR) a.logical(f3 === 4 ? a.EORI : f3 === 6 ? a.ORRI : a.ANDI, d, n, fields);
        else {
          a.movImm(1, imm, imm >> 31);
          a.rrr(f3 === 4 ? a.EOR : f3 === 6 ? a.ORR : a.AND, d, n, 1);
        }
        this.done(rd, d);
        return true;
      }
      case 1: {
        const n = this.src(rs1, 0);
        if (top === 0x18) this.bits(d, n, k, true);
        else if (top === 0) a.lslImm(d, n, k);
        else {
          const one = a.bitmask(k < 32 ? 1 << k : 0, k < 32 ? 0 : 1 << (k - 32));
          const others = a.bitmask(k < 32 ? ~(1 << k) : -1, k < 32 ? -1 : ~(1 << (k - 32)));
          if (n === ZR) {
            a.movImm(1, 0, 0);
            a.logical(top === 0x12 ? a.ANDI : a.ORRI, d, 1, top === 0x12 ? others : one);
          } else a.logical(top === 0x0a ? a.ORRI : top === 0x12 ? a.ANDI : a.EORI, d, n, top === 0x12 ? others : one);
        }
        this.done(rd, d);
        return true;
      }
      default: {
        const n = this.src(rs1, 0);
        if (top === 0x0a) {
          // orc.b: which bytes aren't 0.
          a.convert(7, true, true, 0, n);
          a.vec(a.V_CMTST, 0, 0, 0, 0);
          a.convert(6, true, true, d, 0);
        } else if (top === 0x1a) a.unary(0x0c00, d, n);
        else if (top === 0x12) a.bitfield(false, d, n, k, k);
        else if (top === 0) a.lsrImm(d, n, k);
        else if (top === 0x10) a.asrImm(d, n, k);
        else a.rorImm(d, n, k);
        this.done(rd, d);
        return true;
      }
    }
  }
  /** Zbb's one-operand instructions, by their number: clz, ctz, cpop, -, sext.b, sext.h. */
  private bits(d: number, n: number, k: number, wide: boolean): void {
    if (k === 0) a.unary(0x1000, d, n, wide);
    else if (k === 1) {
      a.unary(0, d, n, wide);
      a.unary(0x1000, d, d, wide);
    } else if (k === 2) {
      a.convert(7, wide, wide, 0, n);
      a.word(0x0e205800); // cnt v0.8b, v0.8b
      a.word(0x0e31b800); // addv b0, v0.8b
      a.convert(6, false, false, d, 0);
    } else a.bitfield(true, d, n, 0, k === 4 ? 7 : 15);
  }

  private op(rd: number, rs1: number, rs2: number, f3: number, f7: number): boolean {
    const key = (f7 << 3) | f3;
    switch (key) {
      case 0:
      case 1:
      case 4:
      case 5:
      case 6:
      case 7:
      case 0x20 << 3:
      case (0x20 << 3) | 5:
      case (1 << 3) | 0:
      case (1 << 3) | 1:
      case (1 << 3) | 3:
      case (0x20 << 3) | 4:
      case (0x20 << 3) | 6:
      case (0x20 << 3) | 7: {
        if (rd === 0) return true;
        const n = this.src(rs1, 0);
        const m = this.src(rs2, 1);
        const d = this.dest(rd);
        a.rrr(
          key === 0 ? a.ADD
            : key === 1 ? a.LSLV
            : key === 4 ? a.EOR
            : key === 5 ? a.LSRV
            : key === 6 ? a.ORR
            : key === 7 ? a.AND
            : key === 0x20 << 3 ? a.SUB
            : key === ((0x20 << 3) | 5) ? a.ASRV
            : key === ((1 << 3) | 0) ? a.MUL
            : key === ((1 << 3) | 1) ? a.SMULH
            : key === ((1 << 3) | 3) ? a.UMULH
            : key === ((0x20 << 3) | 4) ? a.EON
            : key === ((0x20 << 3) | 6) ? a.ORN
            : a.BIC,
          d, n, m,
        );
        this.done(rd, d);
        return true;
      }
      case 2:
      case 3: {
        if (rd === 0) return true;
        const n = this.src(rs1, 0);
        a.cmp(n, this.src(rs2, 1));
        this.flag(rd, f3 === 2 ? Cc.Lt : Cc.Lo);
        return true;
      }
      case (1 << 3) | 2: {
        // Signed times unsigned: less the other, if the signed one is negative.
        if (rd === 0) return true;
        const n = this.src(rs1, 0);
        const m = this.src(rs2, 1);
        a.rrr(a.UMULH, 2, n, m);
        a.shiftedRight(a.AND, 3, m, n, 63);
        const d = this.dest(rd);
        a.rrr(a.SUB, d, 2, 3);
        this.done(rd, d);
        return true;
      }
      case (1 << 3) | 4:
      case (1 << 3) | 5:
      case (1 << 3) | 6:
      case (1 << 3) | 7:
        if (rd !== 0) this.divide(rd, rs1, rs2, f3 & 3, true);
        return true;
      case (0x05 << 3) | 4:
      case (0x05 << 3) | 5:
      case (0x05 << 3) | 6:
      case (0x05 << 3) | 7: {
        if (rd === 0) return true;
        const n = this.src(rs1, 0);
        const m = this.src(rs2, 1);
        a.cmp(n, m);
        const d = this.dest(rd);
        a.csel(d, n, m, f3 === 4 ? Cc.Lt : f3 === 5 ? Cc.Lo : f3 === 6 ? Cc.Gt : Cc.Hi);
        this.done(rd, d);
        return true;
      }
      case (0x10 << 3) | 2:
      case (0x10 << 3) | 4:
      case (0x10 << 3) | 6: {
        if (rd === 0) return true;
        const n = this.src(rs1, 0);
        const m = this.src(rs2, 1);
        const d = this.dest(rd);
        a.shifted(a.ADD, d, m, n, f3 >> 1);
        this.done(rd, d);
        return true;
      }
      case (0x14 << 3) | 1:
      case (0x24 << 3) | 1:
      case (0x34 << 3) | 1: {
        if (rd === 0) return true;
        const n = this.src(rs1, 0);
        const m = this.src(rs2, 1);
        a.movImm(2, 1, 0);
        a.rrr(a.LSLV, 2, 2, m);
        const d = this.dest(rd);
        a.rrr(f7 === 0x14 ? a.ORR : f7 === 0x24 ? a.BIC : a.EOR, d, n, 2);
        this.done(rd, d);
        return true;
      }
      case (0x24 << 3) | 5: {
        if (rd === 0) return true;
        const n = this.src(rs1, 0);
        const d = this.dest(rd);
        a.rrr(a.LSRV, d, n, this.src(rs2, 1));
        a.logical(a.ANDI, d, d, a.bitmask(1, 0));
        this.done(rd, d);
        return true;
      }
      case (0x30 << 3) | 1:
      case (0x30 << 3) | 5: {
        if (rd === 0) return true;
        const n = this.src(rs1, 0);
        let m = this.src(rs2, 1);
        if (f3 === 1) {
          a.rrr(a.SUB, 2, ZR, m);
          m = 2;
        }
        const d = this.dest(rd);
        a.rrr(a.RORV, d, n, m);
        this.done(rd, d);
        return true;
      }
      case (0x07 << 3) | 5:
      case (0x07 << 3) | 7: {
        if (rd === 0) return true;
        const n = this.src(rs1, 0);
        a.cmp(this.src(rs2, 1), ZR);
        const d = this.dest(rd);
        a.csel(d, ZR, n, f3 === 5 ? Cc.Eq : Cc.Ne);
        this.done(rd, d);
        return true;
      }
    }
    return false;
  }

  /** 0 div, 1 divu, 2 rem, 3 remu. */
  private divide(rd: number, rs1: number, rs2: number, op: number, wide: boolean): void {
    const n = this.src(rs1, 0);
    const m = this.src(rs2, 1);
    // (By 0 the host's quotient is 0, so that the remainder is right.)
    a.rrr(op & 1 ? a.UDIV : a.SDIV, 2, n, m, wide);
    if (op >= 2) a.msub(2, 2, m, n, wide);
    else {
      a.cmp(m, ZR, wide);
      a.csel(2, 2, ZR, Cc.Ne, wide ? 0xda800000 : 0x5a800000);
    }
    if (wide) this.done(rd, 2);
    else this.word(rd, 2);
  }

  private opImm32(ins: number, rd: number, rs1: number, f3: number, imm: number): boolean {
    const f7 = ins >>> 25;
    const k = imm & 31;
    if (f3 === 0) {
      if (rd === 0) return true;
      if (rs1 === 0) this.constant(rd, imm, imm >> 31);
      else {
        const n = this.src(rs1, 0);
        if (imm === 0) this.word(rd, n);
        else {
          a.addImm(0, n, imm, false);
          this.word(rd, 0);
        }
      }
      return true;
    }
    if (f3 === 1 && ins >>> 26 === 2) {
      // slli.uw
      if (rd === 0) return true;
      const n = this.src(rs1, 0);
      const d = this.dest(rd);
      const s = imm & 63;
      a.bitfield(false, d, n, -s & 63, Math.min(31, 63 - s));
      this.done(rd, d);
      return true;
    }
    if ((f3 === 1 && f7 === 0) || (f3 === 5 && (f7 === 0 || f7 === 0x20 || f7 === 0x30))) {
      if (rd === 0) return true;
      const n = this.src(rs1, 0);
      if (f3 === 1) a.bitfield(false, 0, n, -k & 31, 31 - k, false);
      else if (f7 === 0x30) a.rorImm(0, n, k, false);
      else a.bitfield(f7 === 0x20, 0, n, k, 31, false);
      this.word(rd, 0);
      return true;
    }
    if (f3 === 1 && f7 === 0x30 && k < 3) {
      if (rd === 0) return true;
      const d = this.dest(rd);
      this.bits(d, this.src(rs1, 0), k, false);
      this.done(rd, d);
      return true;
    }
    return false;
  }

  private op32(rd: number, rs1: number, rs2: number, f3: number, f7: number): boolean {
    const key = (f7 << 3) | f3;
    switch (key) {
      case 0:
      case 0x20 << 3:
      case 1:
      case 5:
      case (0x20 << 3) | 5:
      case (1 << 3) | 0:
      case (0x30 << 3) | 1:
      case (0x30 << 3) | 5: {
        if (rd === 0) return true;
        const n = this.src(rs1, 0);
        let m = this.src(rs2, 1);
        if (key === ((0x30 << 3) | 1)) {
          a.rrr(a.SUB, 2, ZR, m, false);
          m = 2;
        }
        a.rrr(
          key === 0 ? a.ADD : key === 0x20 << 3 ? a.SUB : key === 1 ? a.LSLV : key === 5 ? a.LSRV : key === ((0x20 << 3) | 5) ? a.ASRV : key === ((1 << 3) | 0) ? a.MUL : a.RORV,
          0, n, m, false,
        );
        this.word(rd, 0);
        return true;
      }
      case (1 << 3) | 4:
      case (1 << 3) | 5:
      case (1 << 3) | 6:
      case (1 << 3) | 7:
        if (rd !== 0) this.divide(rd, rs1, rs2, f3 & 3, false);
        return true;
      case (4 << 3) | 4: {
        // zext.h
        if (rs2 !== 0) return false;
        if (rd === 0) return true;
        const d = this.dest(rd);
        a.bitfield(false, d, this.src(rs1, 0), 0, 15, false);
        this.done(rd, d);
        return true;
      }
      case (4 << 3) | 0:
      case (0x10 << 3) | 2:
      case (0x10 << 3) | 4:
      case (0x10 << 3) | 6: {
        // add.uw, sh1add.uw, sh2add.uw, sh3add.uw
        if (rd === 0) return true;
        const n = this.src(rs1, 0);
        const d = this.dest(rd);
        if (rs2 === 0) a.bitfield(false, d, n, -(f3 >> 1) & 63, 31);
        else a.addWord(d, this.src(rs2, 1), n, f3 >> 1);
        this.done(rd, d);
        return true;
      }
    }
    return false;
  }

  // ------------------------------------------------------------ floating point

  /** Float register rd is the single in the low half of a host register. */
  private single(rd: number, host: number): void {
    a.at(a.STR32, host, CTX, fat(rd), 4);
    this.box(rd);
  }
  private box(rd: number): void {
    if ((this.boxed & (1 << rd)) === 0) {
      a.movImm(1, -1, -1);
      a.at(a.STR32, 1, CTX, fat(rd) + 4, 4);
    }
    this.boxed |= 1 << rd;
  }
  /** Float register rd is what's in v0. */
  private result(rd: number, double: boolean): void {
    if (double) {
      a.at(a.STR_D, 0, CTX, fat(rd), 8);
      this.boxed &= ~(1 << rd);
    } else {
      a.at(a.STR_S, 0, CTX, fat(rd), 4);
      this.box(rd);
    }
  }
  private loadFloat(v: number, r: number, double: boolean): void {
    if (double) a.at(a.LDR_D, v, CTX, fat(r), 8);
    else a.at(a.LDR_S, v, CTX, fat(r), 4);
  }
  /** Leaves it to the interpreter if a single isn't boxed (after which it still isn't). */
  private needSingle(rs: number): void {
    if (this.boxed & (1 << rs)) return;
    a.at(a.LDR32, 1, CTX, fat(rs) + 4, 4);
    a.cmpImm(1, -1, false);
    this.interpretIf(Cc.Ne);
  }
  private rounds(rm: number): boolean {
    return rm === 0 || rm === 7;
  }
  /** Looks after the dynamic rounding mode: it's to nearest, or it's not done here. */
  private checkFrm(rm: number): void {
    if (rm !== 7 || this.frm) return;
    a.at(a.LDR32, 1, CTX, CTX_FRM, 4);
    tail(this, Tail.InterpretLookup, a.cbLater(true, 1, false), 0, 0);
    this.frm = true;
  }

  private fused(ins: number): boolean {
    const fmt = (ins >>> 25) & 3;
    const rm = (ins >>> 12) & 7;
    if (fmt > 1 || !this.rounds(rm)) return false;
    const double = fmt === 1;
    const rs1 = (ins >>> 15) & 31;
    const rs2 = (ins >>> 20) & 31;
    const rs3 = ins >>> 27;
    this.checkFrm(rm);
    if (!double) {
      this.needSingle(rs1);
      this.needSingle(rs2);
      this.needSingle(rs3);
    }
    this.loadFloat(0, rs1, double);
    this.loadFloat(1, rs2, double);
    this.loadFloat(2, rs3, double);
    // fmadd, fmsub, fnmsub, fnmadd are fmadd, fnmsub, fmsub, fnmadd here.
    const kind = (ins >>> 2) & 3;
    a.fma(kind === 0 ? 0 : kind === 1 ? 0x208000 : kind === 2 ? 0x8000 : 0x200000, double, 0, 0, 1, 2);
    this.result((ins >>> 7) & 31, double);
    return true;
  }

  private float(ins: number): boolean {
    const f7 = ins >>> 25;
    const fmt = f7 & 3;
    if (fmt > 1) return false;
    const double = fmt === 1;
    const rm = (ins >>> 12) & 7;
    const rd = (ins >>> 7) & 31;
    const rs1 = (ins >>> 15) & 31;
    const rs2 = (ins >>> 20) & 31;
    switch (f7 >>> 2) {
      case 0:
      case 1:
      case 2:
      case 3:
        if (!this.rounds(rm)) return false;
        this.checkFrm(rm);
        if (!double) {
          this.needSingle(rs1);
          this.needSingle(rs2);
        }
        this.loadFloat(0, rs1, double);
        this.loadFloat(1, rs2, double);
        a.fp(f7 >>> 2 === 0 ? 0x2800 : f7 >>> 2 === 1 ? 0x3800 : f7 >>> 2 === 2 ? 0x0800 : 0x1800, double, 0, 0, 1);
        this.result(rd, double);
        return true;
      case 11:
        if (rs2 !== 0 || !this.rounds(rm)) return false;
        this.checkFrm(rm);
        if (!double) this.needSingle(rs1);
        this.loadFloat(0, rs1, double);
        a.fp(0x1c000, double, 0, 0);
        this.result(rd, double);
        return true;
      case 4:
        return rm < 3 && this.sign(rd, rs1, rs2, rm, double);
      case 5:
        if (rm > 1) return false;
        if (!double) {
          this.needSingle(rs1);
          this.needSingle(rs2);
        }
        this.loadFloat(0, rs1, double);
        this.loadFloat(1, rs2, double);
        a.fp(0x2000, double, 0, 0, 1);
        this.interpretIf(Cc.Vs);
        a.fp(rm === 0 ? 0x7800 : 0x6800, double, 0, 0, 1);
        this.result(rd, double);
        return true;
      case 8:
        // fcvt.s.d, fcvt.d.s
        if (!this.rounds(rm) || rs2 !== (double ? 0 : 1)) return false;
        this.checkFrm(rm);
        if (double) this.needSingle(rs1);
        this.loadFloat(0, rs1, !double);
        a.fp(double ? 0x2c000 : 0x24000, !double, 0, 0);
        this.result(rd, double);
        return true;
      case 20: {
        // fle, flt, feq, and the quiet fleq, fltq
        if (rm === 3 || rm > 5) return false;
        if (!double) {
          this.needSingle(rs1);
          this.needSingle(rs2);
        }
        this.loadFloat(0, rs1, double);
        this.loadFloat(1, rs2, double);
        a.fp(0x2000, double, rm >= 4 || rm === 2 ? 0 : 16, 0, 1);
        if (rd !== 0) this.flag(rd, rm === 2 ? Cc.Eq : (rm & 3) === 1 ? Cc.Mi : Cc.Ls);
        return true;
      }
      case 24: {
        // To integers, in any rounding mode the instruction says.
        if (rs2 > 3 || (rm > 4 && rm !== 7)) return false;
        this.checkFrm(rm);
        if (!double) this.needSingle(rs1);
        this.loadFloat(0, rs1, double);
        // NaNs become the greatest, which they don't here.
        a.fp(0x2000, double, 0, 0, 0);
        this.interpretIf(Cc.Vs);
        const wide = rs2 >= 2;
        const mode = rm === 1 ? 24 : rm === 2 ? 16 : rm === 3 ? 8 : rm === 4 ? 4 : 0;
        a.convert(mode | (rs2 & 1), wide, double, 0, 0);
        if (rd === 0) return true;
        if (wide) this.done(rd, 0);
        else this.word(rd, 0);
        return true;
      }
      case 26:
        // From integers.
        if (rs2 > 3) return false;
        if (!(double && rs2 < 2)) {
          if (!this.rounds(rm)) return false;
          this.checkFrm(rm);
        }
        a.convert(2 | (rs2 & 1), rs2 >= 2, double, 0, this.src(rs1, 0));
        this.result(rd, double);
        return true;
      case 28:
        if (rs2 !== 0 || rm !== 0) return false;
        if (rd === 0) return true;
        // fmv.x.w, fmv.x.d
        if (double) {
          const d = this.dest(rd);
          a.at(a.LDR, d, CTX, fat(rs1), 8);
          this.done(rd, d);
        } else {
          const d = this.dest(rd);
          a.at(a.LDRSW, d, CTX, fat(rs1), 4);
          this.done(rd, d);
        }
        return true;
      case 30:
        if (rs2 !== 0 || rm !== 0) return false;
        if (double) {
          a.at(a.STR, this.src(rs1, 0), CTX, fat(rd), 8);
          this.boxed &= ~(1 << rd);
        } else this.single(rd, this.src(rs1, 0));
        return true;
    }
    return false;
  }

  /** fsgnj (0), fsgnjn (1), fsgnjx (2). */
  private sign(rd: number, rs1: number, rs2: number, kind: number, double: boolean): boolean {
    if (!double) {
      this.needSingle(rs1);
      this.needSingle(rs2);
    }
    const top = double ? a.bitmask(0, 0x80000000 | 0) : a.bitmask(0x80000000 | 0, 0);
    const rest = double ? a.bitmask(-1, 0x7fffffff) : a.bitmask(0x7fffffff, 0);
    const load = (r: number, d: number): void => a.at(double ? a.LDR : a.LDR32, d, CTX, fat(r), double ? 8 : 4);
    load(rs1, 0);
    if (rs1 === rs2) {
      if (kind === 1) a.logical(a.EORI, 0, 0, top);
      else if (kind === 2) a.logical(a.ANDI, 0, 0, rest);
    } else {
      load(rs2, 1);
      if (kind === 1) a.rrr(a.ORN, 1, ZR, 1);
      a.logical(a.ANDI, 1, 1, top);
      if (kind === 2) a.rrr(a.EOR, 0, 0, 1);
      else {
        a.logical(a.ANDI, 0, 0, rest);
        a.rrr(a.ORR, 0, 0, 1);
      }
    }
    if (double) {
      a.at(a.STR, 0, CTX, fat(rd), 8);
      this.boxed &= ~(1 << rd);
    } else this.single(rd, 0);
    return true;
  }

  // ------------------------------------------------------------ vectors

  /** Vector instructions of which what's done here fits in one register. */
  private vector(ins: number): boolean {
    const op = (ins >>> 2) & 31;
    if (op === 21 && ((ins >>> 12) & 7) === 7) return this.configure(ins);
    this.masked = ((ins >>> 25) & 1) === 0;
    const pos = a.pos;
    const tails = this.tailCount;
    const known = this.vectorKnown;
    const type = this.typeKnown;
    const start = this.startKnown;
    if (this.guard() && (op === 21 ? this.vectorOp(ins) : this.vectorMemory(ins))) return true;
    // Not here.
    a.seek(pos);
    this.tailCount = tails;
    this.vectorKnown = known;
    this.typeKnown = type;
    this.startKnown = start;
    return false;
  }

  /** Makes sure that vtype, vl and vstart are what's thought; false if what they are isn't done here. */
  private guard(): boolean {
    if (this.vtype < 0 || (this.vtype & 7) === 4 || ((this.vtype & 7) < 4 && (this.vtype & 7) !== 0)) return false;
    if (this.vectorKnown) return true;
    if (!this.startKnown) {
      if (this.vstart !== 0) return false;
      a.at(a.LDR32, 1, CTX, CTX_VSTART, 4);
      tail(this, Tail.InterpretLookup, a.cbLater(true, 1, false), 0, 0);
    }
    a.at(a.LDR32, 0, CTX, CTX_VL, 4);
    if (!this.typeKnown) {
      a.at(a.LDR32, 1, CTX, CTX_VTYPE, 4);
      a.shifted(a.ORR, 0, 0, 1, 32);
      a.movImm(1, this.vl, this.vtype);
      a.cmp(0, 1);
    } else a.cmpImm(0, this.vl);
    if (this.depth < MAX_GUARDS) {
      // (A jump with the greater range, to be redirected.)
      const over = a.bccLater(Cc.Eq);
      tail(this, Tail.Guard, a.bLater(), this.depth + 1, 0);
      a.land(over);
    } else tail(this, Tail.InterpretLookup, a.bccLater(Cc.Ne), 0, 0);
    this.depth = 0;
    this.vectorKnown = this.typeKnown = this.startKnown = true;
    return true;
  }

  /** vsetvli and vsetivli. */
  private configure(ins: number): boolean {
    const rd = (ins >>> 7) & 31;
    const rs1 = (ins >>> 15) & 31;
    const immediate = ins >>> 30 === 3;
    if (!immediate && ins >>> 31 !== 0) return false;
    const vtype = (ins >>> 20) & (immediate ? 0x3ff : 0x7ff);
    const s = (vtype >> 3) & 7;
    const l = vtype & 7;
    const lmul = l < 4 ? 8 << l : 8 >> (8 - l);
    if (vtype >>> 8 !== 0 || s > 3 || l === 4 || (lmul < 8 && (8 << s) * 8 > lmul * 64)) return false;
    const max = (16 * lmul) / (8 << s);
    let vl = -1;
    if (immediate) vl = Math.min(rs1, max);
    else if (rs1 === 0) {
      if (rd !== 0) vl = max;
      else {
        // The vl there is.
        if (!this.vectorKnown) return false;
        vl = Math.min(this.vl, max);
      }
    }
    if (!(this.typeKnown && this.vtype === vtype)) this.state(CTX_VTYPE, vtype);
    if (!this.startKnown) this.state(CTX_VSTART, 0);
    if (vl >= 0) {
      if (!(this.vectorKnown && this.vl === vl)) this.state(CTX_VL, vl);
      if (rd !== 0) this.constant(rd, vl, 0);
    } else {
      const n = this.src(rs1, 0);
      a.movImm(1, max, 0);
      a.cmp(n, 1);
      a.csel(0, n, 1, Cc.Lo);
      a.at(a.STR32, 0, CTX, CTX_VL, 4);
      this.done(rd, 0);
    }
    this.vtype = vtype;
    this.typeKnown = this.startKnown = true;
    this.vectorKnown = vl >= 0;
    // (If it depends, then probably all that fit.)
    this.vl = vl >= 0 ? vl : max;
    return true;
  }
  /** Sets a word of the context. */
  private state(offset: number, v: number): void {
    if (v !== 0) a.movImm(1, v, 0);
    a.at(a.STR32, v === 0 ? ZR : 1, CTX, offset, 4);
  }

  private loadVector(v: number, r: number): void {
    a.at(a.LDR_Q, v, CTX, vat(r), 16);
  }

  private vectorMemory(ins: number): boolean {
    const store = (ins & 0x20) !== 0;
    const f3 = (ins >>> 12) & 7;
    const bytes = f3 === 0 ? 1 : 1 << (f3 - 4);
    const rs1 = (ins >>> 15) & 31;
    const vd = (ins >>> 7) & 31;
    const how = (ins >>> 20) & 31;
    // Unit stride, one field, not masked.
    if (ins >>> 26 !== 0 || ((ins >>> 25) & 1) === 0) return false;
    let n: number;
    if (how === 8) n = 16;
    else if (how === 11) {
      if (f3 !== 0) return false;
      n = (this.vl + 7) >> 3;
    } else if (how === 0 || (how === 16 && !store)) {
      // EMUL at most 1 as well.
      const lmul8 = 8 >> ((8 - (this.vtype & 7)) & 7);
      const emul8 = (bytes * lmul8) / (1 << ((this.vtype >> 3) & 7));
      if (emul8 < 1 || emul8 > 8) return false;
      n = this.vl * bytes;
    } else return false;
    if (n === 0) return true;
    this.access(rs1, 0, n, (store ? MISS_WRITE : 0) | (how === 16 ? MISS_FIRST : 0));
    if (n === 16) {
      if (store) {
        this.loadVector(0, vd);
        a.indexed(STR_Q_INDEXED, 0, 0, 3);
      } else {
        a.indexed(LDR_Q_INDEXED, 0, 0, 3);
        a.at(a.STR_Q, 0, CTX, vat(vd), 16);
      }
      return true;
    }
    a.rrr(a.ADD, 0, 0, 3);
    for (let at = 0, size = 8; size > 0; size >>= 1) {
      if ((n & size) === 0) continue;
      if (store) {
        a.loadSized(1, CTX, vat(vd) + at, size);
        a.storeSized(1, 0, at, size);
      } else {
        a.loadSized(1, 0, at, size);
        a.storeSized(1, CTX, vat(vd) + at, size);
      }
      at += size;
    }
    return true;
  }

  /** v2 = the mask's bits (v0 of the guest's), each as all of an element; v4 changes. */
  private expandMask(): void {
    const size = (this.vtype >> 3) & 7;
    a.at(a.LDR32, 1, CTX, vat(0), 4);
    if (size === 0) {
      a.convert(7, false, false, 2, 1);
      a.at(a.LDR_Q, 4, CTX, CTX_SPREAD, 16);
      a.tbl(2, 2, 4);
    } else a.dup(2, 1, size);
    a.at(a.LDR_Q, 4, CTX, CTX_WEIGHTS + 16 * size, 16);
    a.vec(a.V_CMTST, size, 2, 2, 4);
  }
  /** Register vd's first n bytes are v0's (which changes), where the mask allows it if there is one. */
  private putVector(vd: number, n: number): void {
    if (this.masked) {
      this.expandMask();
      this.loadVector(3, vd);
      a.bsl(2, 0, 3);
      a.vec(a.V_ORR, 0, 0, 2, 2);
    }
    this.putAt(vd, 0, n);
  }
  /** Register vd's n bytes from `at` on are v0's first (n and `at` multiples of the same element). */
  private putAt(vd: number, at: number, n: number): void {
    let v = vat(vd) + at;
    if (n === 16) return a.at(a.STR_Q, 0, CTX, v, 16);
    for (let size = 8; size > 0; size >>= 1) {
      if ((n & size) === 0) continue;
      if (v % size === 0) a.at(size === 8 ? a.STR_D : size === 4 ? a.STR_S : size === 2 ? a.STR_H : a.STR_B, 0, CTX, v, size);
      else {
        // (Not where a scaled offset reaches.)
        a.addImm(1, CTX, v);
        a.at(size === 8 ? a.STR_D : size === 4 ? a.STR_S : size === 2 ? a.STR_H : a.STR_B, 0, 1, 0, size);
      }
      v += size;
      if (n & (size - 1)) a.ext(0, 0, 0, size);
    }
  }
  /** v1 = the second operand in every element: vs1, x[rs1] or the constant rs1. */
  private second(f3: number, rs1: number, size: number): void {
    if (f3 === 0 || f3 === 2) return this.loadVector(1, rs1);
    if (f3 === 3) {
      const imm = (rs1 << 27) >> 27;
      a.movImm(1, imm, imm >> 31);
      a.dup(1, 1, size);
    } else a.dup(1, this.src(rs1, 1), size);
  }
  /** Mask register vd's first vl bits are x0's. */
  private putMask(vd: number): void {
    if (this.vl === 0) return;
    a.bitfield(false, 0, 0, 0, this.vl - 1);
    a.at(a.LDR32, 1, CTX, vat(vd), 4);
    // (bfi: the new bits into the old ones.)
    a.word(0xb3400000 | ((this.vl - 1) << 10) | (0 << 5) | 1);
    a.at(a.STR32, 1, CTX, vat(vd), 4);
  }
  /** x0 = the first vl bits of mask register r. */
  private getMask(d: number, r: number): void {
    a.at(a.LDR32, d, CTX, vat(r), 4);
    if (this.vl === 0) a.movImm(d, 0, 0);
    else a.bitfield(false, d, d, 0, this.vl - 1);
  }

  private vectorOp(ins: number): boolean {
    const f3 = (ins >>> 12) & 7;
    const f6 = ins >>> 26;
    const vd = (ins >>> 7) & 31;
    const masked = this.masked;
    if (masked && vd === 0) return false;
    const r1 = (ins >>> 15) & 31;
    const vs2 = (ins >>> 20) & 31;
    const size = (this.vtype >> 3) & 7; // log2 of the bytes
    const bytes = 1 << size;
    const n = this.vl * bytes;
    const whole = (this.vtype & 7) === 0;
    if (f3 === 0 || f3 === 3 || f3 === 4) {
      let op = 0;
      let k = size;
      switch (f6) {
        case 0x00: // vadd
          op = a.V_ADD;
          break;
        case 0x02: // vsub
          if (f3 === 3) return false;
          op = a.V_SUB;
          break;
        case 0x04: // vminu, vmin, vmaxu, vmax
        case 0x05:
        case 0x06:
        case 0x07:
          if (f3 === 3 || size === 3) return false;
          op = f6 === 4 ? a.V_UMIN : f6 === 5 ? a.V_SMIN : f6 === 6 ? a.V_UMAX : a.V_SMAX;
          break;
        case 0x09: // vand
          op = a.V_AND;
          k = 0;
          break;
        case 0x0a: // vor
          op = a.V_ORR;
          k = 0;
          break;
        case 0x0b: // vxor
          op = a.V_EOR;
          k = 0;
          break;
        case 0x20: // vsaddu, vsadd, vssubu, vssub
        case 0x21:
        case 0x22:
        case 0x23: {
          // (Elements that aren't there mustn't saturate: zeros in their place.)
          if (masked || (f3 === 3 && f6 > 0x21) || (n !== 16 && n !== 8 && n !== 4 && n !== 0)) return false;
          if (n === 0) return true;
          this.second(f3, r1, size);
          this.loadVector(0, vs2);
          if (n !== 16) {
            a.fp(0x4000, n === 8, 0, 0); // fmov d0, d0 (or s0): the rest is zero
            a.fp(0x4000, n === 8, 1, 1);
          }
          a.vec(f6 === 0x20 ? a.V_UQADD : f6 === 0x21 ? a.V_SQADD : f6 === 0x22 ? a.V_UQSUB : a.V_SQSUB, size, 0, 0, 1);
          this.putVector(vd, n);
          return true;
        }
        case 0x03: // vrsub
          if (f3 === 0) return false;
          if (n === 0) return true;
          this.second(f3, r1, size);
          this.loadVector(0, vs2);
          a.vec(a.V_SUB, size, 0, 1, 0);
          this.putVector(vd, n);
          return true;
        case 0x0c: // vrgather
          if (f3 !== 0 || bytes !== 1 || !whole) return false;
          if (n === 0) return true;
          this.loadVector(1, r1);
          this.loadVector(0, vs2);
          a.tbl(0, 0, 1);
          this.putVector(vd, n);
          return true;
        case 0x0e: // vslideup.vi
          if (f3 !== 3 || masked) return false;
          if (r1 >= this.vl) return true;
          this.loadVector(0, vs2);
          this.putAt(vd, r1 * bytes, n - r1 * bytes);
          return true;
        case 0x0f: // vslidedown.vi
          if (f3 !== 3 || !whole || masked) return false;
          if (n === 0) return true;
          if (r1 * bytes >= 16) a.vecZero(0);
          else {
            this.loadVector(0, vs2);
            if (r1 !== 0) {
              a.vecZero(1);
              a.ext(0, 0, 1, r1 * bytes);
            }
          }
          this.putVector(vd, n);
          return true;
        case 0x17: // vmv.v.*, vmerge
          if (masked) {
            if (n === 0) return true;
            this.second(f3, r1, size);
            this.loadVector(3, vs2);
            this.expandMask();
            a.bsl(2, 1, 3);
            a.vec(a.V_ORR, 0, 0, 2, 2);
            this.masked = false;
            this.putVector(vd, n);
            return true;
          }
          if (vs2 !== 0) return false;
          if (n === 0) return true;
          this.second(f3, r1, size);
          a.vec(a.V_ORR, 0, 0, 1, 1);
          this.putVector(vd, n);
          return true;
        case 0x18:
        case 0x19:
        case 0x1a:
        case 0x1b:
        case 0x1c:
        case 0x1d:
        case 0x1e:
        case 0x1f:
          return !masked && this.vectorCompare(f6, f3, vd, vs2, r1, size);
        case 0x25: // vsll
        case 0x28: // vsrl
        case 0x29: // vsra
          return this.vectorShift(f6, f3, vd, vs2, r1, size, n);
        case 0x27: // vmv1r.v
          if (f3 !== 3 || r1 !== 0 || masked) return false;
          this.loadVector(0, vs2);
          this.putVector(vd, 16);
          return true;
        default:
          return false;
      }
      if (n === 0) return true;
      this.second(f3, r1, size);
      this.loadVector(0, vs2);
      a.vec(op, k, 0, 0, 1);
      this.putVector(vd, n);
      return true;
    }
    if (masked && f6 !== 0x12 && f6 !== 0x14 && f6 !== 0x25) return false;
    if (f3 === 2 || f3 === 6) {
      switch (f6) {
        case 0x10:
          if (f3 === 6) {
            // vmv.s.x
            if (vs2 !== 0) return false;
            if (this.vl > 0) a.storeSized(this.src(r1, 0), CTX, vat(vd), bytes);
            return true;
          }
          if (r1 === 0) {
            // vmv.x.s
            if (vd === 0) return true;
            const d = this.dest(vd);
            a.at(size === 3 ? a.LDR : size === 2 ? a.LDRSW : size === 1 ? 0x79800000 : 0x39800000, d, CTX, vat(vs2), bytes);
            this.done(vd, d);
            return true;
          }
          if (r1 === 16 || r1 === 17) {
            // vcpop.m, vfirst.m
            if (vd === 0) return true;
            this.getMask(1, vs2);
            if (r1 === 16) {
              this.bits(0, 1, 2, true);
              this.done(vd, 0);
            } else {
              a.unary(0, 0, 1);
              a.unary(0x1000, 0, 0);
              a.cmp(1, ZR);
              a.csel(0, 0, ZR, Cc.Ne, 0xda800000);
              this.done(vd, 0);
            }
            return true;
          }
          return false;
        case 0x12: {
          // vzext, vsext
          if (f3 !== 2 || r1 < 2 || r1 > 7) return false;
          const by = r1 < 4 ? 3 : r1 < 6 ? 2 : 1;
          const from = size - by;
          if (from < 0 || (8 >> ((8 - (this.vtype & 7)) & 7)) >> by === 0) return false;
          if (n === 0) return true;
          this.loadVector(0, vs2);
          for (let s = from; s < size; s++) a.extend((r1 & 1) !== 0, 0, 0, s);
          this.putVector(vd, n);
          return true;
        }
        case 0x14:
          // vid.v
          if (f3 !== 2 || r1 !== 17 || vs2 !== 0) return false;
          if (n === 0) return true;
          a.movImm(1, bytes === 1 ? 0x03020100 : bytes === 2 ? 0x00010000 : 0, bytes === 1 ? 0x07060504 : bytes === 2 ? 0x00030002 : bytes === 4 ? 1 : 0);
          a.convert(7, true, true, 0, 1);
          if (n > 8) {
            a.movImm(1, bytes === 1 ? 0x0b0a0908 : bytes === 2 ? 0x00050004 : bytes === 4 ? 2 : 1, bytes === 1 ? 0x0f0e0d0c : bytes === 2 ? 0x00070006 : bytes === 4 ? 3 : 0);
            a.word(0x4e181c00 | (1 << 5) | 0); // ins v0.d[1], x1
          }
          this.putVector(vd, n);
          return true;
        case 0x18:
        case 0x19:
        case 0x1a:
        case 0x1b:
        case 0x1c:
        case 0x1d:
        case 0x1e:
        case 0x1f:
          // Masks: andn, and, or, xor, orn, nand, nor, xnor of vs2 and vs1.
          if (f3 !== 2) return false;
          if (this.vl === 0) return true;
          a.at(a.LDR32, 0, CTX, vat(vs2), 4);
          a.at(a.LDR32, 1, CTX, vat(r1), 4);
          a.rrr(f6 === 0x18 ? a.BIC : f6 === 0x1c ? a.ORN : f6 === 0x19 || f6 === 0x1d ? a.AND : f6 === 0x1b || f6 === 0x1f ? a.EOR : a.ORR, 0, 0, 1);
          if (f6 >= 0x1d) a.rrr(a.ORN, 0, ZR, 0);
          this.putMask(vd);
          return true;
        case 0x0f:
          // vslide1down.vx
          if (f3 !== 6 || !whole) return false;
          if (n === 0) return true;
          this.loadVector(0, vs2);
          a.vecZero(1);
          a.ext(0, 0, 1, bytes);
          this.putVector(vd, n);
          a.storeSized(this.src(r1, 0), CTX, vat(vd) + n - bytes, bytes);
          return true;
        case 0x25:
          // vmul
          if (masked && bytes === 8) return false;
          if (n === 0) return true;
          if (bytes === 8) {
            const o = f3 === 6 ? this.src(r1, 1) : 0;
            for (let i = 0; i < this.vl; i++) {
              a.at(a.LDR, 0, CTX, vat(vs2) + 8 * i, 8);
              if (f3 !== 6) a.at(a.LDR, 1, CTX, vat(r1) + 8 * i, 8);
              a.rrr(a.MUL, 0, 0, f3 === 6 ? o : 1);
              a.at(a.STR, 0, CTX, vat(vd) + 8 * i, 8);
            }
            return true;
          }
          this.second(f3 === 6 ? 4 : 0, r1, size);
          this.loadVector(0, vs2);
          a.vec(a.V_MUL, size, 0, 0, 1);
          this.putVector(vd, n);
          return true;
      }
    }
    return false;
  }

  private vectorCompare(f6: number, f3: number, vd: number, vs2: number, r1: number, size: number): boolean {
    // 18 eq, 19 ne, 1a ltu, 1b lt, 1c leu, 1d le, 1e gtu, 1f gt
    if (f6 >= 0x1e && f3 === 0) return false;
    if (f3 === 3 && (f6 === 0x1a || f6 === 0x1b)) return false;
    if (this.vl === 0) return true;
    this.second(f3, r1, size);
    this.loadVector(0, vs2);
    const swap = f6 >= 0x1a && f6 < 0x1e;
    const op = f6 < 0x1a ? a.V_CMEQ : f6 === 0x1a || f6 === 0x1e ? a.V_CMHI : f6 === 0x1b || f6 === 0x1f ? a.V_CMGT : f6 === 0x1c ? a.V_CMHS : a.V_CMGE;
    a.vec(op, size, 0, swap ? 1 : 0, swap ? 0 : 1);
    if (f6 === 0x19) a.not(0, 0);
    // An element's bit of the mask each, added up.
    a.at(a.LDR_Q, 1, CTX, CTX_WEIGHTS + 16 * size, 16);
    a.vec(a.V_AND, 0, 0, 0, 1);
    if (size === 0) {
      // Two bytes of it.
      a.ext(1, 0, 0, 8);
      a.word(0x0e31b800 | (0 << 5) | 0); // addv b0, v0.8b
      a.word(0x0e31b800 | (1 << 5) | 1); // addv b1, v1.8b
      a.convert(6, false, false, 0, 0);
      a.convert(6, false, false, 1, 1);
      a.shifted(a.ORR, 0, 0, 1, 8);
    } else if (size === 1) {
      a.word(0x4e71b800); // addv h0, v0.8h
      a.convert(6, false, false, 0, 0);
    } else if (size === 2) {
      a.word(0x4eb1b800); // addv s0, v0.4s
      a.convert(6, false, false, 0, 0);
    } else {
      a.word(0x5ef1b800); // addp d0, v0.2d
      a.convert(6, true, true, 0, 0);
    }
    this.putMask(vd);
    return true;
  }

  private vectorShift(f6: number, f3: number, vd: number, vs2: number, r1: number, size: number, n: number): boolean {
    if (f3 === 0) return false;
    if (n === 0) return true;
    const mask = (8 << size) - 1;
    const right = f6 !== 0x25;
    if (f3 === 3) {
      const k = r1 & mask;
      a.movImm(0, right ? -k : k, right && k !== 0 ? -1 : 0);
    } else {
      const s = this.src(r1, 0);
      if (s === ZR) a.movImm(0, 0, 0);
      else a.logical(a.ANDI, 0, s, a.bitmask(mask, 0));
      if (right) a.rrr(a.SUB, 0, ZR, 0);
    }
    a.dup(1, 0, size);
    this.loadVector(0, vs2);
    a.vec(f6 === 0x29 ? a.V_SSHL : a.V_USHL, size, 0, 0, 1);
    this.putVector(vd, n);
    return true;
  }
}
