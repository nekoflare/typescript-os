// What a thread has in its registers when it begins, as the hardware's fixed
// functions put it there: from what a scene says of each lane, and the facts
// that a compiled shader tells the state. As Mesa's drivers have it for Xe2:
// brw_vs_thread_payload, setup_fs_payload_gfx20, and setup_fragment_payload
// in jay_from_nir.c.
import type { CompiledShader } from "../../../src/gfx/xe2/compiled";
import type { Input } from "../../../src/gfx/xe2/ir";
import type { Given } from "../world";

const floats = new Float32Array(1);
const words = new Uint32Array(floats.buffer);
export const toBits = (x: number): number => ((floats[0] = x), words[0]);
export const toFloat = (b: number): number => ((words[0] = b), floats[0]);

/** What r0.5 has: where scratch memory is described, and below it the thread's number. */
export const SCRATCH = 0x0012bc00;
const THREAD = 0x155;
/** Where in the URB a lane's vertex is. */
export const handleOf = (lane: number): number => 0x4000 + lane * 0x340;

/** Registers, by their numbers, 16 words each: those that aren't here have nothing in them. */
export type Start = Map<number, Uint32Array>;

const FREE = 0xfeed0000;
const register = (): Uint32Array =>
  Uint32Array.from({ length: 16 }, (_, i) => FREE + i);

/**
 * Setup data for values that lanes have: for each a base and what it grows by
 * along two barycentric coordinates, which are the same for all of them. The
 * coordinates are made up, too: they're two of the values themselves, so that
 * those come out exactly as they were given.
 */
function planes(
  lanes: readonly number[],
  values: readonly (readonly number[])[],
): { one: number[]; two: number[]; planes: number[][] } {
  const n = lanes.length;
  const mean = (v: readonly number[]): number =>
    v.reduce((a, b) => a + b, 0) / n;
  const less = (v: readonly number[]): number[] => {
    const m = mean(v);
    return v.map((x) => x - m);
  };
  const times = (a: readonly number[], b: readonly number[]): number =>
    a.reduce((s, x, i) => s + x * b[i], 0);
  const size = (v: readonly number[]): number =>
    Math.max(1e-30, ...v.map(Math.abs));
  const same = (v: readonly number[]): boolean => v.every((x) => x === v[0]);
  /** What's left of one that others don't account for, for how big it is. */
  const rest = (v: readonly number[], a: readonly number[] | null) => {
    let d = less(v);
    if (a !== null) {
      const k = times(d, a) / times(a, a);
      d = d.map((x, i) => x - k * a[i]);
    }
    return { d, part: size(d) / size(v) };
  };
  let first = -1;
  let part = 0;
  values.forEach((v, i) => {
    const p = same(v) ? 0 : rest(v, null).part;
    if (p > part) [first, part] = [i, p];
  });
  if (first < 0) {
    const any = lanes.map((l) => 0.25 + l / 64);
    return {
      one: any,
      two: any.map((x) => 0.75 - x),
      planes: values.map((v) => [v[0], 0, 0]),
    };
  }
  const one = values[first];
  const a = less(one);
  let second = -1;
  part = 1e-5;
  values.forEach((v, i) => {
    const p = same(v) ? 0 : rest(v, a).part;
    if (p > part) [second, part] = [i, p];
  });
  const two =
    second < 0 ? lanes.map((l) => ((l * 7) % 16) / 32) : values[second];
  const b = rest(two, a).d;
  return {
    one: [...one],
    two: [...two],
    planes: values.map((v, i) => {
      if (i === first) return [0, 1, 0];
      if (i === second) return [0, 0, 1];
      if (same(v)) return [v[0], 0, 0];
      // v = base + p * one + q * two
      const d = less(v);
      const q = second < 0 ? 0 : times(d, b) / times(b, b);
      const e = d.map((x, l) => x - q * less(two)[l]);
      const p = times(e, a) / times(a, a);
      const base = mean(v) - p * mean(one) - q * mean(two);
      v.forEach((x, l) => {
        const off = Math.abs(base + p * one[l] + q * two[l] - x);
        if (off > 1e-4 * Math.max(1, size(v)))
          throw new Error(
            `these lanes are of no triangle: ${x} is given where it would be ${x - off}`,
          );
      });
      return [base, p, q];
    }),
  };
}

function fragment(
  shader: CompiledShader,
  given: readonly (Given | null)[],
): { start: Start; covered: number } {
  const facts = shader.fragment!;
  const start: Start = new Map();
  const r0 = register();
  start.set(0, r0);
  r0[5] = (SCRATCH | THREAD) >>> 0;
  let covered = 0;
  const lanes: number[] = [];
  given.forEach((g, lane) => {
    if (g === null) return;
    covered |= 1 << lane;
    lanes.push(lane);
  });
  const get = (g: Given, input: Input): number => (g(input) ?? 0) >>> 0;
  const position = (g: Given, comp: number): number =>
    toFloat(get(g, { kind: "position", comp, type: "f32" }));
  // Where its squares of four pixels are.
  for (let four = 0; four < 4; four++) {
    const corner = [0, 0];
    let there = false;
    for (let k = 0; k < 4; k++) {
      const g = given[four * 4 + k] ?? null;
      if (g === null) continue;
      const at = [0, 1].map(
        (c) => Math.floor(position(g, c)) - (c === 0 ? k & 1 : k >> 1),
      );
      if (there && (at[0] !== corner[0] || at[1] !== corner[1]))
        throw new Error(`lanes ${four * 4} to ${four * 4 + 3} are no square`);
      [corner[0], corner[1]] = at;
      there = true;
    }
    r0[10 + four] = ((corner[0] & 0xffff) | (corner[1] << 16)) >>> 0;
  }
  r0[15] = (covered | 0x5a5a0000) >>> 0;

  let next = 1;
  /** A register with a value for each lane that's covered. */
  const each = (value: (lane: number, nth: number) => number): void => {
    const r = register();
    lanes.forEach((lane, nth) => (r[lane] = value(lane, nth) >>> 0));
    start.set(next++, r);
  };
  const how = facts.linear ? "linear" : "perspective";
  const smooth = facts.inputs.some((i) => !i.flat);
  if (smooth && facts.linear === facts.perspective)
    throw new Error("only perspective or only linear varyings can be tried");
  const names: Input[] = [];
  for (const { location, flat } of facts.inputs)
    for (let comp = 0; comp < 4; comp++)
      names.push(
        flat
          ? { kind: "varying", location, comp, type: "u32", how: "flat" }
          : { kind: "varying", location, comp, type: "f32", how },
      );
  const values = names.map((i) => lanes.map((l) => get(given[l]!, i)));
  const curved = names.flatMap((i, n) =>
    (i as { how: string }).how === "flat" ? [] : [n],
  );
  const made = planes(
    lanes,
    curved.map((n) => values[n].map(toFloat)),
  );
  for (const on of [facts.perspective, facts.linear]) {
    if (!on) continue;
    each((_, nth) => toBits(made.one[nth]));
    each((_, nth) => toBits(made.two[nth]));
  }
  if (facts.depth) each((l) => toBits(position(given[l]!, 2)));
  // (It's given w; WGSL has 1 / w.)
  if (facts.w) each((l) => toBits(1 / position(given[l]!, 3)));
  if (next !== shader.start)
    throw new Error(
      `the shader wants its setup data from r${shader.start} on, but they're from r${next} on`,
    );
  // Three numbers for each component, five components to a register.
  names.forEach((_, n) => {
    const at = shader.start + Math.floor(n / 5);
    let r = start.get(at);
    if (r === undefined) start.set(at, (r = register()));
    const k = curved.indexOf(n);
    const three =
      k < 0 ? [values[n][0], 0, 0] : made.planes[k].map((x) => toBits(x));
    if (k < 0 && values[n].some((x) => x !== values[n][0]))
      throw new Error("a flat varying isn't the same for all lanes");
    r.set(
      three.map((x) => x >>> 0),
      (n % 5) * 3,
    );
  });
  return { start, covered };
}

function vertex(
  shader: CompiledShader,
  given: readonly (Given | null)[],
): { start: Start; covered: number } {
  const facts = shader.vertex!;
  const start: Start = new Map();
  start.set(0, register());
  start.get(0)![5] = (SCRATCH | THREAD) >>> 0;
  let covered = 0;
  given.forEach((g, lane) => {
    if (g !== null) covered |= 1 << lane;
  });
  let next = 1;
  const each = (value: (g: Given, lane: number) => number): void => {
    const r = register();
    given.forEach((g, lane) => {
      if (g !== null) r[lane] = value(g, lane) >>> 0;
    });
    start.set(next++, r);
  };
  each((_, lane) => handleOf(lane));
  if (next !== shader.start)
    throw new Error(`attributes are from r${next} on, not r${shader.start}`);
  for (const location of facts.attributes)
    for (let comp = 0; comp < 4; comp++)
      each((g) => g({ kind: "attribute", location, comp, type: "f32" }) ?? 0);
  if (!facts.system) return { start, covered };
  // Both numbers are given as a first one and how many after that.
  const kinds = ["vertex_index", "instance_index"] as const;
  const least = kinds.map((kind) =>
    Math.min(
      ...given.map((g) => (g === null ? Infinity : g({ kind, type: "u32" }))),
    ),
  );
  for (const first of least) each(() => first);
  kinds.forEach((kind, i) => each((g) => g({ kind, type: "u32" }) - least[i]));
  return { start, covered };
}

/** A thread's registers, and a bit for each lane that runs. */
export const begin = (
  shader: CompiledShader,
  given: readonly (Given | null)[],
): { start: Start; covered: number } =>
  (shader.stage === "vertex" ? vertex : fragment)(shader, given);
