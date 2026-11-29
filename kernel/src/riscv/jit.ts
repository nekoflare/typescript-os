// The JIT: riscv64 code to x86-64 code, a block at a time.
//
// A block is the code from one address up to an unconditional jump (past
// the conditional ones, which are exits). Ten of the guest's registers
// stay in the host's for as long as generated code runs; the others, the
// float registers and the rest of a hart's state are in its context
// (cpu.ts), which r15 points to. Memory goes through a TLB in the context,
// probed inline. Jumps to known addresses go straight to the other block
// once there is one; those to computed addresses through a cache of blocks,
// in the context too. Time is counted in fuel at jumps back and computed
// jumps, so that no loop runs for ever.
//
// Whatever else there is to do ends in TypeScript: generated code returns
// with the reason (What), run() does it, and the code goes on from the
// offset in CTX_RESUME. Where the code calls for something, the call is
// followed by words that say what; that's where run() finds them.
//
//   Miss         pc, size | flags; then 5 bytes to go on at to try again, and from +13 on to go on after it
//   Interpret    pc, instructions | flags; then the code to go on with
//   Chain        target pc, where to patch the jump, the space's number
//   Guard        the same, and how many such came before
//   Fuel, Ecall  pc
//   Lookup       (nothing: CTX_ADDR is where to jump)
//
// Translations belong to a CodeSpace: those of one mapping. Mappings of the
// same part of the same file at the same address share one, whichever
// process they're in, for as long as nobody wrote to theirs (Mapping.modified).
// All code is in one block of memory, emptied when it's full.
//
// Vector code is compiled for the vtype and vl it's entered with: a block's
// first vector instruction after they're in doubt checks them (guard()). If
// they're others, there's another block from that instruction on, for those;
// its own check, if it fails, leads to a third, and so on.
import { CACHE_ENTRIES, CTX_ADDR, CTX_BYTES, CTX_F, CTX_FFLAGS, CTX_FRM, CTX_FUEL, CTX_HOST_MXCSR, CTX_JUMPS, CTX_MXCSR, CTX_RESERVED, CTX_RESERVED_VALID, CTX_RESUME, CTX_TLB_READ, CTX_TLB_WRITE, CTX_V, CTX_VL, CTX_VSTART, CTX_VTYPE, CTX_VXSAT, CTX_X, Exit, JUMP_ENTRIES, VLENB } from "./cpu";
import type { Cpu } from "./cpu";
import { EXPANDED, immB, immI, immJ, immS } from "./decode";
import { interpret, translate } from "./interp";
import { PAGE } from "./pool";
import type { HostMemory } from "./pool";
import { Access, Fault, PROT_EXEC } from "./space";
import type { Mapping } from "./space";
import * as a from "./x64";
import { Alu, BIAS, Cc, MEM, R10, R11, R12, R13, R14, R15, R8, R9, RAX, RBP, RBX, RCX, RDI, RDX, RSI, RSP, Sh } from "./x64";

/** Why generated code came back. */
const enum What {
  Miss,
  Interpret,
  Chain,
  Fuel,
  Ecall,
  Lookup,
  /** Out of fuel at a computed jump, to CTX_ADDR. */
  FuelAt,
  Guard,
}

// Flags in the words after a call.
const MISS_WRITE = 0x100;
/** Must be aligned. */
const MISS_ATOMIC = 0x200;
/** Fault only first: what's loaded may be less, so that where it goes on must be looked up. */
const MISS_FIRST = 0x400;
/** Look up where to go on (what was interpreted changed what the code depends on). */
const INTERPRET_LOOKUP = 0x10000;

const MAX_INSTRUCTIONS = 96;
/** Blocks for one vector instruction and different vtype and vl; beyond that it's interpreted. */
const MAX_GUARDS = 24;
/** More than a block comes to. */
const BLOCK_ROOM = 64 << 10;

/** The host register a guest register is in, or -1. */
const PINNED = new Int32Array(32).fill(-1);
PINNED[15] = RBX; // a5
PINNED[14] = RSI; // a4
PINNED[10] = RDI; // a0
PINNED[11] = R8; // a1
PINNED[12] = R9; // a2
PINNED[13] = R10; // a3
PINNED[8] = R11; // s0
PINNED[2] = R12; // sp
PINNED[9] = R13; // s1
PINNED[1] = R14; // ra

const xreg = (r: number): number => {
  const h = PINNED[r];
  return h >= 0 ? h : MEM + CTX_X + 8 * r;
};
const freg = (r: number): number => MEM + CTX_F + 8 * r;
const vreg = (r: number): number => MEM + CTX_V + 16 * r;
const ctx = (offset: number): number => MEM + offset;

// SSE opcodes.
const MOVS_LOAD = 0x10;
const MOVS_STORE = 0x11;
const SQRT = 0x51;
const AND_P = 0x54;
const OR_P = 0x56;
const ADD = 0x58;
const MUL = 0x59;
const CVT_PRECISION = 0x5a;
const SUB = 0x5c;
const MIN = 0x5d;
const DIV = 0x5e;
const MAX = 0x5f;
const UCOMI = 0x2e;
const COMI = 0x2f;

/** fflags for each value of MXCSR's flags (IE, DE, ZE, OE, UE, PE). */
const FLAGS = new Int32Array(64);
for (let i = 0; i < 64; i++) FLAGS[i] = (i & 1 ? 16 : 0) | (i & 4 ? 8 : 0) | (i & 8 ? 4 : 0) | (i & 16 ? 2 : 0) | (i & 32 ? 1 : 0);

/** The translations of one mapping's code. */
class CodeSpace {
  /** Per page of it: the offset of the block that begins at each halfword, or 0. */
  readonly pages: (Int32Array | null)[] = [];
  constructor(
    readonly number: number,
    readonly epoch: number,
    readonly start: number,
    readonly end: number,
  ) {
    for (let a = start; a < end; a += PAGE) this.pages.push(null);
  }
  get(pc: number): number {
    const p = this.pages[(pc - this.start) >>> 12];
    return p === null ? 0 : p[(pc & 4095) >>> 1];
  }
  set(pc: number, offset: number): void {
    const i = (pc - this.start) >>> 12;
    let p = this.pages[i];
    if (p === null) p = this.pages[i] = new Int32Array(2048);
    p[(pc & 4095) >>> 1] = offset;
  }
}

/** What comes after a block's code: the ways out of it that are rarely taken. */
const enum Tail {
  Miss,
  Interpret,
  InterpretLookup,
  Chain,
  Guard,
  Fuel,
  CanonicalS,
  CanonicalD,
}

export class Jit {
  /** Counts the times the code was thrown away. */
  private epoch = 1;
  private spaces = 0;
  // Offsets of the code every block uses, and where blocks begin.
  private exit = 0;
  private readonly stubs: number[] = [];
  private canonicalS = 0;
  private canonicalD = 0;
  /** Constants of 16 bytes: which byte of a mask each byte is about; by SEW, its bit in it. */
  private spread = 0;
  private readonly maskBits: number[] = [];
  private first = 0;

  // The block being made.
  private code!: CodeSpace;
  private pc = 0;
  private next = 0;
  private length = 0;
  /** Whether the block has checked that the rounding mode is to nearest. */
  private frm = false;
  /** Float registers known to hold boxed singles. */
  private boxed = 0;
  /** What's known of the vector unit, and what vtype, vl and vstart are then (else a guess). */
  private vectorKnown = false;
  private typeKnown = false;
  private startKnown = false;
  private vtype = 0;
  private vl = 0;
  private vstart = 0;
  /** The vector instruction is. */
  private masked = false;
  /** The guards that led here. */
  private depth = 0;
  private tailCount = 0;
  private readonly tailKind: Tail[] = [];
  private readonly tailAt: number[] = [];
  private readonly tailPc: number[] = [];
  private readonly tailArg: number[] = [];
  /** Where it goes on: from within its instruction, and after it. */
  private readonly tailBack: number[] = [];
  private readonly tailAfter: number[] = [];

  /** Blocks translated, instructions in them, and times the code was thrown away. */
  blocks = 0;
  instructions = 0;
  flushes = 0;

  constructor(
    private readonly memory: HostMemory,
    private readonly guest: HostMemory,
    /** Calls the code at an address as int32_t f(void *). */
    private readonly call: (lo: number, hi: number, argLo: number, argHi: number) => number,
  ) {
    a.begin(memory);
    this.prologue();
  }

  // ------------------------------------------------------------ common code

  private prologue(): void {
    // int32_t entry(context): goes to CTX_RESUME.
    a.push(RBP);
    a.mov(RBP, RSP);
    a.push(RBX);
    a.push(R12);
    a.push(R13);
    a.push(R14);
    a.push(R15);
    a.lea(R15, RDI, BIAS);
    a.stmxcsr(ctx(CTX_HOST_MXCSR));
    a.ldmxcsr(ctx(CTX_MXCSR));
    a.leaRip(RAX, 0);
    a.mov32(RCX, ctx(CTX_RESUME));
    a.alu(Alu.Add, RAX, RCX);
    for (let r = 1; r < 32; r++) if (PINNED[r] >= 0) a.mov(PINNED[r], ctx(CTX_X + 8 * r));
    a.jmpOperand(RAX);
    // With What in eax.
    this.exit = a.pos;
    for (let r = 1; r < 32; r++) if (PINNED[r] >= 0) a.store(ctx(CTX_X + 8 * r), PINNED[r]);
    a.stmxcsr(ctx(CTX_MXCSR));
    a.ldmxcsr(ctx(CTX_HOST_MXCSR));
    a.pop(R15);
    a.pop(R14);
    a.pop(R13);
    a.pop(R12);
    a.pop(RBX);
    a.pop(RBP);
    a.ret();
    // Called: CTX_RESUME is the offset of what follows the call, CTX_ADDR rax.
    for (const what of [What.Miss, What.Interpret, What.Chain, What.Guard, What.Fuel, What.Ecall]) {
      this.stubs[what] = a.pos;
      a.pop(RCX);
      a.store(ctx(CTX_ADDR), RAX);
      a.leaRip(RDX, 0);
      a.alu(Alu.Sub, RCX, RDX);
      a.store32(ctx(CTX_RESUME), RCX);
      a.movImm(RAX, what);
      a.jmp(this.exit);
    }
    // Jumped to. What isn't in its place in the jump cache may be in its other one.
    for (const what of [What.Lookup, What.FuelAt]) {
      this.stubs[what] = a.pos;
      if (what === What.Lookup) {
        a.mov32(RCX, RAX);
        a.mov32(RDX, RAX);
        a.shiftImm(Sh.Shr, RCX, 12, false);
        a.alu32(Alu.Xor, RCX, RDX);
        a.aluImm(Alu.And, RCX, (JUMP_ENTRIES - 1) << 1, false);
        a.aluImm(Alu.Xor, RCX, 2, false);
        a.aluIndex(Alu.Cmp, RAX, RCX, 3, CTX_JUMPS);
        const not = a.jccLater(Cc.Ne);
        a.jmpIndex(RCX, 3, CTX_JUMPS + 8);
        a.land(not);
      }
      a.store(ctx(CTX_ADDR), RAX);
      a.movImm(RAX, what);
      a.jmp(this.exit);
    }
    while (a.pos & 7) a.u8(0xcc);
    this.canonicalD = a.pos;
    a.u32(0);
    a.u32(0x7ff80000);
    this.canonicalS = a.pos;
    a.u32(0x7fc00000);
    a.u32(0);
    while (a.pos & 15) a.u8(0);
    this.spread = a.pos;
    for (let i = 0; i < 16; i++) a.u8(i >> 3);
    for (let size = 0; size < 4; size++) {
      this.maskBits.push(a.pos);
      for (let i = 0; i < 16; i++) a.u8(i % (1 << size) === 0 ? 1 << ((i >> size) & 7) : 0);
    }
    this.first = a.pos;
  }

  // ------------------------------------------------------------ running

  /** Runs a hart for about `count` instructions, as interpret() does. */
  run(cpu: Cpu, count: number): Exit {
    const c = cpu.ctx;
    const context = cpu.context;
    const lo = context.memory.lo + context.offset;
    const argLo = lo >>> 0;
    const argHi = context.memory.hi + (lo >= 4294967296 ? 1 : 0);
    const bytes = this.memory.bytes;
    c[CTX_FUEL >> 2] = count;
    if (c[CTX_MXCSR >> 2] === 0) c[CTX_MXCSR >> 2] = 0x1f80;
    let resume = 0;
    for (;;) {
      cpu.sync();
      if (cpu.epoch !== this.epoch) {
        cpu.epoch = this.epoch;
        c.fill(-1, CTX_JUMPS >> 2, CTX_BYTES >> 2);
        resume = 0;
      }
      if (resume === 0) {
        resume = this.find(cpu, cpu.pc);
        if (resume === 0) {
          // It can't be fetched: let the interpreter say so.
          const e = interpret(cpu, 1);
          if (e !== Exit.Fuel) return e;
          continue;
        }
        // (The code may have been thrown away to make room.)
        if (cpu.epoch !== this.epoch) continue;
      }
      c[CTX_RESUME >> 2] = resume;
      const what: What = this.call(this.memory.lo, this.memory.hi, argLo, argHi);
      const flags = c[CTX_MXCSR >> 2] & 0x3d;
      if (flags !== 0) {
        c[CTX_FFLAGS >> 2] |= FLAGS[flags];
        c[CTX_MXCSR >> 2] &= ~0x3f;
      }
      const at = c[CTX_RESUME >> 2];
      switch (what) {
        case What.Miss: {
          const pc = word(bytes, at);
          const info = word(bytes, at + 4);
          const addr = c[CTX_ADDR >> 2] >>> 0;
          const high = c[(CTX_ADDR >> 2) + 1];
          const access = info & MISS_WRITE ? Access.Write : Access.Read;
          const size = info & 0xff;
          if (high !== 0 && !(info & MISS_ATOMIC)) {
            cpu.pc = pc >>> 0;
            cpu.fail(addr, high, access, Fault.Unmapped);
            return Exit.Fault;
          }
          if ((addr & 4095) + size > 4096 || (info & MISS_ATOMIC && (addr & (size - 1)) !== 0) || high !== 0) {
            // Across pages, or misaligned where it mustn't be.
            cpu.pc = pc >>> 0;
            const e = interpret(cpu, 1);
            if (e !== Exit.Fuel) return e;
            resume = info & MISS_FIRST ? 0 : at + 13;
            break;
          }
          const frame = translate(cpu, addr, access);
          if (frame === 0) {
            cpu.pc = pc >>> 0;
            return Exit.Fault;
          }
          this.fill(c, info & MISS_WRITE ? CTX_TLB_WRITE : CTX_TLB_READ, addr, frame);
          resume = at + 8;
          break;
        }
        case What.Interpret: {
          cpu.pc = word(bytes, at) >>> 0;
          const info = word(bytes, at + 4);
          const e = interpret(cpu, info & 0xffff);
          if (e !== Exit.Fuel) return e;
          resume = info & INTERPRET_LOOKUP ? 0 : at + 8;
          break;
        }
        case What.Chain: {
          const target = word(bytes, at) >>> 0;
          const site = word(bytes, at + 4);
          const number = word(bytes, at + 8);
          cpu.pc = target;
          const epoch = this.epoch;
          resume = this.find(cpu, target);
          if (resume !== 0 && this.epoch === epoch && this.code.number === number) a.patch32(site, resume - (site + 4));
          break;
        }
        case What.Guard: {
          const pc = word(bytes, at) >>> 0;
          const site = word(bytes, at + 4);
          const number = word(bytes, at + 8);
          const depth = word(bytes, at + 12);
          cpu.pc = pc;
          const epoch = this.epoch;
          this.depth = depth;
          resume = this.find(cpu, pc, true);
          this.depth = 0;
          if (resume !== 0 && this.epoch === epoch && this.code.number === number) a.patch32(site, resume - (site + 4));
          break;
        }
        case What.Lookup: {
          const target = c[CTX_ADDR >> 2] >>> 0;
          cpu.pc = target;
          if (c[(CTX_ADDR >> 2) + 1] !== 0) {
            cpu.fail(target, c[(CTX_ADDR >> 2) + 1], Access.Exec, Fault.Unmapped);
            return Exit.Fault;
          }
          resume = this.find(cpu, target);
          if (resume !== 0 && cpu.epoch === this.epoch) {
            const i = (CTX_JUMPS >> 2) + (((target >>> 1) & (JUMP_ENTRIES - 1)) << 2);
            if (c[i] !== -1 && c[i + 1] === 0) {
              // What's in its place goes to its other one.
              const j = (CTX_JUMPS >> 2) + (((((c[i] ^ (c[i] >>> 12)) >>> 1) & (JUMP_ENTRIES - 1)) ^ 1) << 2);
              c[j] = c[i];
              c[j + 1] = 0;
              c[j + 2] = c[i + 2];
              c[j + 3] = c[i + 3];
            }
            const code = this.memory.lo + resume;
            c[i] = target;
            c[i + 1] = 0;
            c[i + 2] = code >>> 0;
            c[i + 3] = this.memory.hi + (code >= 4294967296 ? 1 : 0);
          }
          break;
        }
        case What.Fuel:
          cpu.pc = word(bytes, at) >>> 0;
          return Exit.Fuel;
        case What.FuelAt:
          cpu.pc = c[CTX_ADDR >> 2] >>> 0;
          if (c[(CTX_ADDR >> 2) + 1] !== 0) {
            cpu.fail(cpu.pc, c[(CTX_ADDR >> 2) + 1], Access.Exec, Fault.Unmapped);
            return Exit.Fault;
          }
          return Exit.Fuel;
        default:
          cpu.pc = word(bytes, at) >>> 0;
          return Exit.Ecall;
      }
    }
  }

  /** Makes accesses to the page at `addr` go to `frame`. */
  private fill(c: Int32Array, table: number, addr: number, frame: number): void {
    const i = (table >> 2) + (((addr >>> 12) & (CACHE_ENTRIES - 1)) << 2);
    const page = addr & -4096;
    // The host's address minus the guest's.
    const d = this.guest.lo + frame * PAGE - (page >>> 0);
    c[i] = page;
    c[i + 1] = 0;
    c[i + 2] = d | 0;
    c[i + 3] = (this.guest.hi + Math.floor(d / 4294967296)) | 0;
  }

  // ------------------------------------------------------------ finding blocks

  /** The offset of the block at `pc`, made if there is none yet (or `anew`); 0 if its code can't be read. */
  private find(cpu: Cpu, pc: number, anew = false): number {
    const space = cpu.space;
    const m = space.find(pc);
    if (m === null || (m.prot & PROT_EXEC) === 0) return 0;
    let code = m.code as CodeSpace | null;
    if (code === null || code.epoch !== this.epoch) code = this.spaceOf(m);
    this.code = code;
    return (anew ? 0 : code.get(pc)) || this.translate(cpu, pc);
  }

  private spaceOf(m: Mapping): CodeSpace {
    const share = m.source !== null && !m.shared && !m.modified ? m.source : null;
    const key = `${m.start}:${m.end}:${m.offset}`;
    if (share !== null && share.code !== undefined) {
      const known = share.code.get(key) as CodeSpace | undefined;
      if (known !== undefined && known.epoch === this.epoch) {
        m.code = known;
        return known;
      }
    }
    const code = new CodeSpace(++this.spaces, this.epoch, m.start, m.end);
    if (share !== null) (share.code ??= new Map()).set(key, code);
    m.code = code;
    return code;
  }

  /** Throws all code away. */
  private flush(): void {
    this.epoch++;
    this.flushes++;
    a.seek(this.first);
  }

  // ------------------------------------------------------------ blocks

  private translate(cpu: Cpu, pc: number): number {
    const space = cpu.space;
    if (a.room() < BLOCK_ROOM) {
      this.flush();
      this.code = this.spaceOf(space.find(pc)!);
    }
    const code = this.code;
    const u16 = space.pool.u16;
    const start = a.pos;
    this.length = 0;
    this.frm = false;
    this.boxed = 0;
    this.tailCount = 0;
    this.vectorKnown = this.typeKnown = this.startKnown = false;
    this.vtype = cpu.ctx[CTX_VTYPE >> 2];
    this.vl = cpu.ctx[CTX_VL >> 2];
    this.vstart = cpu.ctx[CTX_VSTART >> 2];
    let page = -1;
    let base = 0;
    // Where the last call to interpret something has its words, if nothing came after it.
    let call = 0;
    let open = true;
    while (open && this.length < MAX_INSTRUCTIONS) {
      // Past the end of the mapping, or what can't be read: another block's business.
      if (pc >>> 12 !== page) {
        if (pc >= code.end) break;
        const frame = space.touch(pc, Access.Exec);
        if (frame < 0) break;
        page = pc >>> 12;
        base = frame << 11;
      }
      let ins = u16[base + ((pc & 4095) >>> 1)];
      let next = pc + 2;
      if ((ins & 3) === 3) {
        next = pc + 4;
        if ((pc & 4095) === 4094) {
          if (pc + 2 >= code.end) break;
          const frame = space.touch(pc + 2, Access.Exec);
          if (frame < 0) break;
          ins |= u16[frame << 11] << 16;
        } else ins |= u16[base + ((pc & 4095) >>> 1) + 1] << 16;
      } else ins = EXPANDED[ins];
      if (this.length === 0 && code.get(pc) === 0) code.set(pc, start);
      this.length++;
      this.pc = pc;
      this.next = next;
      const tails = this.tailCount;
      if (ends(ins)) {
        this.jump(ins);
        open = false;
      } else if (this.instruction(ins)) {
        for (let i = tails; i < this.tailCount; i++) this.tailAfter[i] = a.pos;
        call = 0;
      } else {
        this.boxed = 0;
        if (changesVector(ins)) this.vectorKnown = this.typeKnown = false;
        if (call === 0) {
          a.call(this.stubs[What.Interpret]);
          call = a.pos;
          a.u32(pc);
          a.u32(1);
        } else a.patch32(call + 4, word(a.bytes, call + 4) + 1);
        if (changesMode(ins)) {
          a.patch32(call + 4, word(a.bytes, call + 4) | INTERPRET_LOOKUP);
          open = false;
        }
      }
      pc = next;
    }
    if (this.length === 0) return 0;
    if (open) this.jumpTo(pc);
    this.tails();
    this.blocks++;
    this.instructions += this.length;
    return start;
  }

  private jump(ins: number): void {
    const rd = (ins >>> 7) & 31;
    if (ins === 0x73) {
      a.call(this.stubs[What.Ecall]);
      a.u32(this.pc);
      return;
    }
    if (((ins >>> 2) & 31) === 27) {
      if (rd !== 0) this.constant(rd, this.next | 0, 0);
      this.jumpTo((this.pc + immJ(ins)) >>> 0);
      return;
    }
    this.address((ins >>> 15) & 31, immI(ins));
    a.aluImm(Alu.And, RAX, -2);
    if (rd !== 0) this.constant(rd, this.next | 0, 0);
    this.computed();
  }

  /** Jumps to the address in rax. */
  private computed(): void {
    a.aluImm(Alu.Sub, ctx(CTX_FUEL), this.length, false);
    a.jcc(Cc.S, this.stubs[What.FuelAt]);
    a.mov32(RCX, RAX);
    a.aluImm(Alu.And, RCX, (JUMP_ENTRIES - 1) << 1, false);
    a.aluIndex(Alu.Cmp, RAX, RCX, 3, CTX_JUMPS);
    a.jcc(Cc.Ne, this.stubs[What.Lookup]);
    a.jmpIndex(RCX, 3, CTX_JUMPS + 8);
  }

  /** Jumps to a known address. */
  private jumpTo(target: number): void {
    if (target < this.code.start || target >= this.code.end) {
      a.movU32(RAX, target | 0);
      this.computed();
      return;
    }
    if (target <= this.pc) {
      // Back: the block's instructions are counted.
      a.aluImm(Alu.Sub, ctx(CTX_FUEL), this.length, false);
      this.tail(Tail.Fuel, a.jccLater(Cc.S), target, 0);
    }
    const to = this.code.get(target);
    if (to !== 0) a.jmp(to);
    else this.tail(Tail.Chain, a.jmpLater(), target, 0);
  }

  /** Jumps to a known address if `cc`. */
  private branchTo(cc: Cc, target: number): void {
    if (target < this.code.start || target >= this.code.end || target <= this.pc) {
      const over = a.jccLater(cc ^ 1);
      this.jumpTo(target);
      a.land(over);
      return;
    }
    const to = this.code.get(target);
    if (to !== 0) a.jcc(cc, to);
    else this.tail(Tail.Chain, a.jccLater(cc), target, 0);
  }

  /** Something for after the block's code, for the jump at `at` to come to. */
  private tail(kind: Tail, at: number, arg: number, back: number): void {
    const i = this.tailCount++;
    this.tailKind[i] = kind;
    this.tailAt[i] = at;
    this.tailPc[i] = this.pc;
    this.tailArg[i] = arg;
    this.tailBack[i] = back;
    this.tailAfter[i] = 0;
  }
  /** Leaves the instruction to the interpreter if `cc`. */
  private interpretIf(cc: Cc): void {
    this.tail(Tail.Interpret, a.jccLater(cc), 0, 0);
  }

  private tails(): void {
    for (let i = 0; i < this.tailCount; i++) {
      const at = this.tailAt[i];
      a.land(at);
      switch (this.tailKind[i]) {
        case Tail.Miss:
          a.call(this.stubs[What.Miss]);
          a.u32(this.tailPc[i]);
          a.u32(this.tailArg[i]);
          a.jmp(this.tailBack[i]);
          a.jmp(this.tailAfter[i]);
          break;
        case Tail.Interpret:
          a.call(this.stubs[What.Interpret]);
          a.u32(this.tailPc[i]);
          a.u32(1);
          a.jmp(this.tailAfter[i]);
          break;
        case Tail.InterpretLookup:
          a.call(this.stubs[What.Interpret]);
          a.u32(this.tailPc[i]);
          a.u32(1 | INTERPRET_LOOKUP);
          break;
        case Tail.Chain:
          a.call(this.stubs[What.Chain]);
          a.u32(this.tailArg[i]);
          a.u32(at);
          a.u32(this.code.number);
          break;
        case Tail.Guard:
          a.call(this.stubs[What.Guard]);
          a.u32(this.tailPc[i]);
          a.u32(at);
          a.u32(this.code.number);
          a.u32(this.tailArg[i]);
          break;
        case Tail.Fuel:
          a.call(this.stubs[What.Fuel]);
          a.u32(this.tailArg[i]);
          break;
        case Tail.CanonicalS:
          a.sseRip(0xf3, MOVS_LOAD, 0, this.canonicalS);
          a.jmp(this.tailBack[i]);
          break;
        case Tail.CanonicalD:
          a.sseRip(0xf2, MOVS_LOAD, 0, this.canonicalD);
          a.jmp(this.tailBack[i]);
          break;
      }
    }
  }

  // ------------------------------------------------------------ registers

  /** Loads register `r` into a host register. */
  private into(host: number, r: number): void {
    if (r === 0) a.movImm(host, 0);
    else a.mov(host, xreg(r));
  }
  /** The low 32 bits, zero-extended. */
  private into32(host: number, r: number): void {
    if (r === 0) a.movImm(host, 0);
    else a.mov32(host, xreg(r));
  }
  /** A host register that has register `r`: its own, or `scratch`. */
  private host(r: number, scratch: number): number {
    const h = PINNED[r];
    if (h >= 0) return h;
    this.into(scratch, r);
    return scratch;
  }
  /** Where to compute register `rd`: its host register or rax. Then done(). */
  private dest(rd: number): number {
    const h = PINNED[rd];
    return h >= 0 ? h : RAX;
  }
  /** Register `rd` is what's in `host`. */
  private done(rd: number, host: number): void {
    if (rd !== 0) a.store(xreg(rd), host);
  }
  private constant(rd: number, lo: number, hi: number): void {
    const h = PINNED[rd];
    if (h >= 0) a.mov64(h, lo, hi);
    else if (hi === lo >> 31) a.movImm(xreg(rd), lo);
    else {
      // (Not rax, where a jump's target may be.)
      a.mov64(RCX, lo, hi);
      a.store(xreg(rd), RCX);
    }
  }
  private move(rd: number, rs: number): void {
    if (rs === 0) this.constant(rd, 0, 0);
    else if (rd !== rs) this.done(rd, this.host(rs, RAX));
  }
  /** rax = register rs1 + imm. */
  private address(rs1: number, imm: number): void {
    if (rs1 === 0) return a.mov64(RAX, imm, imm >> 31);
    const h = PINNED[rs1];
    if (h >= 0) {
      if (imm === 0) a.mov(RAX, h);
      else a.lea(RAX, h, imm);
      return;
    }
    a.mov(RAX, xreg(rs1));
    if (imm !== 0) a.aluImm(Alu.Add, RAX, imm);
  }

  // ------------------------------------------------------------ memory

  /**
   * Makes rax the host's address of the `size` bytes at register rs1 + imm
   * (rcx and rdx change too), or misses.
   */
  private access(rs1: number, imm: number, size: number, flags: number): void {
    const again = a.pos;
    this.address(rs1, imm);
    const table = flags & MISS_WRITE ? CTX_TLB_WRITE : CTX_TLB_READ;
    a.mov32(RCX, RAX);
    a.shiftImm(Sh.Shr, RCX, 8, false);
    a.aluImm(Alu.And, RCX, (CACHE_ENTRIES - 1) << 4, false);
    // All of it in the page, or no match; aligned as well, if atomic.
    if (size === 1 || flags & MISS_ATOMIC) a.mov(RDX, RAX);
    else a.lea(RDX, RAX, size - 1);
    a.aluImm(Alu.And, RDX, flags & MISS_ATOMIC ? -4096 | (size - 1) : -4096);
    a.aluIndex(Alu.Cmp, RDX, RCX, 0, table);
    this.tail(Tail.Miss, a.jccLater(Cc.Ne), size | flags, again);
    a.aluIndex(Alu.Add, RAX, RCX, 0, table + 8);
  }

  private load(ins: number): boolean {
    const f3 = (ins >>> 12) & 7;
    const rd = (ins >>> 7) & 31;
    if (f3 === 7) return false;
    this.access((ins >>> 15) & 31, immI(ins), 1 << (f3 & 3), 0);
    const d = this.dest(rd);
    a.loadAt(d, RAX, f3 === 0 ? 0x0fbe : f3 === 1 ? 0x0fbf : f3 === 2 ? 0x63 : f3 === 4 ? 0x0fb6 : f3 === 5 ? 0x0fb7 : 0x8b, f3 < 4);
    this.done(rd, d);
    return true;
  }
  private save(ins: number): boolean {
    const f3 = (ins >>> 12) & 7;
    if (f3 > 3) return false;
    const rs2 = (ins >>> 20) & 31;
    this.access((ins >>> 15) & 31, immS(ins), 1 << f3, MISS_WRITE);
    a.storeAt(RAX, this.host(rs2, RCX), 1 << f3);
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
      a.loadAt(RDX, RAX, wide ? 0x8b : 0x63, true);
      this.into(RAX, rs1);
      a.store32(ctx(CTX_RESERVED), RAX);
      a.movMem32(ctx(CTX_RESERVED_VALID), 1);
      this.done(rd, RDX);
      return true;
    }
    if (f5 === 3) {
      this.into(RAX, rs1);
      a.aluImm(Alu.Cmp, ctx(CTX_RESERVED_VALID), 1, false);
      const no = a.jccLater(Cc.Ne);
      a.alu32(Alu.Cmp, RAX, ctx(CTX_RESERVED));
      const no2 = a.jccLater(Cc.Ne);
      this.access(rs1, 0, size, MISS_WRITE | MISS_ATOMIC);
      a.storeAt(RAX, this.host(rs2, RCX), size);
      a.movMem32(ctx(CTX_RESERVED_VALID), 0);
      if (rd !== 0) this.constant(rd, 0, 0);
      const end = a.jmpLater();
      a.land(no);
      a.land(no2);
      // (A misaligned address would fail before that, but never made a reservation either.)
      a.movMem32(ctx(CTX_RESERVED_VALID), 0);
      if (rd !== 0) this.constant(rd, 1, 0);
      a.land(end);
      return true;
    }
    if (f5 !== 1 && (f5 & 3) !== 0) return false;
    this.access(rs1, 0, size, MISS_WRITE | MISS_ATOMIC);
    // rdx: what's there; rcx: the operand, then the result.
    a.loadAt(RDX, RAX, wide ? 0x8b : 0x63, true);
    if (rs2 === 0) a.movImm(RCX, 0);
    else if (wide) a.mov(RCX, xreg(rs2));
    else a.movsxd(RCX, xreg(rs2));
    switch (f5) {
      case 0x01:
        break;
      case 0x00:
        a.alu(Alu.Add, RCX, RDX);
        break;
      case 0x04:
        a.alu(Alu.Xor, RCX, RDX);
        break;
      case 0x0c:
        a.alu(Alu.And, RCX, RDX);
        break;
      case 0x08:
        a.alu(Alu.Or, RCX, RDX);
        break;
      default:
        // Takes what's there if that's already the lesser, or the greater.
        a.alu(Alu.Cmp, RDX, RCX);
        a.cmov(f5 === 0x10 ? Cc.L : f5 === 0x14 ? Cc.G : f5 === 0x18 ? Cc.B : Cc.A, RCX, RDX);
    }
    a.storeAt(RAX, RCX, size);
    this.done(rd, RDX);
    return true;
  }

  // ------------------------------------------------------------ instructions

  /** Emits an instruction that doesn't end a block; false, having emitted nothing, if it's the interpreter's. */
  private instruction(ins: number): boolean {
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
        a.loadAt(RCX, RAX, 0x8b, f3 === 3);
        if (f3 === 3) {
          a.store(freg(rd), RCX);
          this.boxed &= ~(1 << rd);
        } else this.single(rd, RCX);
        return true;
      }
      case 9: {
        // fsw, fsd
        const f3 = (ins >>> 12) & 7;
        if (f3 === 0 || f3 > 4) return this.vector(ins);
        if (f3 !== 2 && f3 !== 3) return false;
        this.access(rs1, immS(ins), 1 << f3, MISS_WRITE);
        a.movSized(RCX, freg((ins >>> 20) & 31), f3 === 3);
        a.storeAt(RAX, RCX, 1 << f3);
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
          a.mov32(d, ctx(CTX_VL));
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
    this.compare(rs1, rs2);
    this.branchTo(f3 === 0 ? Cc.E : f3 === 1 ? Cc.Ne : f3 === 4 ? Cc.L : f3 === 5 ? Cc.Ge : f3 === 6 ? Cc.B : Cc.Ae, target);
    return true;
  }

  /** Compares two registers, for a condition (rax may change). */
  private compare(rs1: number, rs2: number): void {
    if (rs2 === 0) {
      if (rs1 === 0) {
        a.movImm(RAX, 0);
        a.test(RAX, RAX);
      } else if (PINNED[rs1] >= 0) a.test(PINNED[rs1], PINNED[rs1]);
      else a.aluImm(Alu.Cmp, xreg(rs1), 0);
      return;
    }
    a.alu(Alu.Cmp, this.host(rs1, RAX), xreg(rs2));
  }
  /** rd = whether the condition holds. */
  private flag(rd: number, cc: Cc): void {
    a.setcc(cc, RAX);
    const d = this.dest(rd);
    a.extend(d, RAX, 0xb6);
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
        else if (rd === rs1) a.aluImm(Alu.Add, xreg(rd), imm);
        else {
          this.address2(d, rs1, imm);
          this.done(rd, d);
        }
        return true;
      case 2:
      case 3:
        if (rs1 === 0) this.constant(rd, f3 === 2 ? (0 < imm ? 1 : 0) : imm !== 0 ? 1 : 0, 0);
        else {
          if (imm === 0 && PINNED[rs1] >= 0) a.test(PINNED[rs1], PINNED[rs1]);
          else a.aluImm(Alu.Cmp, xreg(rs1), imm);
          this.flag(rd, f3 === 2 ? Cc.L : Cc.B);
        }
        return true;
      case 4:
      case 6:
      case 7:
        if (rd === rs1) a.aluImm(f3 === 4 ? Alu.Xor : f3 === 6 ? Alu.Or : Alu.And, xreg(rd), imm);
        else {
          this.into(d, rs1);
          a.aluImm(f3 === 4 ? Alu.Xor : f3 === 6 ? Alu.Or : Alu.And, d, imm);
          this.done(rd, d);
        }
        return true;
      case 1:
        if (top === 0x18) {
          if (rs1 === 0) {
            this.into(RCX, 0);
            this.bits(d, RCX, k, true);
          } else this.bits(d, xreg(rs1), k, true);
          this.done(rd, d);
          return true;
        }
        this.into(d, rs1);
        if (top === 0) {
          if (k !== 0) a.shiftImm(Sh.Shl, d, k);
        } else a.bitImm(top === 0x0a ? 5 : top === 0x12 ? 6 : 7, d, k);
        this.done(rd, d);
        return true;
      default:
        if (top === 0x0a) {
          // orc.b: which bytes are 0, twice.
          this.into(RAX, rs1);
          a.sse(0x66, 0x6e, 0, RAX, true);
          a.sse(0x66, 0xef, 1, 1);
          a.sse(0x66, 0x74, 0, 1);
          a.sse(0x66, 0x74, 0, 1);
          a.sse(0x66, 0x7e, 0, d, true);
          this.done(rd, d);
          return true;
        }
        this.into(d, rs1);
        if (top === 0x1a) a.bswap(d);
        else if (top === 0x12) {
          a.shiftImm(Sh.Shr, d, k);
          a.aluImm(Alu.And, d, 1, false);
        } else if (k !== 0) a.shiftImm(top === 0 ? Sh.Shr : top === 0x10 ? Sh.Sar : Sh.Ror, d, k);
        this.done(rd, d);
        return true;
    }
  }
  /** d = register rs1 + imm. */
  private address2(d: number, rs1: number, imm: number): void {
    const h = PINNED[rs1];
    if (h >= 0) a.lea(d, h, imm);
    else {
      a.mov(d, xreg(rs1));
      a.aluImm(Alu.Add, d, imm);
    }
  }
  /** Zbb's one-operand instructions, by their number: clz, ctz, cpop, -, sext.b, sext.h. */
  private bits(d: number, o: number, k: number, wide: boolean): void {
    if (k === 0) a.count(0xbd, d, o, wide);
    else if (k === 1) a.count(0xbc, d, o, wide);
    else if (k === 2) a.count(0xb8, d, o, wide);
    else a.extend(d, o, k === 4 ? 0xbe : 0xbf);
  }

  private op(rd: number, rs1: number, rs2: number, f3: number, f7: number): boolean {
    const key = (f7 << 3) | f3;
    switch (key) {
      case 0:
      case 4:
      case 6:
      case 7:
      case 0x20 << 3:
        if (rd !== 0) this.alu(key === 0 ? Alu.Add : key === 4 ? Alu.Xor : key === 6 ? Alu.Or : key === 7 ? Alu.And : Alu.Sub, rd, rs1, rs2);
        return true;
      case 1:
      case 5:
      case (0x20 << 3) | 5:
        if (rd !== 0) this.shift(key === 1 ? Sh.Shl : key === 5 ? Sh.Shr : Sh.Sar, rd, rs1, rs2, true);
        return true;
      case 2:
      case 3:
        if (rd === 0) return true;
        if (rs1 === 0) {
          // sgtz, snez
          if (rs2 === 0) this.constant(rd, 0, 0);
          else {
            this.compare(rs2, 0);
            this.flag(rd, f3 === 2 ? Cc.G : Cc.Ne);
          }
        } else if (rs2 === 0) {
          if (f3 === 3) this.constant(rd, 0, 0);
          else {
            this.compare(rs1, 0);
            this.flag(rd, Cc.L);
          }
        } else {
          this.compare(rs1, rs2);
          this.flag(rd, f3 === 2 ? Cc.L : Cc.B);
        }
        return true;
      case (1 << 3) | 0: {
        if (rd === 0) return true;
        if (rs1 === 0 || rs2 === 0) {
          this.constant(rd, 0, 0);
          return true;
        }
        const d = this.dest(rd);
        if (d === xreg(rs2)) a.imul(d, xreg(rs1));
        else {
          this.into(d, rs1);
          a.imul(d, xreg(rs2));
        }
        this.done(rd, d);
        return true;
      }
      case (1 << 3) | 1:
      case (1 << 3) | 2:
      case (1 << 3) | 3:
        if (rd === 0) return true;
        this.into(RAX, rs1);
        this.into(RCX, rs2);
        a.unary(f3 === 1 ? 5 : 4, RCX);
        if (f3 === 2) {
          // Signed times unsigned: less the other, if the signed one is negative.
          this.into(RAX, rs1);
          a.shiftImm(Sh.Sar, RAX, 63);
          a.alu(Alu.And, RAX, RCX);
          a.alu(Alu.Sub, RDX, RAX);
        }
        this.done(rd, RDX);
        return true;
      case (1 << 3) | 4:
      case (1 << 3) | 5:
      case (1 << 3) | 6:
      case (1 << 3) | 7:
        if (rd !== 0) this.divide(rd, rs1, rs2, f3 & 3, true);
        return true;
      case (0x20 << 3) | 4: // xnor
        if (rd === 0) return true;
        this.into(RAX, rs1);
        if (rs2 !== 0) a.alu(Alu.Xor, RAX, xreg(rs2));
        a.unary(2, RAX);
        this.done(rd, RAX);
        return true;
      case (0x20 << 3) | 6: // orn
        if (rd === 0) return true;
        this.into(RAX, rs2);
        a.unary(2, RAX);
        if (rs1 !== 0) a.alu(Alu.Or, RAX, xreg(rs1));
        this.done(rd, RAX);
        return true;
      case (0x20 << 3) | 7: {
        if (rd === 0) return true;
        this.into(RCX, rs2);
        const d = this.dest(rd);
        if (rs1 === 0) a.movImm(d, 0);
        else a.andn(d, RCX, xreg(rs1));
        this.done(rd, d);
        return true;
      }
      case (0x05 << 3) | 4:
      case (0x05 << 3) | 5:
      case (0x05 << 3) | 6:
      case (0x05 << 3) | 7:
        if (rd === 0) return true;
        this.into(RAX, rs1);
        this.into(RCX, rs2);
        a.alu(Alu.Cmp, RAX, RCX);
        a.cmov(f3 === 4 ? Cc.G : f3 === 5 ? Cc.A : f3 === 6 ? Cc.L : Cc.B, RAX, RCX);
        this.done(rd, RAX);
        return true;
      case (0x10 << 3) | 2:
      case (0x10 << 3) | 4:
      case (0x10 << 3) | 6: {
        if (rd === 0) return true;
        if (rs1 === 0) {
          this.move(rd, rs2);
          return true;
        }
        const i = this.host(rs1, RCX);
        const b = this.host(rs2, RAX);
        const d = this.dest(rd);
        a.leaIndex(d, b, i, f3 >> 1);
        this.done(rd, d);
        return true;
      }
      case (0x14 << 3) | 1:
      case (0x24 << 3) | 1:
      case (0x34 << 3) | 1:
        if (rd === 0) return true;
        this.into(RAX, rs1);
        this.into(RCX, rs2);
        a.bitReg(f7 === 0x14 ? 0xab : f7 === 0x24 ? 0xb3 : 0xbb, RAX, RCX);
        this.done(rd, RAX);
        return true;
      case (0x24 << 3) | 5:
        if (rd === 0) return true;
        this.into(RAX, rs1);
        this.into(RCX, rs2);
        a.bitReg(0xa3, RAX, RCX);
        this.flag(rd, Cc.B);
        return true;
      case (0x30 << 3) | 1:
      case (0x30 << 3) | 5:
        if (rd === 0) return true;
        this.into(RAX, rs1);
        this.into(RCX, rs2);
        a.shiftCl(f3 === 1 ? Sh.Rol : Sh.Ror, RAX);
        this.done(rd, RAX);
        return true;
      case (0x07 << 3) | 5:
      case (0x07 << 3) | 7:
        if (rd === 0) return true;
        this.into(RAX, rs1);
        this.into(RCX, rs2);
        a.movImm(RDX, 0);
        a.test(RCX, RCX);
        a.cmov(f3 === 5 ? Cc.E : Cc.Ne, RAX, RDX);
        this.done(rd, RAX);
        return true;
    }
    return false;
  }

  private alu(op: Alu, rd: number, rs1: number, rs2: number): void {
    if (rs2 === 0) {
      if (op === Alu.And) this.constant(rd, 0, 0);
      else this.move(rd, rs1);
      return;
    }
    if (rs1 === 0) {
      if (op === Alu.And) this.constant(rd, 0, 0);
      else if (op !== Alu.Sub) this.move(rd, rs2);
      else {
        const d = this.dest(rd);
        this.into(d, rs2);
        a.unary(3, d);
        this.done(rd, d);
      }
      return;
    }
    const d = this.dest(rd);
    const o = xreg(rs2);
    if (d === o && rs1 !== rs2) {
      if (op === Alu.Sub) {
        a.unary(3, d);
        a.alu(Alu.Add, d, xreg(rs1));
      } else a.alu(op, d, xreg(rs1));
    } else if (op === Alu.Add && d !== xreg(rs1) && PINNED[rs1] >= 0 && PINNED[rs2] >= 0) a.leaIndex(d, PINNED[rs1], PINNED[rs2], 0);
    else {
      a.mov(d, xreg(rs1));
      a.alu(op, d, o);
    }
    this.done(rd, d);
  }

  private shift(op: Sh, rd: number, rs1: number, rs2: number, wide: boolean): void {
    const d = this.dest(rd);
    const n = this.host(rs2, RCX);
    if (rs1 === 0) a.movImm(d, 0);
    else a.shiftX(op, d, xreg(rs1), n, wide);
    if (!wide) a.movsxd(d, d);
    this.done(rd, d);
  }

  /** 0 div, 1 divu, 2 rem, 3 remu. */
  private divide(rd: number, rs1: number, rs2: number, op: number, wide: boolean): void {
    const signed = (op & 1) === 0;
    if (wide) {
      this.into(RAX, rs1);
      this.into(RCX, rs2);
    } else {
      this.into32(RAX, rs1);
      this.into32(RCX, rs2);
    }
    // By 0: -1, the dividend. By -1 (the quotient may not fit): its negative, 0.
    a.test(RCX, RCX, wide);
    const zero = a.jccLater(Cc.E);
    let minus = 0;
    if (signed) {
      a.aluImm(Alu.Cmp, RCX, -1, wide);
      minus = a.jccLater(Cc.E);
      a.cqo(wide);
      a.unary(7, RCX, wide);
    } else {
      a.movImm(RDX, 0);
      a.unary(6, RCX, wide);
    }
    if (op >= 2) a.mov(RAX, RDX);
    const end = a.jmpLater();
    let end2 = 0;
    if (signed) {
      a.land(minus);
      if (op === 0) a.unary(3, RAX, wide);
      else a.movImm(RAX, 0);
      end2 = a.jmpLater();
    }
    a.land(zero);
    if (op < 2) a.movImm(RAX, -1);
    a.land(end);
    if (signed) a.land(end2);
    if (!wide) a.movsxd(RAX, RAX);
    this.done(rd, RAX);
  }

  private opImm32(ins: number, rd: number, rs1: number, f3: number, imm: number): boolean {
    const f7 = ins >>> 25;
    const k = imm & 31;
    const d = this.dest(rd);
    if (f3 === 0) {
      if (rd === 0) return true;
      if (rs1 === 0) this.constant(rd, imm, imm >> 31);
      else if (imm === 0) {
        a.movsxd(d, xreg(rs1));
        this.done(rd, d);
      } else {
        a.mov32(RAX, xreg(rs1));
        a.aluImm(Alu.Add, RAX, imm, false);
        a.movsxd(d, RAX);
        this.done(rd, d);
      }
      return true;
    }
    if (f3 === 1 && ins >>> 26 === 2) {
      // slli.uw
      if (rd === 0) return true;
      this.into32(d, rs1);
      if ((imm & 63) !== 0) a.shiftImm(Sh.Shl, d, imm & 63);
      this.done(rd, d);
      return true;
    }
    if ((f3 === 1 && f7 === 0) || (f3 === 5 && (f7 === 0 || f7 === 0x20 || f7 === 0x30))) {
      if (rd === 0) return true;
      this.into32(RAX, rs1);
      if (k !== 0) a.shiftImm(f3 === 1 ? Sh.Shl : f7 === 0 ? Sh.Shr : f7 === 0x20 ? Sh.Sar : Sh.Ror, RAX, k, false);
      a.movsxd(d, RAX);
      this.done(rd, d);
      return true;
    }
    if (f3 === 1 && f7 === 0x30 && k < 3) {
      if (rd === 0) return true;
      this.into32(RCX, rs1);
      this.bits(d, RCX, k, false);
      this.done(rd, d);
      return true;
    }
    return false;
  }

  private op32(rd: number, rs1: number, rs2: number, f3: number, f7: number): boolean {
    const d = this.dest(rd);
    switch ((f7 << 3) | f3) {
      case 0:
      case 0x20 << 3:
        if (rd === 0) return true;
        this.into32(RAX, rs1);
        if (rs2 !== 0) a.alu32(f7 === 0 ? Alu.Add : Alu.Sub, RAX, xreg(rs2));
        a.movsxd(d, RAX);
        this.done(rd, d);
        return true;
      case 1:
      case 5:
      case (0x20 << 3) | 5:
        if (rd !== 0) this.shift(f3 === 1 ? Sh.Shl : f7 === 0 ? Sh.Shr : Sh.Sar, rd, rs1, rs2, false);
        return true;
      case (1 << 3) | 0:
        if (rd === 0) return true;
        this.into32(RAX, rs1);
        this.into32(RCX, rs2);
        a.imul(RAX, RCX, false);
        a.movsxd(d, RAX);
        this.done(rd, d);
        return true;
      case (1 << 3) | 4:
      case (1 << 3) | 5:
      case (1 << 3) | 6:
      case (1 << 3) | 7:
        if (rd !== 0) this.divide(rd, rs1, rs2, f3 & 3, false);
        return true;
      case (0x30 << 3) | 1:
      case (0x30 << 3) | 5:
        if (rd === 0) return true;
        this.into32(RAX, rs1);
        this.into32(RCX, rs2);
        a.shiftCl(f3 === 1 ? Sh.Rol : Sh.Ror, RAX, false);
        a.movsxd(d, RAX);
        this.done(rd, d);
        return true;
      case (4 << 3) | 4:
        // zext.h
        if (rs2 !== 0) return false;
        if (rd === 0) return true;
        this.into32(RAX, rs1);
        a.extend(d, RAX, 0xb7);
        this.done(rd, d);
        return true;
      case (4 << 3) | 0:
      case (0x10 << 3) | 2:
      case (0x10 << 3) | 4:
      case (0x10 << 3) | 6: {
        // add.uw, sh1add.uw, sh2add.uw, sh3add.uw
        if (rd === 0) return true;
        this.into32(RCX, rs1);
        if (rs2 === 0) {
          if (f3 !== 0) a.shiftImm(Sh.Shl, RCX, f3 >> 1);
          this.done(rd, RCX);
        } else {
          a.leaIndex(d, this.host(rs2, RAX), RCX, f3 >> 1);
          this.done(rd, d);
        }
        return true;
      }
    }
    return false;
  }

  // ------------------------------------------------------------ floating point

  /** Float register rd is the single in the low half of a host register. */
  private single(rd: number, host: number): void {
    a.store32(freg(rd), host);
    if ((this.boxed & (1 << rd)) === 0) a.movMem32(freg(rd) + 4, -1);
    this.boxed |= 1 << rd;
  }
  /** Float register rd is what's in xmm0. */
  private result(rd: number, double: boolean): void {
    a.sse(double ? 0xf2 : 0xf3, MOVS_STORE, 0, freg(rd));
    if (double) this.boxed &= ~(1 << rd);
    else {
      if ((this.boxed & (1 << rd)) === 0) a.movMem32(freg(rd) + 4, -1);
      this.boxed |= 1 << rd;
    }
  }
  /** Leaves it to the interpreter if a single isn't boxed (after which it still isn't). */
  private needSingle(rs: number): void {
    if (this.boxed & (1 << rs)) return;
    a.aluImm(Alu.Cmp, freg(rs) + 4, -1, false);
    this.interpretIf(Cc.Ne);
  }
  /** Whether an instruction with rounding mode `rm` can be done here; checks frm where that's it. */
  private rounds(rm: number): boolean {
    return rm === 0 || rm === 7;
  }
  private checkFrm(rm: number): void {
    if (rm !== 7 || this.frm) return;
    a.aluImm(Alu.Cmp, ctx(CTX_FRM), 0, false);
    this.tail(Tail.InterpretLookup, a.jccLater(Cc.Ne), 0, 0);
    this.frm = true;
  }
  /** Makes a NaN in xmm0 the canonical one. */
  private canonical(double: boolean): void {
    a.sse(double ? 0x66 : 0, UCOMI, 0, 0);
    const at = a.jccLater(Cc.P);
    this.tail(double ? Tail.CanonicalD : Tail.CanonicalS, at, 0, a.pos);
  }

  private fused(ins: number): boolean {
    const fmt = (ins >>> 25) & 3;
    const rm = (ins >>> 12) & 7;
    if (fmt > 1 || !this.rounds(rm)) return false;
    const double = fmt === 1;
    const rd = (ins >>> 7) & 31;
    const rs1 = (ins >>> 15) & 31;
    const rs2 = (ins >>> 20) & 31;
    const rs3 = ins >>> 27;
    this.checkFrm(rm);
    if (!double) {
      this.needSingle(rs1);
      this.needSingle(rs2);
      this.needSingle(rs3);
    }
    const p = double ? 0xf2 : 0xf3;
    a.sse(p, MOVS_LOAD, 0, freg(rs3));
    a.sse(p, MOVS_LOAD, 1, freg(rs1));
    // (NaNs: what x86 says of infinity times 0 plus a NaN isn't RISC-V's.)
    a.fma(0xb9 + 2 * ((ins >>> 2) & 3), double, 0, 1, freg(rs2));
    a.sse(double ? 0x66 : 0, UCOMI, 0, 0);
    this.interpretIf(Cc.P);
    this.result(rd, double);
    return true;
  }

  private float(ins: number): boolean {
    const f7 = ins >>> 25;
    const fmt = f7 & 3;
    if (fmt > 1) return false;
    const double = fmt === 1;
    const p = double ? 0xf2 : 0xf3;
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
        a.sse(p, MOVS_LOAD, 0, freg(rs1));
        a.sse(p, f7 >>> 2 === 0 ? ADD : f7 >>> 2 === 1 ? SUB : f7 >>> 2 === 2 ? MUL : DIV, 0, freg(rs2));
        this.canonical(double);
        this.result(rd, double);
        return true;
      case 11:
        if (rs2 !== 0 || !this.rounds(rm)) return false;
        this.checkFrm(rm);
        if (!double) this.needSingle(rs1);
        a.sse(p, SQRT, 0, freg(rs1));
        this.canonical(double);
        this.result(rd, double);
        return true;
      case 4:
        return rm < 3 && this.sign(rd, rs1, rs2, rm, double);
      case 5: {
        if (rm > 1) return false;
        if (!double) {
          this.needSingle(rs1);
          this.needSingle(rs2);
        }
        a.sse(p, MOVS_LOAD, 0, freg(rs1));
        a.sse(p, MOVS_LOAD, 1, freg(rs2));
        a.sse(double ? 0x66 : 0, UCOMI, 0, 1);
        this.interpretIf(Cc.P);
        const different = a.jccLater(Cc.Ne);
        // Equal: they may be zeros of different signs.
        a.sse(0, rm === 0 ? OR_P : AND_P, 0, 1);
        const end = a.jmpLater();
        a.land(different);
        a.sse(p, rm === 0 ? MIN : MAX, 0, 1);
        a.land(end);
        this.result(rd, double);
        return true;
      }
      case 8:
        // fcvt.s.d, fcvt.d.s
        if (!this.rounds(rm) || rs2 !== (double ? 0 : 1)) return false;
        this.checkFrm(rm);
        if (double) this.needSingle(rs1);
        a.sse(double ? 0xf3 : 0xf2, CVT_PRECISION, 0, freg(rs1));
        this.canonical(double);
        this.result(rd, double);
        return true;
      case 20: {
        // fle, flt, feq, and the quiet fleq, fltq
        if (rm === 3 || rm > 5) return false;
        if (!double) {
          this.needSingle(rs1);
          this.needSingle(rs2);
        }
        const quiet = rm >= 4 || rm === 2;
        const first = rm === 2 ? rs1 : rs2;
        a.sse(p, MOVS_LOAD, 0, freg(first));
        a.sse(double ? 0x66 : 0, quiet ? UCOMI : COMI, 0, freg(rm === 2 ? rs2 : rs1));
        if (rm === 2) {
          a.setcc(Cc.Np, RAX);
          a.setcc(Cc.E, RCX);
          a.alu32(Alu.And, RAX, RCX);
          a.extend(RAX, RAX, 0xb6);
          this.done(rd, RAX);
        } else if (rd !== 0) this.flag(rd, (rm & 3) === 1 ? Cc.A : Cc.Ae);
        return true;
      }
      case 24:
        return this.toInteger(rd, rs1, rs2, rm, double);
      case 26: {
        // From integers.
        if (rs2 > 3) return false;
        if (!(double && rs2 < 2)) {
          if (!this.rounds(rm)) return false;
          this.checkFrm(rm);
        }
        if (rs2 === 0 && rs1 !== 0) a.movsxd(RAX, xreg(rs1));
        else if (rs2 === 1) this.into32(RAX, rs1);
        else this.into(RAX, rs1);
        if (rs2 === 3) {
          a.test(RAX, RAX);
          this.interpretIf(Cc.S);
        }
        a.sse(0x66, 0xef, 0, 0);
        a.sse(p, 0x2a, 0, RAX, true);
        this.result(rd, double);
        return true;
      }
      case 28:
        if (rs2 !== 0 || rm !== 0) return false;
        if (rd === 0) return true;
        // fmv.x.w, fmv.x.d
        if (double) a.movSized(RAX, freg(rs1), true);
        else a.movsxd(RAX, freg(rs1));
        this.done(rd, RAX);
        return true;
      case 30:
        if (rs2 !== 0 || rm !== 0) return false;
        this.into(RAX, rs1);
        if (double) {
          a.store(freg(rd), RAX);
          this.boxed &= ~(1 << rd);
        } else this.single(rd, RAX);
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
    a.movSized(RAX, freg(rs1), double);
    if (rs1 === rs2) {
      if (double) {
        if (kind !== 0) a.bitImm(kind === 1 ? 7 : 6, RAX, 63);
      } else if (kind === 1) a.aluImm(Alu.Xor, RAX, 0x80000000 | 0, false);
      else if (kind === 2) a.aluImm(Alu.And, RAX, 0x7fffffff, false);
    } else {
      a.movSized(RCX, freg(rs2), double);
      if (kind === 1) a.unary(2, RCX);
      const n = double ? 63 : 31;
      if (kind === 2) {
        a.shiftImm(Sh.Shr, RCX, n, double);
        a.shiftImm(Sh.Shl, RCX, n, double);
        a.alu(Alu.Xor, RAX, RCX);
      } else {
        // The sign goes in from the top.
        a.shiftImm(Sh.Shl, RAX, 1, double);
        a.shiftImm(Sh.Shr, RAX, 1, double);
        a.shiftImm(Sh.Shr, RCX, n, double);
        a.shiftImm(Sh.Shl, RCX, n, double);
        a.alu(Alu.Or, RAX, RCX);
      }
    }
    if (double) {
      a.store(freg(rd), RAX);
      this.boxed &= ~(1 << rd);
    } else this.single(rd, RAX);
    return true;
  }

  private toInteger(rd: number, rs1: number, rs2: number, rm: number, double: boolean): boolean {
    // To words and longs, signed; what doesn't fit is the interpreter's.
    if ((rs2 !== 0 && rs2 !== 2) || (rm !== 1 && !this.rounds(rm))) return false;
    this.checkFrm(rm);
    if (!double) this.needSingle(rs1);
    const wide = rs2 === 2;
    a.sse(double ? 0xf2 : 0xf3, rm === 1 ? 0x2c : 0x2d, RAX, freg(rs1), wide);
    // The least integer is also what it gives for those.
    a.aluImm(Alu.Cmp, RAX, 1, wide);
    this.interpretIf(Cc.O);
    if (rd === 0) return true;
    if (!wide) a.movsxd(RAX, RAX);
    this.done(rd, RAX);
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
      a.aluImm(Alu.Cmp, ctx(CTX_VSTART), 0, false);
      this.tail(Tail.InterpretLookup, a.jccLater(Cc.Ne), 0, 0);
    }
    if (this.typeKnown) a.aluImm(Alu.Cmp, ctx(CTX_VL), this.vl, false);
    else {
      // vtype and vl, which are next to each other.
      a.mov(RAX, ctx(CTX_VTYPE));
      a.mov64(RCX, this.vtype, this.vl);
      a.alu(Alu.Cmp, RAX, RCX);
    }
    if (this.depth < MAX_GUARDS) this.tail(Tail.Guard, a.jccLater(Cc.Ne), this.depth + 1, 0);
    else this.tail(Tail.InterpretLookup, a.jccLater(Cc.Ne), 0, 0);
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
    if (!(this.typeKnown && this.vtype === vtype)) a.movMem32(ctx(CTX_VTYPE), vtype);
    if (!this.startKnown) a.movMem32(ctx(CTX_VSTART), 0);
    if (vl >= 0) {
      if (!(this.vectorKnown && this.vl === vl)) a.movMem32(ctx(CTX_VL), vl);
      if (rd !== 0) this.constant(rd, vl, 0);
    } else {
      this.into(RAX, rs1);
      a.movU32(RCX, max);
      a.alu(Alu.Cmp, RAX, RCX);
      a.cmov(Cc.A, RAX, RCX);
      a.store32(ctx(CTX_VL), RAX);
      this.done(rd, RAX);
    }
    this.vtype = vtype;
    this.typeKnown = this.startKnown = true;
    this.vectorKnown = vl >= 0;
    // (If it depends, then probably all that fit.)
    this.vl = vl >= 0 ? vl : max;
    return true;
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
    const v = vreg(vd);
    if (n === 16) {
      if (store) {
        a.sse(0xf3, 0x6f, 0, v);
        a.sseAt(0xf3, 0x7f, 0, RAX);
      } else {
        a.sseAt(0xf3, 0x6f, 0, RAX);
        a.sse(0xf3, 0x7f, 0, v);
      }
      return true;
    }
    for (let at = 0, size = 8; size > 0; size >>= 1) {
      if ((n & size) === 0) continue;
      if (store) {
        a.loadSized(RCX, v + at, size);
        a.storeAt(RAX, RCX, size, at);
      } else {
        a.loadAt(RCX, RAX, size === 1 ? 0x0fb6 : size === 2 ? 0x0fb7 : 0x8b, size === 8, at);
        a.storeSized(v + at, RCX, size);
      }
      at += size;
    }
    return true;
  }

  /** xmm2 = the mask's bits (v0), each as all of an element; xmm4 changes. */
  private expandMask(): void {
    const size = (this.vtype >> 3) & 7;
    a.sse(0x66, 0x6e, 2, vreg(0));
    if (size === 0) {
      a.sseRip(0xf3, 0x6f, 4, this.spread);
      a.sse38(0x00, 2, 4);
    } else a.broadcast(size === 1 ? 0x79 : size === 2 ? 0x58 : 0x59, 2, 2);
    a.sseRip(0xf3, 0x6f, 4, this.maskBits[size]);
    a.sse(0x66, 0xdb, 2, 4);
    if (size === 3) a.sse38(0x29, 2, 4);
    else a.sse(0x66, 0x74 + size, 2, 4);
  }
  /** Register vd's first n bytes are xmm0's (which changes, as rax), where the mask allows it if there is one. */
  private putVector(vd: number, n: number): void {
    if (this.masked) {
      this.expandMask();
      a.sse(0xf3, 0x6f, 3, vreg(vd));
      a.blend(0, 3, 0, 2);
    }
    let v = vreg(vd);
    if (n === 16) return a.sse(0xf3, 0x7f, 0, v);
    if (n & 8) {
      a.sse(0x66, 0xd6, 0, v);
      v += 8;
      if (n & 7) this.shiftBytes(0, 8);
    }
    if (n & 4) {
      a.sse(0x66, 0x7e, 0, v);
      v += 4;
      if (n & 3) this.shiftBytes(0, 4);
    }
    if (n & 3) {
      a.sse(0x66, 0x7e, 0, RAX);
      if (n & 2) {
        a.storeSized(v, RAX, 2);
        v += 2;
        if (n & 1) a.shiftImm(Sh.Shr, RAX, 16, false);
      }
      if (n & 1) a.storeSized(v, RAX, 1);
    }
  }
  /** psrldq */
  private shiftBytes(x: number, n: number): void {
    a.sse(0x66, 0x73, 3, x);
    a.u8(n);
  }
  /** Register vd's first n bytes are repetitions of rax (which changes). */
  private putPattern(vd: number, n: number): void {
    let v = vreg(vd);
    for (let at = n; at >= 8; at -= 8, v += 8) a.store(v, RAX);
    for (let size = 4; size > 0; size >>= 1)
      if (n & size) {
        a.storeSized(v, RAX, size);
        v += size;
      }
  }
  /** A 64-bit register full of copies of a constant of `bytes` bytes. */
  private pattern(host: number, imm: number, bytes: number): void {
    if (bytes === 8) return a.mov64(host, imm, imm >> 31);
    const v = bytes === 1 ? Math.imul(imm & 255, 0x01010101) : bytes === 2 ? Math.imul(imm & 65535, 0x00010001) : imm;
    a.mov64(host, v, v);
  }
  /** xmm1 = the second operand in every element: vs1, x[rs1] or the constant rs1. */
  private second(f3: number, rs1: number, bytes: number): void {
    if (f3 === 0 || f3 === 2) return a.sse(0xf3, 0x6f, 1, vreg(rs1));
    if (f3 === 3) this.pattern(RAX, (rs1 << 27) >> 27, bytes);
    else this.into(RAX, rs1);
    a.sse(0x66, 0x6e, 1, RAX, true);
    a.broadcast(f3 === 3 || bytes === 8 ? 0x59 : bytes === 1 ? 0x78 : bytes === 2 ? 0x79 : 0x58, 1, 1);
  }
  /** Mask register vd's first vl bits are eax's. */
  private putMask(vd: number): void {
    if (this.vl === 0) return;
    const m = (1 << this.vl) - 1;
    a.aluImm(Alu.And, RAX, m, false);
    a.mov32(RCX, vreg(vd));
    a.aluImm(Alu.And, RCX, ~m, false);
    a.alu32(Alu.Or, RAX, RCX);
    a.store32(vreg(vd), RAX);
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
      let op38 = 0;
      switch (f6) {
        case 0x00: // vadd
          op = [0xfc, 0xfd, 0xfe, 0xd4][size];
          break;
        case 0x02: // vsub
          if (f3 === 3) return false;
          op = [0xf8, 0xf9, 0xfa, 0xfb][size];
          break;
        case 0x09: // vand
          op = 0xdb;
          break;
        case 0x0a: // vor
          op = 0xeb;
          break;
        case 0x0b: // vxor
          op = 0xef;
          break;
        case 0x04: // vminu
          if (f3 === 3 || size === 3) return false;
          if (size === 0) op = 0xda;
          else op38 = size === 1 ? 0x3a : 0x3b;
          break;
        case 0x05: // vmin
          if (f3 === 3 || size === 3) return false;
          if (size === 1) op = 0xea;
          else op38 = size === 0 ? 0x38 : 0x39;
          break;
        case 0x06: // vmaxu
          if (f3 === 3 || size === 3) return false;
          if (size === 0) op = 0xde;
          else op38 = size === 1 ? 0x3e : 0x3f;
          break;
        case 0x07: // vmax
          if (f3 === 3 || size === 3) return false;
          if (size === 1) op = 0xee;
          else op38 = size === 0 ? 0x3c : 0x3d;
          break;
        case 0x20: // vsaddu
        case 0x21: // vsadd
        case 0x22: // vssubu
        case 0x23: {
          // vssub
          if (size > 1 || masked || (f3 === 3 && f6 > 0x21)) return false;
          if (n === 0) return true;
          const add = f6 < 0x22;
          this.second(f3, r1, bytes);
          a.sse(0xf3, 0x6f, 0, vreg(vs2));
          a.sse(0xf3, 0x6f, 2, 0);
          a.sse(0x66, (add ? 0xfc : 0xf8) + size, 2, 1);
          a.sse(0x66, (f6 === 0x20 ? 0xdc : f6 === 0x21 ? 0xec : f6 === 0x22 ? 0xd8 : 0xe8) + size, 0, 1);
          // Saturated where that isn't the plain result.
          a.sse(0x66, 0x74, 2, 0);
          a.sse(0x66, 0xd7, RCX, 2);
          a.unary(2, RCX, false);
          a.aluImm(Alu.And, RCX, (1 << n) - 1, false);
          const none = a.jccLater(Cc.E);
          a.movMem32(ctx(CTX_VXSAT), 1);
          a.land(none);
          this.putVector(vd, n);
          return true;
        }
        case 0x03: // vrsub
          if (f3 === 0) return false;
          if (n === 0) return true;
          this.second(f3, r1, bytes);
          a.sse(0xf3, 0x6f, 0, vreg(vs2));
          a.sse(0x66, [0xf8, 0xf9, 0xfa, 0xfb][size], 1, 0);
          a.sse(0xf3, 0x6f, 0, 1);
          this.putVector(vd, n);
          return true;
        case 0x0c: // vrgather
          if (f3 !== 0 || bytes !== 1 || !whole) return false;
          if (n === 0) return true;
          // Indices above 15 give 0: pshufb's do from 128 on.
          this.pattern(RAX, 0x70, 1);
          a.sse(0x66, 0x6e, 0, RAX, true);
          a.broadcast(0x59, 0, 0);
          a.sse(0xf3, 0x6f, 1, vreg(r1));
          a.sse(0x66, 0xdc, 1, 0);
          a.sse(0xf3, 0x6f, 0, vreg(vs2));
          a.sse38(0x00, 0, 1);
          this.putVector(vd, n);
          return true;
        case 0x0e: // vslideup.vi
          if (f3 !== 3 || masked) return false;
          if (r1 >= this.vl) return true;
          a.sse(0xf3, 0x6f, 0, vreg(vs2));
          if (r1 * bytes === 0) this.putVector(vd, n);
          else this.putAt(vd, r1 * bytes, n - r1 * bytes);
          return true;
        case 0x0f: // vslidedown.vi
          if (f3 !== 3 || !whole || masked) return false;
          if (n === 0) return true;
          a.sse(0xf3, 0x6f, 0, vreg(vs2));
          if (r1 !== 0) this.shiftBytes(0, Math.min(16, r1 * bytes));
          this.putVector(vd, n);
          return true;
        case 0x17: // vmv.v.*, vmerge
          if (masked) {
            if (n === 0) return true;
            this.second(f3, r1, bytes);
            a.sse(0xf3, 0x6f, 3, vreg(vs2));
            this.expandMask();
            a.blend(0, 3, 1, 2);
            this.masked = false;
            this.putVector(vd, n);
            return true;
          }
          if (vs2 !== 0) return false;
          if (n === 0) return true;
          if (f3 === 0) {
            a.sse(0xf3, 0x6f, 0, vreg(r1));
            this.putVector(vd, n);
          } else if (f3 === 3) {
            this.pattern(RAX, (r1 << 27) >> 27, bytes);
            this.putPattern(vd, n);
          } else if (r1 === 0) {
            a.movImm(RAX, 0);
            this.putPattern(vd, n);
          } else if (bytes === 8) {
            this.into(RAX, r1);
            this.putPattern(vd, n);
          } else {
            this.second(f3, r1, bytes);
            a.sse(0xf3, 0x6f, 0, 1);
            this.putVector(vd, n);
          }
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
          a.sse(0xf3, 0x6f, 0, vreg(vs2));
          this.putVector(vd, 16);
          return true;
        default:
          return false;
      }
      if (n === 0) return true;
      this.second(f3, r1, bytes);
      a.sse(0xf3, 0x6f, 0, vreg(vs2));
      if (op38 !== 0) a.sse38(op38, 0, 1);
      else a.sse(0x66, op, 0, 1);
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
            if (this.vl > 0) {
              this.into(RAX, r1);
              a.storeSized(vreg(vd), RAX, bytes);
            }
            return true;
          }
          if (r1 === 0) {
            // vmv.x.s
            if (vd === 0) return true;
            const d = this.dest(vd);
            if (bytes === 8) a.mov(d, vreg(vs2));
            else if (bytes === 4) a.movsxd(d, vreg(vs2));
            else a.extend(d, vreg(vs2), bytes === 1 ? 0xbe : 0xbf);
            this.done(vd, d);
            return true;
          }
          if (r1 === 16 || r1 === 17) {
            // vcpop.m, vfirst.m
            if (vd === 0) return true;
            a.mov32(RCX, vreg(vs2));
            a.aluImm(Alu.And, RCX, (1 << this.vl) - 1, false);
            if (r1 === 16) a.count(0xb8, RAX, RCX, false);
            else {
              // (tzcnt carries if there's none.)
              a.movImm(RAX, -1);
              a.count(0xbc, RCX, RCX, false);
              a.cmov(Cc.Ae, RAX, RCX);
            }
            this.done(vd, RAX);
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
          // pmovzx, pmovsx: bw bd bq wd wq dq are 0 to 5.
          const k = from === 0 ? size - 1 : from === 1 ? size + 1 : 5;
          a.sse38((r1 & 1 ? 0x20 : 0x30) + k, 0, vreg(vs2));
          this.putVector(vd, n);
          return true;
        }
        case 0x14:
          // vid.v
          if (f3 !== 2 || r1 !== 17 || vs2 !== 0) return false;
          if (n === 0) return true;
          if (bytes === 8 && !masked) {
            a.movImm(vreg(vd), 0);
            if (n > 8) a.movImm(vreg(vd) + 8, 1);
            return true;
          }
          a.mov64(RAX, bytes === 1 ? 0x03020100 : bytes === 2 ? 0x00010000 : 0, bytes === 1 ? 0x07060504 : bytes === 2 ? 0x00030002 : bytes === 4 ? 1 : 0);
          a.sse(0x66, 0x6e, 0, RAX, true);
          if (n > 8) {
            a.mov64(RAX, bytes === 1 ? 0x0b0a0908 : bytes === 2 ? 0x00050004 : bytes === 4 ? 2 : 1, bytes === 1 ? 0x0f0e0d0c : bytes === 2 ? 0x00070006 : bytes === 4 ? 3 : 0);
            a.sse(0x66, 0x6e, 1, RAX, true);
            a.sse(0x66, 0x6c, 0, 1);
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
          a.mov32(RAX, vreg(vs2));
          a.mov32(RCX, vreg(r1));
          if (f6 === 0x18 || f6 === 0x1c) a.unary(2, RCX, false);
          a.alu32(f6 === 0x18 || f6 === 0x19 || f6 === 0x1d ? Alu.And : f6 === 0x1b || f6 === 0x1f ? Alu.Xor : Alu.Or, RAX, RCX);
          if (f6 >= 0x1d) a.unary(2, RAX, false);
          this.putMask(vd);
          return true;
        case 0x0f:
          // vslide1down.vx
          if (f3 !== 6 || !whole) return false;
          if (n === 0) return true;
          a.sse(0xf3, 0x6f, 0, vreg(vs2));
          this.shiftBytes(0, bytes);
          this.putVector(vd, n);
          this.into(RAX, r1);
          a.storeSized(vreg(vd) + n - bytes, RAX, bytes);
          return true;
        case 0x25:
          // vmul
          if (bytes === 1 || (masked && bytes === 8)) return false;
          if (n === 0) return true;
          if (bytes === 8) {
            if (f3 === 6) this.into(RCX, r1);
            for (let i = 0; i < this.vl; i++) {
              a.mov(RAX, vreg(vs2) + 8 * i);
              a.imul(RAX, f3 === 6 ? RCX : vreg(r1) + 8 * i);
              a.store(vreg(vd) + 8 * i, RAX);
            }
            return true;
          }
          this.second(f3 === 6 ? 4 : 0, r1, bytes);
          a.sse(0xf3, 0x6f, 0, vreg(vs2));
          if (bytes === 2) a.sse(0x66, 0xd5, 0, 1);
          else a.sse38(0x40, 0, 1);
          this.putVector(vd, n);
          return true;
      }
    }
    return false;
  }

  /** Register vd's n bytes from `at` on are xmm0's first. */
  private putAt(vd: number, at: number, n: number): void {
    let v = vreg(vd) + at;
    for (let size = 8; size > 0; size >>= 1)
      if (n & size) {
        a.sse(0x66, 0x7e, 0, RAX, true);
        a.storeSized(v, RAX, size);
        v += size;
        if (n & (size - 1)) this.shiftBytes(0, size);
      }
  }

  private vectorCompare(f6: number, f3: number, vd: number, vs2: number, r1: number, size: number): boolean {
    const bytes = 1 << size;
    // 18 eq, 19 ne, 1a ltu, 1b lt, 1c leu, 1d le, 1e gtu, 1f gt
    const unsigned = (f6 & 1) === 0 && f6 >= 0x1a;
    if (unsigned && size === 3) return false;
    if (f6 >= 0x1e && f3 === 0) return false;
    if (f3 === 3 && (f6 === 0x1a || f6 === 0x1b)) return false;
    if (this.vl === 0) return true;
    this.second(f3, r1, bytes);
    a.sse(0xf3, 0x6f, 0, vreg(vs2));
    let not = false;
    const eq = (): void => {
      if (size === 3) a.sse38(0x29, 0, 1);
      else a.sse(0x66, 0x74 + size, 0, 1);
    };
    const gt = (x: number, y: number): void => {
      if (size === 3) a.sse38(0x37, x, y);
      else a.sse(0x66, 0x64 + size, x, y);
    };
    if (f6 < 0x1a) {
      eq();
      not = f6 === 0x19;
    } else if (unsigned) {
      // vs2 <= b: the lesser is vs2; vs2 >= b: the greater is.
      const least = f6 === 0x1c || f6 === 0x1e;
      a.sse(0xf3, 0x6f, 2, 0);
      if (size === 0) a.sse(0x66, least ? 0xda : 0xde, 0, 1);
      else a.sse38((least ? 0x3a : 0x3e) + size - 1, 0, 1);
      a.sse(0xf3, 0x6f, 1, 2);
      eq();
      not = f6 === 0x1a || f6 === 0x1e;
    } else if (f6 === 0x1b) {
      gt(1, 0);
      a.sse(0xf3, 0x6f, 0, 1);
    } else {
      gt(0, 1);
      not = f6 === 0x1d;
    }
    if (size === 1) a.sse(0x66, 0x63, 0, 0);
    if (size < 2) a.sse(0x66, 0xd7, RAX, 0);
    else a.sse(size === 2 ? 0 : 0x66, 0x50, RAX, 0);
    if (not) a.unary(2, RAX, false);
    this.putMask(vd);
    return true;
  }

  private vectorShift(f6: number, f3: number, vd: number, vs2: number, r1: number, size: number, n: number): boolean {
    const right = f6 !== 0x25;
    const arithmetic = f6 === 0x29;
    if (size === 0 || (arithmetic && size === 3) || f3 === 0) return false;
    if (n === 0) return true;
    a.sse(0xf3, 0x6f, 0, vreg(vs2));
    const op = (right ? (arithmetic ? 0xe0 : 0xd0) : 0xf0) + size;
    const mask = (8 << size) - 1;
    if (f3 === 3) a.movImm(RAX, r1 & mask);
    else {
      this.into(RAX, r1);
      a.aluImm(Alu.And, RAX, mask, false);
    }
    a.sse(0x66, 0x6e, 1, RAX);
    a.sse(0x66, op, 0, 1);
    this.putVector(vd, n);
    return true;
  }
}

/** A word of code. */
function word(b: Uint8Array, at: number): number {
  return b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24);
}

/** Whether an instruction ends a block. */
function ends(ins: number): boolean {
  const op = (ins >>> 2) & 31;
  return op === 27 || (op === 25 && ((ins >>> 12) & 7) === 0) || ins === 0x73;
}

/** Whether an instruction the interpreter does may change vtype or vl. */
function changesVector(ins: number): boolean {
  const op = (ins >>> 2) & 31;
  return (op === 21 && ((ins >>> 12) & 7) === 7) || (op === 1 && ((ins >>> 20) & 31) === 16);
}

/** Whether what comes after an instruction must be translated anew once it was interpreted: CSRs and fence.i. */
function changesMode(ins: number): boolean {
  const op = (ins >>> 2) & 31;
  const f3 = (ins >>> 12) & 7;
  return (op === 28 && f3 !== 0 && f3 !== 4) || (op === 3 && f3 === 1);
}
