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
import { CACHE_ENTRIES, CTX_ADDR, CTX_BYTES, CTX_FUEL, CTX_JUMPS, CTX_MXCSR, CTX_RESUME, CTX_TLB_READ, CTX_TLB_WRITE, CTX_VL, CTX_VSTART, CTX_VTYPE, Exit, JUMP_ENTRIES, VILL, vectorLength } from "./cpu";
import type { Cpu } from "./cpu";
import { EXPANDED } from "./decode";
import { interpret, translate } from "./interp";
import { PAGE } from "./pool";
import type { HostMemory } from "./pool";
import { Access, Fault, PROT_EXEC } from "./space";
import type { Mapping } from "./space";

/** Why generated code came back. */
export const enum What {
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
export const MISS_WRITE = 0x100;
/** Must be aligned. */
export const MISS_ATOMIC = 0x200;
/** Fault only first: what's loaded may be less, so that where it goes on must be looked up. */
export const MISS_FIRST = 0x400;
/** Look up where to go on (what was interpreted changed what the code depends on). */
export const INTERPRET_LOOKUP = 0x10000;

const MAX_INSTRUCTIONS = 96;
/** Blocks for one vector instruction and different vtype and vl; beyond that it's interpreted. */
export const MAX_GUARDS = 24;
/** More than a block comes to. */
const BLOCK_ROOM = 64 << 10;

/** A page's where nothing is translated. */
const NO_PARTS: (Int32Array | null)[] = Array.from({ length: 16 }, () => null);

/** The translations of one mapping's code. */
export class CodeSpace {
  /** Per page of it, 256 bytes of that: the offset of the block that begins at each halfword, or 0. */
  private readonly pages: (Int32Array | null)[][] = [];
  constructor(
    readonly number: number,
    readonly epoch: number,
    readonly start: number,
    readonly end: number,
  ) {
    for (let a = start; a < end; a += PAGE) this.pages.push(NO_PARTS);
  }
  get(pc: number): number {
    const p = this.pages[(pc - this.start) >>> 12][(pc & 4095) >>> 8];
    return p === null ? 0 : p[(pc & 255) >>> 1];
  }
  set(pc: number, offset: number): void {
    const i = (pc - this.start) >>> 12;
    if (this.pages[i] === NO_PARTS) this.pages[i] = NO_PARTS.slice();
    const parts = this.pages[i];
    const k = (pc & 4095) >>> 8;
    const p = (parts[k] ??= new Int32Array(128));
    p[(pc & 255) >>> 1] = offset;
  }
}

/** What comes after a block's code: the ways out of it that are rarely taken. */
export const enum Tail {
  Miss,
  Interpret,
  InterpretLookup,
  Chain,
  Guard,
  Fuel,
  CanonicalS,
  CanonicalD,
}

/**
 * What makes blocks' code: a kind of host's (jit-x64.ts, jit-a64.ts). Its
 * fields are of the block being made.
 */
export abstract class Host {
  code!: CodeSpace;
  pc = 0;
  next = 0;
  length = 0;
  /** Whether the block has checked that the rounding mode is to nearest. */
  frm = false;
  /** Float registers known to hold boxed singles. */
  boxed = 0;
  /** What's known of the vector unit, and what vtype, vl and vstart are then (else a guess). */
  vectorKnown = false;
  typeKnown = false;
  startKnown = false;
  vtype = 0;
  vl = 0;
  vstart = 0;
  /** The vector instruction is. */
  masked = false;
  /** The guards that led here. */
  depth = 0;
  tailCount = 0;
  readonly tailKind: Tail[] = [];
  readonly tailAt: number[] = [];
  readonly tailPc: number[] = [];
  readonly tailArg: number[] = [];
  /** Where it goes on: from within its instruction, and after it. */
  readonly tailBack: number[] = [];
  readonly tailAfter: number[] = [];

  /** How far after a miss's call the code to go on with after the access is. */
  abstract readonly missAfter: number;
  /** Writes the code every block uses to the start of `memory`. */
  abstract begin(memory: HostMemory): void;
  /** Prepares a context for generated code: CTX_MXCSR isn't 0 afterwards. */
  abstract initialize(c: Int32Array): void;
  /** What generated code did to the flags goes to CTX_FFLAGS (and CTX_VXSAT). */
  abstract takeFlags(c: Int32Array): void;
  abstract position(): number;
  abstract seek(to: number): void;
  abstract room(): number;
  /** A call for `info` (instructions, flags) from `pc` on to be interpreted: where its words are. */
  abstract interpretCall(pc: number, info: number): number;
  /** Emits an instruction that doesn't end a block; false, having emitted nothing, if it's the interpreter's. */
  abstract instruction(ins: number): boolean;
  /** Emits one that does. */
  abstract jump(ins: number): void;
  /** Jumps to a known address. */
  abstract jumpTo(target: number): void;
  /** Emits what's after the block's code. */
  abstract tails(): void;
  /** Makes the jump at `site` go to `to`. */
  abstract patch(site: number, to: number): void;
}

/** Something for after the block's code, for the jump at `at` to come to. */
export function tail(h: Host, kind: Tail, at: number, arg: number, back: number): void {
  const i = h.tailCount++;
  h.tailKind[i] = kind;
  h.tailAt[i] = at;
  h.tailPc[i] = h.pc;
  h.tailArg[i] = arg;
  h.tailBack[i] = back;
  h.tailAfter[i] = 0;
}

export class Jit {
  /** Counts the times the code was thrown away. */
  private epoch = 1;
  private spaces = 0;
  /** Where blocks begin. */
  private readonly first: number;

  /** Blocks translated, instructions in them, and times the code was thrown away. */
  blocks = 0;
  instructions = 0;
  flushes = 0;

  constructor(
    private readonly memory: HostMemory,
    private readonly guest: HostMemory,
    private readonly host: Host,
    /** Calls the code at an address as int32_t f(void *). */
    private readonly call: (lo: number, hi: number, argLo: number, argHi: number) => number,
    /** Makes the code written at an offset be what's run there, where that takes something. */
    private readonly sync: ((offset: number, bytes: number) => void) | null = null,
  ) {
    host.begin(memory);
    this.first = host.position();
    sync?.(0, this.first);
  }

  // ------------------------------------------------------------ running

  /** Runs a hart for about `count` instructions, as interpret() does. */
  run(cpu: Cpu, count: number): Exit {
    try {
      return this.loop(cpu, count);
    } catch (e) {
      // Whatever it was making isn't whole.
      this.flush();
      throw e;
    }
  }
  private loop(cpu: Cpu, count: number): Exit {
    const c = cpu.ctx;
    const context = cpu.context;
    const lo = context.memory.lo + context.offset;
    const argLo = lo >>> 0;
    const argHi = context.memory.hi + (lo >= 4294967296 ? 1 : 0);
    const bytes = this.memory.bytes;
    c[CTX_FUEL >> 2] = count;
    if (c[CTX_MXCSR >> 2] === 0) this.host.initialize(c);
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
      this.host.takeFlags(c);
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
            resume = info & MISS_FIRST ? 0 : at + this.host.missAfter;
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
          if (resume !== 0 && this.epoch === epoch && this.host.code.number === number) this.patch(site, resume);
          break;
        }
        case What.Guard: {
          const pc = word(bytes, at) >>> 0;
          const site = word(bytes, at + 4);
          const number = word(bytes, at + 8);
          const depth = word(bytes, at + 12);
          cpu.pc = pc;
          const epoch = this.epoch;
          this.host.depth = depth;
          resume = this.find(cpu, pc, true);
          this.host.depth = 0;
          if (resume !== 0 && this.epoch === epoch && this.host.code.number === number) this.patch(site, resume);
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
    this.host.code = code;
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

  /** Throws all code away (it's made again as it's run). */
  flush(): void {
    this.epoch++;
    this.flushes++;
    this.host.seek(this.first);
  }

  /** Makes a jump go to a block. */
  private patch(site: number, to: number): void {
    this.host.patch(site, to);
    this.sync?.(site, 4);
  }

  private translate(cpu: Cpu, pc: number): number {
    const space = cpu.space;
    const h = this.host;
    if (h.room() < BLOCK_ROOM) {
      this.flush();
      h.code = this.spaceOf(space.find(pc)!);
    }
    const code = h.code;
    const u16 = space.pool.u16;
    const start = h.position();
    h.length = 0;
    h.frm = false;
    h.boxed = 0;
    h.tailCount = 0;
    h.vectorKnown = h.typeKnown = h.startKnown = false;
    h.vtype = cpu.ctx[CTX_VTYPE >> 2];
    h.vl = cpu.ctx[CTX_VL >> 2];
    // (What's made for them writes that much: never more than there is.)
    if (h.vl < 0 || h.vl > vectorLength(h.vtype)) h.vtype = VILL;
    h.vstart = cpu.ctx[CTX_VSTART >> 2];
    let page = -1;
    let base = 0;
    // Where the last call to interpret something has its words, if nothing came after it.
    let call = 0;
    let open = true;
    while (open && h.length < MAX_INSTRUCTIONS) {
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
      if (h.length === 0 && code.get(pc) === 0) code.set(pc, start);
      h.length++;
      h.pc = pc;
      h.next = next;
      const tails = h.tailCount;
      if (ends(ins)) {
        h.jump(ins);
        open = false;
      } else if (h.instruction(ins)) {
        for (let i = tails; i < h.tailCount; i++) h.tailAfter[i] = h.position();
        call = 0;
      } else {
        h.boxed = 0;
        if (changesVector(ins)) h.vectorKnown = h.typeKnown = false;
        const bytes = this.memory.bytes;
        if (call === 0) call = h.interpretCall(pc, 1);
        else putWord(bytes, call + 4, word(bytes, call + 4) + 1);
        if (changesMode(ins)) {
          putWord(bytes, call + 4, word(bytes, call + 4) | INTERPRET_LOOKUP);
          open = false;
        }
      }
      pc = next;
    }
    if (h.length === 0) return 0;
    if (open) h.jumpTo(pc);
    h.tails();
    this.sync?.(start, h.position() - start);
    this.blocks++;
    this.instructions += h.length;
    return start;
  }
}

/** A word of code. */
export function word(b: Uint8Array, at: number): number {
  return b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24);
}

function putWord(b: Uint8Array, at: number, v: number): void {
  b[at] = v;
  b[at + 1] = v >>> 8;
  b[at + 2] = v >>> 16;
  b[at + 3] = v >>> 24;
}

/** Whether an instruction ends a block. */
export function ends(ins: number): boolean {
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
