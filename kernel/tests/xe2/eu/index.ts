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
  bytesOf,
  FLAGS,
  GRF_BYTES,
  MASK,
  NO_BYTES,
  pipeOf,
  SR0,
} from "./waits";
import type { Bytes } from "./waits";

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
  /** Turns of all its loops, as the compiler has a thread count them (compile.ts). */
  turns: number;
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
  /** Where each lane's is, among all bytes (-1: it's in no register); null: an immediate, nothing, or only known as it runs. */
  at: Int32Array | null;
  /** The same in words of 32 bits, if that's what they all are. */
  words: Int32Array | null;
  /** They're all in registers. */
  sound: boolean;
  /** Each word that any of it is in, once. */
  own: Int32Array;
  bytes: Bytes;
  /** What an immediate is for each lane, as it's wanted. */
  fixed: Float64Array | null;
  /** How it's wanted: floats as their 32 bits, or as numbers. */
  bits: boolean;
};
/** What each lane comes to, of a number of each source. */
type Work = {
  of(a: number, b: number, c: number): number;
  /** It takes floats as their bits. */
  bits: boolean;
  /** It gives bits as they are, and no number that's still to be made one of the destination's. */
  same: boolean;
};
type Step = {
  i: Inst;
  pipe: number;
  /** Null, too, if it's written nowhere. */
  dst: Ready | null;
  src: Ready[];
  /** The predicate's flag, and the one that a condition sets. */
  flags: Bytes;
  sets: Bytes;
  /** What's to be done, if that's the same function for each lane; else it's one of special()'s. */
  work: Work | null;
  /** Its type, and whether what it's made from has floats. */
  type: RegType;
  floating: boolean;
  /** It has sources that an address register says where they are. */
  indirect: boolean;
  /** It jumps. */
  flow: boolean;
  /** Which of confused()'s it is: 1 products, 2 halves of long ones. */
  product: number;
  /** Why it can't be done here, if that's certain. */
  unknown: string | null;
  /** Lanes may come here from elsewhere than the one before it. */
  joined: boolean;
  /** A loop begins here. */
  begins: boolean;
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
  if (b.product === 0 || a.pipe !== b.pipe) return false;
  const [p, q] = [a.src[1], b.src[1]];
  if (a.i.send !== null || b.i.send !== null) return false;
  if (p === undefined || q === undefined) return false;
  if (p.o.file !== "grf" || q.o.file !== "grf" || p.o.nr !== q.o.nr)
    return false;
  const whole = ({ i }: Step, { o, at, size }: Ready): boolean =>
    i.exec > 1 &&
    at !== null &&
    at.every((x, n) => x === at[0] + n * size) &&
    o.byte === (i.dst?.byte ?? 0);
  if (!whole(b, q)) return false;
  if (a.product === b.product) return !whole(a, p);
  return a.product === 0 && b.product === 2;
}

/** Code that was read already: a shader runs for many threads. */
type Code = {
  code: Step[];
  at: Uint32Array;
  index: Map<number, number>;
};
const read = new WeakMap<Uint32Array, Code>();

/** What it can't go on from. */
class Stop extends Error {}

/** What a word of `known` is whose four bytes were all written. */
const WRITTEN = 0x01010101;
const LANES = 32;

class Thread {
  readonly faults: Fault[] = [];
  readonly hazards: Fault[] = [];
  readonly unwritten: Fault[] = [];
  steps = 0;
  turns = 0;
  messages = 0;
  private readonly said = new Set<string>();
  private readonly memory = new Uint8Array(BYTES).fill(0xa5);
  private readonly view = new DataView(this.memory.buffer);
  private readonly words = new Uint32Array(this.memory.buffer);
  private readonly ints = new Int32Array(this.memory.buffer);
  private readonly floats = new Float32Array(this.memory.buffer);
  /** For each byte, whether anything was written to it. */
  private readonly known = new Uint8Array(BYTES);
  private readonly knownWords = new Uint32Array(this.known.buffer);
  /** Registers of which that's so everywhere: it stays so. */
  private readonly full = new Uint8Array(Math.ceil(BYTES / 64));
  /** What integer accumulators have beyond their 32 bits. */
  private readonly wide: (bigint | null)[] = new Array(16 * 16).fill(null);
  private readonly board: Board;
  private readonly code: Step[];
  private readonly at: Uint32Array;
  private readonly index: Map<number, number>;
  /** Where each lane goes on, but for those that are `running`; and whether it's left the loop whose end that is. */
  private readonly pc = new Int32Array(16);
  private readonly left = new Uint8Array(16);
  /** Lanes that go on with the next instruction, a bit each: they've no other place yet. */
  private running = 0;
  private now = 0;
  /** What came before, syncs aside. */
  private before: Step | null = null;
  /** Each lane's of the instruction that's being done: of its sources, what it comes to, and the number whose sign a condition goes by. */
  private readonly given = [0, 1, 2].map(() => new Float64Array(LANES));
  private readonly results = new Uint32Array(LANES);
  private readonly floatResults = new Float32Array(this.results.buffer);
  private readonly signs = new Float64Array(LANES);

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
    const code = insts.map((i) => this.ready(i));
    if (code.length > 0) code[0].joined = true;
    // Lanes only wait where something jumps to, or goes on after a jump.
    code.forEach(({ i, flow }, n) => {
      if (!flow) return;
      if (i.op === "while") {
        const first = index.get(at[n] + i.jip);
        if (first !== undefined) code[first].begins = true;
      }
      const next = at[n + 1] ?? at[n] + 16;
      for (const to of [next, at[n] + i.jip, at[n] + i.uip, next + i.jip]) {
        const k = index.get(to);
        if (k !== undefined) code[k].joined = true;
      }
    });
    return { code, at, index };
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
    const floating = i.src.some((o) => isFloat(o.type));
    const work = workOf(i, floating);
    const plain = i.op === "mov" && i.src[0].type === i.dst?.type;
    const bits =
      work?.bits ??
      (i.op === "sel" || i.op === "csel" || (plain && !i.saturate));
    const operand = (o: Operand, is: "dst" | "src"): Ready => {
      const size = SIZES[o.type] ?? 0;
      const r: Ready = {
        ...{ o, type: o.type, size, at: null, words: null },
        ...{ own: NO_BYTES.list, bytes: NO_BYTES },
        ...{ fixed: null, bits, sound: false },
      };
      if (o.address >= 0 || send) return r;
      if (o.file === "imm" || (o.file === "arf" && o.nr === NULL)) {
        if (is === "src")
          r.fixed = Float64Array.from({ length: i.exec }, (_, n) =>
            this.wanted(
              r,
              o.file === "imm" ? this.immediate(o, n) : 0,
              LOGIC.has(i.op),
            ),
          );
        return r;
      }
      return { ...r, ...this.places(o, is, i.exec, size, placeOf(o)) };
    };
    /** Of a flag register, by the number of its half. */
    const flag = (n: number): Bytes =>
      bytesOf(
        Int32Array.from(
          { length: i.exec === 32 ? 4 : 2 },
          (_, b) => FLAGS + n * 2 + b,
        ),
      );
    const dst = i.dst === null ? null : operand(i.dst, "dst");
    const src = i.src.map((o) => operand(o, "src"));
    const strange = [...src, ...(dst === null ? [] : [dst])].find(
      (r) => r.size === 0,
    );
    const conditional = i.condition !== "" && i.op !== "sel" && i.op !== "csel";
    return {
      ...{ i, pipe: pipeOf(i), src, floating, work },
      ...{ joined: false, begins: false },
      dst: dst === null || (dst.at === null && dst.o.address < 0) ? null : dst,
      flags: i.predicate === null ? NO_BYTES : flag(i.predicate.flag),
      sets: conditional ? flag(i.flag) : NO_BYTES,
      type: i.dst?.type ?? "ud",
      indirect: src.some((r) => r.o.address >= 0),
      flow: BRANCHES.has(i.op),
      product: PRODUCTS[i.op] ?? 0,
      unknown:
        dst !== null && dst.o.address >= 0
          ? "a destination by a0 isn't known here"
          : strange !== undefined
            ? `type ${strange.type} isn't known here`
            : null,
    };
  }
  /** <vstride; width, hstride>, from a byte on. */
  private places(
    o: Operand,
    is: "dst" | "src",
    exec: number,
    size: number,
    from: number,
  ): Pick<Ready, "at" | "words" | "sound" | "own" | "bytes"> {
    const at = new Int32Array(exec);
    const width = is === "dst" ? exec : o.width;
    for (let n = 0; n < exec; n++) {
      const row = Math.floor(n / width);
      at[n] =
        from < 0
          ? -1
          : from + (row * o.vstride + (n % width) * o.hstride) * size;
    }
    return this.placed(o, size, at);
  }
  private placed(
    o: Operand,
    size: number,
    at: Int32Array,
  ): Pick<Ready, "at" | "words" | "sound" | "own" | "bytes"> {
    const [least, end] = limits(o);
    const bytes = new Set<number>();
    let [sound, whole] = [true, size === 4];
    at.forEach((a, n) => {
      if (a < least || a + size > end) {
        at[n] = -1;
        sound = false;
      } else for (let b = 0; b < size; b++) bytes.add(a + b);
      whole &&= a % 4 === 0;
    });
    const words = sound && whole ? at.map((a) => a >> 2) : null;
    return {
      ...{ at, words, sound, bytes: bytesOf(Int32Array.from(bytes)) },
      own: Int32Array.from(new Set(Array.from(bytes, (b) => b >> 2))),
    };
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
    return { ...r, ...this.placed(o, size, at) };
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
   * A value as an operand has it, with its modifiers done: an integer as it
   * is, a float as it's wanted. `logic`: for and, or, xor and not a minus
   * turns all bits around.
   */
  private wanted({ o, type, bits }: Ready, x: number, logic: boolean): number {
    if (isFloat(type)) {
      if (type === "hf") x = toBits(wider(x));
      if (o.abs) x &= 0x7fffffff;
      if (o.negate) x ^= 0x80000000;
      return bits ? x >>> 0 : toFloat(x);
    }
    if (o.abs) x = Math.abs(x);
    if (o.negate) x = logic ? ~x : -x;
    // (What's more than 32 bits have goes on as it is.)
    return logic && (o.abs || o.negate) ? this.cut(x, type) : x;
  }
  /** All lanes' values of an operand. */
  private values(r: Ready, exec: number, logic: boolean, to: Float64Array) {
    const { o, type, at, words, fixed } = r;
    if (fixed !== null) return to.set(fixed);
    if (words === null || (isFloat(type) && r.bits && (o.abs || o.negate))) {
      for (let n = 0; n < exec; n++)
        to[n] = this.wanted(r, at === null ? 0 : this.load(at[n], type), logic);
      return;
    }
    if (type === "f" && !r.bits) {
      const { floats } = this;
      for (let n = 0; n < exec; n++) to[n] = floats[words[n]];
    } else if (type === "d") {
      const { ints } = this;
      for (let n = 0; n < exec; n++) to[n] = ints[words[n]];
    } else {
      const from = this.words;
      for (let n = 0; n < exec; n++) to[n] = from[words[n]];
    }
    if (o.abs) for (let n = 0; n < exec; n++) to[n] = Math.abs(to[n]);
    if (!o.negate) return;
    if (logic) for (let n = 0; n < exec; n++) to[n] = this.cut(~to[n], type);
    else for (let n = 0; n < exec; n++) to[n] = -to[n];
  }
  /** What it's instead if nobody waited for it. */
  private spoiled(r: Ready, x: number): number {
    if (!isFloat(r.type) || r.bits) return this.cut(x ^ 0x5a5a5a5a, r.type);
    return toFloat(this.cut(toBits(x) ^ 0x5a5a5a5a, r.type));
  }

  // -------------------------------------------------------------- waiting

  /** Reads and writes that nobody waited for. Which sources aren't right, a bit each. */
  private awaited(s: Step, src: readonly Ready[], dst: Bytes): number {
    const { board } = this;
    let bad = 0;
    for (let n = 0; n < src.length; n++) {
      const { bytes } = src[n];
      if (board.readable(bytes)) continue;
      for (const b of bytes.list) {
        const what = board.reads(b, s.pipe);
        if (what === null) continue;
        if (this.early(`source ${n} has to wait for ${what}`)) bad |= 1 << n;
        break;
      }
    }
    if (!board.readable(s.flags))
      for (const b of s.flags.list) {
        const what = board.reads(b, s.pipe);
        if (what !== null) this.early(`the predicate has to wait for ${what}`);
      }
    for (const bytes of [dst, s.sets]) {
      if (board.writable(bytes, s.pipe)) continue;
      for (const b of bytes.list) {
        const what = board.writes(b, s.pipe);
        if (what === null) continue;
        this.early(`what it writes has to wait for ${what}`);
        break;
      }
    }
    return bad;
  }

  /** Whether all of a register was ever written. */
  private isFull(r: number): boolean {
    if (this.full[r] !== 0) return true;
    for (let w = r * 16; w < r * 16 + 16; w++)
      if (this.knownWords[w] !== WRITTEN) return false;
    this.full[r] = 1;
    return true;
  }
  /** Whether all of an operand was, and what's next to it in its words. */
  private there({ own, bytes: { from, to, whole } }: Ready): boolean {
    if (whole) {
      for (let r = from >> 6; r * 64 < to; r++)
        if (!this.isFull(r)) return false;
      return true;
    }
    for (let k = 0; k < own.length; k++)
      if (this.knownWords[own[k]] !== WRITTEN) return false;
    return true;
  }
  /** Whether what lanes that run read was ever written. */
  private look(src: readonly Ready[], exec: number, mask: number): void {
    let fine = true;
    for (const r of src) fine &&= r.at === null || (r.sound && this.there(r));
    if (fine) return;
    for (let n = 0; n < exec; n++)
      if ((mask & (1 << n)) !== 0) src.forEach((r, k) => this.lookAt(r, n, k));
  }
  private lookAt(r: Ready, n: number, which: number): void {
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
    let n = 0;
    for (;;) {
      this.now = n;
      if (this.code[n].begins) this.turns++;
      if (++this.steps > most)
        throw new Error(`more than ${most} instructions`);
      const byte = this.at[n];
      const next = this.at[n + 1] ?? byte + 16;
      let to: number | null;
      try {
        to = this.step(this.code[n], byte, next);
        if (to === null) return;
        if (to !== next) {
          this.board.branch();
          if (to > next)
            for (let l = 0; l < 16; l++)
              if (this.pc[l] >= next && this.pc[l] < to)
                this.fault(`lane ${l} is left behind`);
        }
      } catch (e) {
        if (!(e instanceof Stop)) throw e;
        this.fault(e.message);
        return;
      }
      n = to === next && n + 1 < this.code.length ? n + 1 : this.find(to);
      if (n < 0) return;
    }
  }
  private find(byte: number): number {
    const n = this.index.get(byte);
    if (n !== undefined) return n;
    this.fault(`it goes on at byte ${byte}, where nothing is`);
    return -1;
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

  /** Lanes that are at a byte, some of which may have waited there: those run now. */
  private gathered(byte: number, next: number): number {
    const { pc, left } = this;
    let { running } = this;
    for (let l = 0; l < 16; l++) {
      if ((running & (1 << l)) !== 0 || pc[l] !== byte) continue;
      if (left[l] === 0) running |= 1 << l;
      // (Who left a loop goes on after its end.)
      else {
        left[l] = 0;
        pc[l] = next;
      }
    }
    return running;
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
    if (s.joined) this.running = this.gathered(byte, next);
    const { running } = this;
    this.words[MASK >> 2] = running;
    if (this.seen !== null)
      for (let m = running; m !== 0; m &= m - 1) this.seen[this.now]++;
    // Lanes of this instruction, by its own count.
    const lanes = i.noMask ? 0xffffffff : running >>> i.first;
    let mask =
      i.exec === 32 ? lanes >>> 0 : (lanes & ((1 << i.exec) - 1)) >>> 0;
    if (i.predicate !== null && i.op !== "sel" && i.op !== "csel")
      mask = (mask & this.predicate(i)) >>> 0;
    if (i.op === "while" && this.now > 0 && this.code[this.now - 1].flow)
      this.fault("a loop's end right after control flow");
    if (s.flow) return this.flow(s, byte, next, running, mask);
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
    this.awaited(s, [], NO_BYTES);
    this.board.begin(pipe);
    this.board.hasRead(pipe, flags);
    // (Where each lane goes is said here.)
    this.running = 0;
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
    if (dst !== null && !board.writable({ from: dst[0], to: dst[1] }, 0))
      for (let b = dst[0]; b < dst[1]; b++) {
        const what = board.writes(b, 0);
        if (what === null) continue;
        this.early(`what it gives has to wait for ${what}`);
        break;
      }
    this.awaited(s, [], NO_BYTES);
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
    /** Registers of the payload that are there: written, and waited for. */
    const fine: boolean[] = [];
    const isFine = (nth: number, from: number): boolean =>
      (fine[nth] ??=
        board.readable({ from, to: from + 64 }) && this.isFull(from >> 6));
    const get = (nth: number, byte: number, size: number): number => {
      const from = place(nth);
      if (from < 0) return 0;
      const x =
        size === 4
          ? view.getUint32(from + byte, true)
          : view.getUint16(from + byte, true);
      if (isFine(nth, from)) return x;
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
    const { i, dst, work } = s;
    const { exec } = i;
    const src = s.indirect
      ? s.src.map((r) => (r.o.address >= 0 ? this.follow(r, exec) : r))
      : s.src;
    if (s.unknown !== null) throw new Stop(s.unknown);
    const bad = this.awaited(s, src, dst?.bytes ?? NO_BYTES);

    // All lanes read before any writes.
    if (mask !== 0) {
      this.look(src, exec, mask);
      if (i.op === "mad" && !s.floating) this.small(src, 1, 2);
      const { given } = this;
      for (let k = 0; k < src.length; k++) {
        this.values(src[k], exec, LOGIC.has(i.op), given[k]);
        if ((bad & (1 << k)) === 0) continue;
        for (let n = 0; n < exec; n++)
          given[k][n] = this.spoiled(src[k], given[k][n]);
      }
      if (work === null) this.special(s, src, mask);
      else {
        const { results, signs } = this;
        const [a, b, c] = given;
        const to = work.same ? results : signs;
        for (let n = 0; n < exec; n++)
          if ((mask & (1 << n)) !== 0) to[n] = work.of(a[n], b[n], c[n]);
        if (!work.same) this.put(s, mask, s.floating && i.op !== "asr");
        else if (s.sets !== NO_BYTES)
          for (let n = 0; n < exec; n++)
            signs[n] = this.cut(results[n], s.type);
      }
      if (dst !== null) this.write(dst, exec, mask);
      if (s.sets !== NO_BYTES) this.condition(s, mask);
    }
    for (const b of s.sets.list) this.known[b] = 1;

    const { board } = this;
    const { pipe } = s;
    board.begin(pipe);
    for (const r of src) board.hasRead(pipe, r.bytes);
    board.hasRead(pipe, s.flags);
    if (dst !== null) board.hasWritten(pipe, dst.bytes);
    board.hasWritten(pipe, s.sets);
    if (s.product === 0 || i.op === "mul") return;
    // It takes what's in the accumulator, too.
    board.hasRead(pipe, ACCUMULATOR);
    if (i.op !== "mac") board.hasWritten(pipe, ACCUMULATOR);
  }
  /** Numbers (`signs`) as the destination has them: `results`, and what's a condition's to go by. */
  private put({ i, type }: Step, mask: number, ofFloat: boolean): void {
    const { signs, results, floatResults } = this;
    const float = isFloat(type);
    const size = 8 * (SIZES[type] ?? 4);
    const least = SIGNED.has(type) ? -(2 ** (size - 1)) : 0;
    const most = SIGNED.has(type) ? 2 ** (size - 1) - 1 : 2 ** size - 1;
    for (let n = 0; n < i.exec; n++) {
      if ((mask & (1 << n)) === 0) continue;
      let v = signs[n];
      if (float) {
        if (i.saturate) v = Number.isNaN(v) ? 0 : Math.min(Math.max(v, 0), 1);
        if (type === "hf") signs[n] = wider((results[n] = narrower(v)));
        else {
          floatResults[n] = v;
          signs[n] = floatResults[n];
        }
        continue;
      }
      // (From floats it's always the nearest there is, towards 0.)
      if (ofFloat || i.saturate)
        v = Number.isNaN(v)
          ? 0
          : Math.trunc(Math.min(Math.max(v, least), most));
      results[n] = v;
      signs[n] = v;
    }
  }
  /** `results` go to where they belong. */
  private write(dst: Ready, exec: number, mask: number): void {
    const { results, known, view } = this;
    const { at, words, size } = dst;
    if (words !== null && dst.bytes.to <= SR0) {
      for (let n = 0; n < exec; n++) {
        if ((mask & (1 << n)) === 0) continue;
        this.words[words[n]] = results[n];
        this.knownWords[words[n]] = WRITTEN;
      }
      return;
    }
    for (let n = 0; n < exec; n++) {
      if ((mask & (1 << n)) === 0) continue;
      const to = at![n];
      if (to < 0) {
        this.fault("what it writes is no register");
        continue;
      }
      if (size === 1) view.setUint8(to, results[n]);
      else if (size === 2) view.setUint16(to, results[n], true);
      else view.setUint32(to, results[n], true);
      known.fill(1, to, to + size);
      if (to >= SR0) this.fault("sr0 and mask0 are only read");
    }
  }
  /** Sets a flag's bits, of lanes that run. */
  private condition({ i, sets }: Step, mask: number): void {
    const { signs, view } = this;
    const [a, b] = this.given;
    const compares = i.op === "cmp" || i.op === "cmpn";
    const holds = comparison(i.condition);
    let bits = 0;
    for (let n = 0; n < i.exec; n++)
      if (compares ? holds(a[n], b[n]) : holds(signs[n], 0)) bits |= 1 << n;
    if (i.exec === 32) {
      const was = view.getUint32(sets.from, true);
      view.setUint32(sets.from, (was & ~mask) | (bits & mask), true);
    } else {
      const was = view.getUint16(sets.from, true);
      view.setUint16(sets.from, (was & ~mask) | (bits & mask), true);
    }
  }

  /** What isn't the same function of its sources for each lane: `results`, of lanes that run. */
  private special(s: Step, src: readonly Ready[], mask: number): void {
    const { i, type, dst } = s;
    const { results, signs } = this;
    const [a, b] = this.given;
    const run = (of: (n: number) => void): void => {
      for (let n = 0; n < i.exec; n++) if ((mask & (1 << n)) !== 0) of(n);
    };
    /** A number of what was taken as bits. */
    const real = (k: number, n: number): number => {
      const x = this.given[k][n];
      return src[k].bits && isFloat(src[k].type) ? toFloat(x) : x;
    };
    /** Bits of one of two, or as the destination has it if that's of another type. */
    const picked = (which: (n: number) => number): void => {
      const as = src.slice(0, 2).every((r) => r.type === type);
      if (as && type !== "hf" && !i.saturate)
        return run((n) => {
          const k = which(n);
          results[n] = this.given[k][n];
          signs[n] = real(k, n);
        });
      run((n) => (signs[n] = real(which(n), n)));
      this.put(s, mask, s.floating);
    };
    if (i.predicate !== null && i.op === "csel")
      throw new Stop("a predicate where none can be");
    switch (i.op) {
      case "mov":
        // (Bits as they are, if nothing's to be done with them.)
        if (src[0].bits)
          return run((n) => {
            results[n] = type === "hf" ? narrower(toFloat(a[n])) : a[n];
            signs[n] = real(0, n);
          });
        run((n) => {
          this.widen(dst, n, null);
          signs[n] = a[n];
        });
        return this.put(s, mask, s.floating);
      case "sel": {
        if (i.predicate !== null) {
          const chosen = this.predicate(i);
          return picked((n) => ((chosen & (1 << n)) !== 0 ? 0 : 1));
        }
        const c = i.condition;
        return picked((n) => (picks(c, real(0, n), real(1, n)) ? 0 : 1));
      }
      case "csel": {
        const holds = comparison(i.condition);
        return picked((n) => (holds(real(2, n), 0) ? 0 : 1));
      }
      case "cmp":
      case "cmpn": {
        const holds = comparison(i.condition);
        return run((n) => (results[n] = holds(a[n], b[n]) ? 0xffffffff : 0));
      }
      case "mul":
        // Of integers: all of a product is only in an accumulator.
        run((n) => {
          if (!this.widen(dst, n, BigInt(a[n]) * BigInt(b[n])))
            this.small(src, 0, 1);
          signs[n] = times(a[n], b[n]);
        });
        return this.put(s, mask, false);
      case "mac":
        if (!s.floating) throw new Stop("mac of integers isn't known here");
        run((n) => {
          const acc = (ACC >> 2) + n;
          if (this.knownWords[acc] !== WRITTEN)
            this.fault("nothing was written to the accumulator");
          signs[n] = this.floats[acc] + a[n] * b[n];
        });
        return this.put(s, mask, true);
      case "mach":
      case "macl":
        // After a mul by the lower half: the upper one's, added to that.
        return run((n) => {
          const was = this.wide[n];
          if (was === null) {
            this.fault("there's no product in the accumulator");
            signs[n] = results[n] = 0;
            return;
          }
          const all =
            was + BigInt(a[n]) * BigInt(Math.floor(b[n] / 65536)) * 65536n;
          const low = Number(BigInt.asUintN(32, all));
          this.wide[n] = all;
          this.words[(ACC >> 2) + n] = low;
          this.knownWords[(ACC >> 2) + n] = WRITTEN;
          results[n] =
            i.op === "macl" ? low : Number(BigInt.asUintN(32, all >> 32n));
          signs[n] = this.cut(results[n], type);
        });
      case "math": {
        if (src.some((r) => r.type !== "f")) this.fault("math is of floats");
        // (Integers it doesn't divide any more.)
        const of = MATH[i.math ?? ""];
        if (of === undefined) throw new Stop(`math.${i.math} isn't known here`);
        run((n) => (signs[n] = this.rounded(of(a[n], b[n]))));
        return this.put(s, mask, s.floating);
      }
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
  private small(src: readonly Ready[], ...of: number[]): void {
    if (of.every((k) => src[k].size === 4 && src[k].type !== "f"))
      this.fault("there's no product of 32 by 32 bits");
  }
}

const LOGIC = new Set(["and", "or", "xor", "not"]);
const BRANCHES = new Set("if else endif while break cont halt jmpi".split(" "));
/** 1: products; 2: halves of long ones. */
const PRODUCTS: Partial<Record<string, number>> = {
  ...{ mul: 1, mac: 1 },
  ...{ mach: 2, macl: 2 },
};
const ACCUMULATOR = bytesOf(Int32Array.from({ length: 64 }, (_, b) => ACC + b));
const MATH: Partial<Record<string, (a: number, b: number) => number>> = {
  inv: (a) => 1 / a,
  log: (a) => Math.log2(Math.abs(a)),
  exp: (a) => 2 ** a,
  sqrt: Math.sqrt,
  rsq: (a) => 1 / Math.sqrt(a),
  sin: Math.sin,
  cos: Math.cos,
  pow: (a, b) => Math.abs(a) ** b,
};

/** What an instruction does with each lane's numbers; null: that's special(), or nothing we know. */
function workOf(i: Inst, floating: boolean): Work | null {
  const number = (of: Work["of"]): Work => ({ of, bits: false, same: false });
  const bits = (of: Work["of"]): Work => ({ of, bits: true, same: true });
  const type = i.src[0]?.type;
  switch (i.op) {
    case "not":
      return bits((a) => ~a);
    case "and":
      return bits((a, b) => a & b);
    case "or":
      return bits((a, b) => a | b);
    case "xor":
      return bits((a, b) => a ^ b);
    case "bfn": {
      const { table } = i;
      return bits((a, b, c) => {
        let r = 0;
        for (let k = 0; k < 8; k++)
          if (table & (1 << k))
            r |= (k & 1 ? a : ~a) & (k & 2 ? b : ~b) & (k & 4 ? c : ~c);
        return r;
      });
    }
    case "shl":
      return bits((a, b) => a << (b & 31));
    case "shr":
      // (Of a negative one, too, zeros come in.)
      if (type === "w") return bits((a, b) => (a & 0xffff) >>> (b & 31));
      return bits((a, b) => a >>> (b & 31));
    case "asr":
      return {
        ...{ of: (a, b) => Math.floor(a / 2 ** (b & 31)) },
        ...{ bits: true, same: false },
      };
    case "rol":
      return bits(
        (a, b) =>
          (a << (b & 31)) | ((b & 31) === 0 ? 0 : a >>> (32 - (b & 31))),
      );
    case "ror":
      return bits(
        (a, b) =>
          (a >>> (b & 31)) | ((b & 31) === 0 ? 0 : a << (32 - (b & 31))),
      );
    case "bfrev":
      return bits((a) => {
        let r = 0;
        for (let k = 0; k < 32; k++) r = (r << 1) | ((a >>> k) & 1);
        return r;
      });
    case "cbit":
      return bits((a) => {
        let r = 0;
        for (let y = a >>> 0; y !== 0; y >>>= 1) r += y & 1;
        return r;
      });
    case "lzd":
      return bits((a) => Math.clz32(a));
    case "fbh":
      return bits((a) => {
        const y = type === "d" && a < 0 ? ~a : a;
        return y === 0 ? -1 : Math.clz32(y);
      });
    case "fbl":
      return bits((a) => (a === 0 ? -1 : 31 - Math.clz32(a & -a)));
    case "bfe": {
      const signed = i.src[2].type === "d";
      // How many, from where on, of what.
      return bits((a, b, c) => {
        const [many, from] = [a & 31, b & 31];
        if (many === 0) return 0;
        const y = c << Math.max(0, 32 - many - from);
        const by = 32 - Math.min(many, 32 - from);
        return signed ? y >> by : y >>> by;
      });
    }
    case "bfi1":
      return bits((a, b) => ((1 << (a & 31)) - 1) << (b & 31));
    case "bfi2":
      return bits((a, b, c) => (a & b) | (~a & c));
    case "add":
      return number((a, b) => a + b);
    case "add3":
      return number((a, b, c) => a + b + c);
    case "avg":
      return number((a, b) => Math.floor((a + b + 1) / 2));
    case "frc":
      return number((a) => a - Math.floor(a));
    case "rndd":
      return number(Math.floor);
    case "rndu":
      return number(Math.ceil);
    case "rndz":
      return number(Math.trunc);
    case "rnde":
      return number(even);
    case "mad":
      // (Rounded once; in 64 bits a product of two is exact.)
      if (floating) return number((a, b, c) => a + b * c);
      return number((a, b, c) => a + times(b, c));
    case "mul":
      return floating ? number((a, b) => a * b) : null;
  }
  return null;
}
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
const COMPARISONS: Partial<
  Record<Condition, (a: number, b: number) => boolean>
> = {
  z: (a, b) => a === b,
  nz: (a, b) => a !== b,
  g: (a, b) => a > b,
  ge: (a, b) => a >= b,
  l: (a, b) => a < b,
  le: (a, b) => a <= b,
  u: (a, b) => Number.isNaN(a) || Number.isNaN(b),
};
function comparison(c: Condition): (a: number, b: number) => boolean {
  const holds = COMPARISONS[c];
  if (holds === undefined) throw new Stop(`condition ${c} isn't known here`);
  return holds;
}
/** Whether sel takes the first: the number, if the other's none. */
const picks = (c: Condition, a: number, b: number): boolean => {
  if (c !== "ge" && c !== "l") throw new Stop(`sel by ${c}`);
  return Number.isNaN(b) || comparison(c)(a, b);
};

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
  const { faults, hazards, unwritten, steps, turns, messages } = t;
  return { results, faults, hazards, unwritten, steps, turns, messages };
}
