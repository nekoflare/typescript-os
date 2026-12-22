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
} from "./insn.js";
import type { Insn } from "./insn.js";
import type { Interpreter } from "./interpret.js";
import { Access, EDGE, FAULT, PAGE } from "./memory.js";
import type { Memory } from "./memory.js";
import { toDouble, toSingle, upperImmediate, upperProduct } from "./sse.js";
import type { createSse } from "./sse.js";
import { Sse, Whole } from "./sseops.js";
import {
  EXIT,
  FLAG_A,
  FLAG_KIND,
  FS_BASE,
  FUEL,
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
  UPPER_HALF,
  XMM,
} from "./state.js";

export type Region = {
  /** Runs it, the page it begins on being at `base`. */
  run(base: number): void;
  /** The frames it's of: how many pages from the first, and which. */
  readonly parts: { delta: number; frame: number }[];
  /** One of them was written. */
  dead: boolean;
};

/** The slot a shift's count is kept in, as the interpreter does. */
const COUNT = 19;
/** Instructions in a region, and those that are looked at to see whether flags are read. */
const REGION = 350;
const AHEAD = 6;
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
  /** Flags somebody reads after each instruction, and before the first. */
  live: number[];
  liveIn: number;
  kinds: number[] | null;
  dirty: number;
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
) {
  // ---------------------------------------------------- what compiled code calls

  /**
   * An address from its parts, all 64 bits of it; -1 if it's beyond 4 GiB or
   * within 64 KiB of either end, which is the interpreter's (`EDGE`).
   */
  function sum(
    bl: number,
    bh: number,
    il: number,
    ih: number,
    scale: number,
    disp: number,
  ): number {
    // (Of a register alone, what was reached says that its upper half is 0.)
    if (bh !== 0 && (il | ih) === 0) return -1;
    if (scale > 0) {
      ih = (ih << scale) | (il >>> (32 - scale));
      il <<= scale;
    }
    const v = (bl >>> 0) + (il >>> 0) + (disp >>> 0);
    const over = Math.floor(v / 4294967296);
    if (((bh + ih + (disp >> 31) + over) | 0) !== 0) return -1;
    const at = v >>> 0;
    return at >= EDGE && at < 4294967296 - EDGE ? at : -1;
  }
  type Load = (
    bl: number,
    bh: number,
    il: number,
    ih: number,
    scale: number,
    disp: number,
  ) => number;
  const load =
    (read: (lo: number, hi: number) => number): Load =>
    (bl, bh, il, ih, scale, disp) => {
      const at = sum(bl, bh, il, ih, scale, disp);
      if (at >= 0)
        try {
          return read(at | 0, 0);
        } catch (e) {
          if (e !== FAULT) throw e;
          S[EXIT] = 0;
        }
      S[STEP] = 1;
      return 0;
    };
  const q1 = load(M.read8);
  const q2 = load(M.read16);
  const q4 = load(M.read32);
  const q8 = load((lo, hi) => {
    const v = M.read64(lo, hi);
    S[UPPER] = M.upper[0];
    return v;
  });
  /** 16 bytes to the state's words from `to` on (UPPER says where). */
  const q16 = load((lo, hi) => {
    M.read128(lo, hi, S[UPPER]);
    return 0;
  });
  /** 32 bytes: the second half first, so that nothing's changed if it can't be read. */
  const q32 = load((lo, hi) => {
    const to = S[UPPER];
    const next = (lo + 16) | 0;
    M.at(lo, hi, Access.Read);
    M.read128(next, next === 0 ? 1 : hi, to + 4 * UPPER_HALF);
    M.read128(lo, hi, to);
    return 0;
  });
  type Store = (
    bl: number,
    bh: number,
    il: number,
    ih: number,
    scale: number,
    disp: number,
    v: number,
    vh: number,
  ) => void;
  const store =
    (write: (lo: number, hi: number, v: number, vh: number) => void): Store =>
    (bl, bh, il, ih, scale, disp, v, vh) => {
      const at = sum(bl, bh, il, ih, scale, disp);
      if (at >= 0)
        try {
          return write(at | 0, 0, v, vh);
        } catch (e) {
          if (e !== FAULT) throw e;
          S[EXIT] = 0;
        }
      S[STEP] = 1;
    };
  const p1 = store(M.write8);
  const p2 = store(M.write16);
  const p4 = store(M.write32);
  const p8 = store(M.write64);
  const p16 = store((lo, hi, from) => M.write128(lo, hi, from));
  const p32 = store((lo, hi, from) => {
    M.writable(lo, hi, 32);
    M.write128(lo, hi, from);
    M.write128((lo + 16) | 0, hi, from + 4 * UPPER_HALF);
  });

  const helpers: { [name: string]: unknown } = {
    S,
    R: M.RM,
    W: M.WM,
    I: M.I32,
    B: M.U8,
    H: M.U16,
    F: M.F64,
    D: sse.D,
    E: sse.F,
    G: sse.run,
    q1,
    q2,
    q4,
    q8,
    q16,
    q32,
    A: sse.all,
    X: sse.fma,
    p1,
    p2,
    p4,
    p8,
    p16,
    p32,
    U: upperProduct,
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
    P: (v: number): number => {
      v -= (v >>> 1) & 0x55555555;
      v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
      return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
    },
    clz32: Math.clz32,
  };
  const names = Object.keys(helpers);
  const values = Object.values(helpers);

  // ---------------------------------------------------- what there is

  const regions = new Map<number, Set<Region>>();
  const tags = new Int32Array(ENTRIES);
  const recent: (Region | undefined)[] = new Array(ENTRIES).fill(undefined);
  const place = (lo: number): number => (lo ^ (lo >>> 14)) & (ENTRIES - 1);
  function forgetEntries(): void {
    tags.fill(0);
  }

  /** Whether its pages are where they were relative to each other. */
  function fits(region: Region, base: number): boolean {
    for (const { delta, frame } of region.parts)
      if (delta !== 0 && frameOf((base + delta * PAGE) | 0) !== frame)
        return false;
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
    for (;;) {
      region.run(lo & -PAGE);
      if ((S[EXIT] | S[STEP]) !== 0 || S[PC + 1] !== 0) return;
      if ((S[FUEL] -= 16) < 0) return;
      lo = S[PC];
      const n = place(lo);
      if (tags[n] !== lo) return;
      const next = recent[n];
      if (next === undefined) return;
      region = next;
    }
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

  function explore(entry: number): Map<number, Block> | null {
    const base = entry & -PAGE;
    const near = (pc: number): boolean =>
      Math.abs(((pc & -PAGE) - base) >> 12) <= 1;
    const all = new Map<number, Insn>();
    const leaders = new Set<number>([entry]);
    const todo = [entry];
    while (todo.length > 0 && all.size < REGION) {
      let pc = todo.shift()!;
      while (!all.has(pc) && all.size < REGION) {
        if (!near(pc) || !near((pc + 14) | 0)) break;
        const i = fetch(pc, 0);
        if (i === null) break;
        all.set(pc, i);
        const after = (pc + i.len) | 0;
        if (i.op === Op.Jcc || i.op === Op.Loop) {
          for (const to of [after, (after + i.imm) | 0]) {
            leaders.add(to);
            todo.push(to);
          }
          break;
        }
        if (i.op === Op.Jmp) {
          const to = (after + i.imm) | 0;
          leaders.add(to);
          todo.push(to);
          break;
        }
        if (ends(i)) break;
        pc = after;
      }
      if (all.has(pc)) leaders.add(pc);
    }
    if (!all.has(entry)) return null;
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
        live: [],
        liveIn: 0,
        kinds: null,
        dirty: 0,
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
        if (ends(i)) break;
        pc = after;
      }
      blocks.set(start, b);
    }
    return blocks;
  }

  /** The blocks in reverse postorder, with who dominates whom, and which are loops' first. */
  function arrange(blocks: Map<number, Block>, entry: Block): Block[] {
    const post: Block[] = [];
    const seen = new Set<Block>([entry]);
    const stack: [Block, number][] = [[entry, 0]];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const to = top[0].next[top[1]++];
      if (to === undefined) {
        // (Until all were looked at.)
        if (top[1] > top[0].next.length) {
          post.push(top[0]);
          stack.pop();
        }
        continue;
      }
      const b = blocks.get(to);
      if (b !== undefined && !seen.has(b)) {
        seen.add(b);
        stack.push([b, 0]);
      }
    }
    const order = post.reverse();
    order.forEach((b, n) => (b.order = n));
    for (const b of order)
      for (const to of new Set(b.next)) blocks.get(to)?.preds.push(b);
    // (Cooper, Harvey and Kennedy's.)
    entry.dominator = entry;
    for (let changed = true; changed;) {
      changed = false;
      for (const b of order) {
        if (b === entry) continue;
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
    entry.dominator = null;
    for (const b of order) {
      b.dominator?.children.push(b);
      b.loop = b.preds.some((p) => dominates(b, p));
    }
    return order;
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
        if (b.next.length > 0) for (const to of b.next) live |= at(to);
        else if (last.i.op === Op.Call)
          live = at((last.pc + last.i.len + last.i.imm) | 0);
        else live = STATUS;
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

  function compile(entry: number): Region | null {
    const blocks = explore(entry);
    if (blocks === null) return null;
    const first = blocks.get(entry)!;
    const order = arrange(blocks, first);
    liveness(order, blocks);
    const source = generate(entry, first, order, blocks);
    const base = entry & -PAGE;
    const parts = new Map<number, number>();
    for (const b of order)
      for (const { i, pc } of b.insns)
        for (const at of [pc, (pc + i.len - 1) | 0]) {
          const delta = ((at & -PAGE) - base) >> 12;
          if (!parts.has(delta)) parts.set(delta, frameOf(at));
        }
    let run: (base: number) => void;
    try {
      run = new Function(...names, "V", "Z", source.text)(
        ...values,
        source.perform,
        source.settle,
      ) as (base: number) => void;
    } catch (e) {
      throw new Error(
        `x86-64.js: what was made of ${(entry >>> 0).toString(16)} doesn't compile: ${String(e)}\n${source.text}`,
      );
    }
    const region: Region = {
      run,
      parts: [...parts].map(([delta, frame]) => ({ delta, frame })),
      dead: false,
    };
    for (const { frame } of region.parts) {
      let there = regions.get(frame);
      if (there === undefined) regions.set(frame, (there = new Set()));
      there.add(region);
    }
    return region;
  }

  function generate(
    entry: number,
    first: Block,
    order: Block[],
    blocks: Map<number, Block>,
  ): {
    text: string;
    perform: (n: number, base: number) => boolean;
    settle: (n: number, base: number) => void;
  } {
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
    /** The interpreter's instructions, and the places it's left at: an address, and registers by what's known of them. */
    const performed: { i: Insn; at: number }[] = [];
    const places: { at: number; sign: number; zero: number }[] = [];
    const loops = order.some((b) => b.loop);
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

    const lo = (r: number): string => {
      used |= 1 << r;
      return `a${r}`;
    };
    const hi = (r: number): string => {
      used |= 1 << r;
      const k = kinds[r];
      return k & Z_ ? "0" : k & S_ ? `(a${r}>>31)` : `h${r}`;
    };
    function set(r: number, v: string, vh: string, kind: number): void {
      used |= 1 << r;
      changed |= 1 << r;
      dirty |= 1 << r;
      // (vh may be of what v is written over.)
      if (kind === 0) {
        const h = keep(vh);
        say(`a${r}=${v};h${r}=${h};`);
      } else say(`a${r}=${v};`);
      kinds[r] = kind;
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
      const k = kinds[to];
      lo(to);
      const [mask, value] =
        size === 2
          ? [-65536, `(${v})&65535`]
          : r < HIGH
            ? [-256, `(${v})&255`]
            : [-65281, `((${v})&255)<<8`];
      // (What's above it stays, and so what's known of it does.)
      changed |= 1 << to;
      dirty |= 1 << to;
      say(`a${to}=a${to}&${mask}|${value};`);
      kinds[to] = k;
    }

    // -------------------------------------------- leaving

    function storeRegisters(which: number): void {
      for (let r = 0; r < 16; r++)
        if ((which >> r) & 1)
          say(`S[${2 * r}]=a${r};S[${2 * r + 1}]=${hi(r)};`);
    }
    /** Puts the flags somebody may read into the state. */
    function storeFlags(wanted: number): void {
      if (wanted === 0) return;
      switch (flags.at) {
        case "came": {
          const k = flags.kind | (sizeIndex(flags.size) << KIND_SIZE);
          const f = flags;
          say(`S[${FLAG_KIND}]=${k};`);
          [f.a, f.ah, f.b, f.bh, f.r, f.rh].forEach((v, n) =>
            say(`S[${FLAG_A + n}]=${v};`),
          );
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
    /** The region is left for an address. */
    function leave(to: string, toHi: string | null, wanted: number): void {
      storeRegisters(dirty);
      storeFlags(wanted);
      say(`S[${PC}]=${to};`);
      if (toHi !== null && toHi !== "0") say(`S[${PC + 1}]=${toHi};`);
      if (loops) say(`S[${FUEL}]=f;`);
      say("return;");
    }
    /** The region is left at the instruction, for the interpreter: what that takes, as a statement. */
    function giveUp(): string {
      let sign = 0;
      let zero = 0;
      for (let r = 0; r < 16; r++) {
        if (kinds[r] & Z_) zero |= 1 << r;
        else if (kinds[r] & S_) sign |= 1 << r;
      }
      const at = (pc - base) | 0;
      let n = places.findIndex(
        (p) => p.at === at && p.sign === sign && p.zero === zero,
      );
      if (n < 0) n = places.push({ at, sign, zero }) - 1;
      const main = out;
      out = [];
      storeFlags(before);
      say(`k=${n};break Q;`);
      const s = out.join("");
      out = main;
      return s;
    }

    /** The interpreter does the instruction, in between. */
    function perform(): void {
      storeRegisters(dirty);
      storeFlags(before);
      if (loops) say(`S[${FUEL}]=f;`);
      const n = performed.push({ i: insn, at: (pc - base) | 0 }) - 1;
      say(`if(V(${n},b))return;`);
      // (Whichever it changed.)
      say("//reload");
      dirty = 0;
      kinds = kinds.map(() => 0);
      flags = { at: "state" };
    }

    // -------------------------------------------- memory

    /** An address: its lower half, what has to be 0 for it to be one the maps are for, and its parts. */
    type Address = {
      at: string;
      check: string;
      parts: string;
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
      const terms: [string, string][] = [];
      let bl = "0";
      let bh = "0";
      let il = "0";
      let ih = "0";
      let scale = 0;
      if (i.seg !== 0) {
        const from = i.seg === 1 ? FS_BASE : GS_BASE;
        terms.push([(bl = keep(`S[${from}]`)), (bh = keep(`S[${from + 1}]`))]);
      }
      if (i.base === RIP)
        // (A program's own, as far from it as it says itself.)
        return {
          at: keep(`${code((pc + i.len) | 0)}+${signed(disp)}|0`),
          check: "",
          parts: `${code((pc + i.len) | 0)},0,0,0,0,${disp}`,
          base: -1,
        };
      if (i.base >= 0) {
        const t: [string, string] = [lo(i.base), hi(i.base)];
        if (i.seg !== 0) [il, ih] = t;
        else [bl, bh] = t;
        terms.push(t);
      }
      if (i.index >= 0) {
        const l = lo(i.index);
        const h = hi(i.index);
        [il, ih] = [l, h];
        scale = i.scale;
        if (scale === 0) terms.push([l, h]);
        else {
          const k = kinds[i.index];
          const up =
            k & Z_
              ? `${l}>>>${32 - scale}`
              : k & S_
                ? `${l}>>${32 - scale}`
                : `${h}<<${scale}|${l}>>>${32 - scale}`;
          terms.push([keep(`${l}<<${scale}`), `(${up})`]);
        }
      }
      if (terms.length === 0)
        return {
          at: signed(disp),
          check: disp < 0 ? "|1" : "",
          parts: `0,0,0,0,0,${disp}`,
          base: -1,
        };
      let t = terms[0];
      for (const u of terms.slice(1)) t = plus(t, u);
      const far = disp >= EDGE || disp <= -EDGE;
      if (far) t = plus(t, [signed(disp), signed(disp >> 31)]);
      return {
        at: far || disp === 0 ? keep(t[0]) : keep(`${t[0]}+${signed(disp)}|0`),
        check: t[1] === "0" ? "" : `|${t[1]}`,
        parts: `${bl},${bh},${il},${ih},${scale},${disp}`,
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
    const masks: { [size: number]: number } = {
      1: 0x80000000 | 0,
      2: 0x80000001 | 0,
      4: 0x80000003 | 0,
      8: 0x80000007 | 0,
    };
    /** Memory to variables: the lower half, the upper. */
    function read(a: Address, size: number): [string, string] {
      const v = `t${temporaries++}`;
      const vh = size === 8 ? `t${temporaries++}` : "0";
      const u = `t${temporaries++}`;
      say(`let ${v}${size === 8 ? `,${vh}` : ""};`);
      say(`const ${u}=R[${a.at}>>>12]|${a.at}&4095;`);
      const slow = giveUp();
      say(
        `if((${u}&${masks[size]}${a.check})===0){${
          size === 8
            ? `${v}=I[${u}>>2];${vh}=I[(${u}>>2)+1];`
            : size === 4
              ? `${v}=I[${u}>>2];`
              : size === 2
                ? `${v}=H[${u}>>1];`
                : `${v}=B[${u}];`
        }}else{${v}=q${size}(${a.parts});${size === 8 ? `${vh}=S[${UPPER}];` : ""}if(S[${STEP}]!==0){${slow}}}`,
      );
      proven(a);
      return [v, vh];
    }
    function write(a: Address, size: number, v: string, vh: string): void {
      const u = `t${temporaries++}`;
      say(`const ${u}=W[${a.at}>>>12]|${a.at}&4095;`);
      const slow = giveUp();
      say(
        `if((${u}&${masks[size]}${a.check})===0){${
          size === 8
            ? `I[${u}>>2]=${v};I[(${u}>>2)+1]=${vh};`
            : size === 4
              ? `I[${u}>>2]=${v};`
              : size === 2
                ? `H[${u}>>1]=${v};`
                : `B[${u}]=${v};`
        }}else{p${size}(${a.parts},${v},${vh});if(S[${STEP}]!==0){${slow}}}`,
      );
      proven(a);
    }
    /** Memory that's read and written: where it is; what's not aligned is the interpreter's. */
    function change(a: Address, size: number): string {
      const u = `t${temporaries++}`;
      say(`const ${u}=W[${a.at}>>>12]|${a.at}&4095;`);
      say(`if((${u}&${masks[size]}${a.check})!==0){S[${STEP}]=1;${giveUp()}}`);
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
        size === 1 ? `(${v})<<24` : size === 2 ? `(${v})<<16` : v;
      flags = {
        at: "came",
        kind,
        size,
        a: keep(top(a)),
        ah: keep(size === 8 ? ah : "0"),
        b: keep(kind >= Kind.Inc ? b : top(b)),
        bh: keep(size === 8 ? bh : "0"),
        r: keep(top(r)),
        rh: keep(size === 8 ? rh : "0"),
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
      return [r, keep(`${a[1]}+${b[1]}+${over}|0`)];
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
      return [r, keep(`${a[1]}-${b[1]}-${under}|0`)];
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
          // (Who only compares needs no difference, unless flags are kept.)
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
    /** 16 bytes of memory to an xmm register (or the temporary); `aligned`: or else it fails. */
    function readVector(i: Insn, to: number, aligned: boolean): void {
      const a = memory(i);
      const u = `t${temporaries++}`;
      say(`const ${u}=R[${a.at}>>>12]|${a.at}&4095;`);
      const at = XMM + 4 * to;
      const slow = giveUp();
      if (aligned) say(`if((${a.at}&15)!==0){S[${STEP}]=1;${slow}}`);
      const w = `t${temporaries++}`;
      say(
        `if((${u}&${masks[4]}${a.check})===0${aligned ? "" : `&&(${u}&4095)<=4080`}){const ${w}=${u}>>2;S[${at}]=I[${w}];S[${at + 1}]=I[${w}+1];S[${at + 2}]=I[${w}+2];S[${at + 3}]=I[${w}+3];}else{S[${UPPER}]=${at};q16(${a.parts});if(S[${STEP}]!==0){${slow}}}`,
      );
      proven(a);
    }
    function writeVector(i: Insn, from: number, aligned: boolean): void {
      const a = memory(i);
      const u = `t${temporaries++}`;
      say(`const ${u}=W[${a.at}>>>12]|${a.at}&4095;`);
      const at = XMM + 4 * from;
      const slow = giveUp();
      if (aligned) say(`if((${a.at}&15)!==0){S[${STEP}]=1;${slow}}`);
      const w = `t${temporaries++}`;
      say(
        `if((${u}&${masks[4]}${a.check})===0${aligned ? "" : `&&(${u}&4095)<=4080`}){const ${w}=${u}>>2;I[${w}]=S[${at}];I[${w}+1]=S[${at + 1}];I[${w}+2]=S[${at + 2}];I[${w}+3]=S[${at + 3}];}else{p16(${a.parts},${at},0);if(S[${STEP}]!==0){${slow}}}`,
      );
      proven(a);
    }
    /** What's above 16 bytes of a register is 0. */
    function clear(x: number): void {
      const at = XMM + 4 * (x + UPPER_HALF);
      say(`S[${at}]=0;S[${at + 1}]=0;S[${at + 2}]=0;S[${at + 3}]=0;`);
    }
    function copy(to: number, from: number): void {
      if (to === from) return;
      for (let n = 0; n < 4; n++) say(`${word(to, n)}=${word(from, n)};`);
    }
    /** 32 bytes of memory to a register or from it. */
    function wide(i: Insn, x: number, store: boolean, aligned: boolean): void {
      const a = memory(i);
      const u = `t${temporaries++}`;
      say(`const ${u}=${store ? "W" : "R"}[${a.at}>>>12]|${a.at}&4095;`);
      const slow = giveUp();
      if (aligned) say(`if((${a.at}&31)!==0){S[${STEP}]=1;${slow}}`);
      const w = `t${temporaries++}`;
      let each = "";
      for (let n = 0; n < 8; n++) {
        const at = word(n < 4 ? x : x + UPPER_HALF, n & 3);
        each += store ? `I[${w}+${n}]=${at};` : `${at}=I[${w}+${n}];`;
      }
      say(
        `if((${u}&${masks[4]}${a.check})===0${aligned ? "" : `&&(${u}&4095)<=4064`}){const ${w}=${u}>>2;${each}}else{${
          store
            ? `p32(${a.parts},${XMM + 4 * x},0);`
            : `S[${UPPER}]=${XMM + 4 * x};q32(${a.parts});`
        }if(S[${STEP}]!==0){${slow}}}`,
      );
      proven(a);
    }
    /** A double of memory's into the lower half of an xmm register (or the temporary), as one. */
    function readDouble(i: Insn, to: number): void {
      const a = memory(i);
      const u = `t${temporaries++}`;
      const x = `t${temporaries++}`;
      say(`const ${u}=R[${a.at}>>>12]|${a.at}&4095;`);
      const slow = giveUp();
      say(
        `if((${u}&${masks[8]}${a.check})===0){const ${x}=F[${u}>>3];if(${x}===${x})D[${(XMM + 4 * to) >> 1}]=${x};else{${word(to)}=I[${u}>>2];${word(to, 1)}=I[(${u}>>2)+1];}}else{const ${x}=q8(${a.parts});if(S[${STEP}]!==0){${slow}}${word(to)}=${x};${word(to, 1)}=S[${UPPER}];}`,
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
      }
      return TEMP;
    }
    /** What has no name of its own here is sse.ts's function. */
    function simd(op: Sse, d: number, s: number, imm: number): void {
      const call = `G[${op}](${d},${s},${imm})`;
      const x = (XMM + 4 * d) >> 1;
      const y = (XMM + 4 * s) >> 1;
      const each = (f: (a: string, b: string) => string): void => {
        for (let n = 0; n < 4; n++)
          say(`${word(d, n)}=${f(word(d, n), word(s, n))};`);
      };
      const scalar = (e: string, single: boolean): void => {
        const r = `t${temporaries++}`;
        say(
          `const ${r}=${e};if(${r}===${r})${single ? `E[${2 * x}]` : `D[${x}]`}=${r};else ${call};`,
        );
      };
      switch (op) {
        case Sse.Addsd:
          return scalar(`D[${x}]+D[${y}]`, false);
        case Sse.Subsd:
          return scalar(`D[${x}]-D[${y}]`, false);
        case Sse.Mulsd:
          return scalar(`D[${x}]*D[${y}]`, false);
        case Sse.Sqrtsd:
          return scalar(`sqrt(D[${y}])`, false);
        case Sse.Addss:
          return scalar(`fround(E[${2 * x}]+E[${2 * y}])`, true);
        case Sse.Subss:
          return scalar(`fround(E[${2 * x}]-E[${2 * y}])`, true);
        case Sse.Mulss:
          return scalar(`fround(E[${2 * x}]*E[${2 * y}])`, true);
        case Sse.Divsd:
          // (By 0 the function does it, which says so in MXCSR.)
          return void say(
            `if(D[${y}]!==0&&D[${y}]===D[${y}]&&D[${x}]-D[${x}]===0)D[${x}]=D[${x}]/D[${y}];else ${call};`,
          );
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
          return each((a, b) => `${a}-${b}`);
        case Sse.Pcmpeqd:
          return each((a, b) => (s === d ? "-1" : `${a}===${b}?-1:0`));
        case Sse.Punpcklqdq:
        case Sse.Unpcklpd:
          say(`${word(d, 2)}=${word(s)};${word(d, 3)}=${word(s, 1)};`);
          return;
        case Sse.Psubb:
        case Sse.Psubw:
        case Sse.Psubq:
          if (s === d) return each(() => "0");
          break;
        case Sse.Pcmpeqb:
        case Sse.Pcmpeqw:
        case Sse.Pcmpeqq:
          if (s === d) return each(() => "-1");
          break;
        case Sse.Punpckldq:
        case Sse.Unpcklps: {
          const v = [word(d), word(s), word(d, 1), word(s, 1)].map(keep);
          v.forEach((t, n) => say(`${word(d, n)}=${t};`));
          return;
        }
        case Sse.Blendps:
        case Sse.Pblendd:
          for (let n = 0; n < 4; n++)
            if ((imm >> n) & 1) say(`${word(d, n)}=${word(s, n)};`);
          return;
        case Sse.PermilpsImm:
        case Sse.Pshufd: {
          const v = [0, 2, 4, 6].map((n) => keep(word(s, (imm >> n) & 3)));
          v.forEach((t, n) => say(`${word(d, n)}=${t};`));
          return;
        }
      }
      say(`${call};`);
    }

    /** AVX's of each half: as the interpreter does it (see there). */
    function halves(i: Insn): void {
      const { d, v, aux: op, imm } = i;
      const s = i.s === IMM ? IMM : vector(i);
      const most = op >= Sse.Psrlw && op <= Sse.Psllq;
      const blend = op >= Sse.Blendvps && op <= Sse.Pblendvb;
      const aside = v >= 0 && v !== d && (s === d || (blend && imm === d));
      const to = aside ? TEMP2 : d;
      let count = s;
      if (most && i.vex === 2 && s === d) copy((count = COUNT), s);
      if (v >= 0) copy(to, v);
      simd(op, to, s, imm);
      if (aside) copy(d, to);
      if (i.vex === 1) return clear(d);
      if (v >= 0) copy(to + UPPER_HALF, v + UPPER_HALF);
      simd(
        op,
        to + UPPER_HALF,
        s === IMM ? IMM : most ? count : s + UPPER_HALF,
        upperImmediate(op, imm),
      );
      if (aside) copy(d + UPPER_HALF, to + UPPER_HALF);
    }
    /** What's VEX's: true if it was done. */
    function vexed(i: Insn): boolean {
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
            default:
              say(`A[${i.aux}](${d},${i.v},${s},${i.imm});`);
          }
          if (i.vex === 1) clear(d);
          return true;
        }
        case Op.VFma: {
          const long = i.vex === 2 && !(i.aux & 64);
          say(`X(${i.d},${i.v},${vector(i)},${i.aux},${long});`);
          if (!long) clear(i.d);
          return true;
        }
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
          const at = XMM + 4 * UPPER_HALF;
          say(`S.fill(0,${at},${at + 64});`);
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
          const h = keep(`U(${a},${c},${r})`);
          set(i.v, r, "0", Z_);
          set(i.d, h, "0", Z_);
          return true;
        }
      }
      return false;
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
        check: hi(RSP) === "0" ? "" : `|${hi(RSP)}`,
        parts: `a${RSP},${hi(RSP)},0,0,0,-8`,
        base: RSP,
      };
      write(a, 8, v, vh);
      // (It was 0 above, and what's 8 less was reached: it is still.)
      set(RSP, a.at, "0", Z_);
    }
    function top(): Address {
      return {
        at: keep(lo(RSP)),
        check: hi(RSP) === "0" ? "" : `|${hi(RSP)}`,
        parts: `a${RSP},${hi(RSP)},0,0,0,0`,
        base: RSP,
      };
    }
    /** rsp goes up by what was read there. */
    const release = (n: number): void => set(RSP, `a${RSP}+${n}|0`, "0", Z_);

    /** One instruction, which goes on to the next. */
    function emit(i: Insn): void {
      if ((i.d === MEM || i.s === MEM) && strange(i) && i.op !== Op.Nop)
        return perform();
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
          if (live !== 0 || size === 2) return perform();
          const b = value(i, i.s, size);
          const a: [string, string, number] =
            i.op === Op.Imul2
              ? value(i, i.d, size)
              : [signed(i.imm), signed(i.immHi), 0];
          flags = { at: "nowhere" };
          if (size === 4) return set(i.d, `imul(${a[0]},${b[0]})`, "0", Z_);
          const r = keep(`imul(${a[0]},${b[0]})`);
          return set(
            i.d,
            r,
            `U(${a[0]},${b[0]},${r})+imul(${a[0]},${b[1]})+imul(${a[1]},${b[0]})|0`,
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
              ? `U(${a},${c},${r})`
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
          const a: Address = {
            at: keep(lo(RBP)),
            check: hi(RBP) === "0" ? "" : `|${hi(RBP)}`,
            parts: `a${RBP},${hi(RBP)},0,0,0,0`,
            base: RBP,
          };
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
          for (let n = 0; n < 4; n++) say(`${word(i.d, n)}=${word(i.s, n)};`);
          return;
        }
        case Op.XLoad: {
          if (i.s === MEM && i.aux && size === 8) readDouble(i, i.d);
          else if (i.s === MEM) {
            const [v, vh] = read(memory(i), size);
            say(`${word(i.d)}=${v};${word(i.d, 1)}=${vh};`);
          } else
            say(
              `${word(i.d)}=${word(i.s)};${word(i.d, 1)}=${size === 8 ? word(i.s, 1) : "0"};`,
            );
          say(`${word(i.d, 2)}=0;${word(i.d, 3)}=0;`);
          return;
        }
        case Op.XMerge:
          say(`${word(i.d)}=${word(i.s)};`);
          if (size === 8) say(`${word(i.d, 1)}=${word(i.s, 1)};`);
          return;
        case Op.XStore:
          return write(
            memory(i),
            size,
            keep(word(i.s)),
            size === 8 ? keep(word(i.s, 1)) : "0",
          );
        case Op.XStoreHalf:
          return write(
            memory(i),
            8,
            keep(word(i.s, 2 * i.aux)),
            keep(word(i.s, 2 * i.aux + 1)),
          );
        case Op.XLoadHalf: {
          let v = word(i.s === MEM ? 0 : i.s, i.aux ? 0 : 2);
          let vh = word(i.s === MEM ? 0 : i.s, i.aux ? 1 : 3);
          if (i.s === MEM) [v, vh] = read(memory(i), 8);
          else [v, vh] = [keep(v), keep(vh)];
          say(
            `${word(i.d, 2 * i.aux)}=${v};${word(i.d, 2 * i.aux + 1)}=${vh};`,
          );
          return;
        }
        case Op.XFromG: {
          const [v, vh] = value(i, i.s, size);
          say(
            `${word(i.d)}=${v};${word(i.d, 1)}=${size === 8 ? vh : "0"};${word(i.d, 2)}=0;${word(i.d, 3)}=0;`,
          );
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
            keep(size === 8 ? `D[${(XMM + 4 * x) >> 1}]` : `E[${XMM + 4 * x}]`);
          flags = { at: "floats", a: of(i.d), b: of(s) };
          return;
        }
        case Op.XFromInt: {
          const [v, vh] = value(i, i.s, size);
          if (i.aux === 8)
            say(
              `D[${(XMM + 4 * i.d) >> 1}]=${size === 8 ? `${vh}*4294967296+(${v}>>>0)` : v};`,
            );
          else
            say(
              `E[${XMM + 4 * i.d}]=${size === 8 ? `toSingle(${v},${vh})` : v};`,
            );
          return;
        }
        case Op.XToInt: {
          if (i.s === MEM || i.imm === 0) return perform();
          const x = keep(
            i.aux === 8 ? `D[${(XMM + 4 * i.s) >> 1}]` : `E[${XMM + 4 * i.s}]`,
          );
          say(
            `if(!(abs(${x})<${size === 8 ? 9007199254740992 : 2147483648})){S[${STEP}]=1;${giveUp()}}`,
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
            ? `if(${y}===0||${d}!==${a}>>31||${y}===-1){S[${STEP}]=1;${giveUp()}}`
            : `if(${y}===0||${d}!==0){S[${STEP}]=1;${giveUp()}}`,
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
          ? `if((${y}|${yh})===0||${d}!==${dh}||${d}!==${ah}>>31||${ah}>2097150||${ah}<-2097150||${yh}>2097150||${yh}<-2097150){S[${STEP}]=1;${giveUp()}}`
          : `if((${y}|${yh})===0||(${d}|${dh})!==0||${ah}>>>0>2097150||${yh}>>>0>2097150){S[${STEP}]=1;${giveUp()}}`,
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
    /** The last instruction, where it ends the region. */
    function finish(b: Block): void {
      const i = insn;
      switch (i.op) {
        case Op.Call: {
          const after = (pc + i.len) | 0;
          push(code(after), "0");
          return leave(code((after + i.imm) | 0), null, live);
        }
        case Op.CallInd: {
          if (i.s === MEM && strange(i)) break;
          const [v, vh] = value(i, i.s, 8);
          const [t, th] = [keep(v), keep(vh)];
          push(code((pc + i.len) | 0), "0");
          return leave(t, th, live);
        }
        case Op.JmpInd: {
          if (i.s === MEM && strange(i)) break;
          const [v, vh] = value(i, i.s, 8);
          return leave(v, vh, live);
        }
        case Op.Ret: {
          const [v, vh] = read(top(), 8);
          release(8 + i.imm);
          return leave(v, vh, live);
        }
      }
      // What stops: a call of the system's, an exception.
      say(`S[${STEP}]=1;${giveUp()}`);
      void b;
    }

    // -------------------------------------------- the whole

    /** Each block's kinds and changed registers at its beginning, until they agree. */
    first.kinds = new Array<number>(16).fill(0);
    const pending = new Set<Block>([first]);
    while (pending.size > 0) {
      let b!: Block;
      for (const x of pending) if (b === undefined || x.order < b.order) b = x;
      pending.delete(b);
      kinds = b.kinds!.slice();
      dirty = b.dirty;
      flags = { at: "state" };
      out = [];
      body(b);
      const last = b.insns[b.insns.length - 1].i;
      if (last.op === Op.Loop) loop(last);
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
    type State = { kinds: number[]; dirty: number; flags: Flags };
    const state = (): State => ({ kinds: kinds.slice(), dirty, flags });
    const resume = (s: State): void => {
      kinds = s.kinds.slice();
      dirty = s.dirty;
      flags = s.flags;
    };
    /** Control goes from a block to an address. */
    function go(from: Block, to: number): void {
      const t = blocks.get(to);
      if (t === undefined || (t.order <= from.order && !dominates(t, from)))
        return leave(code(to), null, t?.liveIn ?? wanted(to));
      const back = t.order <= from.order;
      if (!back && !merges(t) && !t.loop) return tree(t);
      // It's reached from elsewhere too: things are as they are for all.
      for (let r = 0; r < 16; r++)
        if (kinds[r] !== 0 && t.kinds![r] === 0 && (used >> r) & 1)
          say(`h${r}=${hi(r)};`);
      storeFlags(t.liveIn);
      if (back) {
        const n = from.insns.length + 4;
        const s = state();
        kinds = t.kinds!.slice();
        dirty = t.dirty;
        flags = { at: "state" };
        say(`if((f-=${n})<0){`);
        leave(code(to), null, 0);
        say("}");
        resume(s);
        say(`continue L${t.order};`);
      } else if (merges(t)) say(`break M${t.order};`);
      else tree(t);
    }
    function tree(b: Block): void {
      const later = b.children.filter(merges).sort((x, y) => y.order - x.order);
      // (What isn't reached from one place only begins as all agreed.)
      if (b.loop || merges(b) || b === first) {
        kinds = b.kinds!.slice();
        dirty = b.dirty;
        flags = { at: "state" };
      }
      if (b.loop) say(`L${b.order}:for(;;){`);
      for (const m of later) say(`M${m.order}:{`);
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
      if (b.next.length === 0) return finish(b);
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
    tree(first);

    const list = (f: (r: number) => string, which: number): string => {
      let s = "";
      for (let r = 0; r < 16; r++) if ((which >> r) & 1) s += f(r);
      return s;
    };
    const reload = list(
      (r) => `a${r}=S[${2 * r}];h${r}=S[${2 * r + 1}];`,
      used,
    );
    const declare = list(
      (r) => `,a${r}=S[${2 * r}],h${r}=S[${2 * r + 1}]`,
      used,
    );
    const text =
      `return function(b){"use strict";let k=0${loops ? `,f=S[${FUEL}]` : ""}${declare};Q:{\n` +
      out.map((s) => (s === "//reload" ? reload : s)).join("\n") +
      `\n}\n${list((r) => `S[${2 * r}]=a${r};S[${2 * r + 1}]=h${r};`, changed)}${loops ? `S[${FUEL}]=f;` : ""}Z(k,b);}`;

    return {
      text,
      perform: (n, from) => {
        const p = performed[n];
        return !I.one(p.i, (from + p.at) | 0);
      },
      settle: (n, from) => {
        const p = places[n];
        S[PC] = from + p.at;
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
