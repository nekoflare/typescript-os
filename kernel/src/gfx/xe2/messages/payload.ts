// What a thread begins with: which registers have what, and how inputs are
// got from them (interpolation included).
//
// A vertex shader's (Mesa's brw_thread_payload.cpp, jay_from_nir.c):
//
//   r0       the header
//   r1       each lane's handle: where in the URB its vertex goes
//   r2...    `start`: a register for each component of each vertex element
//
// A fragment shader's, for 16 lanes (4 squares of 2 by 2 pixels):
//
//   r0       the header. From .10 on, x and y (16 bits each) of each square's
//            upper left pixel
//   r1...    what's asked for, in this order: barycentric coordinates 1 and 2
//            with regard to the perspective, without; z; w
//   then     `start`: three floats for each component of each varying, a0, a1
//            and a2, which it's a0 + a1 * b1 + a2 * b2 of; five of these to a
//            register, whose last four bytes are free. Of a flat one a0 is all.
//
// The state has to have it so: no other of the pixel shader's payloads, one
// triangle to a thread, no constants pushed, and lanes that aren't covered
// don't run (VectorMaskEnable off).
import { samplersOf, targetsOf } from "../compiled";
import type { CompiledShader, FragmentFacts, VertexFacts } from "../compiled";
import type { Emitter } from "../emit";
import type { IrType, Program } from "../ir";
import type { Operand, Payload, RegType, Virtual } from "../machine";
import { GRF, LANES, imm, lanes, packed, to } from "../machine";
import { beginStacks } from "./memory";
import { wrong } from "./send";

/** What messages/ keeps of a shader while it's made. */
export type Start = {
  readonly payload: Payload;
  /** r0: 64 bytes, of which messages need some until the end. */
  readonly header: Virtual;
  /** A vertex shader's: where in the URB its vertices go. */
  readonly handles: Virtual | null;
  /** For each size of a stack: at which byte each lane's own begins. */
  readonly stacks: ReadonlyMap<number, Virtual>;
  /** By vertex element and component (element * 4 + component): those the program has. */
  readonly elements: ReadonlyMap<number, Virtual>;
  /** The two barycentric coordinates. */
  readonly perspective: readonly Virtual[];
  readonly linear: readonly Virtual[];
  readonly depth: Virtual | null;
  readonly w: Virtual | null;
  /** Varyings' setup data. */
  readonly setup: Virtual | null;
  /** x and y of each lane's pixel, 16 bits each, once somebody has asked. */
  pixels: Virtual | null;
};

const TYPES: Record<IrType, RegType> = {
  f32: "f",
  i32: "d",
  u32: "ud",
  bool: "d",
};
const ascending = (all: Iterable<number>): number[] =>
  [...new Set(all)].sort((a, b) => a - b);

function vertexFacts(program: Program): VertexFacts {
  const attributes: number[] = [];
  let system = false;
  for (const i of program.inputs)
    if (i.kind === "attribute") attributes.push(i.location);
    else if (i.kind === "vertex_index" || i.kind === "instance_index")
      system = true;
  const outputs: number[] = [];
  for (const o of program.outputs)
    if (o.kind === "varying") outputs.push(o.location);
  const locations = ascending(outputs);
  return {
    attributes: ascending(attributes),
    system,
    outputs: locations,
    entrySlots: 2 + locations.length,
  };
}
function fragmentFacts(program: Program): FragmentFacts {
  const flat = new Map<number, boolean>();
  const how = new Set<string>();
  const position = new Set<number>();
  for (const i of program.inputs)
    if (i.kind === "varying") {
      flat.set(i.location, i.how === "flat");
      how.add(i.how);
    } else if (i.kind === "position") position.add(i.comp);
  const end = program.body[program.body.length - 1];
  return {
    perspective: how.has("perspective"),
    linear: how.has("linear"),
    depth: position.has(2),
    w: position.has(3),
    inputs: ascending(flat.keys()).map((location) => ({
      location,
      flat: flat.get(location)!,
    })),
    kills: end?.k === "finish" && end.alive !== null,
    sampleMask: program.outputs.some((o) => o.kind === "sample_mask"),
    targets: targetsOf(program),
  };
}
/** What the state has to know, by what the program has of inputs and outputs. begin() goes by the same. */
export function factsOf(
  program: Program,
): Pick<CompiledShader, "vertex" | "fragment"> {
  return program.stage === "vertex"
    ? { vertex: vertexFacts(program), fragment: null }
    : { vertex: null, fragment: fragmentFacts(program) };
}

/** Which registers have what, as "fixed" virtuals of the emitter: before anything else is made with it. */
export function begin(e: Emitter, program: Program): Start {
  const virtuals: Virtual[] = [];
  const fixed = (
    name: string,
    shape: Virtual["shape"],
    nr: number,
    registers = 1,
  ): Virtual => {
    const v = e.fixed(name, shape, nr * GRF, registers * GRF);
    virtuals.push(v);
    return v;
  };
  // (The sampler table's slots 16 and on would take a header.)
  if (samplersOf(program).length > 16) wrong(e, "more than 16 samplers");
  const header = fixed("header", "packed", 0);
  const { vertex, fragment } = factsOf(program);
  let next = 1;
  let start = 0;
  let handles: Virtual | null = null;
  const elements = new Map<number, Virtual>();
  let perspective: Virtual[] = [];
  let linear: Virtual[] = [];
  let depth: Virtual | null = null;
  let w: Virtual | null = null;
  let setup: Virtual | null = null;
  if (vertex !== null) {
    handles = fixed("handles", "lanes", next++);
    start = next;
    const element = (n: number, comp: number, name: string): void => {
      const at = n * 4 + comp;
      if (!elements.has(at)) elements.set(at, fixed(name, "lanes", start + at));
    };
    const last = vertex.attributes.length;
    for (const i of program.inputs)
      if (i.kind === "attribute")
        element(
          vertex.attributes.indexOf(i.location),
          i.comp,
          `attribute ${i.location}.${i.comp}`,
        );
      else if (i.kind === "vertex_index") {
        element(last, 0, "first vertex");
        element(last, 2, "vertex");
      } else if (i.kind === "instance_index") {
        element(last, 1, "first instance");
        element(last, 3, "instance");
      }
    next += (last + (vertex.system ? 1 : 0)) * 4;
  }
  if (fragment !== null) {
    const pair = (name: string): Virtual[] =>
      [1, 2].map((n) => fixed(`${name} ${n}`, "lanes", next++));
    if (fragment.perspective) perspective = pair("perspective");
    if (fragment.linear) linear = pair("linear");
    if (fragment.depth) depth = fixed("z", "lanes", next++);
    if (fragment.w) w = fixed("w", "lanes", next++);
    start = next;
    const registers = Math.ceil((fragment.inputs.length * 4) / 5);
    if (registers > 0) setup = fixed("varyings", "packed", start, registers);
    next += registers;
  }
  return {
    payload: { virtuals, start, registers: next },
    header,
    handles,
    stacks: beginStacks(e, header, program.stacks),
    elements,
    perspective,
    linear,
    depth,
    w,
    setup,
    pixels: null,
  };
}

/** x (0) or y (1) of the middle of each lane's pixel. */
function pixel(e: Emitter, start: Start, comp: number): Operand {
  if (start.pixels === null) {
    // Each square's place four times; then a lane's own within it: 0 0, 1 0,
    // 0 1, 1 1, in 16 bits each.
    const squares = e.packed("squares", LANES, GRF);
    const pixels = e.packed("pixels", LANES, GRF);
    const four = { ...packed(start.header, "ud", 10), vstride: 1, width: 4 };
    const all = { exec: LANES, noMask: true };
    e.emit("mov", to(lanes(squares, "ud")), [four], all);
    e.emit(
      "add",
      to(lanes(pixels, "uw")),
      [lanes(squares, "uw"), imm("uv", 0x11100100)],
      { exec: 2 * LANES, noMask: true },
    );
    start.pixels = pixels;
  }
  const name = "xy"[comp];
  const own = {
    ...lanes(start.pixels, "uw"),
    byte: comp * 2,
    vstride: 2,
    hstride: 0,
  };
  // (A float can't be made of a word that isn't where the float will be.)
  const whole = lanes(e.lanes(name), "ud");
  const place = lanes(e.lanes(name), "f");
  e.emit("mov", to(whole), [own]);
  e.emit("mov", to(place), [whole]);
  const middle = lanes(e.lanes(name), "f");
  e.emit("add", to(middle), [place, imm("f", 0x3f000000)]);
  return middle;
}

/**
 * The program's input of that number, as a source: where it is, if it's
 * there as it's needed (attributes); or what was made of it in a register.
 * They're asked for at the program's beginning only, when all lanes run.
 */
export function readInput(
  e: Emitter,
  start: Start,
  program: Program,
  input: number,
): Operand {
  const i = program.inputs[input];
  if (i === undefined) wrong(e, `there's no input ${input}`);
  const { vertex, fragment } = factsOf(program);
  const element = (n: number, comp: number): Virtual =>
    start.elements.get(n * 4 + comp) ?? wrong(e, `input ${input} isn't there`);
  switch (i.kind) {
    case "attribute": {
      const n = vertex!.attributes.indexOf(i.location);
      return lanes(element(n, i.comp), TYPES[i.type]);
    }
    case "vertex_index":
    case "instance_index": {
      const n = vertex!.attributes.length;
      const comp = i.kind === "vertex_index" ? 0 : 1;
      const made = lanes(e.lanes(i.kind), "ud");
      const [first, own] = [element(n, comp), element(n, comp + 2)];
      e.emit("add", to(made), [lanes(own, "ud"), lanes(first, "ud")]);
      return made;
    }
    case "varying": {
      const slot = fragment!.inputs.findIndex((v) => v.location === i.location);
      const n = slot * 4 + i.comp;
      const at = Math.floor(n / 5) * LANES + (n % 5) * 3;
      const setup = start.setup!;
      // (Of a flat one each lane has the same: where it is does.)
      if (i.how === "flat") return packed(setup, TYPES[i.type], at);
      const [b1, b2] = start[i.how];
      const name = `varying ${i.location}.${i.comp}`;
      const part = lanes(e.lanes(name), "f");
      const made = lanes(e.lanes(name), "f");
      const [a0, a1, a2] = [0, 1, 2].map((k) => packed(setup, "f", at + k));
      // (mad is the first and the product of the others.)
      e.emit("mad", to(part), [a0, a2, lanes(b2, "f")]);
      e.emit("mad", to(made), [part, a1, lanes(b1, "f")]);
      return made;
    }
    case "position": {
      if (i.comp < 2) return pixel(e, start, i.comp);
      if (i.comp === 2) return lanes(start.depth!, "f");
      // What's there is w itself.
      const made = lanes(e.lanes("1 / w"), "f");
      e.emit("math", to(made), [lanes(start.w!, "f")], { math: "inv" });
      return made;
    }
  }
}
