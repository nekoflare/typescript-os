// What a shader sees besides its inputs: buffers, textures and samplers, by
// group and binding. Whoever runs one here (the checked WGSL: judge/; a
// Program: program.ts; machine code: eu/) is given the same, and reads it by
// these functions, so that what differs is the shader's.
import type { Input, IrType, Output } from "../../src/gfx/xe2/ir";

export type Picture = {
  width: number;
  height: number;
  samples: number;
  /** f32: what the format has, as floats. */
  scalar: "f32" | "u32" | "i32";
  /** Four of each texel, by row, column and sample; as they are in registers (for floats: their bits). */
  texels: Uint32Array;
};
export type World = {
  /** By `key`: whole words. */
  buffers: Map<string, Uint32Array>;
  textures: Map<string, Picture>;
  samplers: Map<string, { linear: boolean }>;
};
export const key = (b: { group: number; binding: number }): string =>
  `${b.group}.${b.binding}`;

const cells = new DataView(new ArrayBuffer(4));
const toBits = (x: number): number => {
  cells.setFloat32(0, x);
  return cells.getUint32(0);
};
const toFloat = (bits: number): number => {
  cells.setUint32(0, bits);
  return cells.getFloat32(0);
};

/** Word `at / 4` of a buffer: 0 beyond its end. */
export const word = (buffer: Uint32Array, at: number): number =>
  buffer[at >>> 2] ?? 0;

/** A texel's four; 0 beyond the edges. */
export function texel(
  p: Picture,
  x: number,
  y: number,
  sample: number,
): number[] {
  if (x < 0 || y < 0 || x >= p.width || y >= p.height || sample >= p.samples)
    return [0, 0, 0, 0];
  const at = ((y * p.width + x) * p.samples + sample) * 4;
  return [0, 1, 2, 3].map((i) => p.texels[at + i]);
}

/**
 * The first level at u, v, bilinear or the nearest texel's; at the edges the
 * last texels go on. The hardware has only 8 bits of where between texels it
 * is: `exact` is without that.
 */
export function sampled(
  p: Picture,
  linear: boolean,
  u: number,
  v: number,
  exact = false,
): number[] {
  const at = (x: number, y: number): number[] =>
    texel(
      p,
      Math.min(Math.max(x, 0), p.width - 1),
      Math.min(Math.max(y, 0), p.height - 1),
      0,
    ).map(toFloat);
  if (!linear)
    return at(Math.floor(u * p.width), Math.floor(v * p.height)).map(toBits);
  const round = (t: number): number => (exact ? t : Math.round(t * 256) / 256);
  const x = round(u * p.width - 0.5);
  const y = round(v * p.height - 0.5);
  const [left, top] = [Math.floor(x), Math.floor(y)];
  const [a, b] = [x - left, y - top];
  const [c00, c10, c01, c11] = [
    at(left, top),
    at(left + 1, top),
    at(left, top + 1),
    at(left + 1, top + 1),
  ];
  return [0, 1, 2, 3].map((i) =>
    toBits(
      (c00[i] * (1 - a) + c10[i] * a) * (1 - b) +
        (c01[i] * (1 - a) + c11[i] * a) * b,
    ),
  );
}

/**
 * One lane's inputs, as they are in registers: a value for each of these. A
 * fragment shader's lanes are of one triangle: their varyings have to be what
 * three corners' come to, or nobody could have set them up (eu/start.ts).
 */
export type Given = (input: Input) => number;
/** What came of one: `alive` false, and nothing else, if it was discarded. */
export type Result = { alive: boolean; outputs: number[] };

/**
 * Whether two results are the same, but for what WGSL lets floats be off by:
 * `within`, or that part of the bigger of the two. Null, or what isn't.
 */
export function differs(
  outputs: readonly Output[],
  a: Result,
  b: Result,
  within = 1e-3,
): string | null {
  // (A pixel none of whose four samples is written isn't alive, either.)
  const mask = outputs.findIndex((o) => o.kind === "sample_mask");
  const lives = (r: Result): boolean =>
    r.alive && (mask < 0 || (r.outputs[mask] & 15) !== 0);
  if (lives(a) !== lives(b)) return `alive: ${lives(a)}, ${lives(b)}`;
  if (!lives(a)) return null;
  for (let i = 0; i < outputs.length; i++) {
    const o = outputs[i];
    if (i === mask) {
      if (((a.outputs[i] ^ b.outputs[i]) & 15) !== 0)
        return `sample_mask: ${a.outputs[i] & 15}, ${b.outputs[i] & 15}`;
      continue;
    }
    const type: IrType = o.type;
    let same = a.outputs[i] === b.outputs[i];
    let [x, y] = [a.outputs[i], b.outputs[i]];
    if (type === "f32") {
      [x, y] = [toFloat(x), toFloat(y)];
      const far = Math.abs(x - y);
      // (An infinity is only like itself.)
      same ||=
        (Number.isNaN(x) && Number.isNaN(y)) ||
        (Number.isFinite(far) &&
          far <= within * Math.max(1, Math.abs(x), Math.abs(y)));
    }
    if (!same) return `${JSON.stringify(o)}: ${x}, ${y}`;
  }
  return null;
}
