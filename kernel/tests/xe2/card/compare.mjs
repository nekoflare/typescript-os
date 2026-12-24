// What the card has drawn against what it had to: target by target, pixel by
// pixel. A pixel is far off if any of its values is, by what its format can
// hold; how many may be is the job's (prove.mjs).
import { placesOf } from "../state/tiles.mjs";

const cells = new DataView(new ArrayBuffer(4));
const toFloat = (bits) => (cells.setUint32(0, bits), cells.getFloat32(0));
const fromHalf = (h) => {
  const sign = h & 0x8000 ? -1 : 1;
  const [e, m] = [(h >> 10) & 31, h & 1023];
  if (e === 31) return m === 0 ? sign * Infinity : NaN;
  return sign * (e === 0 ? m * 2 ** -24 : (1024 + m) * 2 ** (e - 25));
};
/** Floats in a row, so that one next to another is one apart; 0 is one number. */
const order = (bits) => (bits >= 0x80000000 ? 0x80000000 - bits : bits);
const isNaNs = (bits) => (bits & 0x7fffffff) > 0x7f800000;

/** How many floats two are apart. */
export const ulps = (a, b) => {
  if (a === b || (isNaNs(a) && isNaNs(b))) return 0;
  if (isNaNs(a) || isNaNs(b)) return Infinity;
  return Math.abs(order(a) - order(b));
};
const close = (a, b, within) => {
  if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return 0;
  const off = Math.abs(a - b) / Math.max(1, Math.abs(a), Math.abs(b));
  return Number.isNaN(off) ? Infinity : off / within;
};
/** Whether bits are likely to be a float's, and not a small whole number's. */
const float = (x) => x === 0 || (Math.abs(x) > 1e-12 && Math.abs(x) < 1e12);
const unknown = (within) => (a, b) => {
  if (a === b) return 0;
  const [x, y] = [toFloat(a), toFloat(b)];
  return float(x) && float(y) ? close(x, y, within) : Infinity;
};

/** For the hardware's formats (simulated.ts): how many values a pixel has, and how far off two of them are; more than 1 is too far. */
const HOW = {
  320: { n: 1, get: (b, at) => b[at], off: (a, b) => Math.abs(a - b) / 2 },
  192: {
    n: 4,
    get: (b, at, i) => b[at + i],
    off: (a, b) => Math.abs(a - b) / 2,
  },
  207: {
    n: 2,
    get: (b, at, i) => b.readUInt16LE(at + i * 2),
    off: (a, b) => (a === b ? 0 : Infinity),
  },
  132: {
    n: 4,
    get: (b, at, i) => fromHalf(b.readUInt16LE(at + i * 2)),
    off: (a, b) => close(a, b, 3e-3),
  },
  // (What's in whole numbers may be a float's bits.)
  2: { n: 4, get: (b, at, i) => b.readUInt32LE(at + i * 4), off: unknown },
  0: { n: 4, get: (b, at, i) => b.readUInt32LE(at + i * 4), off: unknown },
};

/**
 * `t`: a target (simulated.ts), `want` and `got` its bytes. `ulps`: for each
 * value of a pixel, how many floats off it may be (whole numbers: 0).
 */
export function compare(t, want, got, { within = 1e-3, ulps: most } = {}) {
  const { n, get, off } = HOW[t.format];
  const apart = most
    ? (a, b, i) => ulps(a, b) / (most[i] || 0.5)
    : t.format === 2 || t.format === 0
      ? off(within)
      : off;
  const r = { pixels: t.width * t.height, far: 0, worst: 0, first: null };
  if (most) r.ulps = most.map(() => 0);
  for (let y = 0; y < t.height; y++)
    for (let x = 0; x < t.width; x++) {
      const at = y * t.pitch + x * t.pixel;
      let far = 0;
      for (let i = 0; i < n; i++) {
        const [a, b] = [get(want, at, i), get(got, at, i)];
        far = Math.max(far, apart(a, b, i));
        if (most) r.ulps[i] = Math.max(r.ulps[i], ulps(a, b));
      }
      r.worst = Math.max(r.worst, far);
      if (far <= 1) continue;
      r.far++;
      const all = (b) =>
        Array.from({ length: n }, (_, i) => {
          const v = get(b, at, i);
          return t.format === 2 || t.format === 0
            ? `${v.toString(16)}`
            : `${v}`;
        }).join(" ");
      r.first ??= { x, y, want: all(want), got: all(got) };
    }
  return r;
}

/**
 * Of what was copied, all bytes of the picture's memory: how many are another,
 * and where the first of them is. What's between texels, or in tiles' other
 * parts, has to be as it was, too.
 */
export function compareBytes({ lay, size }, want, got) {
  const r = { bytes: size, far: 0, first: null };
  const wrong = [];
  for (let i = 0; i < size; i++)
    if (want[i] !== got[i]) {
      r.far++;
      if (wrong.length < 1) wrong.push(i);
    }
  if (r.far === 0) return r;
  const [at] = wrong;
  const { across, down } = placesOf(lay);
  const xs = new Map([...across].map((o, x) => [o, x]));
  const y = down.findIndex((o) => xs.has(at - o));
  const x = y < 0 ? -1 : xs.get(at - down[y]);
  const where =
    y < 0 ? "beside the picture" : `texel ${Math.floor(x / lay.bytes)}, ${y}`;
  r.first = `byte ${at} (${where}) is ${got[at]}, not ${want[at]}`;
  return r;
}

/** Of two pictures (bgra8unorm's words): the mean difference of a color, and the part of pixels that are off by more than `much`, all of 255. */
export function apart(a, b, much = 24) {
  let sum = 0;
  let far = 0;
  for (let i = 0; i < a.length; i++) {
    let most = 0;
    for (const s of [0, 8, 16]) {
      const d = Math.abs(((a[i] >>> s) & 255) - ((b[i] >>> s) & 255));
      sum += d / 3;
      most = Math.max(most, d);
    }
    if (most > much) far++;
  }
  return { mean: sum / a.length, far: far / a.length };
}
