// Xe2's execution unit, simulated: runs a thread of machine code, ours and
// Mesa's (yardstick/), from its words on. It takes nothing for granted that
// the compiler says of itself: what an instruction reads and writes, and what
// a message or a payload looks like, it knows from Mesa and the hardware's
// documentation, not from src/gfx/xe2/. Only decode() is the compiler's, which
// is checked against gentool.
//
//   start.ts   what a thread begins with
//   waits.ts   what has to be waited for
//   units.ts   memory, the sampler, targets and the URB
//   mesa.ts    Mesa's shaders, as the yardstick leaves them
//
// Instructions are done one after the other, each wholly: what's only wrong
// on the card, now and then, is a fault here (waits.ts), and gives a wrong
// value on purpose.
import type { CompiledShader } from "../../../src/gfx/xe2/compiled";
import { decode } from "../../../src/gfx/xe2/encode";
import type { Output } from "../../../src/gfx/xe2/ir";
import type {
  Condition,
  Inst,
  Operand,
  RegType,
} from "../../../src/gfx/xe2/machine";
import type { Given, Result, World } from "../world";
import { begin, toBits, toFloat } from "./start";
import { Units } from "./units";
import {
  A0,
  ACC,
  Board,
  BYTES,
  FLAGS,
  GRF_BYTES,
  MASK,
  pipeOf,
  SR0,
} from "./waits";

export type Fault = {
  /** Which instruction, and WGSL's line if that's known. */
  at: number;
  line: number;
  what: string;
};
export type Ran = {
  /** For each of `given`. */
  results: Result[];
  /**
   * What would go wrong on the card, some time or other:
   *
   * - tokens past 15; a message without one;
   * - registers read that nothing was ever written to, in lanes that run
   *   (`unwritten`: they're there by themselves, as what comes of them may not
   *   matter);
   * - scratch memory of another thread; a payload or a descriptor that isn't
   *   one; the end without a last message; a sample mask for a target with one
   *   sample;
   * - lanes that are left behind by a jump;
   * - a second factor that the multiplier takes for the last one's
   *   (Wa_18035690555);
   * - a loop's end right after control flow (22020521218);
   * - an instruction the hardware doesn't have, or this doesn't know.
   */
  faults: Fault[];
  /**
   * What wasn't waited for: a register, flag, accumulator or a0 read, or
   * written, whose writer (or reader) in another pipe, or in the same one, or
   * a message, may not be done. What such an instruction reads is wrong here,
   * too, unless it's `trusted`.
   */
  hazards: Fault[];
  unwritten: Fault[];
  /** Instructions that ran, and messages. */
  steps: number;
  messages: number;
};
export type RunOptions = {
  /** Instructions it may take; it throws then. */
  most?: number;
  samples?: 1 | 4;
  /** As world.ts has it, of texture samples. */
  exact?: boolean;
  /** It's brw's code, which takes instructions for done sooner than jay does, and than ours is to (waits.ts). */
  brw?: boolean;
  /** What wasn't waited for is told, but does no harm. */
  trusted?: boolean;
  /** One for each instruction: how many lanes it ran for is added. */
  seen?: Uint32Array;
  /** A seed: the math unit's results are the other float next to what they'd be now and then, where that's rounded. */
  shaky?: number;
  /** What each byte of the registers is before anything's written to it: what the thread before left. */
  left?: (byte: number) => number;
};

const SIZES: Partial<Record<RegType, number>> = {
  ub: 1,
  b: 1,
  uw: 2,
  w: 2,
  hf: 2,
  ud: 4,
  d: 4,
  f: 4,
  uv: 2,
  v: 2,
  vf: 4,
};
const SIGNED = new Set<RegType>(["b", "w", "d", "v"]);
const isFloat = (t: RegType): boolean => t === "f" || t === "hf" || t === "vf";
const NULL = 0x00;

/** An operand, looked at once for all times it's used. */
type Ready = {
  o: Operand;
  type: RegType;
  size: number;
  /** Where each lane's is, among all bytes; null: an immediate, nothing, or only known as it runs. */
  at: Int32Array | null;
  /** Each byte it's of, once. */
  bytes: Int32Array;
};
type Step = {
  i: Inst;
  pipe: number;
  dst: Ready | null;
  src: Ready[];
  flags: Int32Array;
};

/** Where a register's bytes are; -1 if it's none we know. */
function placeOf(o: Operand): number {
  if (o.file === "grf") return o.nr * 64 + o.byte;
  const [kind, nr] = [o.nr & 0xf0, o.nr & 15];
  if (kind === 0x10 && nr === 0) return A0 + o.byte;
  if (kind === 0x20) return ACC + nr * 64 + o.byte;
  if (kind === 0x30 && nr < 4) return FLAGS + nr * 4 + o.byte;
  if (kind === 0x40 && nr === 0) return MASK + o.byte;
  if (kind === 0x70 && nr === 0) return SR0 + o.byte;
  return -1;
}
function limits(o: Operand): [number, number] {
  if (o.file === "grf") return [0, GRF_BYTES];
  const kind = o.nr & 0xf0;
  if (kind === 0x10) return [A0, A0 + 32];
  if (kind === 0x20) return [ACC, FLAGS];
  if (kind === 0x30) return [FLAGS, A0];
  return kind === 0x40 ? [MASK, BYTES] : [SR0, MASK];
}

/**
 * Wa_18035690555, as brw_workaround_emit_dummy_mov_mulmac() has it: two in a
 * row of the same pipe, whose second sources are of the same register, the
 * later one's a whole register from where its result begins in its own. Either
 * both are products (or both the halves of long ones), and the first one's
 * wasn't such a register; or the first is none of those, and the second a half.
 */
function confused(a: Step, b: Step): boolean {
  const kind = ({ i }: Step): number =>
    ["mul", "mac"].includes(i.op) ? 1 : ["mach", "macl"].includes(i.op) ? 2 : 0;
  const [p, q] = [a.src[1], b.src[1]];
  if (a.i.send !== null || b.i.send !== null || a.pipe !== b.pipe) return false;
  if (kind(b) === 0 || p === undefined || q === undefined) return false;
  if (p.o.file !== "grf" || q.o.file !== "grf" || p.o.nr !== q.o.nr)
    return false;
  const whole = ({ i }: Step, { o, at, size }: Ready): boolean =>
    i.exec > 1 &&
    at !== null &&
    at.every((x, n) => x === at[0] + n * size) &&
    o.byte === (i.dst?.byte ?? 0);
  if (!whole(b, q)) return false;
  if (kind(a) === kind(b)) return !whole(a, p);
  return kind(a) === 0 && kind(b) === 2;
}

/** Code that was read already: a shader runs for many threads. */
type Code = { code: Step[]; at: Uint32Array; index: Map<number, number> };
const read = new WeakMap<Uint32Array, Code>();

/** What it can't go on from. */
class Stop extends Error {}

class Thread {
  readonly faults: Fault[] = [];
  readonly hazards: Fault[] = [];
  readonly unwritten: Fault[] = [];
  steps = 0;
  messages = 0;
  private readonly said = new Set<string>();
  private readonly memory = new Uint8Array(BYTES).fill(0xa5);
  private readonly view = new DataView(this.memory.buffer);
  private readonly known = new Uint8Array(BYTES);
  /** What integer accumulators have beyond their 32 bits. */
  private readonly wide: (bigint | null)[] = new Array(16 * 16).fill(null);
  private readonly board: Board;
  private readonly code: Step[];
  private readonly at: Uint32Array;
  private readonly index: Map<number, number>;
  /** Where each lane goes on; and whether it's left the loop whose end that is. */
  private readonly pc = new Int32Array(16);
  private readonly left = new Uint8Array(16);
  private now = 0;
  /** What came before, syncs aside. */
  private before: Step | null = null;

  constructor(
    private readonly shader: CompiledShader,
    private readonly units: Units,
    brw: boolean,
    private readonly trusted: boolean,
    private readonly seen: Uint32Array | null,
    private shaky: number,
  ) {
    this.board = new Board(brw);
    const known = read.get(shader.code) ?? this.read(shader.code);
    read.set(shader.code, known);
    ({ code: this.code, at: this.at, index: this.index } = known);
  }

  private read(words: Uint32Array): Code {
    const { insts, at } = decode(words);
    const index = new Map<number, number>();
    at.forEach((byte, n) => index.set(byte, n));
    return { code: insts.map((i) => this.ready(i)), at, index };
  }

  private tell(list: Fault[], what: string): void {
    const key = `${this.now} ${what}`;
    if (this.said.has(key)) return;
    this.said.add(key);
    const line = this.shader.lines[this.now] ?? 0;
    list.push({ at: this.now, line, what });
  }
  fault(what: string): void {
    this.tell(this.faults, what);
  }
  /** Somebody didn't wait: whether that's to do harm. */
  private early(what: string): boolean {
    this.tell(this.hazards, what);
    return !this.trusted;
  }

  // -------------------------------------------------------------- operands

  private ready(i: Inst): Step {
    const send = i.send !== null;
    const operand = (o: Operand, is: "dst" | "src"): Ready => {
      const size = SIZES[o.type] ?? 0;
      const r: Ready = {
        ...{ o, type: o.type, size },
        ...{ at: null, bytes: new Int32Array(0) },
      };
      if (o.file === "imm" || o.address >= 0 || send) return r;
      if (o.file === "arf" && o.nr === NULL) return r;
      return { ...r, ...this.places(o, is, i.exec, size, placeOf(o)) };
    };
    const flags: number[] = [];
    if (i.predicate !== null)
      for (let b = 0; b < (i.exec === 32 ? 4 : 2); b++)
        flags.push(FLAGS + i.predicate.flag * 2 + b);
    return {
      i,
      pipe: pipeOf(i),
      dst: i.dst === null ? null : operand(i.dst, "dst"),
      src: i.src.map((o) => operand(o, "src")),
      flags: Int32Array.from(flags),
    };
  }
  /** <vstride; width, hstride>, from a byte on. */
  private places(
    o: Operand,
    is: "dst" | "src",
    exec: number,
    size: number,
    from: number,
  ): { at: Int32Array; bytes: Int32Array } {
    const at = new Int32Array(exec);
    const width = is === "dst" ? exec : o.width;
    const [least, end] = limits(o);
    for (let n = 0; n < exec; n++) {
      const row = Math.floor(n / width);
      at[n] = from + (row * o.vstride + (n % width) * o.hstride) * size;
      if (from < 0 || at[n] < least || at[n] + size > end) at[n] = -1;
    }
    const bytes = new Set<number>();
    for (const a of at)
      if (a >= 0) for (let b = 0; b < size; b++) bytes.add(a + b);
    return { at, bytes: Int32Array.from(bytes) };
  }
  /** Where an operand is that an address register says. */
  private follow(r: Ready, exec: number): Ready {
    const { o, size } = r;
    const base = (row: number): number => {
      const a = A0 + (o.address + row) * 2;
      const what = this.board.reads(a, 0);
      if (what !== null) this.early(`a0 has to wait for ${what}`);
      return this.view.getUint16(a, true) + o.byte;
    };
    if (o.vstride >= 0)
      return { ...r, ...this.places(o, "src", exec, size, base(0)) };
    const at = Int32Array.from(
      { length: exec },
      (_, n) =>
        base(Math.floor(n / o.width)) + (n % o.width) * o.hstride * size,
    );
    const bytes = Array.from(at, (a) =>
      Array.from({ length: size }, (_, b) => a + b),
    ).flat();
    return { ...r, at, bytes: Int32Array.from(bytes) };
  }

  private immediate(o: Operand, n: number): number {
    const nibble = (o.bits >>> ((n & 7) * 4)) & 15;
    if (o.type === "uv") return nibble;
    if (o.type === "v") return (nibble << 28) >> 28;
    if (o.type === "vf") {
      // Eight bits each: a sign, three of exponent and four more.
      const x = (o.bits >>> ((n & 3) * 8)) & 255;
      if ((x & 127) === 0) return x === 0 ? 0 : toBits(-0);
      const value = (1 + (x & 15) / 16) * 2 ** (((x >> 4) & 7) - 3);
      return toBits(x & 128 ? -value : value);
    }
    return this.cut(o.bits, o.type);
  }
  /** The lowest bits of a number, as its type has them: floats as their bits. */
  private cut(x: number, t: RegType): number {
    const by = 32 - 8 * Math.min(4, SIZES[t] ?? 4);
    return SIGNED.has(t) ? (x << by) >> by : ((x << by) >>> by) >>> 0;
  }
  private load(at: number, type: RegType): number {
    if (at < 0) return 0;
    const { view } = this;
    switch (SIZES[type]) {
      case 1:
        return this.cut(view.getUint8(at), type);
      case 2:
        return this.cut(view.getUint16(at, true), type);
      default:
        return this.cut(view.getUint32(at, true), type);
    }
  }

  /**
   * An operand's value for a lane, its modifiers done: an integer as it is, a
   * float as its 32 bits. `logic`: for and, or, xor and not a minus turns all
   * bits around.
   */
  private value(r: Ready, n: number, logic: boolean): number {
    const { o, type, at } = r;
    let x =
      o.file === "imm"
        ? this.immediate(o, n)
        : at === null
          ? 0
          : this.load(at[n], type);
    if (type === "hf") x = toBits(wider(x));
    if (!o.abs && !o.negate) return x;
    if (isFloat(type)) {
      if (o.abs) x &= 0x7fffffff;
      if (o.negate) x ^= 0x80000000;
      return x >>> 0;
    }
    if (o.abs) x = Math.abs(x);
    if (o.negate) x = logic ? ~x : -x;
    // (What's more than 32 bits have goes on as it is.)
    return logic ? this.cut(x, type) : x;
  }

  // -------------------------------------------------------------- waiting

  /** Reads and writes that nobody waited for. Those of a source that isn't right are told to it. */
  private awaited(s: Step, src: Ready[], dst: Int32Array, flags: number[]) {
    const { board } = this;
    const bad = src.map((r, n) => {
      for (const b of r.bytes) {
        const what = board.reads(b, s.pipe);
        if (what === null) continue;
        return this.early(`source ${n} has to wait for ${what}`);
      }
      return false;
    });
    for (const b of s.flags) {
      const what = board.reads(b, s.pipe);
      if (what !== null) this.early(`the predicate has to wait for ${what}`);
    }
    for (const list of [dst, flags])
      for (const b of list) {
        const what = board.writes(b, s.pipe);
        if (what === null) continue;
        this.early(`what it writes has to wait for ${what}`);
        break;
      }
    return bad;
  }

  /** Whether what lanes that run read was ever written. */
  private look(r: Ready, n: number, which: number): void {
    if (r.at === null) return;
    const from = r.at[n];
    if (from < 0) return this.fault(`source ${which} is no register`);
    for (let b = 0; b < r.size; b++)
      if (this.known[from + b] === 0) {
        this.tell(
          this.unwritten,
          `source ${which}: nothing was written to ${name(from)}`,
        );
        return;
      }
  }

  // -------------------------------------------------------------- running

  start(
    given: readonly (Given | null)[],
    left?: (byte: number) => number,
  ): void {
    if (left !== undefined)
      for (let b = 0; b < BYTES; b++) this.memory[b] = left(b);
    const { start, covered } = begin(this.shader, given);
    for (const [nr, words] of start)
      words.forEach((w, n) => {
        this.view.setUint32(nr * 64 + n * 4, w, true);
        this.known.fill(1, nr * 64 + n * 4, nr * 64 + n * 4 + 4);
      });
    // Which lanes were dispatched.
    this.view.setUint32(SR0 + 8, covered, true);
    this.known.fill(1, SR0, BYTES);
    this.pc.fill(-1);
    for (let l = 0; l < 16; l++) if (covered & (1 << l)) this.pc[l] = 0;
  }

  run(most: number): void {
    let byte = 0;
    for (;;) {
      const n = this.index.get(byte);
      if (n === undefined) {
        this.fault(`it goes on at byte ${byte}, where nothing is`);
        return;
      }
      this.now = n;
      if (++this.steps > most)
        throw new Error(`more than ${most} instructions`);
      const next = this.at[n + 1] ?? byte + 16;
      try {
        const to = this.step(this.code[n], byte, next);
        if (to === null) return;
        if (to !== next) {
          this.board.branch();
          if (to > next)
            for (let l = 0; l < 16; l++)
              if (this.pc[l] >= next && this.pc[l] < to)
                this.fault(`lane ${l} is left behind`);
        }
        byte = to;
      } catch (e) {
        if (!(e instanceof Stop)) throw e;
        this.fault(e.message);
        return;
      }
    }
  }

  /** A number as the math unit has it. */
  private rounded(x: number): number {
    const near = Math.fround(x);
    if (this.shaky === 0 || near === x || !Number.isFinite(near) || near === 0)
      return x;
    this.shaky = (Math.imul(this.shaky, 1664525) + 1013904223) | 0;
    if (this.shaky >= 0) return x;
    // (Bits go up with how big it is.)
    return toFloat(toBits(near) + (Math.abs(x) > Math.abs(near) ? 1 : -1));
  }

  /** Does one, and says where it goes on; null at the end. */
  private step(s: Step, byte: number, next: number): number | null {
    const { i } = s;
    const wrong = this.board.wait(i);
    if (wrong !== null) this.fault(wrong);
    if (i.op !== "sync") {
      if (this.before !== null && confused(this.before, s))
        this.fault("the multiplier takes its second factor for the last one's");
      this.before = s;
    }
    let running = 0;
    for (let l = 0; l < 16; l++) {
      if (this.pc[l] !== byte) continue;
      if (this.left[l] === 0) running |= 1 << l;
      // (Who left a loop goes on after its end.)
      else {
        this.left[l] = 0;
        this.pc[l] = next;
      }
    }
    this.view.setUint32(MASK, running, true);
    if (this.seen !== null)
      for (let m = running; m !== 0; m &= m - 1) this.seen[this.now]++;
    // Lanes of this instruction, by its own count.
    const lanes = i.noMask ? 0xffffffff : running >>> i.first;
    let mask =
      i.exec === 32 ? lanes >>> 0 : (lanes & ((1 << i.exec) - 1)) >>> 0;
    if (i.predicate !== null && i.op !== "sel" && i.op !== "csel")
      mask = (mask & this.predicate(i)) >>> 0;
    if (
      i.op === "while" &&
      this.now > 0 &&
      this.branches(this.code[this.now - 1].i.op)
    )
      this.fault("a loop's end right after control flow");
    if (this.branches(i.op)) return this.flow(s, byte, next, running, mask);
    for (let l = 0; l < 16; l++) if (running & (1 << l)) this.pc[l] = next;
    if (i.op === "nop") return next;
    if (i.op === "sync") {
      const m = i.src[0];
      const tokens = m === undefined || m.file !== "imm" ? 0xffff : m.bits;
      if (i.sync === "allwr" || i.sync === "allrd")
        this.board.sync(tokens, i.sync === "allwr");
      else if (i.sync !== "nop")
        throw new Stop(`sync.${i.sync} isn't known here`);
      return next;
    }
    if (i.send !== null) {
      this.message(s, mask);
      return i.send.eot ? null : next;
    }
    this.compute(s, mask);
    return next;
  }

  private predicate({ predicate, exec, first }: Inst): number {
    const { flag, inverse, how } = predicate!;
    const nr = FLAGS + (flag >> 1) * 4;
    const all = this.view.getUint32(nr, true) >>> ((flag & 1) * 16);
    const size = exec === 32 ? 0xffffffff : (1 << exec) - 1;
    const bits = ((all >>> first) & size) >>> 0;
    if (how === "normal") return (inverse ? ~bits : bits) >>> 0;
    const yes = how === "any" ? bits !== 0 : bits === size >>> 0;
    return yes !== inverse ? 0xffffffff : 0;
  }

  // -------------------------------------------------------------- control flow

  private branches(op: string): boolean {
    return [
      "if",
      "else",
      "endif",
      "while",
      "break",
      "cont",
      "halt",
      "jmpi",
    ].includes(op);
  }
  private opAt(byte: number): string {
    return this.code[this.index.get(byte) ?? -1]?.i.op ?? "";
  }
  private flow(
    s: Step,
    byte: number,
    next: number,
    running: number,
    mask: number,
  ): number {
    const { i, pipe, flags } = s;
    const nothing = new Int32Array(0);
    this.awaited(s, [], nothing, []);
    this.board.begin(pipe, [flags], nothing);
    const [jip, uip] = [byte + i.jip, byte + i.uip];
    if (i.op === "jmpi") {
      // (All go, or none.)
      const to = mask & 1 ? next + i.jip : next;
      for (let l = 0; l < 16; l++) if (running & (1 << l)) this.pc[l] = to;
      return to;
    }
    let looped = false;
    for (let l = 0; l < 16; l++) {
      const bit = 1 << l;
      if ((running & bit) === 0) continue;
      const taken = (mask & bit) !== 0;
      let to = next;
      if (i.op === "if") to = taken ? next : jip;
      else if (i.op === "else") to = uip;
      else if (i.op === "while") {
        to = taken ? jip : next;
        looped ||= taken;
      } else if (i.op !== "endif" && taken) {
        to = uip;
        // It's the loop's end that breaks go to: they don't take part in it.
        if (i.op === "break" && this.opAt(uip) === "while") this.left[l] = 1;
      }
      this.pc[l] = to;
    }
    if (i.op === "while") return looped ? jip : next;
    // Where nobody is it's jumped over.
    if (this.pc.includes(next)) return next;
    return jip;
  }

  // -------------------------------------------------------------- messages

  private message(s: Step, mask: number): void {
    const { i } = s;
    const m = i.send!;
    this.messages++;
    const { board, view } = this;
    if (m.eot ? i.wait.mode === "set" : i.wait.mode !== "set")
      if (!m.eot) this.fault("a message without a token");
    /** Registers from one on: their bytes. */
    const range = (
      o: Operand | null,
      count: number,
    ): [number, number] | null => {
      if (o === null || (o.file === "arf" && o.nr === NULL)) {
        if (count > 0) this.fault("a message's registers aren't there");
        return null;
      }
      if (o.file !== "grf" || o.nr + count > 128) {
        this.fault("a message's registers aren't any");
        return null;
      }
      return count === 0 ? null : [o.nr * 64, (o.nr + count) * 64];
    };
    const src = [0, 1].map((n) => range(i.src[n] ?? null, m.lengths[n]));
    const dst = range(i.dst, m.lengths[2]);
    if (
      dst !== null &&
      src.some((r) => r !== null && r[0] < dst[0] && dst[0] < r[1])
    )
      this.fault("what comes back is in the middle of its payload");
    if (dst !== null)
      for (let b = dst[0]; b < dst[1]; b++) {
        const what = board.writes(b, 0);
        if (what === null) continue;
        this.early(`what it gives has to wait for ${what}`);
        break;
      }
    this.awaited(s, [], new Int32Array(0), []);
    const by = (o: Operand | null, otherwise: number): number => {
      if (o === null) return otherwise;
      const from = placeOf(o);
      for (let b = from; b < from + 4; b++) {
        const what = board.reads(b, 0);
        if (what !== null) {
          this.early(`its descriptor has to wait for ${what}`);
          break;
        }
      }
      if (this.known[from] === 0)
        this.fault("its descriptor was never written");
      return view.getUint32(from, true);
    };
    const desc = by(m.descFrom, m.desc);
    if (m.descFrom !== null)
      throw new Stop("descriptors from a0 aren't known here");
    const ex = by(m.exFrom, m.ex);
    const place = (nth: number): number => {
      const [a, b] = src;
      const many = m.lengths[0];
      if (nth < many) return a === null ? -1 : a[0] + nth * 64;
      return b === null || nth - many >= m.lengths[1]
        ? -1
        : b[0] + (nth - many) * 64;
    };
    const get = (nth: number, byte: number, size: number): number => {
      const from = place(nth);
      if (from < 0) return 0;
      // (Only what it goes by has to be there: a block's address is one
      // number, whatever else is on its way to that register.)
      let bad = false;
      for (let b = from + byte; b < from + byte + size; b++) {
        const what = board.reads(b, 0);
        if (what === null) continue;
        bad = this.early(`its payload has to wait for ${what}`);
        break;
      }
      for (let b = 0; b < size; b++)
        if (this.known[from + byte + b] === 0) {
          this.tell(
            this.unwritten,
            `its payload: nothing was written to ${name(from + byte)}`,
          );
          break;
        }
      const x =
        size === 4
          ? view.getUint32(from + byte, true)
          : view.getUint16(from + byte, true);
      return bad ? (x ^ 0x5a5a5a5a) >>> 0 : x;
    };
    // (What it reads it has read when it gives the first thing.)
    const given: [number, number][] = [];
    this.units.send(m, desc, ex, {
      mask: mask & 0xffff,
      exec: i.exec,
      noMask: i.noMask,
      word: (nth, n) => get(nth, n * 4, 4),
      half: (nth, n) => get(nth, n * 2, 2),
      give: (nth, n, value) => {
        if (dst !== null && nth < m.lengths[2])
          given.push([dst[0] + nth * 64 + n * 4, value]);
      },
      fault: (what) => this.fault(what),
    });
    for (const [to, value] of given) {
      view.setUint32(to, value, true);
      this.known.fill(1, to, to + 4);
    }
    if (i.wait.mode === "set" && i.wait.token < 16)
      board.send(
        i.wait.token,
        dst,
        src.filter((r) => r !== null),
      );
  }

  // -------------------------------------------------------------- arithmetic

  private compute(s: Step, mask: number): void {
    const { i } = s;
    let { dst } = s;
    const src = s.src.map((r) =>
      r.o.address >= 0 ? this.follow(r, i.exec) : r,
    );
    if (dst !== null && dst.o.address >= 0)
      throw new Stop("a destination by a0 isn't known here");
    for (const r of [...src, ...(dst === null ? [] : [dst])])
      if (r.size === 0) throw new Stop(`type ${r.type} isn't known here`);
    if (dst !== null && dst.at === null) dst = null;
    const flags: number[] = [];
    const conditional = i.condition !== "" && i.op !== "sel" && i.op !== "csel";
    if (conditional)
      for (let b = 0; b < (i.exec === 32 ? 4 : 2); b++)
        flags.push(FLAGS + i.flag * 2 + b);
    const bad = this.awaited(s, src, dst?.bytes ?? new Int32Array(0), flags);
    const accumulates = ["mac", "mach", "macl"].includes(i.op);

    // All lanes read before any writes.
    const results: number[] = [];
    const choose =
      i.op === "sel" && i.predicate !== null ? this.predicate(i) : 0;
    let flagged = 0;
    for (let n = 0; n < i.exec; n++) {
      if ((mask & (1 << n)) === 0) continue;
      src.forEach((r, k) => this.look(r, n, k));
      const x = src.map((r, k) => {
        const v = this.value(r, n, LOGIC.has(i.op));
        return bad[k] ? this.cut(v ^ 0x5a5a5a5a, r.type) : v;
      });
      const [bits, sign] = this.lane(
        i,
        dst,
        src,
        x,
        n,
        (choose & (1 << n)) !== 0,
      );
      results[n] = bits;
      if (conditional && holds(i, src, x, sign)) flagged |= 1 << n;
    }
    for (let n = 0; n < i.exec; n++) {
      if ((mask & (1 << n)) === 0) continue;
      if (dst !== null) {
        const to = dst.at![n];
        if (to < 0) {
          this.fault("what it writes is no register");
          continue;
        }
        if (dst.size === 1) this.view.setUint8(to, results[n]);
        else if (dst.size === 2) this.view.setUint16(to, results[n], true);
        else this.view.setUint32(to, results[n], true);
        this.known.fill(1, to, to + dst.size);
        if (to >= SR0) this.fault("sr0 and mask0 are only read");
      }
      if (conditional) {
        const to = FLAGS + i.flag * 2 + (n >> 3);
        const bit = 1 << (n & 7);
        const was = this.memory[to];
        this.memory[to] = flagged & (1 << n) ? was | bit : was & ~bit;
      }
    }
    if (conditional) for (const b of flags) this.known[b] = 1;
    const reads = [...src.map((r) => r.bytes), s.flags];
    const writes = dst === null ? flags : [...dst.bytes, ...flags];
    if (accumulates) {
      const acc = Int32Array.from({ length: 64 }, (_, b) => ACC + b);
      for (const b of acc) {
        const what = this.board.reads(b, s.pipe);
        if (what === null) continue;
        this.early(`the accumulator has to wait for ${what}`);
        break;
      }
      reads.push(acc);
      if (i.op !== "mac") writes.push(...acc);
    }
    this.board.begin(s.pipe, reads, Int32Array.from(writes));
  }

  /** What one lane comes to: the bits that are written, and the number whose sign a condition goes by. */
  private lane(
    i: Inst,
    dst: Ready | null,
    src: Ready[],
    x: number[],
    n: number,
    chosen: boolean,
  ): [number, number] {
    const type = dst?.type ?? i.dst?.type ?? "ud";
    const floating = src.some((r) => isFloat(r.type));
    /** An operand as a number, whatever its type. */
    const real = (k: number): number =>
      isFloat(src[k].type) ? toFloat(x[k]) : x[k];
    /** A number as the destination has it. */
    const put = (v: number, ofFloat = floating): [number, number] => {
      if (isFloat(type)) {
        if (i.saturate) v = Number.isNaN(v) ? 0 : Math.min(Math.max(v, 0), 1);
        const bits = type === "hf" ? narrower(v) : toBits(v);
        return [bits, type === "hf" ? wider(bits) : toFloat(bits)];
      }
      const size = 8 * SIZES[type]!;
      const least = SIGNED.has(type) ? -(2 ** (size - 1)) : 0;
      const most = SIGNED.has(type) ? 2 ** (size - 1) - 1 : 2 ** size - 1;
      // (From floats it's always the nearest there is, towards 0.)
      if (ofFloat || i.saturate)
        v = Number.isNaN(v)
          ? 0
          : Math.trunc(Math.min(Math.max(v, least), most));
      return [v >>> 0, v];
    };
    /** Bits as they are, between operands of a size. */
    const same = (bits: number): [number, number] => [
      bits >>> 0,
      this.cut(bits, type),
    ];
    const [a, b, c] = x;
    const count = b & 31;
    if (i.predicate !== null && i.op === "csel")
      throw new Stop("a predicate where none can be");
    switch (i.op) {
      case "mov":
        if (src[0].type === type && !i.saturate) {
          const bits = type === "hf" ? narrower(toFloat(a)) : a;
          return [bits >>> 0, real(0)];
        }
        this.widen(dst, n, null);
        return put(real(0));
      case "sel": {
        const k =
          i.predicate !== null
            ? chosen
              ? 0
              : 1
            : picks(i.condition, real(0), real(1))
              ? 0
              : 1;
        if (src[k].type === type && !i.saturate) return [x[k] >>> 0, real(k)];
        return put(real(k));
      }
      case "csel": {
        const k = compare(i.condition, real(2), 0) ? 0 : 1;
        if (src[k].type === type) return [x[k] >>> 0, real(k)];
        return put(real(k));
      }
      case "cmp":
      case "cmpn":
        // (holds() says it again, for the flag.)
        return [compare(i.condition, real(0), real(1)) ? 0xffffffff : 0, 0];
      case "not":
        return same(~a);
      case "and":
        return same(a & b);
      case "or":
        return same(a | b);
      case "xor":
        return same(a ^ b);
      case "bfn": {
        let r = 0;
        for (let k = 0; k < 8; k++)
          if (i.table & (1 << k))
            r |= (k & 1 ? a : ~a) & (k & 2 ? b : ~b) & (k & 4 ? c : ~c);
        return same(r);
      }
      case "shl":
        return same(a << count);
      case "shr":
        // (Of a negative one, too, zeros come in.)
        return same(this.cut(a, src[0].type === "w" ? "uw" : "ud") >>> count);
      case "asr":
        return put(Math.floor(a / 2 ** count), false);
      case "rol":
        return same((a << count) | (count === 0 ? 0 : a >>> (32 - count)));
      case "ror":
        return same((a >>> count) | (count === 0 ? 0 : a << (32 - count)));
      case "bfrev": {
        let r = 0;
        for (let k = 0; k < 32; k++) r = (r << 1) | ((a >>> k) & 1);
        return same(r);
      }
      case "cbit": {
        let r = 0;
        for (let y = a >>> 0; y !== 0; y >>>= 1) r += y & 1;
        return same(r);
      }
      case "lzd":
        return same(Math.clz32(a));
      case "fbh": {
        const y = src[0].type === "d" && a < 0 ? ~a : a;
        return same(y === 0 ? -1 : Math.clz32(y));
      }
      case "fbl":
        return same(a === 0 ? -1 : 31 - Math.clz32(a & -a));
      case "bfe": {
        // How many, from where on, of what.
        const [many, from] = [a & 31, b & 31];
        if (many === 0) return same(0);
        const y = c << Math.max(0, 32 - many - from);
        const by = 32 - Math.min(many, 32 - from);
        return same(src[2].type === "d" ? y >> by : y >>> by);
      }
      case "bfi1": {
        const many = a & 31;
        return same(((1 << many) - 1) << (b & 31));
      }
      case "bfi2":
        return same((a & b) | (~a & c));
      case "add":
        return put(real(0) + real(1));
      case "add3":
        return put(real(0) + real(1) + real(2));
      case "avg":
        return put(Math.floor((real(0) + real(1) + 1) / 2));
      case "frc":
        return put(real(0) - Math.floor(real(0)));
      case "rndd":
        return put(Math.floor(real(0)));
      case "rndu":
        return put(Math.ceil(real(0)));
      case "rndz":
        return put(Math.trunc(real(0)));
      case "rnde":
        return put(even(real(0)));
      case "mad":
        // (Rounded once; in 64 bits a product of two is exact.)
        if (!floating) this.small(src, 1, 2);
        return put(floating ? real(0) + real(1) * real(2) : a + times(b, c));
      case "mul": {
        if (floating) return put(real(0) * real(1));
        const acc = this.widen(dst, n, BigInt(a) * BigInt(b));
        if (!acc) this.small(src, 0, 1);
        return put(times(a, b));
      }
      case "mac": {
        const acc = ACC + n * 4;
        if (!floating) throw new Stop("mac of integers isn't known here");
        for (let k = 0; k < 4; k++)
          if (this.known[acc + k] === 0)
            this.fault("nothing was written to the accumulator");
        return put(toFloat(this.view.getUint32(acc, true)) + real(0) * real(1));
      }
      case "mach":
      case "macl": {
        // After a mul by the lower half: the upper one's, added to that.
        const was = this.wide[n];
        if (was === null) {
          this.fault("there's no product in the accumulator");
          return [0, 0];
        }
        const all = was + BigInt(a) * BigInt(Math.floor(b / 65536)) * 65536n;
        const low = Number(BigInt.asUintN(32, all));
        this.wide[n] = all;
        this.view.setUint32(ACC + n * 4, low, true);
        this.known.fill(1, ACC + n * 4, ACC + n * 4 + 4);
        return same(
          i.op === "macl" ? low : Number(BigInt.asUintN(32, all >> 32n)),
        );
      }
      case "math":
        return this.math(i, src, real, put);
    }
    throw new Stop(`${i.op} isn't known here`);
  }

  /** An integer that's put in an accumulator is there with all its bits. Whether it's one that is. */
  private widen(dst: Ready | null, n: number, all: bigint | null): boolean {
    const at = dst?.at?.[n] ?? -1;
    if (at < ACC || at >= FLAGS) return false;
    this.wide[(at - ACC) >> 2] = all;
    return true;
  }
  /** 32 by 32 bits isn't multiplied at once. */
  private small(src: Ready[], ...of: number[]): void {
    if (of.every((k) => src[k].size === 4 && src[k].type !== "f"))
      this.fault("there's no product of 32 by 32 bits");
  }

  private math(
    i: Inst,
    src: Ready[],
    real: (k: number) => number,
    put: (v: number, ofFloat?: boolean) => [number, number],
  ): [number, number] {
    if (src.some((r) => r.type !== "f")) this.fault("math is of floats");
    const a = real(0);
    const give = (v: number): [number, number] => put(this.rounded(v));
    switch (i.math) {
      case "inv":
        return give(1 / a);
      case "log":
        return give(Math.log2(Math.abs(a)));
      case "exp":
        return give(2 ** a);
      case "sqrt":
        return give(Math.sqrt(a));
      case "rsq":
        return give(1 / Math.sqrt(a));
      case "sin":
        return give(Math.sin(a));
      case "cos":
        return give(Math.cos(a));
      case "pow":
        return give(Math.abs(a) ** real(1));
    }
    // (Integers it doesn't divide any more.)
    throw new Stop(`math.${i.math} isn't known here`);
  }
}

const LOGIC = new Set(["and", "or", "xor", "not"]);
const name = (at: number): string => {
  if (at < GRF_BYTES) return `r${at >> 6}.${(at & 63) >> 2}`;
  if (at < FLAGS) return `acc${(at - ACC) >> 6}.${((at - ACC) & 63) >> 2}`;
  return at < A0 ? `f${(at - FLAGS) >> 2}` : "a0";
};
/** Exact in a double's 53 bits, and wrapped where it isn't. */
const times = (a: number, b: number): number =>
  Math.abs(a * b) < 2 ** 53 ? a * b : Math.imul(a, b);
const even = (x: number): number => {
  const down = Math.floor(x);
  if (x - down !== 0.5) return Math.round(x);
  return down % 2 === 0 ? down : down + 1;
};
/** 16 bits of a float, and back. */
function wider(h: number): number {
  const sign = h & 0x8000 ? -1 : 1;
  const [e, m] = [(h >> 10) & 31, h & 1023];
  if (e === 31) return m === 0 ? sign * Infinity : NaN;
  return sign * (e === 0 ? m * 2 ** -24 : (1024 + m) * 2 ** (e - 25));
}
function narrower(x: number): number {
  const sign = x < 0 || Object.is(x, -0) ? 0x8000 : 0;
  const size = Math.abs(x);
  if (Number.isNaN(x)) return 0x7e00;
  if (size >= 65520) return sign | 0x7c00;
  if (size < 2 ** -14) return sign | even(size * 2 ** 24);
  const e = Math.floor(Math.log2(size));
  return (sign | ((e + 14) << 10)) + even(size * 2 ** (10 - e));
}
function compare(c: Condition, a: number, b: number): boolean {
  switch (c) {
    case "z":
      return a === b;
    case "nz":
      return a !== b;
    case "g":
      return a > b;
    case "ge":
      return a >= b;
    case "l":
      return a < b;
    case "le":
      return a <= b;
    case "u":
      return Number.isNaN(a) || Number.isNaN(b);
  }
  throw new Stop(`condition ${c} isn't known here`);
}
/** Whether sel takes the first: the number, if the other's none. */
const picks = (c: Condition, a: number, b: number): boolean => {
  if (c !== "ge" && c !== "l") throw new Stop(`sel by ${c}`);
  return Number.isNaN(b) || compare(c, a, b);
};
/** Whether a lane's flag is set. */
function holds(i: Inst, src: Ready[], x: number[], result: number): boolean {
  if (i.op !== "cmp" && i.op !== "cmpn") return compare(i.condition, result, 0);
  const [a, b] = x.map((v, k) => (isFloat(src[k].type) ? toFloat(v) : v));
  return compare(i.condition, a, b);
}

/**
 * One thread, for up to 16 lanes: a fragment shader's are pixels, four by four
 * in squares of two by two, and those that `given` hasn't aren't covered.
 * `outputs`: what's wanted of what it ends with.
 */
export function runThread(
  shader: CompiledShader,
  outputs: readonly Output[],
  world: World,
  given: readonly (Given | null)[],
  {
    most = 1e6,
    samples = 1,
    exact = false,
    brw = false,
    trusted = false,
    shaky = 0,
    seen,
    left,
  }: RunOptions = {},
): Ran {
  if (given.length > 16) throw new Error("a thread has 16 lanes");
  const units = new Units(shader, world, samples > 1, exact);
  const t = new Thread(shader, units, brw, trusted, seen ?? null, shaky);
  t.start(given, left);
  t.run(most);
  const vertex = shader.stage === "vertex";
  if (vertex)
    given.forEach((g, lane) => {
      const [, layer, viewport] = units.urb[lane];
      if (g !== null && (layer !== 0 || viewport !== 0))
        t.fault("a vertex's header has a layer or a viewport");
    });
  const locations = shader.vertex?.outputs ?? [];
  for (const o of vertex ? outputs : [])
    if (o.kind === "varying" && !locations.includes(o.location))
      t.fault(`it has no varying ${o.location}`);
  const results = given.map((g, lane): Result => {
    const alive = g !== null && (vertex || (units.written & (1 << lane)) !== 0);
    if (!alive) return { alive, outputs: [] };
    return {
      alive,
      outputs: outputs.map((o) => {
        if (o.kind === "sample_mask") return units.samples[lane];
        if (o.kind === "color")
          return units.targets[o.location]?.[o.comp][lane] ?? 0;
        const slot =
          o.kind === "position" ? 1 : 2 + locations.indexOf(o.location);
        return units.urb[lane][slot * 4 + o.comp];
      }),
    };
  });
  const { faults, hazards, unwritten, steps, messages } = t;
  return { results, faults, hazards, unwritten, steps, messages };
}
