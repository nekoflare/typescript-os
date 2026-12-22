// Compiles code that runs often to JavaScript. What's compiled at once is a
// region: the instructions that can be reached by direct jumps from where it
// begins, a few hundred at the most, on the page it begins on and those next
// to it. It becomes one function, whose loops are loops and whose registers
// are variables:
//
// - A register is two 32-bit integers. What's known of the upper one (that
//   it's 0, or the lower one's sign) is worked out over the whole region
//   first, and then it's neither kept nor computed.
// - Flags are kept as what they came of, and only where something may read
//   them: a comparison and its jump are one `if`.
// - Memory is reached by the flat maps of memory.ts. What doesn't go that way
//   (a page that isn't known, an access that isn't aligned) goes by a
//   function; and if that can't do it either, the region ends at the
//   instruction, which the interpreter does, faults and all.
// - Rare instructions are the interpreter's functions, called in between.
//
// Its addresses are relative to the page it's on, so that it does for
// whatever address (and process) the page is mapped at.
import { holds, pack } from "./flags.js";
import {
  Alu,
  CF,
  Cc,
  HIGH,
  IMM,
  MEM,
  OF,
  Op,
  PF,
  RIP,
  SF,
  STATUS,
  Shift,
  ZF,
  went,
} from "./insn.js";
import type { Insn } from "./insn.js";
import type { Interpreter } from "./interpret.js";
import { LONGEST } from "./decode.js";
import { Access, EDGE, FAULT, PAGE } from "./memory.js";
import type { Memory } from "./memory.js";
import { toSingle, upperImmediate } from "./sse.js";
import type { createSse } from "./sse.js";
import { Sse, Whole } from "./sseops.js";
import {
  EXIT,
  FLAG_A,
  FLAG_KIND,
  FRESH,
  FS_BASE,
  FUEL,
  MXCSR,
  GS_BASE,
  KIND_SIZE,
  Kind,
  PC,
  RAX,
  RBP,
  RCX,
  RDX,
  RSP,
  STEP,
  TEMP,
  TEMP2,
  UPPER,
  UPPERS,
  UPPER_HALF,
  XMM,
} from "./state.js";

export type Region = {
  /** Runs it, the page it begins on being at `base`: whether that's all for now. (`end` is 0: see `practise`.) */
  run(base: number, end: number): boolean;
  /** The frames it's of: how many pages from the first, and which. */
  readonly parts: { delta: number; frame: number }[];
  /** One of them was written, or there's a better one to be made. */
  dead: boolean;
  /** Where it was found to fit last, and when (see `fits`). */
  fitted: number;
  era: number;
  /** It's to be made again, whether it would have more in it or not. */
  stale: boolean;
  /** How often it's entered until V8 is urged, or it's made again, knowing more; and how often each was. */
  left: number;
  urged: number;
  level: number;
  /** How many ends it has. */
  readonly ends: number;
  /** Where it goes straight on, but was cut: what's there runs as often as it does. */
  readonly cuts: number[];
  /** What's in it: where its instructions are, and where jumps are known to go. */
  readonly what: string;
  /** How many instructions it might have been. */
  readonly most: number;
};

/**
 * How often a region is entered until it's looked at whether there's more to
 * know of it: the first time, the second and so on.
 */
const ENTERED = [200000, 1000000, 1e9, 1e9, 1e9];
/**
 * V8 optimizes a function once it has run so much of it, which it reckons by
 * how far from the function's beginning each call returned. Going straight to
 * an end takes no time, but counts as all of it: that's done so often after a
 * region was entered 60 times, by when V8 has seen what it does, and again
 * after 340 more, for its best compiler to follow the first. Only regions of
 * vectors' instructions, mostly: they're long, and take long until then. Of
 * others there are too many that don't run much more often.
 */
const URGED = [60, 340];
const URGING = 30000;
/** How often an instruction is left to the interpreter before that's reckoned with. */
const STRAYS = 30;
/** And how often to be compiled for that, when its region is made again. */
const SOME = 4;
/** How often a region is still entered once it's to be made again: there's rarely only one such instruction. */
const LEARNING = 300;
/** What runs less often than that part of a region's beginning isn't in it. */
const RARE = [1 / 4, 1 / 10];

/** Arithmetic of vectors that's JavaScript's. */
const PACKED: { [op: number]: string } = {
  [Sse.Addps]: "+",
  [Sse.Subps]: "-",
  [Sse.Mulps]: "*",
  [Sse.Addpd]: "+",
  [Sse.Subpd]: "-",
  [Sse.Mulpd]: "*",
};
/** The slot a shift's count is kept in, as the interpreter does. */
const COUNT = 19;
/** Instructions in a region, and those that are looked at to see whether flags are read. */
const REGION = [40, 400];
/**
 * What goes straight on isn't cut before that. Shaders are hundreds of vector
 * instructions without a jump, each of which may come to more than 500 bytes
 * of bytecode: whole, they'd be more than V8's optimizing compiler takes.
 */
const STRAIGHT = 60;
/**
 * How much source it may come to: V8's optimizing compiler takes no function
 * of more than 60 KiB of bytecode, and this makes about as much as it's long.
 */
const LONG = 50000;
/**
 * About how many instructions run before a loop is left, to be entered again
 * at its beginning: V8's best code is for functions that begin again, not for
 * one that's in the middle of a loop.
 */
const LAP = 100000;
/** Pages it may be on. */
const PARTS = 12;
const AHEAD = 16;
/** Places in the table of what was entered last. */
const ENTRIES = 1 << 14;

/** What's known of a register's upper half: that it's the lower's sign, that it's 0. */
const S_ = 1;
const Z_ = 2;

/** What flags are, where compiled code is. */
type Flags =
  /** In the state. */
  | { at: "state" }
  /** Nobody asks. */
  | { at: "nowhere" }
  /** What they came of: expressions that stay what they are. */
  | {
      at: "came";
      kind: Kind;
      size: number;
      a: string;
      ah: string;
      b: string;
      bh: string;
      r: string;
      rh: string;
      /** What's known of both operands' upper halves. */
      known: number;
    }
  /** Packed, as EFLAGS has them. */
  | { at: "packed"; f: string }
  /** Of two floats that were compared. */
  | { at: "floats"; a: string; b: string };

type Block = {
  start: number;
  insns: { i: Insn; pc: number }[];
  /** Where it goes: `null` pc for somewhere that's found out as it runs. */
  next: number[];
  preds: Block[];
  order: number;
  dominator: Block | null;
  children: Block[];
  loop: boolean;
  /** Its number, if it's gone to from anywhere: control comes in by more than one way. */
  root: number;
  /** Flags somebody reads after each instruction, and before the first. */
  live: number[];
  liveIn: number;
  kinds: number[] | null;
  dirty: number;
  /**
   * Registers whose variables it reads as they are where it begins (the lower
   * halves below, the upper from bit 16 on), those it sets, and those that
   * are read there or later.
   */
  asks: number;
  sets: number;
  needs: number;
};

const signed = (v: number): string => (v < 0 ? `(${v})` : String(v));

/** The flags an instruction reads; those it always writes. */
function reads(i: Insn): number {
  switch (i.op) {
    case Op.Alu:
      return i.aux === Alu.Adc || i.aux === Alu.Sbb ? CF : 0;
    case Op.Jcc:
    case Op.Setcc:
    case Op.Cmov:
      return conditionReads(i.aux);
    case Op.Shift:
      // (A count of 0 leaves them.)
      return i.s !== IMM || i.imm === 0
        ? STATUS
        : i.aux === Shift.Rcl || i.aux === Shift.Rcr
          ? CF
          : 0;
    case Op.Shld:
    case Op.Shrd:
      return i.aux || i.imm === 0 ? STATUS : 0;
    case Op.Loop:
      return i.aux < 2 ? ZF : 0;
    case Op.Pushf:
    case Op.Lahf:
    case Op.Cmps:
    case Op.Scas:
    case Op.X87:
      return STATUS;
    case Op.Flag:
      return i.aux === 0xf5 ? CF : 0;
  }
  return 0;
}
function conditionReads(cc: number): number {
  switch (cc >> 1) {
    case Cc.O >> 1:
      return OF;
    case Cc.B >> 1:
      return CF;
    case Cc.E >> 1:
      return ZF;
    case Cc.BE >> 1:
      return CF | ZF;
    case Cc.S >> 1:
      return SF;
    case Cc.P >> 1:
      return PF;
    case Cc.L >> 1:
      return SF | OF;
  }
  return SF | OF | ZF;
}
function writes(i: Insn): number {
  switch (i.op) {
    case Op.Alu:
    case Op.Test:
    case Op.Neg:
    case Op.Xadd:
    case Op.Cmpxchg:
    case Op.Mul:
    case Op.Imul1:
    case Op.Imul2:
    case Op.Imul3:
    case Op.XComi:
    case Op.Popf:
    case Op.XTest:
    case Op.XStrings:
    case Op.Popcnt:
    case Op.Tzcnt:
    case Op.Lzcnt:
    case Op.Andn:
    case Op.Bls:
    case Op.Bextr:
    case Op.Bzhi:
      return STATUS;
    case Op.Inc:
    case Op.Dec:
      return STATUS & ~CF;
    case Op.Shift:
      if (i.s !== IMM || i.imm === 0) return 0;
      return i.aux < Shift.Shl ? CF | OF : STATUS;
    case Op.Shld:
    case Op.Shrd:
      return i.aux || i.imm === 0 ? 0 : STATUS;
    case Op.Bt:
      return CF;
    case Op.Bsf:
    case Op.Bsr:
    case Op.Cmpxchg8b:
      return ZF;
    case Op.Sahf:
      return STATUS & ~OF;
    case Op.Flag:
      return i.aux < 0xfc ? CF : 0;
  }
  return 0;
}
/** Whether it goes somewhere else than to the next one, or never comes to that. */
function ends(i: Insn): boolean {
  switch (i.op) {
    case Op.Invalid:
    case Op.Call:
    case Op.CallInd:
    case Op.Ret:
    case Op.Jmp:
    case Op.JmpInd:
    case Op.Jcc:
    case Op.Loop:
    case Op.Syscall:
    case Op.Sysenter:
    case Op.Trap:
      return true;
  }
  return false;
}

/** Whether there's no other way for it, if it's left to the interpreter often, than to call that: it reads the memory it writes, say. */
function onlyOne(i: Insn): boolean {
  switch (i.op) {
    case Op.Div:
    case Op.Idiv:
    case Op.XToInt:
      return true;
    case Op.Alu:
      return i.d === MEM && i.aux !== Alu.Cmp;
    case Op.Inc:
    case Op.Dec:
    case Op.Not:
    case Op.Neg:
    case Op.Shift:
    case Op.Xadd:
    case Op.Cmpxchg:
    case Op.Xchg:
      return i.d === MEM;
  }
  return false;
}
/** Whether it's never compiled code's: a call of the system's, an exception. */
const stops = (i: Insn): boolean =>
  i.op === Op.Syscall ||
  i.op === Op.Sysenter ||
  i.op === Op.Trap ||
  i.op === Op.Invalid;
/** What's so for a region the first time it's made, and what from then on. */
const byLevel = ([first, later]: number[], level: number): number =>
  level === 0 ? first : later;
/** Whether where it goes is only known when it does. */
const goesOut = (i: Insn): boolean =>
  i.op === Op.Ret || i.op === Op.JmpInd || i.op === Op.CallInd;

export type Translator = ReturnType<typeof createTranslator>;

export function createTranslator(
  S: Int32Array,
  M: Memory,
  sse: ReturnType<typeof createSse>,
  I: Interpreter,
  /** The instruction at an address below 4 GiB, if it can be read. */
  fetch: (lo: number, hi: number) => Insn | null,
  /** The frame of the page it's on. */
  frameOf: (lo: number) => number,
  /** Whether what never ran is left out. */
  selective: boolean,
) {
  // ---------------------------------------------------- what compiled code calls

  const helpers: { [name: string]: unknown } = {
    S,
    R: M.RM,
    W: M.WM,
    I: M.I32,
    B: M.U8,
    H: M.U16,
    F: M.F64,
    J: M.DV,
    D: sse.D,
    E: sse.F,
    G: sse.run,
    A: sse.all,
    zu: I.zeroUppers,
    X: sse.fma,
    Y: sse.singles,
    M4: I.product,
    mu: I.multiply,
    mi: I.multiplySigned,
    C: (cc: number): number => (I.condition(cc) ? 1 : 0),
    pack,
    holds,
    toSingle,
    imul: Math.imul,
    fround: Math.fround,
    floor: Math.floor,
    trunc: Math.trunc,
    abs: Math.abs,
    sqrt: Math.sqrt,
    ceil: Math.ceil,
    P: (v: number): number => {
      v -= (v >>> 1) & 0x55555555;
      v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
      return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
    },
    clz32: Math.clz32,
  };
  // (Those used most are the function's own, by the same names: shorter bytecode.)
  // Only those that are used are bound: there are many regions.
  const bind = (text: string): string => {
    const names = new Set(text.match(/[A-Za-z_]\w*/g));
    let s = "";
    for (const k in helpers)
      if (names.has(`${k}_`)) s += `${k}:${k}_,`;
      else if (!/^[SRWI]$/.test(k) && names.has(k)) s += `${k},`;
    return `const {${s}}=$;`;
  };

  // ---------------------------------------------------- what there is

  const regions = new Map<number, Set<Region>>();
  const tags = new Int32Array(ENTRIES);
  const recent: (Region | undefined)[] = new Array(ENTRIES).fill(undefined);
  const place = (lo: number): number => (lo ^ (lo >>> 14)) & (ENTRIES - 1);
  /** How often what's known of where pages are was forgotten. */
  let era = 0;
  let empty = true;
  function forgetEntries(): void {
    era = (era + 1) | 0;
    if (!empty) tags.fill(0);
    empty = true;
  }

  /** Whether its pages are where they were relative to each other. */
  function fits(region: Region, base: number): boolean {
    if (region.era === era && region.fitted === base) return true;
    for (const { delta, frame } of region.parts)
      if (delta !== 0 && frameOf((base + delta * PAGE) | 0) !== frame)
        return false;
    region.fitted = base;
    region.era = era;
    return true;
  }
  /**
   * Runs a region that begins at `lo`, and then whatever regions come after
   * it, until there's something else to do.
   */
  function enter(region: Region, lo: number): void {
    const at = place(lo);
    tags[at] = lo;
    recent[at] = region;
    empty = false;
    // (What it took is worked out at the end: what's here is done all the time.)
    let n = S[FUEL] >> 4;
    for (;;) {
      if (--region.left <= 0 && !stays(region, lo)) {
        region.dead = true;
        tags[place(lo)] = 0;
        break;
      }
      if (region.run(lo & -PAGE, 0) || --n < 0) break;
      lo = S[PC];
      const to = place(lo);
      if (tags[to] !== lo) break;
      const next = recent[to];
      if (next === undefined) break;
      region = next;
    }
    S[FUEL] = Math.min(S[FUEL], n << 4);
  }
  /**
   * Compiled code left an instruction to the interpreter. That's for what's
   * rare, as nothing in it goes on from there: a page the maps haven't, an
   * address that isn't aligned, a NaN. Unless it was the page, an instruction
   * that does it often is compiled otherwise.
   */
  let suspect: Insn | null = null;
  let suspected: (() => void) | null = null;
  function strayed(i: Insn, again: (() => void) | null): void {
    if (suspect !== null && S[FRESH] === 0 && ++suspect.strays >= STRAYS)
      suspected?.();
    S[FRESH] = 0;
    // (`again` is null if it's compiled as well as it can be for that.)
    suspect = again === null ? null : i;
    suspected = again;
  }
  /** Whether there's nothing more to know of a region than when it was made: V8 has made it fast by now. */
  function stays(region: Region, lo: number): boolean {
    if (region.stale) return false;
    if (region.urged < URGED.length) {
      practise(region.run, region.ends, Math.ceil(URGING / region.ends));
      region.urged++;
      region.left = URGED[region.urged] ?? ENTERED[region.level];
      return true;
    }
    const next = Math.min(region.level + 1, ENTERED.length - 1);
    const blocks = explore(
      lo,
      next,
      Math.max(region.most, byLevel(REGION, next)),
    );
    if (blocks === null || described(blocks) !== region.what) return false;
    region.level = next;
    region.left = ENTERED[next];
    return true;
  }
  function described(blocks: Map<number, Block>): string {
    let s = "";
    for (const b of blocks.values())
      s += `${b.start}:${b.insns.length}:${b.next.join()};`;
    return s;
  }
  function forget(frame: number): void {
    const there = regions.get(frame);
    if (there === undefined) return;
    regions.delete(frame);
    for (const r of there) r.dead = true;
    forgetEntries();
  }

  // ---------------------------------------------------- what's in a region

  /** Flags that may be read from an address on. */
  function wanted(pc: number): number {
    let live = STATUS;
    let need = 0;
    for (let n = 0; n < AHEAD && live !== 0; n++) {
      const i = fetch(pc, 0);
      if (i === null) return need | live;
      need |= reads(i) & live;
      live &= ~writes(i);
      if (i.op === Op.Jmp || i.op === Op.Call) pc = (pc + i.len + i.imm) | 0;
      else if (ends(i)) return need | live;
      else pc = (pc + i.len) | 0;
    }
    return need | live;
  }

  /**
   * What's in a region: from where it begins on, what ran most first, wherever
   * jumps, calls and returns take it, until it's enough. What ran far less
   * often than its beginning is left out, and leaves it.
   */
  function explore(
    entry: number,
    level: number,
    most: number,
  ): Map<number, Block> | null {
    const all = new Map<number, Insn>();
    const leaders = new Set<number>([entry]);
    const found = new Set<number>();
    const todo: { pc: number; runs: number }[] = [];
    /** Calls: where to, and where they return to. */
    const calls: { to: number; after: number }[] = [];
    const near = (pc: number): boolean => {
      for (const at of [pc, (pc + LONGEST - 1) | 0]) {
        if (found.has(at >>> 12)) continue;
        if (found.size >= PARTS) return false;
        found.add(at >>> 12);
      }
      return true;
    };
    const first = fetch(entry, 0);
    if (first === null) return null;
    const least = Math.max(2, first.ran * byLevel(RARE, level));
    /** How often it ran, as far as that was counted: an instruction on two pages has none. */
    const lead = (pc: number, like: number): void => {
      leaders.add(pc);
      if (all.has(pc)) return;
      const i = fetch(pc, 0);
      if (i === null) return;
      const runs = i.second >= 0 ? like : i.ran;
      if (!selective || runs >= least) todo.push({ pc, runs });
    };
    todo.push({ pc: entry, runs: first.ran });
    while (todo.length > 0 && all.size < most) {
      let top = 0;
      if (selective)
        for (let n = 1; n < todo.length; n++)
          if (todo[n].runs > todo[top].runs) top = n;
      const [{ pc: start, runs }] = todo.splice(top, 1);
      let pc = start;
      const enough = Math.max(most, selective ? STRAIGHT : 0);
      while (!all.has(pc) && all.size < enough) {
        if (!near(pc)) break;
        const i = fetch(pc, 0);
        if (i === null) break;
        all.set(pc, i);
        const after = (pc + i.len) | 0;
        if (i.op === Op.Jcc || i.op === Op.Loop) {
          lead(after, runs);
          lead((after + i.imm) | 0, runs);
        } else if (i.op === Op.Jmp) lead((after + i.imm) | 0, runs);
        else if (i.op === Op.JmpInd)
          for (const to of i.targets ?? []) lead((pc + to) | 0, runs);
        else if (i.op === Op.Call || i.op === Op.CallInd) {
          const to =
            i.op === Op.Call
              ? [(after + i.imm) | 0]
              : (i.targets ?? []).map((t) => (pc + t) | 0);
          for (const t of to) {
            calls.push({ to: t, after });
            lead(t, runs);
          }
          lead(after, runs);
        }
        if (ends(i)) break;
        pc = after;
      }
      if (all.has(pc)) leaders.add(pc);
    }
    if (!all.has(entry)) return null;
    const sites = new Set<number>();
    for (const { to, after } of calls)
      if (all.has(to) && all.has(after)) sites.add(after);
    const blocks = new Map<number, Block>();
    for (const start of leaders) {
      if (!all.has(start)) continue;
      const b: Block = {
        start,
        insns: [],
        next: [],
        preds: [],
        order: -1,
        dominator: null,
        children: [],
        loop: false,
        root: -1,
        live: [],
        liveIn: 0,
        kinds: null,
        dirty: 0,
        asks: 0,
        sets: 0,
        needs: 0,
      };
      for (let pc = start; ;) {
        const i = all.get(pc);
        if (i === undefined || (pc !== start && leaders.has(pc))) {
          b.next = [pc];
          break;
        }
        b.insns.push({ i, pc });
        const after = (pc + i.len) | 0;
        if (i.op === Op.Jcc || i.op === Op.Loop) {
          b.next = [after, (after + i.imm) | 0];
          break;
        }
        if (i.op === Op.Jmp) {
          b.next = [(after + i.imm) | 0];
          break;
        }
        if (ends(i)) {
          // (These may go elsewhere, too.)
          if (i.op === Op.Call) b.next = [(after + i.imm) | 0];
          else if (i.op === Op.Ret) b.next = [...sites];
          else if (i.op === Op.JmpInd || i.op === Op.CallInd)
            b.next = (i.targets ?? []).map((to) => (pc + to) | 0);
          b.next = b.next.filter((to) => all.has(to));
          break;
        }
        pc = after;
      }
      blocks.set(start, b);
    }
    return blocks;
  }

  /**
   * The blocks in reverse postorder, with who dominates whom, and which are
   * loops' first. What a jump goes back to without its being the beginning of
   * all that's between (a function's middle, by a return) is a root, as the
   * first one is: control gets there by its number.
   */
  function arrange(
    blocks: Map<number, Block>,
    entry: Block,
  ): { order: Block[]; roots: Block[] } {
    const post: Block[] = [];
    const seen = new Set<Block>([entry]);
    const stack: [Block, number][] = [[entry, 0]];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top[1] >= top[0].next.length) {
        post.push(top[0]);
        stack.pop();
        continue;
      }
      const b = blocks.get(top[0].next[top[1]++]);
      if (b !== undefined && !seen.has(b)) {
        seen.add(b);
        stack.push([b, 0]);
      }
    }
    const order = post.reverse();
    order.forEach((b, n) => (b.order = n));
    for (const b of order)
      for (const to of new Set(b.next)) blocks.get(to)?.preds.push(b);
    const roots = [entry];
    entry.root = 0;
    // What's before them all.
    const top: Block = { ...entry, order: -1, dominator: null, children: [] };
    for (;;) {
      // (Cooper, Harvey and Kennedy's.)
      for (const b of order) b.dominator = b.root >= 0 ? top : null;
      for (let changed = true; changed;) {
        changed = false;
        for (const b of order) {
          if (b.root >= 0) continue;
          let d: Block | null = null;
          for (const p of b.preds) {
            if (p.dominator === null) continue;
            if (d === null) d = p;
            else {
              let x: Block = p;
              while (x !== d) {
                while (x.order > d.order) x = x.dominator!;
                while (d.order > x.order) d = d.dominator!;
              }
            }
          }
          if (d !== b.dominator) {
            b.dominator = d;
            changed = true;
          }
        }
      }
      // (One that's under nothing but all of them is reached from several.)
      const more = order.filter(
        (b) =>
          b.root < 0 &&
          (b.dominator === top ||
            b.preds.some((p) => p.order >= b.order && !dominates(b, p))),
      );
      if (more.length === 0) break;
      for (const b of more) b.root = roots.push(b) - 1;
    }
    for (const b of order) {
      b.dominator!.children.push(b);
      b.loop = b.preds.some((p) => dominates(b, p));
    }
    return { order, roots };
  }
  function dominates(a: Block, b: Block): boolean {
    let x: Block | null = b;
    while (x !== null && x.order > a.order) x = x.dominator;
    return x === a;
  }

  function liveness(order: Block[], blocks: Map<number, Block>): void {
    const outside = new Map<number, number>();
    const at = (pc: number): number => {
      const b = blocks.get(pc);
      if (b !== undefined && b.order >= 0) return b.liveIn;
      let w = outside.get(pc);
      if (w === undefined) outside.set(pc, (w = wanted(pc)));
      return w;
    };
    for (let changed = true; changed;) {
      changed = false;
      for (let n = order.length - 1; n >= 0; n--) {
        const b = order[n];
        const last = b.insns[b.insns.length - 1];
        let live = 0;
        if (last.i.op === Op.Call)
          live = at((last.pc + last.i.len + last.i.imm) | 0);
        else if (b.next.length === 0 || goesOut(last.i)) live = STATUS;
        else for (const to of b.next) live |= at(to);
        for (let k = b.insns.length - 1; k >= 0; k--) {
          const { i } = b.insns[k];
          b.live[k] = live;
          live = (live & ~writes(i)) | reads(i);
        }
        if (live !== b.liveIn) {
          b.liveIn = live;
          changed = true;
        }
      }
    }
  }

  // ---------------------------------------------------- compiling

  function compile(entry: number, at: number): Region | null {
    const level = Math.min(at, ENTERED.length - 1);
    let source!: ReturnType<typeof generate>;
    let order!: Block[];
    let what = "";
    let most = selective ? byLevel(REGION, level) : REGION[1];
    let blocks!: Map<number, Block>;
    for (;;) {
      const found = explore(entry, level, most);
      if (found === null) return null;
      blocks = found;
      what = described(blocks);
      const all = arrange(blocks, blocks.get(entry)!);
      order = all.order;
      liveness(order, blocks);
      source = generate(entry, all.roots, order, blocks);
      const { length } = source.text;
      if (length <= LONG || most <= 20) break;
      most = Math.max(20, Math.floor((most * LONG * 0.9) / length));
    }
    const base = entry & -PAGE;
    const parts = new Map<number, number>();
    for (const b of order)
      for (const { i, pc } of b.insns)
        for (const at of [pc, (pc + i.len - 1) | 0]) {
          const delta = ((at & -PAGE) - base) >> 12;
          if (!parts.has(delta)) parts.set(delta, frameOf(at));
        }
    let run: (base: number, end: number) => boolean;
    try {
      // (Constants of a scope that's this region's alone, V8 compiles as what
      // they are: an array's address and length needn't be looked up.)
      run = new Function("$", "V", "Z", "T", bind(source.text) + source.text)(
        helpers,
        source.perform,
        source.settle,
        source.elsewhere,
      ) as (base: number, end: number) => boolean;
    } catch (e) {
      throw new Error(
        `x86-64.js: what was made of ${(entry >>> 0).toString(16)} doesn't compile: ${String(e)}\n${source.text}`,
      );
    }
    const cuts: number[] = [];
    let all = 0;
    let vectors = 0;
    for (const { insns, next } of order) {
      all += insns.length;
      for (const { i } of insns) if (i.vex > 0) vectors++;
      const { i, pc } = insns[insns.length - 1];
      const then = (pc + i.len) | 0;
      if (!ends(i) && next[0] === then && !blocks.has(then)) cuts.push(then);
    }
    const urge = selective && 2 * vectors > all;
    const region: Region = {
      run,
      parts: [...parts].map(([delta, frame]) => ({ delta, frame })),
      dead: false,
      fitted: -1,
      era: era - 1,
      stale: false,
      left: urge ? URGED[0] : ENTERED[level],
      urged: urge ? 0 : URGED.length,
      ends: source.ends,
      cuts,
      level,
      what,
      most,
    };
    practise(run, source.ends, 4);
    source.remade(() => {
      // (Longer each time.)
      if (region.stale) return;
      region.stale = true;
      region.left = Math.min(region.left, LEARNING << (2 * level));
    });
    for (const { frame } of region.parts) {
      let there = regions.get(frame);
      if (there === undefined) regions.set(frame, (there = new Set()));
      there.add(region);
    }
    return region;
  }

  /**
   * Goes through all of a region's ends, a few times, the state being as it
   * was afterwards. V8 optimizes only what it has seen done, and gives up a
   * whole function's optimized code at the first store it hasn't.
   */
  function practise(
    run: (base: number, end: number) => boolean,
    ends: number,
    rounds: number,
  ): void {
    const was = S.slice(0, XMM);
    for (let round = 0; round < rounds; round++)
      for (let end = 1; end <= ends; end++) run(0, end);
    S.set(was);
  }

  function generate(
    entry: number,
    roots: Block[],
    order: Block[],
    blocks: Map<number, Block>,
  ): {
    text: string;
    perform: (n: number, base: number) => boolean;
    settle: (n: number, base: number) => void;
    elsewhere: (n: number, to: number) => void;
    /** What to do when it's to be made again. */
    remade: (f: () => void) => void;
    /** How many ends it has. */
    ends: number;
  } {
    const first = roots[0];
    const base = entry & -PAGE;
    /** An address of the region's, as it's worked out when it runs. */
    const code = (pc: number): string => {
      const k = (pc - base) | 0;
      return k === 0 ? "b" : `(b+${signed(k)}|0)`;
    };

    let out: string[] = [];
    let temporaries = 0;
    /** What's known of registers' upper halves; which registers aren't as the state has them. */
    let kinds: number[] = [];
    let dirty = 0;
    let flags: Flags = { at: "state" };
    /** Registers it has anything to do with, and those it changes. */
    let used = 0;
    let changed = 0;
    /**
     * What registers' halves are here, by names that stay what they are (their
     * variables are for where control meets, and for leaving); null: only the
     * variable says.
     */
    let lower: (string | null)[] = [];
    let upper: (string | null)[] = [];
    /** What's known of vectors' numbers: see `dbl`. */
    let known = new Map<number, string>();
    /** Doubles' upper and lower halves, for their products' errors. */
    let split = new Map<string, [string, string]>();
    const unknown = (): void => {
      known = new Map();
      split = new Map();
      lower = new Array<string | null>(16).fill(null);
      upper = new Array<string | null>(16).fill(null);
    };
    /** The interpreter's instructions, and the places it's left at: an address, and registers by what's known of them. */
    const performed: { i: Insn; at: number }[] = [];
    const places: {
      i: Insn;
      knew: boolean;
      at: number;
      sign: number;
      zero: number;
      dirty: number;
    }[] = [];
    /** Whether it's to be done in the way that never leaves it to the interpreter, as far as there's one. */
    const often = (i: Insn): boolean => i.strays >= SOME;
    /** Which registers are stored at the ends there are. */
    const exits = new Set<number>();
    /** To the end that stores what was changed on the way here. */
    const ending = (): string => {
      exits.add(dirty);
      return `break E${dirty};`;
    };
    /** Jumps that may go to where none did, and where those are. */
    const jumps: { i: Insn; at: number }[] = [];
    /** To make the region again: set when it's there. */
    let again: (() => void) | null = null;
    const several = roots.length > 1;
    const loops = several || order.some((b) => b.loop);
    /** It's only about what's known of registers: nothing's said. */
    let measuring = false;
    let insn!: Insn;
    let pc = 0;
    /** Flags read after the instruction; and at it. */
    let live = 0;
    let before = 0;

    const say = (s: string): void => {
      out.push(s);
    };
    const keep = (v: string): string => {
      // (What stays what it is needs no name.)
      if (/^(-?\d+|\(-\d+\)|t\d+)$/.test(v)) return v;
      const t = `t${temporaries++}`;
      say(`const ${t}=${v};`);
      return t;
    };

    // -------------------------------------------- registers

    /** Of the block that's looked at: see `asks`. */
    let asks = 0;
    let sets = 0;
    const lo = (r: number): string => {
      used |= 1 << r;
      if (lower[r] === null) asks |= (1 << r) & ~sets;
      return (lower[r] ??= keep(`a${r}`));
    };
    const hi = (r: number): string => {
      used |= 1 << r;
      const k = kinds[r];
      if (k & Z_) return "0";
      if (k & S_) return `(${lo(r)}>>31)`;
      if (upper[r] === null) asks |= (0x10000 << r) & ~sets;
      return (upper[r] ??= keep(`h${r}`));
    };
    function set(r: number, v: string, vh: string, kind: number): void {
      used |= 1 << r;
      changed |= 1 << r;
      dirty |= 1 << r;
      const l = keep(v);
      const h = kind === 0 ? keep(vh) : null;
      say(h === null ? `a${r}=${l};` : `a${r}=${l};h${r}=${h};`);
      lower[r] = l;
      upper[r] = h;
      kinds[r] = kind;
      sets |= 0x10001 << r;
    }
    const constantKind = (v: number, vh: number): number =>
      (vh === v >> 31 ? S_ : 0) | (vh === 0 ? Z_ : 0);
    /** A register's lower half, as an operand of a size. */
    function register(r: number, size: number): string {
      if (size >= 4) return lo(r);
      if (size === 2) return `(${lo(r)}&65535)`;
      return r < HIGH ? `(${lo(r)}&255)` : `(${lo(r - HIGH)}>>>8&255)`;
    }
    function setRegister(
      r: number,
      size: number,
      v: string,
      vh = "0",
      kind = 0,
    ): void {
      if (size === 8) return set(r, v, vh, kind);
      // (Of 4 bytes, all above is 0: the sign's only if that's not set.)
      if (size === 4) return set(r, v, "0", kind === (S_ | Z_) ? kind : Z_);
      const to = r >= HIGH && size === 1 ? r - HIGH : r;
      const [mask, value] =
        size === 2
          ? [-65536, `(${v})&65535`]
          : r < HIGH
            ? [-256, `(${v})&255`]
            : [-65281, `((${v})&255)<<8`];
      // (What's above it stays, and so what's known of it does.)
      const l = keep(`${lo(to)}&${mask}|${value}`);
      // (All of it is stored, so what stays has to be there.)
      if (kinds[to] === 0 && upper[to] === null)
        asks |= (0x10000 << to) & ~sets;
      changed |= 1 << to;
      dirty |= 1 << to;
      say(`a${to}=${l};`);
      lower[to] = l;
    }

    // -------------------------------------------- leaving

    function storeRegisters(which: number): void {
      for (let r = 0; r < 16; r++)
        if ((which >> r) & 1)
          say(`S[${2 * r}]=${lo(r)};S[${2 * r + 1}]=${hi(r)};`);
    }
    /** Puts the flags somebody may read into the state. */
    function storeFlags(wanted: number): void {
      if (wanted === 0) return;
      switch (flags.at) {
        case "came": {
          const k = flags.kind | (sizeIndex(flags.size) << KIND_SIZE);
          const f = flags;
          say(`S[${FLAG_KIND}]=${k};`);
          // (Only 8 bytes have upper halves.)
          [f.a, f.ah, f.b, f.bh, f.r, f.rh].forEach((v, n) => {
            if (!(n & 1) || f.size === 8) say(`S[${FLAG_A + n}]=${v};`);
          });
          return;
        }
        case "packed":
          say(`S[${FLAG_KIND}]=0;S[${FLAG_A}]=${flags.f};`);
          return;
        case "floats":
          say(
            `S[${FLAG_KIND}]=0;S[${FLAG_A}]=${flags.a}>${flags.b}?0:${flags.a}<${flags.b}?1:${flags.a}===${flags.b}?64:69;`,
          );
      }
    }
    /**
     * The region is left for an address: by its end, where registers'
     * variables go to the state. What's done here is as little as can be: V8
     * gives up its optimized code at the first operation it never saw done.
     */
    function leave(
      to: string | number,
      toHi: string | null,
      wanted: number,
    ): void {
      storeFlags(wanted);
      for (let r = 0; r < 16; r++)
        if ((dirty >> r) & 1 && kinds[r] !== 0) say(`h${r}=${hi(r)};`);
      if (typeof to === "number") say(`o=${(to - base) | 0};`);
      else say(`b=0;o=${to};`);
      if (toHi !== null && toHi !== "0") say(`p=${toHi};`);
      say(ending());
    }
    /** The number of this place, for leaving it to the interpreter: an instruction, and what's known of registers there. */
    function here(): number {
      let sign = 0;
      let zero = 0;
      for (let r = 0; r < 16; r++) {
        if (kinds[r] & Z_) zero |= 1 << r;
        else if (kinds[r] & S_) sign |= 1 << r;
      }
      const at = (pc - base) | 0;
      const last = places.length - 1;
      if (last >= 0) {
        const p = places[last];
        if (
          p.at === at &&
          p.sign === sign &&
          p.zero === zero &&
          p.dirty === dirty
        )
          return last;
      }
      return (
        places.push({
          i: insn,
          knew: often(insn) || stops(insn),
          at,
          sign,
          zero,
          dirty,
        }) - 1
      );
    }
    /** What's said meanwhile, as one. */
    function aside(f: () => void): string {
      const main = out;
      out = [];
      f();
      const s = out.join("");
      out = main;
      return s;
    }
    /** The region is left at the instruction, for the interpreter. */
    const giveUp = (): string =>
      aside(() => storeFlags(before)) + `k=${here()};m=${dirty};break X;`;
    /**
     * Unless that's so, it's left at the instruction: what comes after needn't
     * reckon with anything else having been done, a call least of all, after
     * which V8 looks up where every array is again.
     */
    const sure = (condition: string): void =>
      say(`if(!(${condition})){${giveUp()}}`);

    /** The interpreter does the instruction, in between. */
    function perform(): void {
      storeRegisters(dirty);
      storeFlags(before);
      const n = performed.push({ i: insn, at: (pc - base) | 0 }) - 1;
      say(`if(V(${n},b))return true;`);
      // (Whichever it changed.)
      say("//reload");
      dirty = 0;
      kinds = kinds.map(() => 0);
      unknown();
      sets = -1;
      flags = { at: "state" };
    }

    // -------------------------------------------- memory

    /** An address: its lower half, what has to be 0 for it to be one the maps are for, and its parts. */
    type Address = {
      at: string;
      up: string;
      /** The register that's all of it, but for a constant. */
      base: number;
    };
    /** The sum of two addresses, and what its upper half is. */
    function plus(
      [a, ah]: [string, string],
      [b, bh]: [string, string],
    ): [string, string] {
      const r = keep(`${a}+${b}|0`);
      const over = `((${a}&${b}|(${a}|${b})&~${r})>>>31)`;
      const h = [ah, bh].filter((x) => x !== "0");
      return [r, keep(`${[...h, over].join("+")}|0`)];
    }
    /**
     * Its upper half is worked out where it may not be 0: what wraps around
     * at 4 GiB is another address. A small displacement can only do that at
     * the ends, which the maps never have (`EDGE`).
     */
    function memory(i: Insn): Address {
      const { disp } = i;
      if (i.base === RIP)
        // (A program's own, as far from it as it says itself.)
        return {
          at: keep(code((pc + i.len + disp) | 0)),
          up: "0",
          base: -1,
        };
      const terms: [string, string][] = [];
      if (i.seg !== 0) {
        const from = i.seg === 1 ? FS_BASE : GS_BASE;
        terms.push([keep(`S[${from}]`), keep(`S[${from + 1}]`)]);
      }
      if (i.base >= 0) terms.push([lo(i.base), hi(i.base)]);
      if (i.index >= 0) {
        const l = lo(i.index);
        const { scale } = i;
        if (scale === 0) terms.push([l, hi(i.index)]);
        else {
          const k = kinds[i.index];
          const up =
            k & Z_
              ? `${l}>>>${32 - scale}`
              : k & S_
                ? `${l}>>${32 - scale}`
                : `${hi(i.index)}<<${scale}|${l}>>>${32 - scale}`;
          terms.push([keep(`${l}<<${scale}`), `(${up})`]);
        }
      }
      if (terms.length === 0)
        return { at: signed(disp), up: disp < 0 ? "1" : "0", base: -1 };
      let t = terms[0];
      for (const u of terms.slice(1)) t = plus(t, u);
      const far = disp >= EDGE || disp <= -EDGE;
      if (far) t = plus(t, [signed(disp), signed(disp >> 31)]);
      return {
        at: far || disp === 0 ? keep(t[0]) : keep(`${t[0]}+${signed(disp)}|0`),
        up: t[1],
        base: terms.length === 1 && !far && i.base >= 0 ? i.base : -1,
      };
    }
    /** Addresses this doesn't work out: the interpreter does what has one. */
    const strange = (i: Insn): boolean =>
      i.a32 ||
      (i.seg !== 0 && (i.base === RIP || (i.base >= 0 && i.index >= 0)));
    /** It was reached: the register's upper half is 0. */
    function proven(a: Address): void {
      if (a.base >= 0) kinds[a.base] |= Z_;
    }
    /** Whether so many bytes are on one page, wherever on it. */
    const whole = (u: string, size: number, a: Address): string =>
      reached(u, masks[1], a) +
      (size > 1 ? `&&(${u}&4095)<=${PAGE - size}` : "");
    /** Whether it's where a map says, `u`, aligned as `mask` wants it. */
    const reached = (u: string, mask: number, a: Address): string =>
      `(${u}&${mask}${a.up === "0" ? "" : `|${a.up}`})===0`;
    const masks: { [size: number]: number } = {
      1: 0x80000000 | 0,
      2: 0x80000001 | 0,
      4: 0x80000003 | 0,
      8: 0x80000007 | 0,
    };
    /** Where an address is, by a map: what's said of it, a name. */
    function located(map: "R" | "W", a: Address): string {
      return keep(`${map}[${a.at}>>>12]|${a.at}&4095`);
    }
    /** Memory to variables: the lower half, the upper. */
    function read(a: Address, size: number): [string, string] {
      const u = located("R", a);
      if (size > 1 && often(insn)) {
        sure(whole(u, size, a));
        proven(a);
        if (size === 8)
          return [
            keep(`J.getInt32(${u},true)`),
            keep(`J.getInt32(${u}+4,true)`),
          ];
        return [
          keep(size === 4 ? `J.getInt32(${u},true)` : `J.getUint16(${u},true)`),
          "0",
        ];
      }
      sure(reached(u, masks[size], a));
      proven(a);
      return there(u, size);
    }
    function write(a: Address, size: number, v: string, vh: string): void {
      const u = located("W", a);
      if (size > 1 && often(insn)) {
        sure(whole(u, size, a));
        proven(a);
        if (size === 2) say(`J.setInt16(${u},${v},true);`);
        else say(`J.setInt32(${u},${v},true);`);
        if (size === 8) say(`J.setInt32(${u}+4,${vh},true);`);
        return;
      }
      sure(reached(u, masks[size], a));
      proven(a);
      put(u, size, v, vh);
    }
    /** Memory that's read and written: where it is; what's not aligned is the interpreter's. */
    function change(a: Address, size: number): string {
      const u = located("W", a);
      sure(reached(u, masks[size], a));
      proven(a);
      return u;
    }
    function there(u: string, size: number): [string, string] {
      if (size === 8) return [keep(`I[${u}>>2]`), keep(`I[(${u}>>2)+1]`)];
      return [
        keep(size === 4 ? `I[${u}>>2]` : size === 2 ? `H[${u}>>1]` : `B[${u}]`),
        "0",
      ];
    }
    function put(u: string, size: number, v: string, vh: string): void {
      if (size === 8) say(`I[${u}>>2]=${v};I[(${u}>>2)+1]=${vh};`);
      else if (size === 4) say(`I[${u}>>2]=${v};`);
      else if (size === 2) say(`H[${u}>>1]=${v};`);
      else say(`B[${u}]=${v};`);
    }

    /** An operand's value: its halves, and what's known of the upper one. */
    function value(
      i: Insn,
      what: number,
      size: number,
    ): [string, string, number] {
      if (what === MEM) {
        const [v, vh] = read(memory(i), size);
        return [v, vh, size === 8 ? 0 : size === 4 ? Z_ : S_ | Z_];
      }
      if (what === IMM) {
        const v = size === 1 ? i.imm & 255 : size === 2 ? i.imm & 65535 : i.imm;
        return [signed(v), signed(i.immHi), constantKind(i.imm, i.immHi)];
      }
      if (size === 8) return [lo(what), hi(what), kinds[what]];
      return [register(what, size), "0", size === 4 ? Z_ : S_ | Z_];
    }

    // -------------------------------------------- flags

    const sizeIndex = (size: number): number =>
      size === 8 ? 3 : size === 4 ? 2 : size - 1;
    /** Flags came of that, if anybody asks. */
    function came(
      kind: Kind,
      size: number,
      [a, ah]: [string, string],
      [b, bh]: [string, string],
      [r, rh]: [string, string],
      known = 0,
    ): void {
      if (live === 0) {
        flags = { at: "nowhere" };
        return;
      }
      const top = (v: string): string =>
        v === "0" || size >= 4
          ? v
          : size === 1
            ? `((${v})<<24)`
            : `((${v})<<16)`;
      flags = {
        at: "came",
        kind,
        size,
        a: top(a),
        ah: size === 8 ? ah : "0",
        b: kind >= Kind.Inc ? b : top(b),
        bh: size === 8 ? bh : "0",
        r: top(r),
        rh: size === 8 ? rh : "0",
        known,
      };
    }
    /** Whether a condition holds: an expression. */
    function condition(cc: number): string {
      const not = (cc & 1) !== 0;
      const is = (s: string): string => (not ? `!(${s})` : `(${s})`);
      const f = flags;
      switch (f.at) {
        case "state":
          // (After a call of the interpreter's function they're packed.)
          return `C(${cc})${"===1"}`;
        case "nowhere":
          throw new Error("flags that nobody was to read");
        case "floats": {
          const { a, b } = f;
          switch (cc >> 1) {
            case Cc.B >> 1:
              return not ? `(${a}>=${b})` : `!(${a}>=${b})`;
            case Cc.BE >> 1:
              return not ? `(${a}>${b})` : `!(${a}>${b})`;
            case Cc.E >> 1:
              return not ? `(${a}<${b}||${a}>${b})` : `!(${a}<${b}||${a}>${b})`;
            case Cc.P >> 1:
              return is(`${a}!==${a}||${b}!==${b}`);
          }
          // (The others are 0.)
          return `holds(${cc},${a}>${b}?0:${a}<${b}?1:${a}===${b}?64:69)`;
        }
        case "packed":
          switch (cc >> 1) {
            case Cc.O >> 1:
              return is(`(${f.f}&${OF})!==0`);
            case Cc.B >> 1:
              return is(`(${f.f}&${CF})!==0`);
            case Cc.E >> 1:
              return is(`(${f.f}&${ZF})!==0`);
            case Cc.BE >> 1:
              return is(`(${f.f}&${CF | ZF})!==0`);
            case Cc.S >> 1:
              return is(`(${f.f}&${SF})!==0`);
            case Cc.P >> 1:
              return is(`(${f.f}&${PF})!==0`);
          }
          return `holds(${cc},${f.f})`;
      }
      const { kind, size, a, ah, b, bh, r, rh } = f;
      const long = size === 8;
      const zero = long ? `(${r}|${rh})===0` : `${r}===0`;
      const sign = long ? `${rh}<0` : `${r}<0`;
      if (cc >> 1 === Cc.E >> 1 && kind !== Kind.Sub) return is(zero);
      if (cc >> 1 === Cc.S >> 1) return is(sign);
      if (kind === Kind.Logic)
        switch (cc >> 1) {
          case Cc.O >> 1:
          case Cc.B >> 1:
            return not ? "true" : "false";
          case Cc.BE >> 1:
            return is(zero);
          case Cc.L >> 1:
            return is(sign);
          case Cc.LE >> 1:
            return is(long ? `${rh}<0||(${r}|${rh})===0` : `${r}<=0`);
        }
      if (kind === Kind.Add && cc >> 1 === Cc.B >> 1)
        // (Of an adc's, a carry in may make it the same: the bits tell.)
        return long
          ? is(`((${ah}&${bh})|((${ah}|${bh})&~${rh}))<0`)
          : is(`((${a}&${b})|((${a}|${b})&~${r}))<0`);
      if (kind === Kind.Sub) {
        const compare = (op: string, unsigned: boolean): string => {
          const u = unsigned || (f.known & Z_) !== 0 ? ">>>0" : "";
          // (The upper halves are the same if the lower ones say all there is.)
          if (!long)
            return `${a}${unsigned ? ">>>0" : ""}${op}${b}${unsigned ? ">>>0" : ""}`;
          if (f.known !== 0) return `${a}${u}${op}${b}${u}`;
          const t = unsigned ? ">>>0" : "";
          return `${ah}===${bh}?${a}>>>0${op}${b}>>>0:${ah}${t}${op}${bh}${t}`;
        };
        switch (cc >> 1) {
          case Cc.E >> 1:
            return is(
              long && f.known === 0
                ? `((${a}^${b})|(${ah}^${bh}))===0`
                : `${a}===${b}`,
            );
          case Cc.B >> 1:
            return is(compare("<", true));
          case Cc.BE >> 1:
            return is(compare("<=", true));
          case Cc.L >> 1:
            return is(compare("<", false));
          case Cc.LE >> 1:
            return is(compare("<=", false));
        }
      }
      return `holds(${cc},${packed(f)})`;
    }
    const packed = (f: Extract<Flags, { at: "came" }>): string =>
      `pack(${f.kind | (sizeIndex(f.size) << KIND_SIZE)},${f.a},${f.ah},${f.b},${f.bh},${f.r},${f.rh})`;
    /** CF as 0 or 1. */
    function carry(): string {
      if (flags.at === "came" && flags.kind === Kind.Sbb) {
        const { a, b, r, ah, bh, rh, size } = flags;
        const [x, y, z] = size === 8 ? [ah, bh, rh] : [a, b, r];
        return keep(`((~${x}&${y})|((~${x}|${y})&${z}))>>>31`);
      }
      return keep(`${condition(Cc.B)}?1:0`);
    }

    // -------------------------------------------- arithmetic

    /** The upper word of two words' product, unsigned, whose lower one is r (see upperProduct). */
    const upperOf = (a: string, b: string, r: string): string =>
      `(floor(((${a}>>>0)*(${b}>>>0)-(${r}>>>0))/4294967296+0.5)|0)`;

    /** The sum of two numbers of 64 bits (and a carry, 0 or 1). */
    function add(
      a: [string, string],
      b: [string, string],
      c = "",
    ): [string, string] {
      const r = keep(`${a[0]}+${b[0]}${c && `+${c}`}|0`);
      const over = c
        ? `((${a[0]}&${b[0]}|(${a[0]}|${b[0]})&~${r})>>>31)`
        : `(${r}>>>0<${a[0]}>>>0?1:0)`;
      const h = [a[1], b[1], over].filter((x) => x !== "0");
      return [r, keep(`${h.join("+")}|0`)];
    }
    function subtract(
      a: [string, string],
      b: [string, string],
      c = "",
    ): [string, string] {
      const r = keep(`${a[0]}-${b[0]}${c && `-${c}`}|0`);
      const under = c
        ? `((~${a[0]}&${b[0]}|(~${a[0]}|${b[0]})&${r})>>>31)`
        : `(${a[0]}>>>0<${b[0]}>>>0?1:0)`;
      return [r, keep(`${a[1]}${b[1] === "0" ? "" : `-${b[1]}`}-${under}|0`)];
    }
    /** What's known of the upper half of a & b, a | b or a ^ b. */
    function logicKind(op: number, a: number, b: number): number {
      if (op !== Alu.And) return a & b;
      const both = S_ | Z_;
      if (a === both || b === both) return both;
      return ((a | b) & Z_) | (a & b & S_);
    }
    /** a op b, flags and all: the result, and what's known of it. */
    function arithmetic(
      op: number,
      size: number,
      a: [string, string, number],
      b: [string, string, number],
    ): [string, string, number] {
      const x: [string, string] = [keep(a[0]), size === 8 ? keep(a[1]) : "0"];
      const y: [string, string] = [keep(b[0]), size === 8 ? keep(b[1]) : "0"];
      let r: [string, string];
      let kind = 0;
      if (op === Alu.Cmp && live === 0) {
        flags = { at: "nowhere" };
        return ["0", "0", 0];
      }
      switch (op) {
        case Alu.Add:
        case Alu.Adc: {
          const c = op === Alu.Adc ? carry() : "";
          r =
            size === 8
              ? add(x, y, c)
              : [keep(`${x[0]}+${y[0]}${c && `+${c}`}|0`), "0"];
          came(Kind.Add, size, x, y, r);
          break;
        }
        case Alu.Sub:
        case Alu.Cmp:
        case Alu.Sbb: {
          const c = op === Alu.Sbb ? carry() : "";
          if (op === Alu.Cmp)
            // (Worked out where it's asked for, if it is.)
            r = [
              `(${x[0]}-${y[0]}|0)`,
              `(${x[1]}-${y[1]}-(${x[0]}>>>0<${y[0]}>>>0?1:0)|0)`,
            ];
          else
            r =
              size === 8
                ? subtract(x, y, c)
                : [keep(`${x[0]}-${y[0]}${c && `-${c}`}|0`), "0"];
          came(
            op === Alu.Sbb ? Kind.Sbb : Kind.Sub,
            size,
            x,
            y,
            r,
            size === 8 ? a[2] & b[2] : 0,
          );
          break;
        }
        default: {
          const sign = op === Alu.And ? "&" : op === Alu.Or ? "|" : "^";
          const same = op === Alu.Xor && a[0] === b[0] && a[1] === b[1];
          r = same
            ? ["0", "0"]
            : [
                keep(`${x[0]}${sign}${y[0]}`),
                size === 8 ? keep(`${x[1]}${sign}${y[1]}`) : "0",
              ];
          kind = same ? S_ | Z_ : logicKind(op, a[2], b[2]);
          came(Kind.Logic, size, ["0", "0"], ["0", "0"], r);
        }
      }
      return [r[0], r[1], kind];
    }

    // -------------------------------------------- xmm registers

    const word = (x: number, n = 0): string => `S[${XMM + 4 * x + n}]`;
    /** Where a register's doubles are, by D, and its floats, by E. */
    const at64 = (x: number, n = 0): number => ((XMM + 4 * x) >> 1) + n;
    const at32 = (x: number, n = 0): number => XMM + 4 * x + n;
    // What doubles and floats are there by names, as registers' halves are: D's
    // by where they are, E's by that from below 0. A NaN's is only that it's
    // one, not which: what makes numbers of them asks sse.ts then.
    const single = (at: number): number => -1 - at;
    function dbl(at: number): string {
      let t = known.get(at);
      if (t === undefined) known.set(at, (t = keep(`D[${at}]`)));
      return t;
    }
    function flt(at: number): string {
      let t = known.get(single(at));
      if (t === undefined) known.set(single(at), (t = keep(`E[${at}]`)));
      return t;
    }
    /** A register was written, as words: nothing's known of it. */
    function wrote(x: number): void {
      for (const n of [0, 1]) wrote64(at64(x, n));
    }
    function wrote64(at: number, name?: string): void {
      known.delete(single(2 * at));
      known.delete(single(2 * at + 1));
      if (name === undefined) known.delete(at);
      else known.set(at, name);
    }
    function wrote32(at: number, name: string): void {
      known.delete(at >> 1);
      known.set(single(at), name);
    }
    /** 16 or 32 bytes of memory to a register (or the temporary), or from it; `aligned`: or else it fails. */
    function block16(
      i: Insn,
      x: number,
      size: number,
      store: boolean,
      aligned: boolean,
    ): void {
      const a = memory(i);
      const u = located(store ? "W" : "R", a);
      const slot = (n: number): number => (n < 2 ? x : x + UPPER_HALF);
      const inWords = (m: (n: number) => string): string => {
        let each = "";
        for (let n = 0; n < size >> 2; n++) {
          const at = word(slot(n >> 1), n & 3);
          each += store ? `${m(n)}=${at};` : `${at}=${m(n)};`;
        }
        return each;
      };
      const ints = (n: number): string =>
        n === 0 ? `I[${u}>>2]` : `I[(${u}>>2)+${n}]`;
      const done = (): void => {
        proven(a);
        if (store) return;
        wrote(x);
        if (size === 32) wrote(x + UPPER_HALF);
      };
      if (aligned) {
        sure(`(${a.at}&${size - 1})===0&&${reached(u, masks[1], a)}`);
      } else if (often(i)) {
        sure(whole(u, size, a));
        for (let n = 0; n < size >> 2; n++) {
          const at = word(slot(n >> 1), n & 3);
          say(
            store
              ? `J.setInt32(${u}+${4 * n},${at},true);`
              : `${at}=J.getInt32(${u}+${4 * n},true);`,
          );
        }
        return done();
      }
      if (i.imm === 1 && (i.op === Op.XMov || i.op === Op.VMov)) {
        // Doubles, if they're where doubles may be, and not NaNs, whose bits
        // JavaScript doesn't keep.
        const at = Array.from({ length: size >> 3 }, (_, n) =>
          at64(slot(n), n & 1),
        );
        if (!aligned)
          sure(`${reached(u, masks[8], a)}&&(${u}&4095)<=${PAGE - size}`);
        const m = (n: number): string =>
          n === 0 ? `F[${u}>>3]` : `F[(${u}>>3)+${n}]`;
        const v = store ? at.map(dbl) : at.map((_, n) => keep(m(n)));
        const real = v.map((t) => `${t}===${t}`).join("&&");
        say(
          `if(${real}){${v.map((t, n) => (store ? `${m(n)}=${t};` : `D[${at[n]}]=${t};`)).join("")}}else{${inWords(ints)}}`,
        );
        done();
        if (!store) v.forEach((t, n) => wrote64(at[n], t));
        return;
      }
      if (!aligned)
        sure(`${reached(u, masks[4], a)}&&(${u}&4095)<=${PAGE - size}`);
      say(inWords(ints));
      done();
    }
    const readVector = (i: Insn, to: number, aligned: boolean): void =>
      block16(i, to, 16, false, aligned);
    const writeVector = (i: Insn, from: number, aligned: boolean): void =>
      block16(i, from, 16, true, aligned);
    /** What's above 16 bytes of a register is 0. */
    function clear(x: number): void {
      for (const n of [0, 1]) {
        say(`D[${at64(x + UPPER_HALF, n)}]=0;`);
        wrote64(at64(x + UPPER_HALF, n), "0");
      }
    }
    function copy(to: number, from: number): void {
      if (to === from) return;
      for (let n = 0; n < 4; n++) say(`${word(to, n)}=${word(from, n)};`);
      const names = [0, 1].map((n) => known.get(at64(from, n)));
      const floats = [0, 1, 2, 3].map((n) => known.get(single(at32(from, n))));
      wrote(to);
      names.forEach((t, n) => {
        if (t !== undefined) known.set(at64(to, n), t);
      });
      floats.forEach((t, n) => {
        if (t !== undefined) known.set(single(at32(to, n)), t);
      });
    }
    const wide = (i: Insn, x: number, store: boolean, aligned: boolean): void =>
      block16(i, x, 32, store, aligned);
    /** A double of memory's into the lower half of an xmm register (or the temporary), as one. */
    function readDouble(i: Insn, to: number): void {
      const a = memory(i);
      const u = located("R", a);
      const at = at64(to);
      const any = often(i);
      sure(any ? whole(u, 8, a) : reached(u, masks[8], a));
      const x = keep(any ? `J.getFloat64(${u},true)` : `F[${u}>>3]`);
      const [l, h] = any
        ? [`J.getInt32(${u},true)`, `J.getInt32(${u}+4,true)`]
        : [`I[${u}>>2]`, `I[(${u}>>2)+1]`];
      say(
        `if(${x}===${x})D[${at}]=${x};else{${word(to)}=${l};${word(to, 1)}=${h};}`,
      );
      proven(a);
      wrote64(at, x);
    }
    /** And from there to memory. */
    function writeDouble(i: Insn, at: number): void {
      const a = memory(i);
      const u = located("W", a);
      const x = dbl(at);
      const any = often(i);
      sure(any ? whole(u, 8, a) : reached(u, masks[8], a));
      const [l, h] = [`S[${2 * at}]`, `S[${2 * at + 1}]`];
      say(
        any
          ? `J.setInt32(${u},${l},true);J.setInt32(${u}+4,${h},true);`
          : `if(${x}===${x})F[${u}>>3]=${x};else{I[${u}>>2]=${l};I[(${u}>>2)+1]=${h};}`,
      );
      proven(a);
    }
    /** An operand of SSE's: the number of the register it's in. */
    function vector(i: Insn): number {
      if (i.s !== MEM) return i.s;
      if (i.size === 32) wide(i, TEMP, false, false);
      else if (i.size === 16) readVector(i, TEMP, i.vex === 0);
      else if (i.size === 8) readDouble(i, TEMP);
      else {
        const [v] = read(memory(i), i.size);
        say(`${word(TEMP)}=${v};`);
        wrote(TEMP);
      }
      return TEMP;
    }
    /** What has no name of its own here is sse.ts's function. */
    function simd(op: Sse, d: number, s: number, imm: number): void {
      if (lanes(op, d, d, s, imm, false, () => `G[${op}](${d},${s},${imm});`))
        return;
      if (numbers(op, d, s, imm)) return;
      vectors(op, d, s, imm);
      wrote(d);
    }
    /**
     * What's done if results are numbers; else sse.ts does it, but in a piece
     * where that's often so only (its functions are calls).
     */
    function real(condition: string, then: string, call: string): void {
      if (often(insn)) return say(`if(${condition}){${then}}else{${call}}`);
      sure(condition);
      say(then);
    }
    /** Added to a double and taken away again, it leaves the nearest integer, or the even one of two. */
    const EVEN = "6755399441055744";
    /** Whether MXCSR has integers rounded so. */
    const NEAREST = `(S[${MXCSR}]&24576)===0`;
    /** Whether numbers compare as an immediate says: see sse.ts. */
    function compared(a: string, b: string, how: number): string {
      const is = [
        `${a}===${b}`,
        `${a}<${b}`,
        `${a}<=${b}`,
        `(${a}!==${a}||${b}!==${b})`,
        `${a}!==${b}`,
        `!(${a}<${b})`,
        `!(${a}<=${b})`,
        `(${a}===${a}&&${b}===${b})`,
        `!(${a}<${b}||${a}>${b})`,
        `!(${a}>=${b})`,
        `!(${a}>${b})`,
        "false",
        `(${a}<${b}||${a}>${b})`,
        `${a}>=${b}`,
        `${a}>${b}`,
        "true",
      ];
      return is[how & 15];
    }
    /**
     * What's done of all lanes at once, d = v op s, since nothing may have been
     * done where it's left to the interpreter: true if it's one of those.
     */
    function lanes(
      op: Sse,
      d: number,
      v: number,
      s: number,
      imm: number,
      long: boolean,
      call: () => string,
    ): boolean {
      const each = long ? [0, 1, 2, 3, 4, 5, 6, 7] : [0, 1, 2, 3];
      const at = (r: number, n: number): number =>
        at32(n < 4 ? r : r + UPPER_HALF, n & 3);
      const w = (r: number, n: number): string =>
        word(n < 4 ? r : r + UPPER_HALF, n & 3);
      const first = (n: number): string => flt(at(v, n));
      const second = (n: number): string => flt(at(s, n));
      const otherwise = (): string => (often(insn) ? call() : "");
      const written = (): void => {
        wrote(d);
        if (long) wrote(d + UPPER_HALF);
      };
      const floats = (
        e: (n: number) => string,
        ok?: (v: string[]) => string,
      ): true => {
        const v = each.map((n) => keep(e(n)));
        const then = v.map((t, n) => `E[${at(d, n)}]=${t};`).join("");
        if (ok) real(ok(v), then, otherwise());
        else say(then);
        v.forEach((t, n) => wrote32(at(d, n), t));
        return true;
      };
      /** That they're all less than that, NaNs aren't, by a sum that's as large at least. */
      const small = (v: string[], than: string): string =>
        `${v.map((t) => `abs(${t})`).join("+")}<${than}`;
      const integers = (e: (x: string) => string, also = ""): true => {
        const from = each.map(second);
        const v = from.map((t) => keep(e(t)));
        real(
          also + small(from, "2147483648"),
          v.map((t, n) => `${w(d, n)}=${t};`).join(""),
          otherwise(),
        );
        written();
        return true;
      };
      // (There's a NaN if their sum is one.)
      const sum = (v: string[]): string => {
        const t = keep(v.join("+"));
        return `${t}===${t}`;
      };
      switch (op) {
        case Sse.Cvtdq2ps:
          return floats((n) => `fround(${w(s, n)})`);
        case Sse.Cvttps2dq:
          return integers((t) => `${t}|0`);
        case Sse.Cvtps2dq:
          return integers((t) => `${t}+${EVEN}-${EVEN}|0`, `${NEAREST}&&`);
        case Sse.Minps:
        case Sse.Maxps: {
          const than = op === Sse.Minps ? "<" : ">";
          return floats(
            (n) => `${first(n)}${than}${second(n)}?${first(n)}:${second(n)}`,
            sum,
          );
        }
        case Sse.Divps:
          return floats(
            (n) => `fround(${first(n)}/${second(n)})`,
            (v) => [...each.map((n) => `${second(n)}!==0`), sum(v)].join("&&"),
          );
        case Sse.Sqrtps:
          return floats((n) => `fround(sqrt(${second(n)}))`, sum);
        case Sse.Roundps: {
          const from = each.map(second);
          const how = imm & 4 ? 0 : imm & 3;
          if (how !== 0) {
            const by = ["", "floor", "ceil", "trunc"][how];
            return floats((n) => `${by}(${from[n]})`, sum);
          }
          // (What's added leaves no room for what's behind the point; 0 has
          // the sign of what it was made of.)
          const near = from.map((t) => keep(`${t}+${EVEN}-${EVEN}`));
          return floats(
            (n) => `${near[n]}===0?${from[n]}*0:${near[n]}`,
            () =>
              (imm & 4 ? `${NEAREST}&&` : "") + small(from, "4503599627370496"),
          );
        }
        case Sse.Cmpps:
          for (const n of each)
            say(`${w(d, n)}=${compared(first(n), second(n), imm)}?-1:0;`);
          written();
          return true;
        case Sse.Pshufb: {
          // (If the mask is what it was so far.)
          const { mask } = insn;
          if (mask === null || mask.length !== each.length) return false;
          const same = mask.map((m, n) => `${w(s, n)}^${signed(m)}`).join("|");
          const then = aside(() =>
            mask
              .map((m, n) => keep(shuffled(n < 4 ? v : v + UPPER_HALF, m)))
              .forEach((t, n) => say(`${w(d, n)}=${t};`)),
          );
          real(`(${same})===0`, then, otherwise());
          written();
          return true;
        }
      }
      return false;
    }
    /** a op b of numbers, where the result isn't a NaN: true if it was one of those. */
    function numbers(op: Sse, d: number, s: number, imm: number): boolean {
      const call = `G[${op}](${d},${s},${imm});`;
      const one64 = (e: string, also = ""): true => {
        const t = keep(e);
        real(`${also}${t}===${t}`, `D[${at64(d)}]=${t};`, call);
        wrote64(at64(d), t);
        return true;
      };
      const one32 = (e: string, also = ""): true => {
        const t = keep(`fround(${e})`);
        real(`${also}${t}===${t}`, `E[${at32(d)}]=${t};`, call);
        wrote32(at32(d), t);
        return true;
      };
      const both = (sign: string): true => {
        const v = [0, 1].map((n) =>
          keep(`${dbl(at64(d, n))}${sign}${dbl(at64(s, n))}`),
        );
        real(
          `${v[0]}===${v[0]}&&${v[1]}===${v[1]}`,
          `D[${at64(d)}]=${v[0]};D[${at64(d, 1)}]=${v[1]};`,
          call,
        );
        v.forEach((t, n) => wrote64(at64(d, n), t));
        return true;
      };
      const [x, y] = [at64(d), at64(s)];
      const [f, g] = [at32(d), at32(s)];
      switch (op) {
        case Sse.Addsd:
          return one64(`${dbl(x)}+${dbl(y)}`);
        case Sse.Subsd:
          return one64(`${dbl(x)}-${dbl(y)}`);
        case Sse.Mulsd:
          return one64(`${dbl(x)}*${dbl(y)}`);
        case Sse.Divsd:
          // (By 0 the function does it, which says so in MXCSR.)
          return one64(`${dbl(x)}/${dbl(y)}`, `${dbl(y)}!==0&&`);
        case Sse.Sqrtsd:
          return one64(`sqrt(${dbl(y)})`);
        case Sse.Addss:
          return one32(`${flt(f)}+${flt(g)}`);
        case Sse.Subss:
          return one32(`${flt(f)}-${flt(g)}`);
        case Sse.Mulss:
          return one32(`${flt(f)}*${flt(g)}`);
        case Sse.Divss:
          return one32(`${flt(f)}/${flt(g)}`, `${flt(g)}!==0&&`);
        case Sse.Sqrtss:
          return one32(`sqrt(${flt(g)})`);
        case Sse.Cvtss2sd:
          return one64(flt(g));
        case Sse.Cvtsd2ss:
          return one32(dbl(y));
        case Sse.Addpd:
          return both("+");
        case Sse.Subpd:
          return both("-");
        case Sse.Mulpd:
          return both("*");
        case Sse.Unpckhpd:
        case Sse.Unpcklpd: {
          const n = op === Sse.Unpckhpd ? 1 : 0;
          const v = [known.get(at64(d, n)), known.get(at64(s, n))];
          vectors(op, d, s, imm);
          v.forEach((t, k) => wrote64(at64(d, k), t));
          return true;
        }
        case Sse.Xor:
          if (s !== d) return false;
          for (const n of [0, 1]) {
            say(`D[${at64(d, n)}]=0;`);
            wrote64(at64(d, n), "0");
          }
          return true;
      }
      return false;
    }
    /** Four bytes of a register's, as a word of pshufb's mask says. */
    function shuffled(x: number, mask: number): string {
      // (Those that are as far from where they go, of a word, go at once.)
      const parts = new Map<string, number>();
      for (let to = 0; to < 4; to++) {
        const m = (mask >>> (8 * to)) & 255;
        if (m & 128) continue;
        const from = m & 3;
        const by = 8 * (to - from);
        const key = `${(m & 15) >> 2} ${by}`;
        parts.set(key, (parts.get(key) ?? 0) | (255 << (8 * from)));
      }
      const words = [...parts].map(([key, bits]) => {
        const [n, by] = key.split(" ").map(Number);
        const w = word(x, n);
        // (What's shifted out needn't be cleared first.)
        const all = by < 0 ? -1 << -by : -1 >>> by;
        const some = bits === (all | 0) ? w : `(${w}&${signed(bits)})`;
        if (by === 0) return some;
        if (by > 0) return `${some}<<${by}`;
        return bits === 255 << -by ? `(${w}>>>${-by}&255)` : `${some}>>>${-by}`;
      });
      return words.length === 0 ? "0" : words.join("|");
    }
    function vectors(op: Sse, d: number, s: number, imm: number): void {
      const call = `G[${op}](${d},${s},${imm})`;
      const each = (f: (a: string, b: string) => string): void => {
        for (let n = 0; n < 4; n++)
          say(`${word(d, n)}=${f(word(d, n), word(s, n))};`);
      };
      /** The same, of names. */
      const named = (f: (a: string, b: string) => string): void => {
        for (let n = 0; n < 4; n++) {
          const r = f(keep(word(d, n)), keep(word(s, n)));
          say(`${word(d, n)}=${r};`);
        }
      };
      const become = (v: string[]): void => {
        v.map(keep).forEach((t, n) => say(`${word(d, n)}=${t};`));
      };
      switch (op) {
        case Sse.And:
          return each((a, b) => `${a}&${b}`);
        case Sse.Or:
          return each((a, b) => `${a}|${b}`);
        case Sse.Andn:
          return each((a, b) => `~${a}&${b}`);
        case Sse.Xor:
          return each((a, b) => (s === d ? "0" : `${a}^${b}`));
        case Sse.Paddd:
          return each((a, b) => `${a}+${b}`);
        case Sse.Psubd:
          return each((a, b) => (s === d ? "0" : `${a}-${b}`));
        case Sse.Pmulld:
          return each((a, b) => `imul(${a},${b})`);
        case Sse.Pcmpeqd:
          return each((a, b) => (s === d ? "-1" : `${a}===${b}?-1:0`));
        case Sse.Pcmpgtd:
          return each((a, b) => `${a}>${b}?-1:0`);
        case Sse.Pminsd:
        case Sse.Pmaxsd:
        case Sse.Pminud:
        case Sse.Pmaxud: {
          const u = op === Sse.Pminud || op === Sse.Pmaxud ? ">>>0" : "";
          const than = op === Sse.Pminsd || op === Sse.Pminud ? "<" : ">";
          return named((a, b) => `${a}${u}${than}${b}${u}?${a}:${b}`);
        }
        case Sse.Paddb:
          return named(
            (a, b) =>
              `(${a}&2139062143)+(${b}&2139062143)^(${a}^${b})&-2139062144`,
          );
        case Sse.Psubb:
          if (s === d) return each(() => "0");
          return named(
            (a, b) =>
              `(${a}|-2139062144)-(${b}&2139062143)^(${a}^~${b})&-2139062144`,
          );
        case Sse.Paddw:
          return named((a, b) => `${a}+${b}&65535|(${a}>>>16)+(${b}>>>16)<<16`);
        case Sse.Psubw:
          if (s === d) return each(() => "0");
          return named((a, b) => `${a}-${b}&65535|(${a}>>>16)-(${b}>>>16)<<16`);
        case Sse.Pcmpeqb:
          if (s === d) return each(() => "-1");
          return named((a, b) => {
            const x = keep(`${a}^${b}`);
            return `imul(~((${x}&2139062143)+2139062143|${x}|2139062143)>>>7,255)`;
          });
        case Sse.Pcmpeqw:
          if (s === d) return each(() => "-1");
          return named((a, b) => {
            const x = keep(`${a}^${b}`);
            return `((${x}&65535)===0?65535:0)|(${x}>>>16===0?-65536:0)`;
          });
        case Sse.Paddq:
        case Sse.Psubq:
          if (op === Sse.Psubq && s === d) return each(() => "0");
          for (const n of [0, 2]) {
            const [a, ah, b, bh] = [
              word(d, n),
              word(d, n + 1),
              word(s, n),
              word(s, n + 1),
            ].map(keep);
            const [r, rh] = (op === Sse.Paddq ? add : subtract)(
              [a, ah],
              [b, bh],
            );
            say(`${word(d, n)}=${r};${word(d, n + 1)}=${rh};`);
          }
          return;
        case Sse.Pmuludq:
          for (const n of [0, 2]) {
            const a = keep(word(d, n));
            const b = keep(word(s, n));
            const r = keep(`imul(${a},${b})`);
            say(`${word(d, n)}=${r};${word(d, n + 1)}=${upperOf(a, b, r)};`);
          }
          return;
        case Sse.Punpcklqdq:
        case Sse.Unpcklpd:
          say(`${word(d, 2)}=${word(s)};${word(d, 3)}=${word(s, 1)};`);
          return;
        case Sse.Punpckhqdq:
        case Sse.Unpckhpd:
          say(
            `${word(d)}=${word(d, 2)};${word(d, 1)}=${word(d, 3)};${word(d, 2)}=${word(s, 2)};${word(d, 3)}=${word(s, 3)};`,
          );
          return;
        case Sse.Punpcklbw:
        case Sse.Punpckhbw:
        case Sse.Punpcklwd:
        case Sse.Punpckhwd: {
          const n = op === Sse.Punpckhbw || op === Sse.Punpckhwd ? 2 : 0;
          const from = [n, n + 1].map((k) => [
            keep(word(d, k)),
            keep(word(s, k)),
          ]);
          if (op === Sse.Punpcklwd || op === Sse.Punpckhwd)
            return become(
              from.flatMap(([a, b]) => [
                `${a}&65535|${b}<<16`,
                `${a}>>>16|${b}&-65536`,
              ]),
            );
          return become(
            from.flatMap(([a, b]) => [
              `${a}&255|(${b}&255)<<8|(${a}&65280)<<8|(${b}&65280)<<16`,
              `${a}>>>16&255|${b}>>>8&65280|${a}>>>8&16711680|${b}&-16777216`,
            ]),
          );
        }
        case Sse.Punpckldq:
        case Sse.Unpcklps:
          return become([word(d), word(s), word(d, 1), word(s, 1)]);
        case Sse.Punpckhdq:
        case Sse.Unpckhps:
          return become([word(d, 2), word(s, 2), word(d, 3), word(s, 3)]);
        case Sse.Shufps:
          return become([
            word(d, imm & 3),
            word(d, (imm >> 2) & 3),
            word(s, (imm >> 4) & 3),
            word(s, (imm >> 6) & 3),
          ]);
        case Sse.Shufpd: {
          const [a, b] = [2 * (imm & 1), imm & 2];
          return become([
            word(d, a),
            word(d, a + 1),
            word(s, b),
            word(s, b + 1),
          ]);
        }
        case Sse.PermilpdImm: {
          const [a, b] = [2 * (imm & 1), imm & 2];
          return become([
            word(s, a),
            word(s, a + 1),
            word(s, b),
            word(s, b + 1),
          ]);
        }
        case Sse.Movddup:
          return become([word(s), word(s, 1), word(s), word(s, 1)]);
        case Sse.Movsldup:
          return become([word(s), word(s), word(s, 2), word(s, 2)]);
        case Sse.Movshdup:
          return become([word(s, 1), word(s, 1), word(s, 3), word(s, 3)]);
        case Sse.Psrldq:
        case Sse.Pslldq:
        case Sse.Palignr: {
          // Bytes from `imm` on of s and then d: words, or parts of two.
          const n = Math.min(imm, 32);
          const all = [0, 1, 2, 3].map((k) =>
            word(op === Sse.Palignr ? s : d, k),
          );
          const more =
            op === Sse.Palignr
              ? [0, 1, 2, 3].map((k) => word(d, k))
              : ["0", "0", "0", "0"];
          const [bytes, by] =
            op === Sse.Pslldq
              ? [[...more, ...all], 16 - Math.min(n, 16)]
              : [[...all, ...more], n];
          const w = bytes.map((x) => (x === "0" ? x : keep(x)));
          const from = by >> 2;
          const bits = 8 * (by & 3);
          for (let k = 0; k < 4; k++) {
            const a = w[from + k] ?? "0";
            const b = w[from + k + 1] ?? "0";
            say(
              `${word(d, k)}=${bits === 0 ? a : `${a}>>>${bits}|${b}<<${32 - bits}`};`,
            );
          }
          return;
        }
        case Sse.Pslld:
        case Sse.Psrld:
        case Sse.Psrad:
          if (s !== IMM) break;
          if (imm > 31 && op !== Sse.Psrad) return each(() => "0");
          return each(
            (a) =>
              `${a}${op === Sse.Pslld ? "<<" : op === Sse.Psrld ? ">>>" : ">>"}${Math.min(imm, 31)}`,
          );
        case Sse.Psllq:
        case Sse.Psrlq:
          if (s !== IMM) break;
          if (imm > 63) return each(() => "0");
          if (imm === 0) return;
          for (const n of [0, 2]) {
            const a = keep(word(d, n));
            const ah = keep(word(d, n + 1));
            const m = imm & 31;
            const [r, rh] =
              op === Sse.Psllq
                ? imm < 32
                  ? [`${a}<<${m}`, `${ah}<<${m}|${a}>>>${32 - m}`]
                  : ["0", `${a}<<${m}`]
                : imm < 32
                  ? [`${a}>>>${m}|${ah}<<${32 - m}`, `${ah}>>>${m}`]
                  : [`${ah}>>>${m}`, "0"];
            say(`${word(d, n)}=${r};${word(d, n + 1)}=${rh};`);
          }
          return;
        case Sse.Addps:
        case Sse.Subps:
        case Sse.Mulps: {
          // (NaNs are the function's; there's one if their sum is.)
          const sign = op === Sse.Addps ? "+" : op === Sse.Subps ? "-" : "*";
          const v = [0, 1, 2, 3].map((n) =>
            keep(`fround(E[${at32(d, n)}]${sign}E[${at32(s, n)}])`),
          );
          const sum = keep(v.join("+"));
          real(
            `${sum}===${sum}`,
            v.map((x, n) => `E[${at32(d, n)}]=${x};`).join(""),
            `${call};`,
          );
          return;
        }
        case Sse.Blendvps:
          for (let n = 0; n < 4; n++)
            say(`${word(d, n)}=${word(imm, n)}<0?${word(s, n)}:${word(d, n)};`);
          return;
        case Sse.Pblendvb:
          for (let n = 0; n < 4; n++) {
            const k = keep(`imul(${word(imm, n)}>>>7&16843009,255)`);
            say(`${word(d, n)}=${word(s, n)}&${k}|${word(d, n)}&~${k};`);
          }
          return;
        case Sse.Blendps:
        case Sse.Pblendd:
          for (let n = 0; n < 4; n++)
            if ((imm >> n) & 1) say(`${word(d, n)}=${word(s, n)};`);
          return;
        case Sse.PermilpsImm:
        case Sse.Pshufd:
          return become([0, 2, 4, 6].map((n) => word(s, (imm >> n) & 3)));
      }
      say(`${call};`);
    }

    /** AVX's of each half: as the interpreter does it (see there). */
    function halves(i: Insn): void {
      const { d, v, aux: op, imm } = i;
      const s = i.s === IMM ? IMM : vector(i);
      const sign = PACKED[op];
      if (sign !== undefined && !often(i)) {
        const singles =
          op === Sse.Addps || op === Sse.Subps || op === Sse.Mulps;
        const n = (singles ? 4 : 2) * i.vex;
        const half = singles ? 4 : 2;
        const at = (x: number, k: number): number =>
          (singles ? at32 : at64)(k < half ? x : x + UPPER_HALF, k % half);
        const got = Array.from({ length: n }, (_, k) =>
          keep(
            singles
              ? `fround(${flt(at(v, k))}${sign}${flt(at(s, k))})`
              : `${dbl(at(v, k))}${sign}${dbl(at(s, k))}`,
          ),
        );
        sure(got.map((t) => `${t}===${t}`).join("&&"));
        got.forEach((t, k) => {
          say(`${singles ? "E" : "D"}[${at(d, k)}]=${t};`);
          if (singles) wrote32(at(d, k), t);
          else wrote64(at(d, k), t);
        });
        if (i.vex === 1) clear(d);
        return;
      }
      const long = i.vex === 2;
      const from = v < 0 ? s : v;
      const call = (): string => {
        const was = known;
        known = new Map();
        const text = aside(() =>
          apiece(i, s, (op, d, s, imm) => say(`G[${op}](${d},${s},${imm});`)),
        );
        known = was;
        return text;
      };
      if (lanes(op, d, from, s, imm, long, call)) {
        if (!long) clear(d);
        return;
      }
      apiece(i, s, simd);
    }
    /** Each half by itself, as d = f(d, s). */
    function apiece(
      i: Insn,
      s: number,
      f: (op: Sse, d: number, s: number, imm: number) => void,
    ): void {
      const { d, v, aux: op, imm } = i;
      const most = op >= Sse.Psrlw && op <= Sse.Psllq;
      const blend = op >= Sse.Blendvps && op <= Sse.Pblendvb;
      const aside = v >= 0 && v !== d && (s === d || (blend && imm === d));
      const to = aside ? TEMP2 : d;
      let count = s;
      if (most && i.vex === 2 && s === d) copy((count = COUNT), s);
      if (v >= 0) copy(to, v);
      f(op, to, s, imm);
      if (aside) copy(d, to);
      if (i.vex === 1) return clear(d);
      if (v >= 0) copy(to + UPPER_HALF, v + UPPER_HALF);
      f(
        op,
        to + UPPER_HALF,
        s === IMM ? IMM : most ? count : s + UPPER_HALF,
        upperImmediate(op, imm),
      );
      if (aside) copy(d + UPPER_HALF, to + UPPER_HALF);
    }
    /** What's VEX's: true if it was done. */
    function vexed(i: Insn): boolean {
      // (Once a block for each register would do; it's one operation.)
      if (i.vex === 2 && i.d < 16 && i.op !== Op.VZero && i.op !== Op.XMask)
        say(`S[${UPPERS}]|=${1 << i.d};`);
      switch (i.op) {
        case Op.VMov: {
          const long = i.size === 32;
          if (i.s === MEM || i.d === MEM) {
            const [x, store] = i.d === MEM ? [i.s, true] : [i.d, false];
            if (long) wide(i, x, store, i.aux !== 0);
            else if (store) writeVector(i, x, i.aux !== 0);
            else readVector(i, x, i.aux !== 0);
            if (!long && !store) clear(x);
            return true;
          }
          copy(i.d, i.s);
          if (long) copy(i.d + UPPER_HALF, i.s + UPPER_HALF);
          else clear(i.d);
          return true;
        }
        case Op.VSse:
          halves(i);
          return true;
        case Op.VWhole: {
          const s = vector(i);
          const { d } = i;
          switch (i.aux) {
            case Whole.Broadcastd:
            case Whole.Broadcastq:
            case Whole.Broadcast128: {
              const n = [1, 2, 0, 0, 4][i.aux - Whole.Broadcastd] || 4;
              const v = Array.from({ length: n }, (_, k) => keep(word(s, k)));
              for (let k = 0; k < 4; k++) {
                say(`${word(d, k)}=${v[k % n]};`);
                if (i.vex === 2) say(`${word(d + UPPER_HALF, k)}=${v[k % n]};`);
              }
              break;
            }
            case Whole.Broadcastb:
            case Whole.Broadcastw: {
              const one = i.aux === Whole.Broadcastb;
              const v = keep(
                `imul(${word(s)}&${one ? 255 : 65535},${one ? 0x01010101 : 0x00010001})`,
              );
              for (let k = 0; k < 4; k++) {
                say(`${word(d, k)}=${v};`);
                if (i.vex === 2) say(`${word(d + UPPER_HALF, k)}=${v};`);
              }
              break;
            }
            case Whole.Permd: {
              const call = `A[${i.aux}](${d},${i.v},${s},${i.imm});`;
              const { mask } = i;
              if (mask === null || mask.length === 0) {
                say(call);
                break;
              }
              // (As pshufb's.)
              const w = (r: number, n: number): string =>
                word(n < 4 ? r : r + UPPER_HALF, n & 3);
              const same = mask.map((m, n) => `${w(i.v, n)}^${signed(m)}`);
              const then = aside(() =>
                mask
                  .map((m) => keep(w(s, m & 7)))
                  .forEach((t, n) => say(`${w(d, n)}=${t};`)),
              );
              real(`(${same.join("|")})===0`, then, call);
              break;
            }
            default:
              say(`A[${i.aux}](${d},${i.v},${s},${i.imm});`);
          }
          wrote(d);
          wrote(d + UPPER_HALF);
          if (i.vex === 1) clear(d);
          return true;
        }
        case Op.XTest: {
          if (i.aux === 2) return false;
          const s = vector(i);
          const both: string[] = [];
          const only: string[] = [];
          for (const half of i.vex === 2 ? [0, UPPER_HALF] : [0])
            for (let n = 0; n < 4; n++) {
              const a = keep(word(i.d + half, n));
              const b = keep(word(s + half, n));
              both.push(`${a}&${b}`);
              only.push(`~${a}&${b}`);
            }
          const none = (v: string[]): string =>
            i.aux === 0 ? `(${v.join("|")})===0` : `(${v.join("|")})>=0`;
          const zero = `${none(both)}?64:0`;
          flags = {
            at: "packed",
            f: keep(live & CF ? `(${zero})|(${none(only)}?1:0)` : zero),
          };
          return true;
        }
        case Op.VGather:
          return gather(i);
        case Op.VFma:
          fma(i, vector(i));
          return true;
        case Op.VExtract: {
          const from = i.s + (i.imm & 1 ? UPPER_HALF : 0);
          if (i.d === MEM) writeVector(i, from, false);
          else {
            copy(i.d, from);
            clear(i.d);
          }
          return true;
        }
        case Op.VZero: {
          say(`if(S[${UPPERS}]!==0)zu();`);
          known.clear();
          if (i.aux) say(`S.fill(0,${XMM},${XMM + 64});`);
          return true;
        }
        case Op.XStore:
        case Op.XStoreHalf:
        case Op.XToG:
        case Op.XComi:
        case Op.XToInt:
        case Op.XExtract:
          plain(i);
          return true;
        case Op.XMask: {
          if (i.vex === 1) {
            plain(i);
            return true;
          }
          if (i.aux === 0) {
            const bits = Array.from({ length: 8 }, (_, n) => {
              const w = word(n < 4 ? i.s : i.s + UPPER_HALF, n & 3);
              return n === 7 ? `${w}>>>31<<7` : `(${w}>>>31)<<${n}`;
            });
            set(i.d, bits.join("|"), "0", S_ | Z_);
            return true;
          }
          if (i.aux !== 2) return false;
          set(i.d, `${signs(i.s)}|(${signs(i.s + UPPER_HALF)})<<16`, "0", Z_);
          return true;
        }
        case Op.XLoad:
        case Op.XFromG:
          plain(i);
          clear(i.d);
          return true;
        case Op.XMerge:
        case Op.XFromInt:
        case Op.XLoadHalf:
        case Op.XInsert:
        case Op.Pinsrw: {
          if (i.v === i.d) plain(i);
          else {
            // (Aside: s may be d, or not to be read.)
            copy(TEMP2, i.v);
            const j = { ...i, d: TEMP2 };
            if (i.op === Op.Pinsrw) {
              // (Which only the interpreter has.)
              return false;
            }
            plain(j);
            copy(i.d, TEMP2);
          }
          clear(i.d);
          return true;
        }
        case Op.Shiftx:
          shiftx(i);
          return true;
        case Op.Andn: {
          const b = value(i, i.s, i.size);
          const [a, ah] = [lo(i.v), i.size === 8 ? hi(i.v) : "0"];
          const r = keep(`~${a}&${b[0]}`);
          const rh = i.size === 8 ? keep(`~${ah}&${b[1]}`) : "0";
          came(Kind.Logic, i.size, ["0", "0"], ["0", "0"], [r, rh]);
          set(
            i.d,
            r,
            rh,
            i.size === 4 ? Z_ : (b[2] & Z_) | (b[2] & kinds[i.v] & S_),
          );
          return true;
        }
        case Op.Bls: {
          if (live & CF) return false;
          const b = value(i, i.s, i.size);
          const a = keep(b[0]);
          const op = ["", "&", "^", "&~"][i.aux];
          const l = keep(`${a}-1|0`);
          const r = keep(`${a}${op}${l}`);
          let rh = "0";
          if (i.size === 8) {
            const ah = keep(b[1]);
            rh = keep(`${ah}${op}(${ah}-(${a}===0?1:0)|0)`);
          }
          came(Kind.Logic, i.size, ["0", "0"], ["0", "0"], [r, rh]);
          set(i.d, r, rh, i.size === 4 ? Z_ : 0);
          return true;
        }
        case Op.Bzhi: {
          if (live & CF || i.size !== 4) return false;
          const [a] = value(i, i.s, 4);
          const n = keep(`${lo(i.v)}&255`);
          const r = keep(`${n}>31?${a}:${a}&(1<<${n})-1`);
          came(Kind.Logic, 4, ["0", "0"], ["0", "0"], [r, "0"]);
          set(i.d, r, "0", Z_);
          return true;
        }
        case Op.Mulx: {
          const [b, bh] = value(i, i.s, i.size);
          if (i.size === 8) {
            say(`mu(${lo(RDX)},${hi(RDX)},${b},${bh});`);
            set(i.v, "M4[0]", "M4[1]", 0);
            set(i.d, "M4[2]", "M4[3]", 0);
            return true;
          }
          const a = keep(lo(RDX));
          const c = keep(b);
          const r = keep(`imul(${a},${c})`);
          const h = keep(`${upperOf(a, c, r)}`);
          set(i.v, r, "0", Z_);
          set(i.d, h, "0", Z_);
          return true;
        }
      }
      return false;
    }
    /** A double's upper half and its lower, whose products are exact. */
    function apart(x: string): [string, string] {
      let v = split.get(x);
      if (v === undefined) {
        const t = keep(`134217729*${x}`);
        const h = keep(`${t}-(${t}-${x})`);
        split.set(x, (v = [h, keep(`${x}-${h}`)]));
      }
      return v;
    }
    /** Floats' a * b + c, and what's 0 if it's that and a number. */
    function fused(
      a: string,
      b: string,
      c: string,
      kind: number,
    ): [string, string] {
      // (A double has the product, and the sum but for its last bits: they
      // don't matter if a little more and a little less make the same float.)
      const p = `${kind > 1 ? "-" : ""}(${a}*${b})`;
      const t = keep(`${p}${kind & 1 ? "-" : "+"}${c}`);
      const q = keep(`fround(${t}*1.0000000000000002)`);
      return [q, `abs(${q}-fround(${t}*0.9999999999999998))`];
    }
    /** FMA's, as fma.ts has it (see there), for each number by itself; what that isn't for sse.ts does. */
    function fma(i: Insn, s: number): void {
      const { d, v, aux: how } = i;
      const scalar = (how & 64) !== 0;
      const long = i.vex === 2 && !scalar;
      const kind = how & 7;
      const form = (how >> 3) & 3;
      const [a, b, c] =
        form === 0 ? [d, s, v] : form === 1 ? [v, d, s] : [v, s, d];
      const call = `X(${d},${v},${s},${how},${long});`;
      const minus = (x: string, not: boolean): string => (not ? `-${x}` : x);
      // (Floats' are a call: it's as fast, and V8 has enough to do with the rest.)
      if (kind > 3 || !(how & 32 || scalar)) {
        say(kind > 3 ? call : `Y(${d},${a},${b},${c},${kind},${long});`);
        wrote(d);
        if (long) wrote(d + UPPER_HALF);
        else clear(d);
        return;
      }
      if (!(how & 32)) {
        const [q, off] = fused(flt(at32(a)), flt(at32(b)), flt(at32(c)), kind);
        real(`${off}===0`, `E[${at32(d)}]=${q};`, call);
        wrote32(at32(d), q);
        if (often(i)) known.clear();
        return clear(d);
      }
      const lanes = scalar ? [0] : long ? [0, 1, 2, 3] : [0, 1];
      const where = (r: number, n: number): number =>
        at64(n < 2 ? r : r + UPPER_HALF, n & 1);
      const good: string[] = [];
      const got = lanes.map((n) => {
        const x = dbl(where(a, n));
        const y = dbl(where(b, n));
        const w = keep(minus(dbl(where(c, n)), (kind & 1) !== 0));
        const [xh, xl] = apart(x);
        const [yh, yl] = apart(y);
        const p = keep(`${x}*${y}`);
        const e = keep(
          `${xl}*${yl}-(${p}-${xh}*${yh}-${xl}*${yh}-${xh}*${yl})`,
        );
        // (The product with its sign, and its error with that.)
        const [m, l] = kind & 2 ? [keep(`-${p}`), "-"] : [p, "+"];
        const r = keep(`${m}+${w}`);
        const t = keep(`${r}-${m}`);
        const u = keep(`${m}-(${r}-${t})+(${w}-${t})${l}${e}`);
        const q = keep(`${u}===0?${r}:${r}+${u}`);
        const k = keep(`2*(${u}-(${q}-${r}))`);
        good.push(
          `(abs(${p})>1e-250||${x}===0||${y}===0)&&${q}===${q}&&(${k}===0||${q}+${k}-${q}!==${k})`,
        );
        return q;
      });
      real(
        good.join("&&"),
        got.map((t, n) => `D[${where(d, n)}]=${t};`).join(""),
        call,
      );
      // (Its last bits may not be what they'd be here, if it was called.)
      got.forEach((t, n) => wrote64(where(d, n), often(i) ? undefined : t));
      if (!long) clear(d);
    }
    /**
     * vgatherdps and vpgatherdd of all elements, forwards from below 4 GiB on:
     * where they are is found out first, as nothing's been done then if one
     * isn't there.
     */
    function gather(i: Insn): boolean {
      const { scale } = i;
      if (i.size !== 4 || i.aux !== 4 || i.a32 || i.seg !== 0 || often(i))
        return false;
      const lanes = i.vex === 2 ? [0, 1, 2, 3, 4, 5, 6, 7] : [0, 1, 2, 3];
      const at = (r: number, n: number): string =>
        word(n < 4 ? r : r + UPPER_HALF, n & 3);
      const a = memory({ ...i, index: -1 });
      const by = lanes.map((n) => keep(at(i.index, n)));
      const all = keep(by.join("|"));
      sure(
        `(${lanes.map((n) => at(i.v, n)).join("&")})<0&&${a.up === "0" ? "" : `(${a.up})===0&&`}(${all}>>>${31 - scale})===0&&(${a.at}>>>0)+(${all}<<${scale})<4294967296`,
      );
      const u = by.map((x) => {
        const p = keep(`${a.at}+(${scale ? `${x}<<${scale}` : x})|0`);
        return keep(`R[${p}>>>12]|${p}&4095`);
      });
      sure(`((${u.join("|")})&${masks[4]})===0`);
      const v = u.map((x) => keep(`I[${x}>>2]`));
      lanes.forEach((n) => {
        say(`${at(i.d, n)}=${v[n]};`);
        say(`${at(i.v, n)}=0;`);
      });
      for (const r of [i.d, i.v]) {
        wrote(r);
        if (i.vex === 2) wrote(r + UPPER_HALF);
        else clear(r);
      }
      return true;
    }
    /** pmovmskb's bits of 16 bytes. */
    const signs = (x: number): string => {
      const four = (n: number): string =>
        `imul(${word(x, n)}>>>7&16843009,270549120)>>>28`;
      return `${four(0)}|(${four(1)})<<4|(${four(2)})<<8|(${four(3)})<<12`;
    };
    /** A shift that leaves the flags: by a register, or rorx's immediate. */
    function shiftx(i: Insn): void {
      const [v, vh, was] = value(i, i.s, i.size);
      const a = keep(v);
      const how = i.aux;
      if (i.size === 4) {
        const n = i.v < 0 ? String(i.imm) : keep(`${lo(i.v)}&31`);
        const r =
          how === Shift.Shl
            ? `${a}<<${n}`
            : how === Shift.Shr
              ? `${a}>>>${n}|0`
              : how === Shift.Sar
                ? `${a}>>${n}`
                : i.imm === 0
                  ? a
                  : `${a}>>>${n}|${a}<<${32 - i.imm}`;
        return set(i.d, r, "0", Z_);
      }
      const ah = keep(vh);
      if (how === Shift.Ror) {
        const [x, xh] = i.imm >= 32 ? [ah, a] : [a, ah];
        const n = i.imm & 31;
        if (n === 0) return set(i.d, x, xh, 0);
        return set(
          i.d,
          `${x}>>>${n}|${xh}<<${32 - n}`,
          `${xh}>>>${n}|${x}<<${32 - n}`,
          0,
        );
      }
      const n = keep(`${lo(i.v)}&63`);
      if (how === Shift.Shl) {
        const h = keep(
          `${n}>=32?${a}<<${n}:${n}===0?${ah}:${ah}<<${n}|${a}>>>32-${n}`,
        );
        return set(i.d, `${n}>=32?0:${a}<<${n}`, h, 0);
      }
      const op = how === Shift.Shr ? ">>>" : ">>";
      const h = keep(
        `${n}>=32?${how === Shift.Shr ? "0" : `${ah}>>31`}:${ah}${op}${n}|0`,
      );
      set(
        i.d,
        `${n}>=32?${ah}${op}${n}|0:${n}===0?${a}:${a}>>>${n}|${ah}<<32-${n}`,
        h,
        how === Shift.Shr ? was & Z_ : was & S_,
      );
    }

    // -------------------------------------------- each instruction

    function push(v: string, vh: string): void {
      const a: Address = {
        at: keep(`${lo(RSP)}-8|0`),
        up: hi(RSP),
        base: RSP,
      };
      write(a, 8, v, vh);
      // (It was 0 above, and what's 8 less was reached: it is still.)
      set(RSP, a.at, "0", Z_);
    }
    const top = (): Address => ({ at: lo(RSP), up: hi(RSP), base: RSP });
    /** rsp goes up by what was read there. */
    const release = (n: number): void => set(RSP, `${lo(RSP)}+${n}|0`, "0", Z_);

    /** One instruction, which goes on to the next. */
    function emit(i: Insn): void {
      if ((i.d === MEM || i.s === MEM) && strange(i) && i.op !== Op.Nop)
        return perform();
      if (often(i) && onlyOne(i)) return perform();
      if (i.vex === 0) return plain(i);
      if (!vexed(i)) perform();
    }
    function plain(i: Insn): void {
      const { size } = i;
      switch (i.op) {
        case Op.Nop:
          return;
        case Op.Alu: {
          if (i.d !== MEM) {
            const b = value(i, i.s, size);
            const a = value(i, i.d, size);
            const [r, rh, kind] = arithmetic(i.aux, size, a, b);
            if (i.aux !== Alu.Cmp) setRegister(i.d, size, r, rh, kind);
            return;
          }
          if (i.aux === Alu.Cmp) {
            const a = value(i, MEM, size);
            arithmetic(Alu.Cmp, size, a, value(i, i.s, size));
            return;
          }
          const u = change(memory(i), size);
          const [a, ah] = there(u, size);
          const [r, rh] = arithmetic(
            i.aux,
            size,
            [a, ah, 0],
            value(i, i.s, size),
          );
          put(u, size, r, rh);
          return;
        }
        case Op.Test: {
          const a = value(i, i.d, size);
          if (i.d === i.s) {
            // (With itself: it's the register that's looked at.)
            came(
              Kind.Logic,
              size,
              ["0", "0"],
              ["0", "0"],
              [keep(a[0]), size === 8 ? keep(a[1]) : "0"],
            );
            return;
          }
          arithmetic(Alu.And, size, a, value(i, i.s, size));
          return;
        }
        case Op.Mov: {
          const [v, vh, kind] = value(i, i.s, size);
          if (i.d === MEM) return write(memory(i), size, v, vh);
          return setRegister(i.d, size, v, vh, kind);
        }
        case Op.Lea: {
          if (i.a32) return perform();
          if (size !== 8) {
            const terms = [
              i.base === RIP
                ? code((pc + i.len) | 0)
                : i.base >= 0
                  ? lo(i.base)
                  : "",
              i.index >= 0 ? `(${lo(i.index)}<<${i.scale})` : "",
              signed(i.disp),
            ].filter((x) => x);
            return setRegister(i.d, size, keep(`${terms.join("+")}|0`));
          }
          if (i.base === RIP)
            return set(
              i.d,
              `${code((pc + i.len) | 0)}+${signed(i.disp)}|0`,
              "0",
              Z_,
            );
          let sum: [string, string] | null = null;
          if (i.base >= 0) sum = [keep(lo(i.base)), keep(hi(i.base))];
          if (i.index >= 0) {
            const n = i.scale;
            const il = keep(lo(i.index));
            const ih = keep(hi(i.index));
            const t: [string, string] =
              n === 0
                ? [il, ih]
                : [keep(`${il}<<${n}`), keep(`${ih}<<${n}|${il}>>>${32 - n}`)];
            sum = sum === null ? t : add(sum, t);
          }
          const d: [string, string] = [signed(i.disp), signed(i.disp >> 31)];
          sum = sum === null ? d : i.disp !== 0 ? add(sum, d) : sum;
          return set(i.d, sum[0], sum[1], 0);
        }
        case Op.Movzx: {
          const [v] = value(i, i.s, i.aux);
          return setRegister(i.d, size, v, "0", S_ | Z_);
        }
        case Op.Movsx: {
          const [v] = value(i, i.s, i.aux);
          const x =
            i.aux === 1 ? `${v}<<24>>24` : i.aux === 2 ? `${v}<<16>>16` : v;
          return setRegister(i.d, size, x, "0", size === 8 ? S_ : 0);
        }
        case Op.Cbw:
          if (size === 8) return set(RAX, lo(RAX), "0", S_);
          return setRegister(
            RAX,
            size,
            size === 4 ? `${lo(RAX)}<<16>>16` : `${lo(RAX)}<<24>>24`,
          );
        case Op.Cwd:
          if (size === 8) {
            const s = keep(kinds[RAX] === 0 ? `${hi(RAX)}>>31` : `${hi(RAX)}`);
            lo(RAX);
            return set(RDX, s, "0", S_);
          }
          return setRegister(
            RDX,
            size,
            size === 4 ? `${lo(RAX)}>>31` : `${lo(RAX)}<<16>>31`,
          );
        case Op.Inc:
        case Op.Dec: {
          const up = i.op === Op.Inc;
          const mem = i.d === MEM;
          const u = mem ? change(memory(i), size) : "";
          const [a, ah] = mem ? there(u, size) : value(i, i.d, size);
          const x = keep(a);
          const xh = size === 8 ? keep(ah) : "0";
          const c = live & CF ? carry() : "0";
          const r = keep(`${x}${up ? "+" : "-"}1|0`);
          const rh =
            size === 8
              ? keep(up ? `${xh}+(${r}===0?1:0)|0` : `${xh}-(${x}===0?1:0)|0`)
              : "0";
          came(up ? Kind.Inc : Kind.Dec, size, [x, xh], [c, "0"], [r, rh]);
          if (mem) put(u, size, r, rh);
          else setRegister(i.d, size, r, rh);
          return;
        }
        case Op.Not:
        case Op.Neg: {
          const mem = i.d === MEM;
          const u = mem ? change(memory(i), size) : "";
          const [a, ah] = mem ? there(u, size) : value(i, i.d, size);
          const kind =
            mem || i.op === Op.Neg ? 0 : kinds[i.d < 16 ? i.d : 0] & S_;
          const [r, rh] =
            i.op === Op.Neg
              ? arithmetic(Alu.Sub, size, ["0", "0", S_ | Z_], [a, ah, 0])
              : [keep(`~${a}`), size === 8 ? keep(`~${ah}`) : "0"];
          if (mem) put(u, size, r, rh);
          else setRegister(i.d, size, r, rh, size === 8 ? kind : 0);
          return;
        }
        case Op.Imul2:
        case Op.Imul3: {
          if (size === 2) return perform();
          const b = value(i, i.s, size);
          const a: [string, string, number] =
            i.op === Op.Imul2
              ? value(i, i.d, size)
              : [signed(i.imm), signed(i.immHi), 0];
          const asked = (live & (CF | OF)) !== 0;
          if (size === 4) {
            const r = keep(`imul(${a[0]},${b[0]})`);
            // (A double's off by less than what tells them apart.)
            flags = !asked
              ? { at: "packed", f: "0" }
              : {
                  at: "packed",
                  f: keep(`${a[0]}*${b[0]}===${r}?0:${CF | OF}`),
                };
            return set(i.d, r, "0", Z_);
          }
          if (asked) {
            say(`mi(${a[0]},${a[1]},${b[0]},${b[1]});`);
            flags = {
              at: "packed",
              f: keep(`M4[2]===M4[3]&&M4[2]===M4[1]>>31?0:${CF | OF}`),
            };
            return set(i.d, "M4[0]", "M4[1]", 0);
          }
          flags = { at: "packed", f: "0" };
          const r = keep(`imul(${a[0]},${b[0]})`);
          return set(
            i.d,
            r,
            `${upperOf(a[0], b[0], r)}+imul(${a[0]},${b[1]})+imul(${a[1]},${b[0]})|0`,
            0,
          );
        }
        case Op.Mul:
        case Op.Imul1: {
          if (live !== 0 || size < 4) return perform();
          const b = value(i, i.s, size);
          flags = { at: "nowhere" };
          if (size === 8) {
            const f = i.op === Op.Mul ? "mu" : "mi";
            say(`${f}(${lo(RAX)},${hi(RAX)},${b[0]},${b[1]});`);
            set(RAX, "M4[0]", "M4[1]", 0);
            return set(RDX, "M4[2]", "M4[3]", 0);
          }
          const a = keep(lo(RAX));
          const c = keep(b[0]);
          const r = keep(`imul(${a},${c})`);
          const u =
            i.op === Op.Mul
              ? `${upperOf(a, c, r)}`
              : `floor((${a}*${c}-(${r}>>>0))/4294967296+0.5)|0`;
          const h = keep(u);
          set(RAX, r, "0", Z_);
          return set(RDX, h, "0", Z_);
        }
        case Op.Div:
        case Op.Idiv: {
          if (size < 4) return perform();
          return divide(i);
        }
        case Op.Shift:
          return shift(i);
        case Op.Bt: {
          // (What's done with memory by a register is far off.)
          if (i.aux !== 0 || size < 4 || (i.d === MEM && i.s !== IMM))
            return perform();
          const needed = live;
          if (needed & ~CF) return perform();
          const [a, ah] = value(i, i.d, size);
          let bit: string;
          if (i.s === IMM) bit = `${i.imm < 32 ? a : ah}>>>${i.imm & 31}&1`;
          else {
            const n = lo(i.s);
            bit =
              size === 4
                ? `${a}>>>${n}&1`
                : `((${n}&32)===0?${a}:${ah})>>>${n}&1`;
          }
          flags = { at: "packed", f: keep(bit) };
          return;
        }
        case Op.Bsf:
        case Op.Bsr: {
          if (size < 4 || live & ~ZF) return perform();
          const [a, ah] = value(i, i.s, size);
          const x = keep(a);
          const xh = size === 8 ? keep(ah) : "0";
          const low = (v: string): string => `31-clz32(${v}&-${v})`;
          const n =
            i.op === Op.Bsf
              ? size === 8
                ? `${x}!==0?${low(x)}:63-clz32(${xh}&-${xh})`
                : low(x)
              : size === 8
                ? `${xh}!==0?63-clz32(${xh}):31-clz32(${x})`
                : `31-clz32(${x})`;
          const none = size === 8 ? `(${x}|${xh})===0` : `${x}===0`;
          const h = keep(`${none}?${hi(i.d)}:0`);
          const v = keep(`${none}?${lo(i.d)}:${n}`);
          set(i.d, v, h, 0);
          flags = { at: "packed", f: keep(`${none}?64:0`) };
          return;
        }
        case Op.Bswap: {
          if (size < 4) return perform();
          const swap = (v: string): string =>
            `${v}<<24|(${v}&65280)<<8|${v}>>>8&65280|${v}>>>24`;
          const a = keep(lo(i.d));
          if (size === 4) return set(i.d, swap(a), "0", Z_);
          const h = keep(hi(i.d));
          return set(i.d, swap(h), swap(a), 0);
        }
        case Op.Xchg: {
          if (i.d === MEM) {
            const u = change(memory(i), size);
            const [a, ah] = there(u, size);
            const [b, bh] = value(i, i.s, size);
            put(u, size, b, bh);
            return setRegister(i.s, size, a, ah);
          }
          const a = value(i, i.d, size);
          const x = keep(a[0]);
          const xh = size === 8 ? keep(a[1]) : "0";
          const b = value(i, i.s, size);
          setRegister(i.d, size, b[0], b[1], size === 8 ? b[2] : 0);
          return setRegister(i.s, size, x, xh, size === 8 ? a[2] : 0);
        }
        case Op.Xadd: {
          if (i.d !== MEM) return perform();
          const u = change(memory(i), size);
          const [a, ah] = there(u, size);
          const b = value(i, i.s, size);
          const [r, rh] = arithmetic(Alu.Add, size, [a, ah, 0], b);
          put(u, size, r, rh);
          return setRegister(i.s, size, a, ah);
        }
        case Op.Cmpxchg: {
          if (i.d !== MEM || size < 4) return perform();
          const u = change(memory(i), size);
          const [a, ah] = there(u, size);
          const x = keep(lo(RAX));
          const xh = size === 8 ? keep(hi(RAX)) : "0";
          const [b, bh] = value(i, i.s, size);
          arithmetic(Alu.Cmp, size, [x, xh, 0], [a, ah, 0]);
          const same = keep(
            size === 8 ? `((${a}^${x})|(${ah}^${xh}))===0` : `${a}===${x}`,
          );
          say(`if(${same}){`);
          put(u, size, b, bh);
          say("}");
          // (rax is what was there, either way; but above 4 bytes only if it changes.)
          return set(RAX, a, size === 8 ? ah : `${same}?${hi(RAX)}:0`, 0);
        }
        case Op.Push: {
          if (size !== 8) return perform();
          const [v, vh] = value(i, i.s, 8);
          return push(v, vh);
        }
        case Op.Pop: {
          if (size !== 8 || i.d === MEM) return perform();
          const [v, vh] = read(top(), 8);
          release(8);
          return set(i.d, v, vh, 0);
        }
        case Op.Leave: {
          const a: Address = { at: lo(RBP), up: hi(RBP), base: RBP };
          const [v, vh] = read(a, 8);
          set(RSP, `${a.at}+8|0`, "0", Z_);
          return set(RBP, v, vh, 0);
        }
        case Op.Setcc: {
          const v = keep(`${condition(i.aux)}?1:0`);
          if (i.d === MEM) return write(memory(i), 1, v, "0");
          return setRegister(i.d, 1, v);
        }
        case Op.Cmov: {
          const [v, vh, kind] = value(i, i.s, size);
          const c = keep(condition(i.aux));
          if (size === 2) return setRegister(i.d, 2, `${c}?${v}:${lo(i.d)}`);
          const was = kinds[i.d];
          const r = `${c}?${v}:${lo(i.d)}`;
          if (size === 4)
            return set(i.d, r, `${c}?0:${hi(i.d)}`, 4 === size ? Z_ : was);
          return set(i.d, r, `${c}?${vh}:${hi(i.d)}`, was & kind);
        }

        case Op.XMov: {
          if (i.s === MEM) return readVector(i, i.d, i.aux !== 0);
          if (i.d === MEM) return writeVector(i, i.s, i.aux !== 0);
          return copy(i.d, i.s);
        }
        case Op.XLoad: {
          if (i.s === MEM && i.aux && size === 8) readDouble(i, i.d);
          else if (i.s === MEM) {
            const [v, vh] = read(memory(i), size);
            say(`${word(i.d)}=${v};${word(i.d, 1)}=${vh};`);
            wrote64(at64(i.d));
          } else {
            const name = size === 8 ? known.get(at64(i.s)) : undefined;
            say(
              `${word(i.d)}=${word(i.s)};${word(i.d, 1)}=${size === 8 ? word(i.s, 1) : "0"};`,
            );
            wrote64(at64(i.d), name);
          }
          say(`D[${at64(i.d, 1)}]=0;`);
          wrote64(at64(i.d, 1), "0");
          return;
        }
        case Op.XMerge: {
          say(`${word(i.d)}=${word(i.s)};`);
          if (size === 8) {
            const name = known.get(at64(i.s));
            say(`${word(i.d, 1)}=${word(i.s, 1)};`);
            wrote64(at64(i.d), name);
          } else {
            const name = known.get(single(at32(i.s)));
            wrote64(at64(i.d));
            if (name !== undefined) wrote32(at32(i.d), name);
          }
          return;
        }
        case Op.XStore:
          if (size === 8 && i.imm === 1) return writeDouble(i, at64(i.s));
          return write(
            memory(i),
            size,
            keep(word(i.s)),
            size === 8 ? keep(word(i.s, 1)) : "0",
          );
        case Op.XStoreHalf:
          return writeDouble(i, at64(i.s, i.aux));
        case Op.XLoadHalf: {
          let v = word(i.s === MEM ? 0 : i.s, i.aux ? 0 : 2);
          let vh = word(i.s === MEM ? 0 : i.s, i.aux ? 1 : 3);
          if (i.s === MEM) [v, vh] = read(memory(i), 8);
          else [v, vh] = [keep(v), keep(vh)];
          say(
            `${word(i.d, 2 * i.aux)}=${v};${word(i.d, 2 * i.aux + 1)}=${vh};`,
          );
          wrote64(at64(i.d, i.aux));
          return;
        }
        case Op.XFromG: {
          const [v, vh] = value(i, i.s, size);
          say(
            `${word(i.d)}=${v};${word(i.d, 1)}=${size === 8 ? vh : "0"};${word(i.d, 2)}=0;${word(i.d, 3)}=0;`,
          );
          wrote(i.d);
          return;
        }
        case Op.XToG:
          if (i.d === MEM)
            return write(
              memory(i),
              size,
              keep(word(i.s)),
              size === 8 ? keep(word(i.s, 1)) : "0",
            );
          return setRegister(i.d, size, word(i.s), word(i.s, 1));
        case Op.Sse:
          return simd(i.aux, i.d, i.s === IMM ? IMM : vector(i), i.imm);
        case Op.XComi: {
          const s = vector(i);
          const of = (x: number): string =>
            size === 8 ? dbl(at64(x)) : flt(at32(x));
          flags = { at: "floats", a: of(i.d), b: of(s) };
          return;
        }
        case Op.XFromInt: {
          const [v, vh] = value(i, i.s, size);
          if (i.aux === 8) {
            const t = keep(size === 8 ? `${vh}*4294967296+(${v}>>>0)` : v);
            say(`D[${at64(i.d)}]=${t};`);
            wrote64(at64(i.d), t);
          } else {
            const t = keep(
              size === 8 ? `toSingle(${v},${vh})` : `fround(${v})`,
            );
            say(`E[${at32(i.d)}]=${t};`);
            wrote32(at32(i.d), t);
          }
          return;
        }
        case Op.XToInt: {
          if (i.s === MEM || i.imm === 0) return perform();
          const x = i.aux === 8 ? dbl(at64(i.s)) : flt(at32(i.s));
          say(
            `if(!(abs(${x})<${size === 8 ? 9007199254740992 : 2147483648})){${giveUp()}}`,
          );
          if (size === 4) return set(i.d, `${x}|0`, "0", Z_);
          const t = keep(`trunc(${x})`);
          return set(i.d, `${t}|0`, `floor(${t}/4294967296)|0`, 0);
        }
        case Op.XExtract: {
          const at = i.imm * size;
          const w = word(i.s, at >> 2);
          const v =
            size >= 4
              ? w
              : `${w}>>>${8 * (at & 3)}&${size === 1 ? 255 : 65535}`;
          const vh = size === 8 ? word(i.s, (at >> 2) + 1) : "0";
          if (i.d === MEM)
            return write(memory(i), size, keep(v), size === 8 ? keep(vh) : "0");
          return set(i.d, v, vh, size === 8 ? 0 : size === 4 ? Z_ : S_ | Z_);
        }
        case Op.XInsert: {
          const [v, vh] = value(i, i.s, size);
          const at = i.imm * size;
          const w = word(i.d, at >> 2);
          if (size === 1) {
            const by = 8 * (at & 3);
            say(`${w}=${w}&${~(255 << by)}|(${v})<<${by};`);
          } else {
            say(`${w}=${v};`);
            if (size === 8) say(`${word(i.d, (at >> 2) + 1)}=${vh};`);
          }
          wrote(i.d);
          return;
        }
        case Op.Popcnt: {
          const [v, vh] = value(i, i.s, size);
          const n = keep(size === 8 ? `P(${v})+P(${vh})` : `P(${v})`);
          flags =
            live === 0
              ? { at: "nowhere" }
              : { at: "packed", f: keep(`${n}===0?64:0`) };
          return setRegister(i.d, size, n, "0", S_ | Z_);
        }
        case Op.Tzcnt:
        case Op.Lzcnt: {
          if (size === 2) return perform();
          const [v, vh] = value(i, i.s, size);
          const a = keep(v);
          const ah = size === 8 ? keep(vh) : "0";
          const low = (x: string): string => `31-clz32(${x}&-${x})`;
          const n = keep(
            i.op === Op.Tzcnt
              ? size === 8
                ? `${a}!==0?${low(a)}:${ah}!==0?63-clz32(${ah}&-${ah}):64`
                : `${a}!==0?${low(a)}:32`
              : size === 8
                ? `${ah}!==0?clz32(${ah}):32+clz32(${a})`
                : `clz32(${a})`,
          );
          flags =
            live === 0
              ? { at: "nowhere" }
              : {
                  at: "packed",
                  f: keep(`(${n}===${8 * size}?1:0)|(${n}===0?64:0)`),
                };
          return setRegister(i.d, size, n, "0", S_ | Z_);
        }
        case Op.Movbe: {
          if (size === 2) return perform();
          const swap = (v: string): string =>
            `${v}<<24|(${v}&65280)<<8|${v}>>>8&65280|${v}>>>24`;
          const [v, vh] = value(i, i.s, size);
          const a = keep(v);
          const ah = size === 8 ? keep(vh) : "0";
          const r = keep(swap(size === 8 ? ah : a));
          const rh = size === 8 ? keep(swap(a)) : "0";
          if (i.d === MEM) return write(memory(i), size, r, rh);
          return set(i.d, r, rh, size === 8 ? 0 : Z_);
        }
        case Op.XMask: {
          if (i.aux !== 2) return perform();
          return set(i.d, signs(i.s), "0", S_ | Z_);
        }
      }
      perform();
    }

    /** Divisions doubles have exactly; others are the interpreter's. */
    function divide(i: Insn): void {
      const signed_ = i.op === Op.Idiv;
      const [b, bh] = value(i, i.s, i.size);
      const y = keep(b);
      const a = keep(lo(RAX));
      const d = keep(lo(RDX));
      if (i.size === 4) {
        say(
          signed_
            ? `if(${y}===0||${d}!==${a}>>31||${y}===-1){${giveUp()}}`
            : `if(${y}===0||${d}!==0){${giveUp()}}`,
        );
        const q = keep(signed_ ? `${a}/${y}|0` : `(${a}>>>0)/(${y}>>>0)>>>0`);
        const r = keep(`${a}-imul(${q},${y})|0`);
        set(RAX, `${q}|0`, "0", Z_);
        set(RDX, r, "0", Z_);
        return;
      }
      const yh = keep(bh);
      const ah = keep(hi(RAX));
      const dh = keep(hi(RDX));
      say(
        signed_
          ? `if((${y}|${yh})===0||${d}!==${dh}||${d}!==${ah}>>31||${ah}>2097150||${ah}<-2097150||${yh}>2097150||${yh}<-2097150){${giveUp()}}`
          : `if((${y}|${yh})===0||(${d}|${dh})!==0||${ah}>>>0>2097150||${yh}>>>0>2097150){${giveUp()}}`,
      );
      const x = keep(`${ah}*4294967296+(${a}>>>0)`);
      const z = keep(`${yh}*4294967296+(${y}>>>0)`);
      const q = keep(`trunc(${x}/${z})`);
      const r = keep(`${x}-${q}*${z}`);
      set(RAX, `${q}|0`, `floor(${q}/4294967296)|0`, 0);
      set(RDX, `${r}|0`, `floor(${r}/4294967296)|0`, 0);
    }

    function shift(i: Insn): void {
      const { size, aux: how } = i;
      const rotate = how < Shift.Shl;
      // (Of a shift's flags, those of its result are easy.)
      const easy = SF | ZF | PF;
      if (how === Shift.Rcl || how === Shift.Rcr || size === 2 || size === 1) {
        if (rotate || live & ~easy || i.s !== IMM) return perform();
      }
      if (rotate ? live !== 0 : i.s === IMM ? live & ~easy : live !== 0)
        return perform();
      if (i.s === IMM && i.imm === 0) return perform();
      const mem = i.d === MEM;
      const u = mem ? change(memory(i), size) : "";
      const [a0, ah0] = mem ? there(u, size) : value(i, i.d, size);
      const was = mem || size !== 8 ? 0 : kinds[i.d];
      const a = keep(a0);
      const ah = size === 8 ? keep(ah0) : "0";
      let r: string;
      let rh = "0";
      let kind = 0;
      if (i.s === IMM) {
        const n = i.imm;
        const m = n & 31;
        if (size < 4) {
          const bits = 8 * size;
          r =
            n >= bits && how !== Shift.Sar
              ? "0"
              : how === Shift.Shr
                ? `${a}>>>${n}`
                : how === Shift.Sar
                  ? `${a}<<${32 - bits}>>${Math.min(31, 32 - bits + n)}`
                  : `${a}<<${n}`;
        } else if (size === 4)
          r =
            how === Shift.Shr
              ? `${a}>>>${n}|0`
              : how === Shift.Sar
                ? `${a}>>${n}`
                : how === Shift.Rol
                  ? `${a}<<${n}|${a}>>>${32 - n}`
                  : how === Shift.Ror
                    ? `${a}>>>${n}|${a}<<${32 - n}`
                    : `${a}<<${n}`;
        else if (rotate) {
          const left = how === Shift.Rol ? n : 64 - n;
          const k = left & 31;
          const [x, xh] = left >= 32 ? [ah, a] : [a, ah];
          r = k ? `${x}<<${k}|${xh}>>>${32 - k}` : x;
          rh = k ? `${xh}<<${k}|${x}>>>${32 - k}` : xh;
        } else if (how === Shift.Shr) {
          r = n < 32 ? `${a}>>>${n}|${ah}<<${32 - n}` : `${ah}>>>${m}|0`;
          rh = n < 32 ? `${ah}>>>${n}` : "0";
          if (n >= 32) kind = n > 32 ? S_ | Z_ : Z_;
          else if (was & Z_) kind = S_ | Z_;
        } else if (how === Shift.Sar) {
          r = n < 32 ? `${a}>>>${n}|${ah}<<${32 - n}` : `${ah}>>${m}`;
          rh = n < 32 ? `${ah}>>${n}` : `${ah}>>31`;
          if (n >= 32 || was & S_) kind = S_;
        } else {
          r = n < 32 ? `${a}<<${n}` : "0";
          rh = n < 32 ? `${ah}<<${n}|${a}>>>${32 - n}` : `${a}<<${m}`;
        }
        r = keep(r);
        rh = keep(rh);
        if (size === 4 && how === Shift.Shr) kind = S_ | Z_;
      } else {
        // (JavaScript's shifts take a count's lower 5 bits, as the CPU's of 4 bytes do.)
        const n = keep(`${lo(RCX)}&${size === 8 ? 63 : 31}`);
        if (size === 4)
          r = keep(
            how === Shift.Shr
              ? `${a}>>>${n}|0`
              : how === Shift.Sar
                ? `${a}>>${n}`
                : how === Shift.Rol
                  ? `${a}<<${n}|(${n}===0?0:${a}>>>32-${n})`
                  : how === Shift.Ror
                    ? `${a}>>>${n}|(${n}===0?0:${a}<<32-${n})`
                    : `${a}<<${n}`,
          );
        else if (rotate) return perform();
        else if (how === Shift.Shr || how === Shift.Sar) {
          const s = how === Shift.Shr ? ">>>" : ">>";
          r = keep(
            `${n}>=32?${ah}${s}${n}|0:${n}===0?${a}:${a}>>>${n}|${ah}<<32-${n}`,
          );
          rh = keep(
            `${n}>=32?${how === Shift.Shr ? "0" : `${ah}>>31`}:${ah}${s}${n}|0`,
          );
        } else {
          rh = keep(
            `${n}>=32?${a}<<${n}:${n}===0?${ah}:${ah}<<${n}|${a}>>>32-${n}`,
          );
          r = keep(`${n}>=32?0:${a}<<${n}`);
        }
      }
      if (live !== 0) came(Kind.Logic, size, ["0", "0"], ["0", "0"], [r, rh]);
      else flags = { at: "nowhere" };
      if (mem) put(u, size, r, rh);
      else setRegister(i.d, size, r, rh, kind);
    }

    // -------------------------------------------- blocks

    /** All but the last instruction's going somewhere: what that comes down to is `finish`'s. */
    function body(b: Block): void {
      b.insns.forEach(({ i, pc: at }, n) => {
        insn = i;
        pc = at;
        live = b.live[n];
        before = (live & ~writes(i)) | reads(i);
        if (n < b.insns.length - 1 || !ends(i)) emit(i);
      });
    }
    /** Control goes to an address that was worked out: one that's in the region, or not. */
    function jump(b: Block, t: string, th: string): void {
      if (measuring) return;
      const s = state();
      const wanted = live;
      if (b.next.length > 0) {
        const d = keep(`${t}-b|0`);
        const ok = th === "0" ? "" : `${th}===0`;
        if (b.next.length === 1) {
          const k = (b.next[0] - base) | 0;
          say(`if(${ok && `${ok}&&`}${d}===${k}){`);
          go(b, b.next[0]);
          say("}");
        } else {
          say(`${ok && `if(${ok})`}switch(${d}){`);
          for (const to of b.next) {
            resume(s);
            say(`case ${(to - base) | 0}:{`);
            go(b, to);
            say("}");
          }
          say("}");
        }
        resume(s);
      }
      if (insn.op !== Op.Ret) {
        const n = jumps.push({ i: insn, at: (pc - base) | 0 }) - 1;
        if (open(insn)) say(`T(${n},${t}-b|0);`);
      }
      leave(t, th, wanted);
    }
    /** (Not once as many are known as are ever.) */
    const open = (i: Insn): boolean => (i.targets?.length ?? 0) < 24;
    /** The last instruction, where it isn't known where it goes, or it's a call. */
    function finish(b: Block): void {
      const i = insn;
      switch (i.op) {
        case Op.Call: {
          const after = (pc + i.len) | 0;
          push(code(after), "0");
          if (measuring) return;
          if (b.next.length > 0) return go(b, b.next[0]);
          return leave((after + i.imm) | 0, null, live);
        }
        case Op.CallInd: {
          if (i.s === MEM && strange(i)) break;
          const [v, vh] = value(i, i.s, 8);
          const [t, th] = [keep(v), keep(vh)];
          push(code((pc + i.len) | 0), "0");
          return jump(b, t, th);
        }
        case Op.JmpInd: {
          if (i.s === MEM && strange(i)) break;
          const [v, vh] = value(i, i.s, 8);
          return jump(b, v, vh);
        }
        case Op.Ret: {
          const [v, vh] = read(top(), 8);
          release(8 + i.imm);
          return jump(b, v, vh);
        }
      }
      // What stops: a call of the system's, an exception.
      say(giveUp());
    }

    // -------------------------------------------- the whole

    /** Each block's kinds and changed registers at its beginning, until they agree. */
    measuring = true;
    /** What's known of upper halves at blocks' ends. */
    const after_ = new Map<Block, number[]>();
    first.kinds = new Array<number>(16).fill(0);
    const pending = new Set<Block>([first]);
    while (pending.size > 0) {
      let b!: Block;
      for (const x of pending) if (b === undefined || x.order < b.order) b = x;
      pending.delete(b);
      begin(b);
      out = [];
      // (What was changed on some way here is stored if this is left; so on
      // the others it has to be there.)
      asks = b.dirty;
      for (let r = 0; r < 16; r++)
        if ((b.dirty >> r) & 1 && b.kinds![r] === 0) asks |= 0x10000 << r;
      sets = 0;
      body(b);
      const last = b.insns[b.insns.length - 1].i;
      if (last.op === Op.Loop) loop(last);
      else if (last.op === Op.Call || goesOut(last)) finish(b);
      else if (last.op === Op.Jcc) condition(last.aux);
      // (The last time is when all's known.)
      b.asks = asks;
      b.sets = sets;
      after_.set(b, kinds.slice());
      for (const to of b.next) {
        const t = blocks.get(to);
        if (t === undefined) continue;
        const k =
          t.kinds === null
            ? kinds.slice()
            : t.kinds.map((x, r) => x & kinds[r]);
        const d = t.dirty | dirty;
        if (
          t.kinds === null ||
          d !== t.dirty ||
          k.some((x, r) => x !== t.kinds![r])
        ) {
          t.kinds = k;
          t.dirty = d;
          pending.add(t);
        }
      }
    }
    for (const b of order) {
      // (Where others don't know an upper half, it's made of the lower one.)
      const at = after_.get(b)!;
      for (const to of b.next) {
        const t = blocks.get(to);
        if (t !== undefined)
          for (let r = 0; r < 16; r++)
            if (at[r] === S_ && t.kinds![r] === 0) b.asks |= (1 << r) & ~b.sets;
      }
      b.needs = b.asks;
    }
    for (let changed = true; changed;) {
      changed = false;
      for (let n = order.length - 1; n >= 0; n--) {
        const b = order[n];
        let needs = b.asks;
        for (const to of b.next)
          needs |= (blocks.get(to)?.needs ?? 0) & ~b.sets;
        if (needs === b.needs) continue;
        b.needs = needs;
        changed = true;
      }
    }
    measuring = false;
    /** rcx goes down by one: whether it jumps. */
    function loop(i: Insn): string {
      if (i.aux === 3) {
        const [v, vh] = [lo(RCX), hi(RCX)];
        return `(${v}${i.a32 ? "" : `|${vh}`})===0`;
      }
      const z = i.aux === 2 ? "" : keep(condition(i.aux === 1 ? Cc.E : Cc.NE));
      const [r, rh] = i.a32
        ? [keep(`${lo(RCX)}-1|0`), "0"]
        : subtract([keep(lo(RCX)), keep(hi(RCX))], ["1", "0"]);
      set(RCX, r, rh, i.a32 ? Z_ : 0);
      return `(${r}|${rh})!==0${z && `&&${z}`}`;
    }

    const merges = (b: Block): boolean => {
      let n = 0;
      for (const p of b.preds) if (p.order < b.order) n++;
      return n > 1;
    };
    type State = {
      kinds: number[];
      dirty: number;
      flags: Flags;
      lower: (string | null)[];
      upper: (string | null)[];
      known: Map<number, string>;
      split: Map<string, [string, string]>;
    };
    const state = (): State => ({
      known: new Map(known),
      split: new Map(split),
      kinds: kinds.slice(),
      dirty,
      flags,
      lower: lower.slice(),
      upper: upper.slice(),
    });
    const resume = (s: State): void => {
      known = new Map(s.known);
      split = new Map(s.split);
      lower = s.lower.slice();
      upper = s.upper.slice();
      kinds = s.kinds.slice();
      dirty = s.dirty;
      flags = s.flags;
    };
    /** Control goes from a block to an address. */
    function go(from: Block, to: number): void {
      const t = blocks.get(to);
      if (t === undefined) return leave(to, null, wanted(to));
      const back = t.order <= from.order;
      const loops = back && dominates(t, from);
      const root = t.root >= 0 && !loops;
      if (!back && !merges(t) && !t.loop && !root) return tree(t);
      // It's reached from elsewhere too: things are as they are for all.
      for (let r = 0; r < 16; r++)
        if (kinds[r] !== 0 && t.kinds![r] === 0 && (used >> r) & 1)
          say(`h${r}=${hi(r)};`);
      storeFlags(t.liveIn);
      if (back) {
        const n = from.insns.length + 4;
        const s = state();
        begin(t);
        say(`if((f-=${n})<0){`);
        leave(to, null, 0);
        say("}");
        resume(s);
      }
      if (root) say(`x=${t.root};continue D;`);
      else if (loops) say(`continue L${t.order};`);
      else if (merges(t)) say(`break M${t.order};`);
      else tree(t);
    }
    /** Things are as all agreed they are where the block begins. */
    function begin(b: Block): void {
      kinds = b.kinds!.slice();
      dirty = b.dirty;
      flags = { at: "state" };
      unknown();
    }
    function tree(b: Block): void {
      const later = b.children.filter(merges).sort((x, y) => y.order - x.order);
      // (What isn't reached from one place only begins as all agreed.)
      const met = b.loop || merges(b) || b.root >= 0;
      if (b.loop) say(`L${b.order}:for(;;){`);
      for (const m of later) say(`M${m.order}:{`);
      if (met) begin(b);
      block(b);
      for (const m of later.reverse()) {
        say("}");
        tree(m);
      }
      if (b.loop) say("}");
    }
    function block(b: Block): void {
      body(b);
      const { i } = b.insns[b.insns.length - 1];
      if (b.next.length === 0 || i.op === Op.Call || goesOut(i))
        return finish(b);
      if (b.next.length === 1) return go(b, b.next[0]);
      if (b.next[0] === b.next[1] && i.op === Op.Jcc) return go(b, b.next[0]);
      const c = i.op === Op.Loop ? loop(i) : condition(i.aux);
      const s = state();
      say(`if(${c}){`);
      go(b, b.next[1]);
      resume(s);
      say("}else{");
      go(b, b.next[0]);
      say("}");
    }

    out = [];
    temporaries = 0;
    performed.length = 0;
    places.length = 0;
    exits.clear();
    jumps.length = 0;
    if (several) {
      say("D:for(;;){switch(x){");
      for (const b of roots) {
        say(`case ${b.root}:{`);
        tree(b);
        say("}");
      }
      say("}}");
    } else tree(first);

    const list = (f: (r: number) => string, which: number): string => {
      let s = "";
      for (let r = 0; r < 16; r++) if ((which >> r) & 1) s += f(r);
      return s;
    };
    const reload = list(
      (r) => `a${r}=S[${2 * r}];h${r}=S[${2 * r + 1}];`,
      used,
    );
    // (Those nobody asks for needn't be read.)
    const { needs } = first;
    const declare = list(
      (r) =>
        `,a${r}=${(needs >>> r) & 1 ? `S[${2 * r}]` : 0},h${r}=${(needs >>> (r + 16)) & 1 ? `S[${2 * r + 1}]` : 0}`,
      used,
    );
    const stored = (r: number): string =>
      `S[${2 * r}]=a${r};S[${2 * r + 1}]=h${r};`;
    let text = out.map((s) => (s === "//reload" ? reload : s)).join("\n");
    // (`z` is only for practice: which end to go to at once. See `practise`.)
    const doors = [...exits].map((e, n) => `case ${n + 1}:break E${e};`);
    if (places.length > 0)
      doors.push(`case ${doors.length + 1}:k=${places.length};m=-1;break X;`);
    text = `switch(z){${doors.join("")}}\n${text}`;
    for (const e of exits)
      text = `E${e}:{\n${text}\n}${list(stored, e)}break Q;`;
    // Where it's left to the interpreter, what's stored is as `m` says.
    let given = "";
    if (places.length > 0) {
      given = "";
      for (let r = 0; r < 16; r++)
        if ((changed >> r) & 1) given += `if(m&${1 << r}){${stored(r)}}`;
    }
    text =
      `return (function x${(entry >>> 0).toString(16)}(b,z){"use strict";const S=S_,R=R_,W=W_,I=I_,c=b;let k=-1,m=0,o=0,p=0${several ? ",x=0" : ""}${loops ? `,f=${LAP}` : ""}${declare};Q:{X:{\n` +
      text +
      `\n}${given}}\n${loops ? `S[${FUEL}]=S[${FUEL}]+f-${LAP}|0;` : ""}S[${PC}]=b+o|0;S[${PC + 1}]=p;if(k>=0){Z(k,c);return true;}return p!==0;})`;

    return {
      text,
      ends: doors.length,
      perform: (n, from) => {
        const p = performed[n];
        return !I.one(p.i, (from + p.at) | 0);
      },
      remade: (f) => {
        again = f;
      },
      elsewhere: (n, to) => went(jumps[n].i, (to - jumps[n].at) | 0),
      settle: (n, from) => {
        if (n === places.length) return;
        const p = places[n];
        S[PC] = from + p.at;
        S[STEP] = 1;
        strayed(p.i, p.knew ? null : again);
        for (let r = 0; r < 16; r++) {
          const bit = 1 << r;
          if (!(changed & bit)) continue;
          if (p.zero & bit) S[2 * r + 1] = 0;
          else if (p.sign & bit) S[2 * r + 1] = S[2 * r] >> 31;
        }
      },
    };
  }

  return { enter, compile, forget, forgetEntries, fits };
}
