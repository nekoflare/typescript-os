// What a compiled shader is: its machine code, and all that the state
// (device.ts) has to be told so that the hardware begins it as it expects.
// Formats, blending and depth are the state's own: the code is the same for
// all of them.
import type { Program } from "./ir";

/** What a slot of the binding table is for. */
export type SurfaceUse =
  /** A color target; one that isn't there needs a null surface. */
  | { readonly kind: "target"; readonly index: number }
  | {
      /** Buffers are raw ones (RAW, SURFTYPE_BUFFER), as big as what's bound: reads beyond them are 0. */
      readonly kind: "uniform" | "storage" | "texture";
      readonly group: number;
      readonly binding: number;
    };
export type SamplerUse = { readonly group: number; readonly binding: number };

/**
 * A vertex shader's. In the URB its vertices are of `entrySlots` slots of 16
 * bytes: 0 is the header (which the shader writes as Mesa's do: a shading rate
 * of 1 by 1, no layer, no viewport), 1 the position, and from 2 on one for
 * each of `outputs`.
 */
export type VertexFacts = {
  /** The locations of attributes, one vertex element each (four components, what the buffer hasn't being 0, 0, 0, 1), in that order. */
  readonly attributes: readonly number[];
  /** After them there's one more element: the first vertex, the first instance, the vertex's number (from 0 for each draw) and the instance's (from 0). */
  readonly system: boolean;
  /** Varyings' locations, in the order they have in the URB. */
  readonly outputs: readonly number[];
  readonly entrySlots: number;
};

export type FragmentFacts = {
  /** Barycentric coordinates it's given, of a pixel's middle: with regard to the perspective, and without. */
  readonly perspective: boolean;
  readonly linear: boolean;
  /** It's given z; 1 / w. */
  readonly depth: boolean;
  readonly w: boolean;
  /** The locations of varyings, in the order their setup data have: attribute n of the setup is the one of the vertex shader's with this location. Flat ones are constant. */
  readonly inputs: readonly {
    readonly location: number;
    readonly flat: boolean;
  }[];
  /** It may not draw a pixel (discard). */
  readonly kills: boolean;
  /** It says which samples it writes: only if it was compiled for several. */
  readonly sampleMask: boolean;
  /** How many color targets it has. */
  readonly targets: number;
};

export type CompiledShader = {
  readonly stage: "vertex" | "fragment";
  readonly entryPoint: string;
  /** SIMD16, instructions of 128 bits (none is compacted). Whoever puts it in memory leaves room after it, as the hardware fetches ahead. */
  readonly code: Uint32Array;
  /** What's bound where: the index is the binding table's, and the sampler table's. */
  readonly surfaces: readonly SurfaceUse[];
  readonly samplers: readonly SamplerUse[];
  /** Scratch memory for a thread, in bytes: 0, or a power of two from 1024 on. */
  readonly scratch: number;
  /** "Dispatch GRF Start Register" for its URB data. */
  readonly start: number;
  readonly vertex: VertexFacts | null;
  readonly fragment: FragmentFacts | null;
  /** WGSL's line of each instruction (four words). */
  readonly lines: Uint16Array;
  /** Most registers in use at once, and values that had to go to scratch memory. */
  readonly statistics: { readonly registers: number; readonly spilled: number };
  /** The code for people, if it was asked for. */
  readonly text: string | null;
};

/**
 * Slots of the binding table: the color targets first (a fragment shader has
 * at least one), then buffers and textures that are used, by group and
 * binding. The yardstick (tests/xe2/yardstick) has the same for Mesa's code.
 */
export function surfacesOf(p: Program): SurfaceUse[] {
  const out: SurfaceUse[] = [];
  if (p.stage === "fragment")
    for (let index = 0; index < Math.max(1, targetsOf(p)); index++)
      out.push({ kind: "target", index });
  for (const { kind, group, binding } of p.bindings)
    if (kind !== "sampler") out.push({ kind, group, binding });
  return out;
}
export const samplersOf = (p: Program): SamplerUse[] =>
  p.bindings
    .filter((b) => b.kind === "sampler")
    .map(({ group, binding }) => ({ group, binding }));
export function targetsOf(p: Program): number {
  let n = 0;
  for (const o of p.outputs)
    if (o.kind === "color") n = Math.max(n, o.location + 1);
  return n;
}
