// Programs that nobody would write, to try passes with: everything ../ir.ts
// has is in them, whatever it's good for. They end, they divide by nothing
// that's 0, and what they read was written before.
import {
  Builder,
  constant,
  FALSE,
  float,
  floatOf,
  i32,
  OPS,
  TRUE,
  u32,
} from "../../../src/gfx/xe2/ir";
import type {
  Binding,
  Cell,
  Input,
  IrType,
  Node,
  OpName,
  Output,
  Program,
  Stack,
  Temp,
  Value,
} from "../../../src/gfx/xe2/ir";
import type { Given, World } from "../world";

export type Kind =
  /** Every operation, with every value. */
  | "all"
  /** Floats are whole numbers that never get so big that anything's rounded: then it's all the same how it's worked out. */
  | "whole"
  /** Mostly cells, ifs and loops: what's set where, and who sees it. Each value that's got counts. */
  | "cells";

/** What there is where something's put: temps, by type, with the most a "whole" one can be; and cells, which are set. */
type Here = { values: Map<IrType, Value[]>; cells: Cell[]; stacks: Stack[] };
type Turn = { count: Cell; now: Temp } | "once" | null;

const TYPES: IrType[] = ["f32", "i32", "u32", "bool"];
const TAKES: Record<string, IrType> = {
  f: "f32",
  i: "i32",
  u: "u32",
  b: "bool",
};
const MOST = 32;
const FLOATS = [0, -0, 1, -1, 0.5, 2, 3.75, -7, 100, 1e-3, 1e9, Infinity];
const WHOLES = [0, 1, -1, 2, 3, 5, -7, 16, 32];
const INTEGERS = [
  0, 1, 2, 3, 4, 5, 7, 8, 10, 16, 31, 32, 60, 255, 641, 0x12345, 0x7fffffff,
  0x80000000, 0xffff1234, 0xfffffff0, 0xfffffffe, 0xffffffff,
];
const WHOLE_OPS: OpName[] = [
  "fadd",
  "fadd",
  "fmul",
  "fmul",
  "fmad",
  "fmin",
  "fmax",
  "fneg",
  "fabs",
  "ffloor",
  "fsat",
  "fpow",
];

const inputs: Input[] = [
  ...[0, 1, 2].map(
    (comp) =>
      ({
        kind: "varying",
        location: 0,
        comp,
        type: "f32",
        how: "linear",
      }) as const,
  ),
  { kind: "varying", location: 1, comp: 0, type: "u32", how: "flat" },
  { kind: "varying", location: 1, comp: 1, type: "u32", how: "flat" },
  { kind: "varying", location: 2, comp: 0, type: "i32", how: "flat" },
];
const binding = (
  kind: Binding["kind"],
  n: number,
  more: Partial<Binding> = {},
): Binding => ({
  kind,
  group: 0,
  binding: n,
  name: `${kind}${n}`,
  scalar: "f32",
  multisampled: false,
  size: 0,
  ...more,
});
const UNIFORM = 100;
const STORAGE = 40;

export function program(random: () => number, kind: Kind): Program {
  const below = (n: number): number => Math.floor(random() * n);
  const one = <T>(of: readonly T[]): T => of[below(of.length)];
  const chance = (x: number): boolean => random() < x;
  const whole = kind === "whole";
  const mostly = kind === "cells";

  const uniform = binding("uniform", 0, { size: UNIFORM });
  const storage = binding("storage", 1);
  const picture = binding("texture", 2);
  const sampler = binding("sampler", 3);
  const outputs: Output[] = (["f32", "f32", "i32", "u32"] as const).map(
    (type, location) => ({ kind: "color", location, comp: 0, type }),
  );
  const p: Program = {
    stage: "fragment",
    entryPoint: "random",
    inputs: [...inputs],
    outputs,
    bindings: [uniform, storage, picture, sampler],
    cells: [],
    stacks: [],
    body: [],
    next: 0,
  };
  const b = new Builder(p, p.body);
  const most = new Map<number, number>();
  const mostOf = (v: Value): number =>
    v.k === "const" ? Math.abs(floatOf(v.bits)) : (most.get(v.id) ?? MOST);

  const literal = (type: IrType): Value =>
    type === "f32"
      ? float(one(whole ? WHOLES : FLOATS))
      : type === "bool"
        ? one([TRUE, FALSE])
        : constant(type, one(INTEGERS));
  const any = (h: Here, type: IrType): Value => {
    const all = h.values.get(type)!;
    if (all.length === 0 || chance(0.2)) return literal(type);
    // (Rather a late one than an early one.)
    return all[Math.floor(Math.sqrt(random()) * all.length)];
  };
  const put = (h: Here, t: Temp): Temp => {
    h.values.get(t.type)!.push(t);
    return t;
  };
  /** A float that's no more than MOST. */
  const small = (h: Here): Value => {
    const v = any(h, "f32");
    if (!whole || mostOf(v) <= MOST) return v;
    const t = b.op("fmin", [b.op("fmax", [v, float(-MOST)]), float(MOST)]);
    most.set(t.id, MOST);
    return t;
  };

  function op(h: Here): void {
    const names = Object.keys(OPS) as OpName[];
    let name = one(names);
    if (whole && (OPS[name].startsWith("f") || OPS[name].endsWith("f")))
      name = one(WHOLE_OPS);
    // (It's only about what it was, where the hardware hasn't got it.)
    if (!whole && name === "fpow") return;
    if (name === "bits") {
      const from = one(whole ? (["i32", "u32"] as const) : TYPES.slice(0, 3));
      let v = any(h, from);
      // (Which bits a NaN has nobody says.)
      if (from === "f32")
        v = b.op("select", [b.op("feq", [v, v]), v, float(1)]);
      put(
        h,
        b.op("bits", [v], one(whole ? ["i32", "u32"] : TYPES.slice(0, 3))),
      );
      return;
    }
    const n = one(["i32", "u32"] as const);
    const every = one(TYPES);
    const args = [...OPS[name].split(":")[0]].map((letter) =>
      any(h, letter === "n" ? n : letter === "*" ? every : TAKES[letter]),
    );
    if (whole && args[0].type === "f32") {
      if (name === "fpow") {
        args[0] = b.op("fmin", [b.op("fabs", [any(h, "f32")]), float(8)]);
        args[1] = float(one([1, 2, 3, 5]));
        most.set((args[0] as Temp).id, 8);
      }
      const [x, y, z] = args.map((v) => mostOf(v));
      let bound = Math.max(...args.map(mostOf));
      if (name === "fadd") bound = x + y;
      if (name === "fmul") bound = x * y;
      if (name === "fmad") bound = x * y + z;
      if (name === "fpow") bound = 8 ** 5;
      if (bound > 2 ** 22) return;
      const t = put(h, b.op(name, args));
      if (t.type === "f32") most.set(t.id, bound);
      return;
    }
    switch (name) {
      case "flog2":
      case "frsq":
      case "fsqrt":
        // (Nobody says what they are of less than nothing.)
        args[0] = b.op("fmax", [args[0], float(1e-6)]);
        break;
      case "idiv":
      case "irem":
        args[1] = chance(0.7)
          ? i32(one([1, 2, 3, 5, 7, -3, 8, 641, 1000000007]))
          : b.op("or", [
              b.op("and", [args[1], i32(one([15, 0xfffff]))]),
              i32(1),
            ]);
        break;
      case "udiv":
      case "urem":
        args[1] = chance(0.7)
          ? u32(one([1, 2, 3, 5, 7, 10, 16, 641, 0x80000001, 0xffffffff]))
          : b.op("or", [args[1], u32(1)]);
        break;
      case "ubfe":
      case "ibfe": {
        const from = below(32);
        const count = 1 + below(32 - from);
        args[1] = u32(from);
        args[2] = u32(count);
        if (chance(0.5)) break;
        args[1] = b.op("umin", [any(h, "u32"), args[1]]);
        args[2] = b.op("umax", [
          b.op("umin", [any(h, "u32"), args[2]]),
          u32(1),
        ]);
      }
    }
    const t = put(h, b.op(name, args));
    if (whole && t.type === "f32")
      most.set(t.id, Math.max(mostOf(args[1]), mostOf(args[args.length - 1])));
  }

  function load(h: Here): void {
    const from = one([uniform, uniform, storage]);
    const size = from === uniform ? UNIFORM / 4 : STORAGE;
    const type = one(whole ? (["i32", "u32"] as const) : TYPES.slice(0, 3));
    let offset: Value = u32(below(size) * 4);
    if (chance(0.3)) offset = b.op("and", [any(h, "u32"), u32(0xfc)]);
    const count = 1 + below(4);
    const dst = Array.from({ length: count }, () =>
      chance(0.8) ? b.temp(type) : null,
    );
    b.push({ k: "load", dst, binding: from, offset, line: b.line });
    // (Buffers have no NaNs: `world` sees to that.)
    for (const t of dst) if (t !== null) put(h, t);
  }
  function look(h: Here): void {
    if (whole) return load(h);
    const dst = [0, 1, 2, 3].map(() => (chance(0.7) ? b.temp("f32") : null));
    const { line } = b;
    if (chance(0.5)) {
      const [u, v] = [any(h, "f32"), any(h, "f32")].map((x) =>
        b.op("fsat", [x]),
      );
      const level = float(0);
      b.push({
        k: "sample",
        dst,
        texture: picture,
        sampler,
        u,
        v,
        level,
        line,
      });
    } else {
      const [x, y] = [any(h, "i32"), any(h, "i32")].map((v) =>
        b.op("and", [v, i32(7)]),
      );
      b.push({ k: "fetch", dst, texture: picture, x, y, level: i32(0), line });
    }
    for (const t of dst) if (t !== null) put(h, t);
  }
  function stacked(h: Here): void {
    if (h.stacks.length === 0 || chance(0.1)) {
      const s = b.stack(8, `s${p.stacks.length}`);
      for (let at = 0; at < 8; at += 4) {
        const values = [0, 1, 2, 3].map(() => any(h, "u32"));
        b.push({ k: "poke", stack: s, at: u32(at), values, line: b.line });
      }
      h.stacks.push(s);
      return;
    }
    const stack = one(h.stacks);
    const at = b.op("and", [any(h, "u32"), u32(3)]);
    if (chance(0.5)) {
      const values = [any(h, "u32"), any(h, "u32")];
      b.push({ k: "poke", stack, at, values, line: b.line });
      return;
    }
    const dst = [b.temp("u32"), chance(0.5) ? b.temp("u32") : null];
    b.push({ k: "peek", dst, stack, at, line: b.line });
    for (const t of dst) if (t !== null) put(h, t);
  }
  const inner = (h: Here): Here => ({
    values: new Map(TYPES.map((t) => [t, [...h.values.get(t)!]])),
    cells: [...h.cells],
    stacks: [...h.stacks],
  });
  const valueFor = (h: Here, type: IrType): Value => {
    if (mostly && chance(0.7)) return literal(type);
    return type === "f32" ? small(h) : any(h, type);
  };
  /** Everything that was got from cells, in "cells". */
  const seen = mostly ? b.cell("i32", "seen") : null;
  function got(h: Here): void {
    const v = put(h, b.get(one(h.cells)));
    if (seen === null) return;
    const more = b.op("iadd", [b.op("imul", [b.get(seen), i32(31)]), v]);
    b.set(seen, more);
  }

  /** `turn`: of the innermost loop. A block that's left has nothing after that. */
  function block(h: Here, length: number, depth: number, turn: Turn): void {
    for (let i = 0; i < length; i++) {
      b.line++;
      const x = mostly ? 0.4 + random() * 0.6 : random();
      if (x < 0.5) op(h);
      else if (x < 0.57) load(h);
      else if (x < 0.6) look(h);
      else if (x < 0.65) stacked(h);
      else if (x < 0.72) {
        const c = b.cell(mostly ? "i32" : one(TYPES), "c");
        b.set(c, valueFor(h, c.type));
        h.cells.push(c);
      } else if (x < 0.8 && h.cells.length > 0) {
        const c = one(h.cells);
        b.set(c, valueFor(h, c.type));
      } else if (x < 0.88 && h.cells.length > 0) got(h);
      else if (x < 0.95 && depth > 0) {
        const test = any(h, "bool");
        const side = (leave: number) => () => {
          block(inner(h), below(5), depth - 1, turn);
          if (turn === null || !chance(leave)) return;
          left(turn);
        };
        b.if(test, side(0.3), chance(0.5) ? side(0.15) : undefined);
      } else if (depth > 0) loop(h, depth);
    }
  }
  function left(turn: Exclude<Turn, null>): void {
    const { line } = b;
    if (turn === "once" || chance(0.5)) b.push({ k: "break", line });
    else {
      b.set(turn.count, b.op("iadd", [turn.now, i32(1)]));
      b.push({ k: "continue", line });
    }
  }
  function loop(h: Here, depth: number): void {
    if (chance(0.3)) {
      // As front/ makes of a function that returns here and there.
      b.loop(() => {
        block(inner(h), 1 + below(6), depth - 1, "once");
        b.push({ k: "break", line: b.line });
      });
      return;
    }
    const count = b.cell("i32", "count");
    b.set(count, i32(0));
    const times = chance(0.6)
      ? i32(1 + below(4))
      : b.op("and", [any(h, "i32"), i32(3)]);
    b.loop(() => {
      const now = b.get(count);
      const over = b.op("ige", [now, times]);
      b.if(over, () => b.push({ k: "break", line: b.line }));
      const h2 = inner(h);
      put(h2, now);
      block(h2, 1 + below(7), depth - 1, { count, now });
      b.set(count, b.op("iadd", [now, i32(1)]));
    });
  }

  const h: Here = {
    values: new Map(TYPES.map((t) => [t, [] as Value[]])),
    cells: [],
    stacks: [],
  };
  p.inputs.forEach((x, input) => {
    const dst = b.temp(x.type);
    b.push({ k: "input", dst, input, line: 0 });
    put(h, dst);
  });
  if (seen !== null) b.set(seen, i32(0));
  block(h, 8 + below(25), 3, null);
  if (seen !== null) h.cells.push(seen);
  const alive = chance(0.3) ? any(h, "bool") : null;
  const last = p.outputs.map((o) => any(h, o.type));
  for (let i = 0; i < 6; i++)
    for (const at of [2, 3])
      last[at] = b.op(one(["xor", "iadd"]), [last[at], any(h, last[at].type)]);
  // Something of what was worked out in blocks is seen, too.
  for (const c of h.cells) {
    const at = p.outputs.findIndex((o) => o.type === c.type);
    const v = b.get(c);
    if (c.type === "f32") last[0] = one([last[0], v]);
    else if (at >= 0) last[at] = b.op("xor", [last[at], v]);
  }
  b.push({ k: "finish", alive, outputs: last, line: b.line + 1 });
  // (A block that was left goes on nowhere.)
  cut(p.body);
  return p;
}
function cut(block: Node[]): void {
  const end = block.findIndex((n) => n.k === "break" || n.k === "continue");
  if (end >= 0) block.length = end + 1;
  for (const n of block) {
    if (n.k === "if") [n.then, n.else].forEach(cut);
    if (n.k === "loop") cut(n.body);
  }
}

/** What such a program sees, but for its inputs. */
export function world(random: () => number, kind: Kind): World {
  const word = (): number => {
    const x = random();
    if (kind === "whole" || x < 0.5) return Math.floor(random() * 40);
    return float(Math.fround((random() - 0.5) * 20)).bits;
  };
  const words = (n: number): Uint32Array =>
    Uint32Array.from({ length: n }, word);
  const texels = Uint32Array.from(
    { length: 4 * 4 * 4 },
    () => float(Math.floor(random() * 256) / 256).bits,
  );
  return {
    buffers: new Map([
      ["0.0", words(UNIFORM / 4)],
      ["0.1", words(STORAGE)],
    ]),
    textures: new Map([
      ["0.2", { width: 4, height: 4, samples: 1, scalar: "f32", texels }],
    ]),
    samplers: new Map([["0.3", { linear: true }]]),
  };
}
/** One lane's inputs. */
export function given(random: () => number, kind: Kind): Given {
  const values = inputs.map((x) =>
    x.type === "f32"
      ? float(
          kind === "whole"
            ? Math.floor(random() * 65) - 32
            : Math.fround((random() - 0.5) * 50),
        ).bits
      : random() < 0.8
        ? Math.floor(random() * 12) >>> 0
        : Math.floor(random() * 2 ** 32),
  );
  return (x) => values[inputs.findIndex((y) => matches(x, y))];
}
const matches = (x: Input, y: Input): boolean =>
  x.kind === "varying" &&
  y.kind === "varying" &&
  x.location === y.location &&
  x.comp === y.comp;
