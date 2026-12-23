// The checked tree of a shader (../../virgl/wgsl-check.ts) to a Program
// (../ir.ts), for one entry point: lowering.ts has statements and
// expressions, places.ts variables and parts of them, functions.ts WGSL's
// own functions, and maker.ts folds what's constant.
import type { Checked, Func, Wire } from "../../virgl/wgsl-check";
import { WgslError } from "../../virgl/wgsl-parse";
import type { Type } from "../../virgl/wgsl-types";
import { blocksOf, each, TRUE, u32 } from "../ir";
import type {
  Block,
  Cell,
  Input,
  Node,
  Output,
  Program,
  Temp,
  Value,
} from "../ir";
import { Lowering } from "./lowering";
import { partsOf, placeOf } from "./places";

export { IN_CELLS } from "./lowering";

/**
 * An entry point as a program.
 *
 * - Vectors, matrices, arrays and structures are taken apart: a value (32
 *   bits) for each of their components, in the order of their leaves.
 * - Functions are put where they're called, each time. What's returned is in
 *   cells if that's from several places. There are no jumps out of them, but
 *   `break`s where a return is in a loop: what comes after an `if` whose one
 *   half always returns is put in the other half; and where only some ways
 *   through a statement return, a cell says so (`returned`), and the rest is
 *   in an `if`. The same goes for a `continue`; only where it's deeper in is
 *   it one, and the loop's `next` and `until` are put before it, and at the
 *   body's end.
 * - A discard in the entry point is a return: alive is false then, and the
 *   outputs are anything. In a function it's called by, what follows is still
 *   run.
 * - Expressions are worked out in WGSL's order, && and || and what's costly in
 *   a select by `if`s, unless there's nothing to it (`effects` and `cost` of
 *   an Expr).
 * - `let`s, and variables that are never written after they're made, are
 *   temps; others are cells, or a Stack (IN_CELLS). A variable has its value
 *   at its declaration each time that's come to; a stack's zeros are only
 *   written if the checker doesn't say they needn't be (`Variable.stack`).
 *   Functions that aren't in each other share stacks of the same size.
 * - Pointers are followed at compile time: they're to a function's variables.
 * - An index as the shader runs that's beyond an array's end gives any of its
 *   elements, or writes to one of them or none, but nothing else: in a stack
 *   it's clamped, and selects have nothing else to give. (Buffers see to that
 *   themselves.)
 * - What a buffer's value is read by is one `load` for each vector, or for as
 *   much of it as is asked for. An array's length (count 0) isn't known.
 * - textureSample is textureSampleLevel of 0: no texture has more than one
 *   level, and samplers do the same whether a picture gets bigger or smaller.
 *   Derivatives aren't taken.
 * - Functions the hardware hasn't are made of what it has (tan, atan2, sign,
 *   length, unpack4x8unorm and so on); x / 0 of integers is x, and x % 0 is 0.
 * - What's constant is worked out (maker.ts), and ifs whose test is are only
 *   the half that's taken.
 * - Outputs are the position, then varyings or colors by their locations, then
 *   the sample mask.
 *
 * - With one sample there's no output "sample_mask": a pixel whose mask hasn't
 *   the lowest bit isn't alive. The hardware can't have a mask then.
 *
 * What of WGSL isn't taken is a WgslError with its line.
 */
export function lower(
  module: Checked,
  entryPoint: string,
  samples: 1 | 4,
): Program {
  const f = module.functions.get(entryPoint);
  if (f === undefined || f.stage === "")
    throw new WgslError(f?.line ?? 0, `there's no entry point ${entryPoint}`);
  const program: Program = {
    stage: f.stage === "vertex" ? "vertex" : "fragment",
    entryPoint,
    inputs: [],
    outputs: [],
    bindings: [],
    cells: [],
    stacks: [],
    body: [],
    next: 0,
  };
  const l = new Lowering(program, f);
  const { m } = l;

  // What it's given.
  const inputs: Block = [];
  const input = (i: Input): Temp => {
    const dst = m.temp(i.type);
    const n = program.inputs.push(i) - 1;
    inputs.push({ k: "input", dst, input: n, line: f.line });
    return dst;
  };
  const args = f.params.map((p, i) => {
    const values = wiresOf(module, f, p.type, f.paramWires[i]).flatMap(
      ({ type, wire }) => inputsOf(f, type, wire).map(input),
    );
    return placeOf(p.type, { k: "values", values });
  });

  const values = l.inline(f, args);

  // What it gives.
  m.line = f.line;
  const list: { o: Output; value: Value }[] = [];
  let mask: Value | null = null;
  let at = 0;
  if (f.result !== null)
    for (const { type, wire } of wiresOf(module, f, f.result, f.resultWire)) {
      const own = values.slice(at, (at += partsOf(type).length));
      if (wire.builtin === "sample_mask" && f.stage === "fragment")
        mask = m.bits(own[0], "u32");
      else
        outputsOf(f, type, wire).forEach((o, i) =>
          list.push({ o, value: own[i] }),
        );
    }
  const order = ({ o }: { o: Output }): number =>
    o.kind === "varying" || o.kind === "color" ? o.location : -1;
  // (Those of one place stay in order.)
  list.sort((a, b) => order(a) - order(b));
  if (f.stage === "vertex" && list[0]?.o.kind !== "position")
    throw new WgslError(f.line, `${f.name} gives no position`);
  let alive: Value = l.alive === null ? TRUE : m.get(l.alive);
  if (mask !== null) {
    if (samples > 1)
      list.push({ o: { kind: "sample_mask", type: "u32" }, value: mask });
    else {
      const lowest = m.do("and", mask, u32(1));
      alive = m.do("band", alive, m.do("ine", lowest, u32(0)));
    }
  }
  program.outputs = list.map(({ o }) => o);
  m.push({
    k: "finish",
    alive: alive.k === "const" && alive.bits !== 0 ? null : alive,
    outputs: list.map(({ value }) => value),
    line: f.line,
  });

  program.bindings = [...l.bindings.values()].sort(
    (a, b) => a.group - b.group || a.binding - b.binding,
  );
  program.body = [...inputs, ...l.first, ...program.body];
  tidy(program);
  return program;
}

/** The parts of a parameter or a result, and what of the pipeline they are. */
function wiresOf(
  { wires }: Checked,
  f: Func,
  type: Type,
  own: Wire | null,
): { type: Type; wire: Wire }[] {
  if (own !== null) return [{ type, wire: own }];
  const all = wires.get(type) ?? [];
  if (all.length === 0 || all.includes(null))
    throw new WgslError(f.line, `${f.name} has what no stage gives or takes`);
  return type.members.map((m, i) => ({ type: m.type, wire: all[i]! }));
}

const unknown = (f: Func, w: Wire): never => {
  throw new WgslError(f.line, `@builtin(${w.builtin}) isn't supported there`);
};

function inputsOf(f: Func, type: Type, w: Wire): Input[] {
  const parts = partsOf(type);
  const { location, builtin } = w;
  if (f.stage === "vertex") {
    if (location >= 0)
      return parts.map((p, comp) => ({
        kind: "attribute",
        location,
        comp,
        type: p.type,
      }));
    if (builtin === "vertex_index" || builtin === "instance_index")
      return [{ kind: builtin, type: "u32" }];
    return unknown(f, w);
  }
  if (location >= 0) {
    const flat = type.scalar !== "f32" || w.interpolate === "flat";
    if (!flat && w.sampling !== "center")
      throw new WgslError(f.line, `interpolation at the ${w.sampling}`);
    const how = flat
      ? "flat"
      : w.interpolate === "linear"
        ? "linear"
        : "perspective";
    return parts.map((p, comp) => ({
      kind: "varying",
      location,
      comp,
      type: p.type,
      how,
    }));
  }
  if (builtin !== "position") return unknown(f, w);
  return parts.map((_, comp) => ({ kind: "position", comp, type: "f32" }));
}

function outputsOf(f: Func, type: Type, w: Wire): Output[] {
  const { location, builtin } = w;
  if (location >= 0) {
    const kind = f.stage === "vertex" ? "varying" : "color";
    return partsOf(type).map((p, comp) => ({
      kind,
      location,
      comp,
      type: p.type,
    }));
  }
  if (builtin !== "position" || f.stage !== "vertex") return unknown(f, w);
  return [0, 1, 2, 3].map((comp) => ({ kind: "position", comp, type: "f32" }));
}

/** Takes out what's only there as it wasn't known yet whether it would be needed: cells nobody gets, and ifs with nothing in them. */
function tidy(p: Program): void {
  const got = new Set<Cell>();
  each(p.body, (n) => {
    if (n.k === "get") got.add(n.cell);
  });
  const needed = (n: Node): boolean => {
    for (const b of blocksOf(n)) clean(b);
    if (n.k === "set") return got.has(n.cell);
    return n.k !== "if" || n.then.length + n.else.length > 0;
  };
  const clean = (b: Block): void => {
    const kept = b.filter(needed);
    if (kept.length < b.length) b.splice(0, b.length, ...kept);
  };
  clean(p.body);
  p.cells = p.cells.filter((c) => got.has(c));
}
