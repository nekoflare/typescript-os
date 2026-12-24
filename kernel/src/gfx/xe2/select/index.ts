// A program (../ir.ts) to instructions on virtual registers (../machine.ts).
import { surfacesOf, samplersOf } from "../compiled";
import { Emitter, instruction, ONE } from "../emit";
import type { More } from "../emit";
import { CompilerError, each } from "../ir";
import type {
  Binding,
  Block,
  Cell,
  Constant,
  IrType,
  Node,
  OpName,
  Program,
  Temp,
  Value,
} from "../ir";
import {
  absolute,
  accumulator,
  as,
  imm,
  LANES,
  lanes,
  negated,
  nothing,
  packed,
  to,
} from "../machine";
import type {
  Code,
  Condition,
  Flag,
  Inst,
  MathFunction,
  Op,
  Operand,
  Predicate,
  RegType,
  Virtual,
} from "../machine";
import { finish } from "../messages/finish";
import {
  loadLanes,
  loadPacked,
  peek,
  poke,
  stackBytes,
} from "../messages/memory";
import { begin, readInput } from "../messages/payload";
import { half } from "../messages/send";
import { fetch, HEIGHT, sample, textureSize } from "../messages/texture";
import { divide } from "../optimize/divide";
import { FREE, goesOn, isLeave, plan } from "./plan";

type If = Extract<Node, { k: "if" }>;
type OpNode = Extract<Node, { k: "op" }>;

const TYPES: Record<IrType, RegType> = {
  f32: "f",
  i32: "d",
  u32: "ud",
  bool: "d",
};
/** The same comparison with its operands exchanged. */
const EXCHANGED: Partial<Record<Condition, Condition>> = {
  l: "g",
  g: "l",
  ge: "le",
  le: "ge",
};
const COMPARES: Partial<Record<OpName, Condition>> = {
  feq: "z",
  fne: "nz",
  flt: "l",
  fge: "ge",
  ieq: "z",
  ine: "nz",
  ilt: "l",
  ige: "ge",
  ult: "l",
  uge: "ge",
};
const MATH: Partial<Record<OpName, MathFunction>> = {
  finv: "inv",
  fsqrt: "sqrt",
  frsq: "rsq",
  fexp2: "exp",
  flog2: "log",
  fsin: "sin",
  fcos: "cos",
};
/** One instruction for one operation, its operands in the same order: with their types, and sel's condition. */
const PLAIN: Partial<Record<OpName, [Op, RegType, Condition?]>> = {
  fadd: ["add", "f"],
  fmul: ["mul", "f"],
  fmin: ["sel", "f", "l"],
  fmax: ["sel", "f", "ge"],
  fsat: ["mov", "f"],
  ffloor: ["rndd", "f"],
  ftrunc: ["rndz", "f"],
  fround: ["rnde", "f"],
  ffract: ["frc", "f"],
  fneg: ["mov", "f"],
  fabs: ["mov", "f"],
  iadd: ["add", "d"],
  ineg: ["mov", "d"],
  iabs: ["mov", "d"],
  imin: ["sel", "d", "l"],
  imax: ["sel", "d", "ge"],
  umin: ["sel", "ud", "l"],
  umax: ["sel", "ud", "ge"],
  and: ["and", "ud"],
  or: ["or", "ud"],
  xor: ["xor", "ud"],
  not: ["not", "ud"],
  shl: ["shl", "ud"],
  shr: ["shr", "ud"],
  asr: ["asr", "d"],
  popcount: ["cbit", "ud"],
  bitrev: ["bfrev", "ud"],
  mov: ["mov", "ud"],
  bits: ["mov", "ud"],
};
const EXCHANGE: ReadonlySet<Op> = new Set<Op>([
  "add",
  "mul",
  "sel",
  "and",
  "or",
  "xor",
]);
const LOGIC: Partial<Record<OpName, Op>> = {
  band: "and",
  bor: "or",
  bxor: "xor",
};

/**
 * - A temp or a cell is a virtual register: 64 bytes of "lanes", or 4 of
 *   "packed" if it's uniform, with instructions for one lane that don't mind
 *   which run (ONE of ../emit.ts). A uniform value is read by any instruction
 *   as <0;1,0>. Several temps may be of one virtual register: what a message
 *   gives, vectors for a message's payload. Others have none of their own, or
 *   are made in a cell's (plan.ts).
 * - What's made for each lane is written under the mask (never noMask), and
 *   with each lane's 32 bits where that lane's are: that's what lets lanes that
 *   don't run keep what they have, and registers/ counts on it. What's made is
 *   written by an operation's last instruction, when all it's made of is read.
 * - Bools are 32 bits (0 or ~0) in registers. A flag is made where it's
 *   needed, by the instruction before, or by a cmp that's used at once; flags
 *   live no longer than to the end of a block, and select/ alone gives them
 *   out: f0.0 to f2.1. (f3 is messages/'s, for discard.) A uniform bool's is
 *   made for all lanes, whichever run.
 * - Only forms that refuses() of encode/ lets through are made.
 * - Negations and absolute values go into operands, saturate into what made
 *   the value, constants into immediates where there's a form for that;
 *   others are in packed registers, loaded where they're first used, or
 *   before the outermost loop.
 * - Everything that isn't arithmetic or control flow is messages/'s
 *   functions' to make, called in the order of the program's nodes.
 * - `turns`: how many turns of loops a thread may do in all (compile.ts). One
 *   number for the whole thread, not one for each lane, is counted down.
 */
export function select(program: Program, turns: number | null = null): Code {
  // (There's none left if it's optimized.)
  divide(program);
  const e = new Emitter();
  const start = begin(e, program);
  const p = plan(program);
  const surfaces = surfacesOf(program);
  const samplers = samplersOf(program);
  const slot = (b: Binding): number =>
    surfaces.findIndex(
      (s) =>
        s.kind !== "target" && s.group === b.group && s.binding === b.binding,
    );
  // (Of one lane first.)
  let scratch = 0;
  const bases = program.stacks.map((s) => {
    const at = scratch;
    scratch += stackBytes(s);
    return at;
  });
  scratch *= LANES;
  const wrong = (what: string): never => {
    throw new CompilerError(e.line, "select", what);
  };

  // -------------------------------------------------------------- where things are

  const places = new Map<number, Operand>();
  const place = (x: Temp | Cell): Operand => {
    const o = places.get(x.id);
    return o ?? wrong(`${x.id} is nowhere`);
  };
  const virtual = (name: string, uniform: boolean, type: RegType): Operand =>
    uniform ? packed(e.packed(name), type) : lanes(e.lanes(name), type);
  for (const c of program.cells)
    places.set(c.id, virtual(`${c.name}.${c.id}`, c.uniform, TYPES[c.type]));

  /** Constants that are in registers, by their bits: of this block and those around it. */
  let constants: Map<number, Virtual>[] = [new Map()];
  /** In a loop: what's to go before the outermost one. */
  let before: { insts: Inst[]; constants: Map<number, Virtual> } | null = null;
  function register(c: Constant, type: RegType): Operand {
    for (const known of constants) {
      const v = known.get(c.bits);
      if (v !== undefined) return packed(v, type);
    }
    const v = e.packed(`${c.type} ${c.bits.toString(16)}`);
    const load = instruction("mov", to(packed(v, "ud")), [imm("ud", c.bits)], {
      ...ONE,
      line: e.line,
    });
    (before?.insts ?? e.insts).push(load);
    (before?.constants ?? constants[constants.length - 1]).set(c.bits, v);
    return packed(v, type);
  }

  /** As a source: an immediate if it's a constant. */
  const source = (v: Value, type: RegType = TYPES[v.type]): Operand =>
    v.k === "const" ? imm(type, v.bits) : as(place(v), type);
  /** One that can't be an immediate. */
  const inRegister = (v: Value, type: RegType = TYPES[v.type]): Operand =>
    v.k === "const" ? register(v, type) : as(place(v), type);

  /** Where a temp is to be made: a cell, or a new register. */
  function target(t: Temp): Operand {
    const cell = p.cell(t);
    const o =
      cell === null
        ? virtual(`${t.id}`, t.uniform, TYPES[t.type])
        : as(place(cell), TYPES[t.type]);
    places.set(t.id, o);
    return o;
  }
  const how = (t: { uniform: boolean }): More => (t.uniform ? ONE : {});

  // -------------------------------------------------------------- bools

  /** What FREE says, as long as it does. */
  let free: number | null = null;
  const ALL: More = { noMask: true };

  /** An instruction that makes a bool: in a register, a flag, or both. */
  function makeBool(
    t: Temp,
    op: Op,
    src: Operand[],
    condition: Condition,
  ): void {
    const flag = p.flag(t);
    const { type } = src[0];
    const wanted = p.register(t);
    if (t.uniform) {
      // (The flag first: what's made may be where an operand is.)
      if (flag !== null)
        e.emit(op, nothing(type), src, { ...ALL, condition, flag });
      if (!wanted) return;
      const dst = to(as(target(t), type));
      // A cmp always writes a flag, of which this is one bit.
      const none = op === "cmp" ? { condition, flag: FREE } : {};
      if (op === "cmp") free = null;
      e.emit(op, dst, src, { ...ONE, ...none });
      return;
    }
    const dst = wanted ? to(as(target(t), type)) : nothing(type);
    if (flag !== null) e.emit(op, dst, src, { condition, flag });
    else if (op === "cmp") {
      e.emit(op, dst, src, { condition, flag: FREE });
      free = t.id;
    } else e.emit(op, dst, src);
  }

  /** The flag that says whether each lane has `v`. */
  function test(v: Value): Predicate {
    let [x, inverse] = [v, false];
    while (x.k === "temp" && p.way(x) === "view") {
      const n = nodes.get(x.id);
      if (n?.op !== "bnot" && n?.op !== "mov") break;
      if (n.op === "bnot") inverse = !inverse;
      x = n.args[0];
    }
    const say = (flag: Flag): Predicate => ({ flag, inverse, how: "normal" });
    if (x.k === "const") {
      e.emit("mov", nothing("d"), [imm("d", x.bits)], {
        ...ALL,
        condition: "nz",
        flag: FREE,
      });
      free = null;
      return say(FREE);
    }
    const own = p.flag(x);
    if (own !== null && live.has(x.id)) return say(own);
    if (free !== x.id) {
      const o = as(place(x), "d");
      const all = o.virtual?.shape === "packed" ? ALL : {};
      e.emit("mov", nothing("d"), [o], { ...all, condition: "nz", flag: FREE });
      free = x.id;
    }
    return say(FREE);
  }
  /** Bools whose flags are still right: those of this block since the last one inside of it. */
  let live = new Set<number>();
  const forget = (): void => {
    live = new Set();
    free = null;
  };

  // -------------------------------------------------------------- operations

  const nodes = new Map<number, OpNode>();

  function operation(n: OpNode): void {
    const { op, dst: t, args } = n;
    nodes.set(t.id, n);
    const [a, b, c] = args;
    const way = p.way(t);
    if (way === "view") {
      // (What's only in a flag is asked for by test().)
      const o = a.k === "temp" ? places.get(a.id) : undefined;
      if (o === undefined) return;
      const type = TYPES[t.type];
      if (op === "fneg" || op === "ineg" || op === "bnot")
        places.set(t.id, negated(as(o, type)));
      else places.set(t.id, op === "fabs" ? absolute(o) : as(o, type));
      return;
    }
    if (way === "saturated") {
      places.set(t.id, place(a as Temp));
      return;
    }
    const compare = COMPARES[op];
    if (compare !== undefined) {
      let condition = compare;
      let [x, y] = [a, b];
      if (x.k === "const") {
        [x, y] = [y, x];
        condition = EXCHANGED[condition] ?? condition;
      }
      makeBool(t, "cmp", [inRegister(x), source(y)], condition);
      live.add(t.id);
      return;
    }
    const logic = LOGIC[op];
    if (logic !== undefined || op === "bnot") {
      const src =
        logic === undefined
          ? [inRegister(a, "d")]
          : a.k === "const"
            ? [inRegister(b, "d"), source(a, "d")]
            : [inRegister(a, "d"), source(b, "d")];
      makeBool(t, logic ?? "not", src, "nz");
      live.add(t.id);
      return;
    }
    const more: More = {
      ...how(t),
      ...(op === "fsat" || p.saturates(t) ? { saturate: true } : {}),
    };
    const type = TYPES[t.type];
    const make = (name: Op, src: Operand[], extra: More = {}): void => {
      // (Whatever src are of is read before target() may be asked for a new one.)
      e.emit(name, to(target(t)), src, { ...more, ...extra });
    };

    const plain = PLAIN[op];
    if (plain !== undefined) {
      const [name, kind, condition] = plain;
      const src =
        args.length === 1
          ? [source(a, kind)]
          : a.k === "const" && EXCHANGE.has(name)
            ? [inRegister(b, kind), source(a, kind)]
            : [inRegister(a, kind), source(b, kind)];
      if (args.length === 1) {
        if (src[0].file === "imm" && name !== "mov")
          src[0] = inRegister(a, kind);
        if (op === "fneg" || op === "ineg") src[0] = changed(a, kind, negated);
        if (op === "fabs" || op === "iabs") src[0] = changed(a, kind, absolute);
      }
      if (name === "shl" || name === "shr" || name === "asr")
        src[1] = as(src[1], "ud");
      const into = to(as(target(t), kind));
      e.emit(name, into, src, {
        ...more,
        ...(condition === undefined ? {} : { condition }),
      });
      return;
    }
    const math = MATH[op];
    if (math !== undefined) return make("math", [inRegister(a)], { math });
    switch (op) {
      case "fmad":
        return make("mad", [inRegister(c), inRegister(a), inRegister(b)]);
      case "fceil": {
        const down = virtual("ceil", t.uniform, "f");
        e.emit("rndd", to(down), [changed(a, "f", negated)], how(t));
        return make("mov", [negated(down)]);
      }
      case "imul": {
        const [x, y] = a.k === "const" ? [b, a] : [a, b];
        if (y.k === "const") {
          const short = y.bits <= 0xffff || y.bits >= 0xffff8000;
          if (short) {
            const by = imm(y.bits <= 0xffff ? "uw" : "w", y.bits & 0xffff);
            e.emit(
              "mul",
              to(as(target(t), "d")),
              [inRegister(x, "d"), by],
              more,
            );
            return;
          }
        }
        return product("macl", t, x, y);
      }
      case "umulh":
        return product("mach", t, a, b);
      case "f2i":
      case "f2u":
      case "i2f":
      case "u2f":
        return make("mov", [source(a)]);
      case "select": {
        const flag = test(a);
        let [yes, no] = [b, c];
        let predicate = flag;
        if (yes.k === "const") {
          [yes, no] = [no, yes];
          predicate = { ...flag, inverse: !flag.inverse };
        }
        // As integers, which leaves small numbers as they are, unless one's to be negated.
        const changes = [yes, no].some((v) => {
          const o = v.k === "temp" ? place(v) : null;
          return o !== null && (o.negate || o.abs);
        });
        const kind = changes && t.type === "f32" ? "f" : "ud";
        const src = [inRegister(yes, kind), source(no, kind)];
        e.emit("sel", to(as(target(t), kind)), src, { ...more, predicate });
        return;
      }
    }
    wrong(`there's no ${op}`);
  }
  /** -x or |x|, of a constant, too. */
  function changed(
    v: Value,
    type: RegType,
    by: (o: Operand) => Operand,
  ): Operand {
    return by(inRegister(v, type));
  }
  /** The lower or the upper half of a product, by way of the accumulator: there it's x times the lower 16 bits of y first. */
  function product(last: "macl" | "mach", t: Temp, x: Value, y: Value): void {
    const [a, b] = [inRegister(x, "ud"), inRegister(y, "ud")];
    e.emit("mul", to(accumulator(0, "ud")), [a, half(b)], how(t));
    e.emit(last, to(as(target(t), "ud")), [a, b], how(t));
  }

  // -------------------------------------------------------------- messages

  /** The temps that a message gives, where they are in what comes back. */
  function given(
    dst: readonly (Temp | null)[],
    from: Virtual,
    index: (i: number) => number = (i) => i,
  ): void {
    dst.forEach((t, i) => {
      if (t === null) return;
      const type = TYPES[t.type];
      const o =
        from.shape === "packed"
          ? packed(from, type, index(i))
          : lanes(from, type, i);
      places.set(t.id, o);
    });
  }
  const wanted = (dst: readonly (Temp | null)[]): number =>
    dst.reduce((bits, t, i) => (t === null ? bits : bits | (1 << i)), 0);

  // -------------------------------------------------------------- blocks

  /** `break` or `continue`, if that's all there is in a block. */
  const only = (block: Block): "break" | "cont" | null =>
    block.length !== 1
      ? null
      : block[0].k === "break"
        ? "break"
        : block[0].k === "continue"
          ? "cont"
          : null;
  const flow = (op: Op, predicate: Predicate | null = null): void => {
    e.emit(op, null, [], { predicate });
  };
  const inverse = (x: Predicate): Predicate => ({ ...x, inverse: !x.inverse });

  function branch(n: If): void {
    const flag = test(n.test);
    const [yes, no] = [only(n.then), only(n.else)];
    if (yes !== null && n.else.length === 0) flow(yes, flag);
    else if (no !== null && n.then.length === 0) flow(no, inverse(flag));
    else if (n.then.length === 0) {
      flow("if", inverse(flag));
      inside(n.else);
      flow("endif");
    } else {
      flow("if", flag);
      inside(n.then);
      if (n.else.length > 0) {
        flow("else");
        inside(n.else);
      }
      flow("endif");
    }
    if (!isLeave(n)) forget();
  }

  /** The turns that are left, if there are loops and somebody counts. */
  let left: Operand | null = null;
  function countTurns(most: number): void {
    let line = -1;
    each(program.body, (n) => {
      if (n.k === "loop" && line < 0) line = n.line;
    });
    if (line < 0) return;
    e.line = line;
    left = packed(e.packed("turns"), "d");
    e.emit("mov", to(left), [imm("d", most)], ONE);
  }
  /** At the beginning of a turn: all lanes leave if there were too many. */
  function turn(): void {
    if (left === null) return;
    e.emit("add", to(left), [left, imm("d", -1 >>> 0)], ONE);
    const over: More = { ...ALL, condition: "l", flag: FREE };
    e.emit("cmp", nothing("d"), [left, imm("d", 0)], over);
    flow("break", { flag: FREE, inverse: false, how: "normal" });
  }

  /**
   * If its body ends with a break for some, only the others go on: that's one
   * instruction. But lanes that a continue has sent to the end come to it as
   * well, and nobody has made the flag for them: then it takes two.
   */
  function loop(body: Block): void {
    const outermost = before === null;
    const at = e.insts.length;
    if (outermost)
      before = { insts: [], constants: constants[constants.length - 1] };
    flow("do");
    turn();
    const last = body[body.length - 1];
    let predicate: Predicate | null = null;
    if (
      last?.k === "if" &&
      last.then.length + last.else.length === 1 &&
      !goesOn(body)
    ) {
      const [yes, no] = [only(last.then), only(last.else)];
      if (yes === "break" || no === "break") {
        inside(body.slice(0, -1), () => {
          e.line = last.line;
          const flag = test(last.test);
          predicate = yes === "break" ? inverse(flag) : flag;
        });
        flow("while", predicate);
      }
    }
    if (predicate === null) {
      inside(body);
      flow("while");
    }
    if (outermost) {
      e.insts.splice(at, 0, ...before!.insts);
      before = null;
    }
    forget();
  }

  function inside(block: Block, end: () => void = () => {}): void {
    forget();
    constants.push(new Map());
    block.forEach(node);
    end();
    constants.pop();
  }

  function node(n: Node): void {
    e.line = n.line;
    switch (n.k) {
      case "op":
        return operation(n);
      case "input": {
        const o = readInput(e, start, program, n.input);
        places.set(n.dst.id, as(o, TYPES[n.dst.type]));
        return;
      }
      case "get":
        if (p.way(n.dst) === "view") {
          places.set(n.dst.id, place(n.cell));
          return;
        }
        copy(to(as(target(n.dst), "ud")), place(n.cell), n.dst);
        return;
      case "set": {
        const v = n.value;
        // (It may be there already.)
        const o = v.k === "temp" ? place(v) : null;
        const into = place(n.cell);
        if (o !== null && o.virtual === into.virtual && o.byte === into.byte)
          return;
        copy(to(as(into, "ud")), source(v), n.cell);
        return;
      }
      case "load": {
        const { offset, dst } = n;
        const o = source(offset, "ud");
        const all = offset.k === "const" || offset.uniform;
        const load = all ? loadPacked : loadLanes;
        return given(dst, load(e, slot(n.binding), o, dst.length));
      }
      case "sample": {
        const sampler = samplers.findIndex(
          (s) => s.group === n.sampler.group && s.binding === n.sampler.binding,
        );
        const [u, v, level] = [n.u, n.v, n.level].map((x) => source(x));
        const bits = wanted(n.dst);
        return given(
          n.dst,
          sample(e, slot(n.texture), sampler, u, v, level, bits),
        );
      }
      case "fetch": {
        const { multisampled } = n.texture;
        const [x, y, level] = [n.x, n.y, n.level].map((v) => source(v));
        const bits = wanted(n.dst);
        return given(
          n.dst,
          fetch(e, slot(n.texture), multisampled, x, y, level, bits),
        );
      }
      case "size":
        return given(n.dst, textureSize(e, slot(n.texture)), (i) => i * HEIGHT);
      case "peek": {
        const at = source(n.at, "ud");
        const base = bases[n.stack.id];
        return given(n.dst, peek(e, start, n.stack, base, at, n.dst.length));
      }
      case "poke": {
        const at = source(n.at, "ud");
        const values = n.values.map((v) => source(v));
        return poke(e, start, n.stack, bases[n.stack.id], at, values);
      }
      case "if":
        return branch(n);
      case "loop":
        return loop(n.body);
      case "break":
        return flow("break");
      case "continue":
        return flow("cont");
      case "finish":
        finish(
          e,
          start,
          program,
          n.alive === null ? null : source(n.alive),
          n.outputs.map((v) => source(v)),
        );
    }
  }
  /** All bits as they are. */
  const copy = (dst: Operand, from: Operand, x: { uniform: boolean }): void => {
    e.emit("mov", dst, [as(from, "ud")], how(x));
  };

  if (turns !== null) countTurns(turns);
  program.body.forEach(node);
  return {
    program,
    insts: e.insts,
    virtuals: e.virtuals,
    payload: start.payload,
    scratch,
  };
}
