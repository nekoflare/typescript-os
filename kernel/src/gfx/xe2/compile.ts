// WGSL to machine code for Xe2 GPUs (graphics 20.01, the Arc B580): from the
// tree that virgl/wgsl-check.ts makes of a shader's text, by way of ir.ts and
// machine.ts, to what device.ts gives the hardware. It has no more to know of
// than @/gfx's own shaders and the compositor's: nobody else has any.
//
//   front/      the tree to a Program (ir.ts)
//   optimize/   a Program to a better one
//   select/     a Program to instructions on virtual registers (machine.ts),
//   messages/   with those that go to other units, and what a thread begins with
//   registers/  virtual registers to real ones
//   workarounds.ts  what the hardware gets wrong
//   waits/      what each instruction has to wait for
//   encode/     instructions to words, and back, and as text
//
// It's plain TypeScript, and runs under node as in the kernel.
import { check } from "../virgl/wgsl-check";
import type { Checked } from "../virgl/wgsl-check";
import { samplersOf, surfacesOf } from "./compiled";
import type { CompiledShader } from "./compiled";
import { encode, text } from "./encode";
import { lower } from "./front";
import { verify } from "./ir";
import type { Program } from "./ir";
import type { Code } from "./machine";
import { factsOf } from "./messages/payload";
import { optimizing } from "./optimize";
import { uniformity } from "./optimize/uniform";
import { allocating } from "./registers";
import { select } from "./select";
import { atOnce } from "./steps";
import type { Steps } from "./steps";
import { addWaits } from "./waits";
import { avoidFaults } from "./workarounds";

export type Options = {
  /** Of the targets a fragment shader is for: with one, the hardware can't be given a sample mask (front/ makes `alive` of it). */
  samples: 1 | 4;
  /**
   * "all": each instruction waits for all that came before it. It's slow, and
   * only to find faults: what's right so and wrong with "needed" is waits/'s.
   */
  waits: "needed" | "all";
  /** False: a program is taken as front/ made it, and all its values are each lane's. */
  optimize: boolean;
  /**
   * How many turns a thread may do, of all its loops together: then it leaves
   * whatever loop it's in, and every other at once, and comes to its end with
   * whatever it has. A shader that walks through a buffer only ends if what's
   * in there is right, and one that doesn't end hangs the GPU. No picture that
   * is right needs so many. For what may be wrong (the first runs on a card),
   * some thousands do. Null: nobody counts, which saves three instructions a
   * turn.
   */
  turns: number | null;
  /** How many registers there are to give: fewer, to try spilling. */
  registers: number;
  /** Looks at what each part has made, and throws a CompilerError if it can't be. */
  check: boolean;
  /** Has the code as text, too. */
  text: boolean;
  /** Told what each part has made: "front", "optimize", "select" and so on. */
  watch: ((part: string, made: Program | Code) => void) | null;
};
export const OPTIONS: Options = {
  samples: 1,
  waits: "needed",
  optimize: true,
  turns: 65536,
  registers: 128,
  check: false,
  text: false,
  watch: null,
};

export type WgslModule = Checked;
/** Throws a WgslError. */
export const parseWgsl = (source: string): WgslModule => check(source);

/** Throws a WgslError if it's something of WGSL we don't have, and a CompilerError if it's our fault. */
export function compileShader(
  module: WgslModule,
  entryPoint: string,
  options: Partial<Options> = {},
): CompiledShader {
  return atOnce(compileInSteps(module, entryPoint, options));
}

/** The same, a step at a time (steps.ts). */
export function* compileInSteps(
  module: WgslModule,
  entryPoint: string,
  options: Partial<Options> = {},
): Steps<CompiledShader> {
  const o = { ...OPTIONS, ...options };
  const program = lower(module, entryPoint, o.samples);
  if (o.check) verify(program, "front");
  o.watch?.("front", program);
  yield;
  if (o.optimize) {
    yield* optimizing(program);
    if (o.check) verify(program, "optimize");
    uniformity(program);
    o.watch?.("optimize", program);
    yield;
  }
  const code = select(program, o.turns);
  o.watch?.("select", code);
  yield;
  const used = yield* allocating(code, o.registers, o.check);
  o.watch?.("registers", code);
  yield;
  avoidFaults(code);
  addWaits(code, o.waits);
  o.watch?.("waits", code);
  yield;
  const real = code.insts.filter((i) => i.op !== "do");
  const words = encode(code.insts);
  const scratch =
    code.scratch === 0
      ? 0
      : Math.max(1024, 2 ** Math.ceil(Math.log2(code.scratch)));
  return {
    stage: program.stage,
    entryPoint,
    code: words,
    surfaces: surfacesOf(program),
    samplers: samplersOf(program),
    scratch,
    start: code.payload.start,
    ...factsOf(program),
    lines: Uint16Array.from(real, (i) => i.line),
    statistics: used,
    text: o.text ? text(real, words) : null,
  };
}
