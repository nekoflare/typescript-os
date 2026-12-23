// The aero look's wallpapers, made here for the size of the screen when one is
// chosen, rather than read from a picture: skies with light in them, ribbons
// of it, bubbles, hills. Each is a smooth field of color, worked out for one
// pixel in sixteen each way and interpolated, with what has edges added to it
// for each pixel. It's all done in light, a row at a time, with fractions of
// a step, and dithered last, so that no gradient shows bands.
import type { Surface } from "@/fb";
import type { ArtName } from "../theme";

type Rgb = [number, number, number];
const rgb = (c: number): Rgb => [(c >> 16) & 255, (c >> 8) & 255, c & 255];
const clamp = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (a: number, b: number, v: number): number => {
  const t = clamp((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const bump = (d: number): number => Math.exp(-d * d);

/** A color and how much of it, at (u, v): 0 to 1 across the screen and down, `s` its width over its height. */
type Light = { color: number; at: (u: number, v: number, s: number) => number };
/** A ribbon of light: where its edge is across the screen, how thick it is (of the height), and how bright along it. */
type Ribbon = {
  color: number;
  y: (u: number) => number;
  /** How far it reaches below its edge, and above it (soft), of the height. */
  below: number;
  above: number;
  power: (u: number) => number;
};
/** A bubble: its middle, its radius (of the height), and how much of it is seen. */
type Bubble = { u: number; v: number; r: number; power: number };
/** A hill: where its top is, its colors at the top and a third of the screen below. */
type Hill = { y: (u: number) => number; top: number; bottom: number };
type Art = {
  /** The sky, top to bottom: at, color. */
  sky: [number, number][];
  lights?: Light[];
  /** Colors at points, which run into each other over the whole of it, instead of the sky: u, v, color. */
  points?: [number, number, number][];
  /** How far a point's color reaches (of the width and height). */
  reach?: number;
  strokes?: Stroke[];
  sparkles?: Sparkles;
  ribbons?: Ribbon[];
  bubbles?: Bubble[];
  hills?: Hill[];
};
/** A sheet of light seen from its edge: a line through points (u, v), so wide (of the height) and bright along it, 0 to 1; and how bright the light around it is. */
type Stroke = {
  path: [number, number][];
  width: (t: number) => number;
  power: (t: number) => number;
  glow?: number;
};
/** Very small lights, thickest around (u, v). */
type Sparkles = {
  seed: number;
  n: number;
  u: number;
  v: number;
  spread: number;
};

/** Numbers that look random, and are the same each time. */
function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    return s / 0x80000000;
  };
}
function bubbles(
  seed: number,
  n: number,
  big: number,
  power: number,
): Bubble[] {
  const next = random(seed);
  return Array.from({ length: n }, () => {
    const size = next();
    return {
      u: next(),
      v: 0.1 + next() * 0.95,
      r: big * (0.08 + 0.92 * size * size * size),
      power: power * (0.45 + 0.55 * next()),
    };
  });
}
/** Beams from a light at (x, y), the narrower the bigger `k`: brighter near it, where they run together. */
const rays =
  (x: number, y: number, k: number, reach: number, power = 1) =>
  (u: number, v: number, s: number): number => {
    const dx = (u - x) * s;
    const dy = v - y;
    const a = Math.atan2(dy, dx);
    const d = Math.hypot(dx, dy);
    const beam =
      0.5 +
      0.22 * Math.sin(a * 11 * k + 0.6) * smooth(0, 0.35, d) +
      0.16 * Math.sin(a * 23 * k + 2.1) * smooth(0.15, 0.6, d) +
      0.12 * Math.sin(a * 41 * k + 4.4) * smooth(0.35, 0.9, d);
    return power * clamp(beam) * Math.exp(-d / reach);
  };
/** A round light. */
const spot =
  (x: number, y: number, rx: number, ry: number, power: number) =>
  (u: number, v: number, s: number): number =>
    power * bump(Math.hypot(((u - x) * s) / rx, (v - y) / ry));

const ARTS: Record<ArtName, Art> = {
  // In the manner of Windows 7's own: a saturated blue, dark at the top and
  // the right, with a bright cyan light at the left, and thin sheets of white
  // light that sweep over it.
  aurora: {
    sky: [
      [0, 0x0a4aa8],
      [1, 0x0a84e8],
    ],
    points: [
      [0, 0, 0x0240a0],
      [0.33, 0, 0x0953aa],
      [0.68, 0, 0x034c9e],
      [1, 0, 0x0a4488],
      [0, 0.2, 0x055ec4],
      [0.3, 0.2, 0x147fd2],
      [0.66, 0.2, 0x0866c2],
      [1, 0.2, 0x03468f],
      [0, 0.4, 0x0c95e4],
      [0.14, 0.4, 0x21b2ea],
      [0.3, 0.4, 0x4cc3ef],
      [0.6, 0.4, 0x118fe6],
      [0.8, 0.4, 0x0676d9],
      [1, 0.4, 0x0350ab],
      [0, 0.62, 0x35b4ee],
      [0.16, 0.6, 0x62d4f8],
      [0.32, 0.62, 0x66d9fa],
      [0.52, 0.62, 0x2aaff7],
      [0.76, 0.62, 0x0782ea],
      [1, 0.62, 0x025cbd],
      [0, 0.86, 0x2ca6ea],
      [0.32, 0.86, 0x31bdf9],
      [0.52, 0.87, 0x139df9],
      [0.76, 0.87, 0x0276e5],
      [1, 0.87, 0x0161c8],
      [0.05, 1, 0x1b9cea],
      [0.36, 1, 0x0da5f9],
      [0.7, 1, 0x027fee],
      [1, 1, 0x015bc2],
    ],
    strokes: [
      // A wide faint one behind the bright one, from the right down to the left.
      {
        path: [
          [1.03, 0.6],
          [0.86, 0.77],
          [0.71, 0.86],
          [0.6, 0.903],
          [0.46, 0.935],
          [0.3, 0.94],
          [0.12, 0.92],
          [-0.03, 0.88],
        ],
        width: () => 0.021,
        power: (t) => 0.17 * smooth(0, 0.3, t) * smooth(1.15, 0.6, t),
      },
      // The bright one: a hair at the left, over the bottom, and down at the right.
      {
        path: [
          [0.27, 1],
          [0.4, 0.93],
          [0.51, 0.892],
          [0.6, 0.882],
          [0.665, 0.891],
          [0.72, 0.922],
          [0.775, 0.975],
          [0.82, 1.04],
        ],
        width: (t) => 0.0018 + 0.0085 * smooth(0.4, 0.95, t),
        power: (t) => 0.3 + 0.7 * smooth(0.15, 0.62, t),
        glow: 0.3,
      },
      {
        path: [
          [0.88, 0.38],
          [0.8, 0.49],
          [0.7, 0.57],
          [0.59, 0.618],
          [0.46, 0.63],
          [0.32, 0.6],
        ],
        width: () => 0.0017,
        power: (t) => 0.26 * smooth(0, 0.35, t) * smooth(1, 0.7, t),
      },
      // Up from the left, bending away.
      {
        path: [
          [0.22, 0.56],
          [0.28, 0.47],
          [0.33, 0.37],
          [0.365, 0.26],
          [0.38, 0.14],
          [0.378, 0.03],
        ],
        width: (t) => 0.003 - 0.0014 * t,
        power: (t) => 0.38 * smooth(0, 0.25, t) * smooth(1, 0.3, t),
        glow: 0.25,
      },
      {
        path: [
          [0.3, 0.71],
          [0.39, 0.635],
          [0.47, 0.55],
          [0.54, 0.45],
          [0.585, 0.35],
        ],
        width: () => 0.002,
        power: (t) => 0.26 * smooth(0, 0.2, t) * smooth(1, 0.5, t),
      },
      {
        path: [
          [1.02, 0.02],
          [0.94, 0.09],
          [0.87, 0.17],
        ],
        width: () => 0.03,
        power: (t) => 0.07 * smooth(1, 0.3, t),
      },
    ],
    sparkles: { seed: 71, n: 90, u: 0.62, v: 0.78, spread: 0.2 },
  },
  // Behind the logon screen: the same blue, softer, with a green light in it.
  logon: {
    sky: [
      [0, 0x1f6fb0],
      [1, 0x0f4f8f],
    ],
    points: [
      [0, 0, 0x0f4c86],
      [0.5, 0, 0x2a7dba],
      [1, 0, 0x124f8a],
      [0, 0.35, 0x1c69a8],
      [0.35, 0.35, 0x4aa6d2],
      [0.6, 0.32, 0x58b2d6],
      [1, 0.35, 0x1d6aa8],
      [0, 0.7, 0x155b98],
      [0.4, 0.7, 0x2f8cc0],
      [0.72, 0.72, 0x3f9fb4],
      [1, 0.7, 0x1b6c96],
      [0, 1, 0x0b3f76],
      [0.5, 1, 0x155f98],
      [0.85, 1, 0x1f7a80],
      [1, 1, 0x125a72],
    ],
    reach: 0.2,
    strokes: [
      {
        path: [
          [-0.03, 0.9],
          [0.2, 0.76],
          [0.45, 0.72],
          [0.7, 0.78],
          [0.9, 0.92],
          [1.03, 1.05],
        ],
        width: () => 0.05,
        power: (t) => 0.1 * smooth(0, 0.4, t),
      },
      {
        path: [
          [0.35, 1.03],
          [0.56, 0.9],
          [0.76, 0.72],
          [0.92, 0.5],
          [1.03, 0.25],
        ],
        width: (t) => 0.002 + 0.004 * t,
        power: (t) => 0.34 * smooth(0, 0.4, t) * smooth(1.05, 0.7, t),
        glow: 0.3,
      },
      {
        path: [
          [0.5, 1.03],
          [0.7, 0.93],
          [0.88, 0.78],
          [1.03, 0.6],
        ],
        width: () => 0.0016,
        power: () => 0.22,
      },
    ],
    sparkles: { seed: 5, n: 40, u: 0.8, v: 0.8, spread: 0.18 },
  },
  bubbles: {
    sky: [
      [0, 0x0a6cc6],
      [0.5, 0x39aee8],
      [1, 0xb9eefb],
    ],
    lights: [
      { color: 0xffffff, at: rays(0.08, -0.15, 1, 0.9) },
      { color: 0xf2ffff, at: spot(0.1, 0.02, 0.6, 0.45, 0.55) },
      { color: 0x8fe6b0, at: spot(0.85, 1.05, 0.8, 0.35, 0.5) },
    ],
    ribbons: [
      {
        color: 0xffffff,
        y: (u) => 0.8 - 0.12 * Math.sin(u * 3.4 + 0.2),
        below: 0.3,
        above: 0.002,
        power: () => 0.34,
      },
    ],
    bubbles: bubbles(29, 34, 0.17, 1),
  },
  rays: {
    sky: [
      [0, 0x0b63b5],
      [0.55, 0x0a4a94],
      [1, 0x031c49],
    ],
    lights: [
      { color: 0xffffff, at: spot(0.5, -0.08, 0.7, 0.3, 0.75) },
      { color: 0x9fe6ff, at: rays(0.5, -0.22, 2, 1.25) },
      { color: 0x35b8f0, at: spot(0.5, 0.35, 1.1, 0.4, 0.4) },
    ],
    bubbles: bubbles(113, 40, 0.035, 0.6),
  },
  meadow: {
    sky: [
      [0, 0x1b78d2],
      [0.45, 0x62b9ef],
      [0.75, 0xd2f2fd],
      [1, 0xe9fbff],
    ],
    lights: [
      { color: 0xffffff, at: spot(0.78, 0.12, 0.3, 0.3, 0.9) },
      { color: 0xffffff, at: rays(0.78, 0.1, 1.3, 0.8) },
      {
        color: 0xffffff,
        at: (u, v) =>
          0.75 *
          smooth(
            0.52,
            0.9,
            0.5 +
              0.22 * Math.sin(u * 7 + v * 9 + 1) +
              0.16 * Math.sin(u * 15 - v * 21) +
              0.12 * Math.sin(u * 31 + v * 33 + 2),
          ) *
          bump((v - 0.38) / 0.2),
      },
    ],
    hills: [
      {
        y: (u) => 0.7 - 0.07 * Math.sin(u * 4.2 + 0.9),
        top: 0xb5e27a,
        bottom: 0x4fa83a,
      },
      {
        y: (u) => 0.79 + 0.08 * Math.sin(u * 3.1 + 0.3),
        top: 0x9bdc4e,
        bottom: 0x2f8d2a,
      },
      {
        y: (u) => 0.93 - 0.09 * Math.sin(u * 3.6 - 0.5),
        top: 0x86d13c,
        bottom: 0x1c7420,
      },
    ],
    bubbles: bubbles(61, 14, 0.07, 0.8),
  },
  dusk: {
    sky: [
      [0, 0x151a4f],
      [0.4, 0x4b3a8c],
      [0.72, 0xc96a8c],
      [1, 0xf6b27a],
    ],
    lights: [
      { color: 0xffe3b0, at: spot(0.3, 0.95, 0.7, 0.35, 0.8) },
      { color: 0xffd0e0, at: rays(0.3, 1.1, 1.5, 0.8) },
    ],
    ribbons: [
      {
        color: 0xffc7e6,
        y: (u) => 0.55 - 0.16 * Math.sin(u * 3 + 0.9),
        below: 0.22,
        above: 0.003,
        power: (u) => 0.4 * smooth(0, 0.5, u),
      },
      {
        color: 0xa9b6ff,
        y: (u) => 0.4 + 0.15 * Math.sin(u * 2.8 + 3),
        below: 0.2,
        above: 0.003,
        power: (u) => 0.32 * smooth(1, 0.4, u),
      },
    ],
    bubbles: bubbles(401, 26, 0.05, 0.5),
  },
};

/** The field is worked out this many pixels apart. */
const STEP = 16;

/** Wallpaper `name`, w x h: the same each time. */
export function paintArt(name: ArtName, w: number, h: number): Surface {
  const art = ARTS[name];
  const s = w / h;
  // The field, three numbers a point.
  const gw = Math.ceil(w / STEP) + 1;
  const gh = Math.ceil(h / STEP) + 1;
  const field = new Float32Array(gw * gh * 3);
  const sky = art.sky.map(([at, c]) => ({ at, c: rgb(c) }));
  const points = (art.points ?? []).map(([u, v, c]) => ({ u, v, c: rgb(c) }));
  const lights = (art.lights ?? []).map((l) => ({ at: l.at, c: rgb(l.color) }));
  for (let j = 0; j < gh; j++) {
    const v = (j * STEP) / h;
    let k = 0;
    while (k < sky.length - 2 && v > sky[k + 1].at) k++;
    const t = smooth(sky[k].at, sky[k + 1].at, v);
    for (let i = 0; i < gw; i++) {
      const u = (i * STEP) / w;
      const o = (j * gw + i) * 3;
      if (points.length > 0) blend(points, art.reach ?? 0.13, u, v, field, o);
      else
        for (let c = 0; c < 3; c++)
          field[o + c] = sky[k].c[c] + (sky[k + 1].c[c] - sky[k].c[c]) * t;
      for (const l of lights) {
        const p = clamp(l.at(u, v, s));
        for (let c = 0; c < 3; c++) field[o + c] += (l.c[c] - field[o + c]) * p;
      }
    }
  }
  const row = new Float32Array(w * 3);
  const pixels = new Uint32Array(w * h);
  // The dither's noise: two numbers' sum, so that it's the same everywhere.
  const next = random(12345);
  const noise = new Float32Array(4096);
  for (let i = 0; i < 4096; i++) noise[i] = (next() + next()) / 2;
  const ribbons = (art.ribbons ?? []).map((r) => {
    const y = new Float32Array(w);
    const power = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      y[x] = r.y(x / w) * h;
      power[x] = r.power(x / w);
    }
    return {
      y,
      power,
      c: rgb(r.color),
      below: r.below * h,
      above: r.above * h,
    };
  });
  const hills = (art.hills ?? []).map((r) => {
    const y = new Float32Array(w);
    for (let x = 0; x < w; x++) y[x] = r.y(x / w) * h;
    return { y, top: rgb(r.top), bottom: rgb(r.bottom) };
  });
  const white =
    art.strokes === undefined && art.sparkles === undefined
      ? null
      : new Uint8Array(w * h);
  if (white !== null) {
    for (const r of art.strokes ?? []) stroke(white, w, h, r);
    if (art.sparkles !== undefined) sparkle(white, w, h, art.sparkles);
  }
  const round = (art.bubbles ?? []).map((b) => ({
    x: b.u * w,
    y: b.v * h,
    r: b.r * h,
    power: b.power,
  }));
  for (let y = 0; y < h; y++) {
    fieldRow(row, w, field, gw, y);
    for (const r of ribbons)
      ribbonRow(row, w, y, r.y, r.power, r.c, r.below, r.above);
    for (const r of hills)
      hillRow(row, w, y, r.y, r.top, r.bottom, h / 3, Math.max(2, h / 90));
    for (const b of round)
      if (Math.abs(y - b.y) < b.r + 1)
        bubbleRow(row, w, y, b.x, b.y, b.r, b.power);
    if (white !== null) whiteRow(row, w, white, y * w);
    // Another place of the noise for each row and color.
    const n = Math.imul(y, 2654435761) >>> 0;
    writeRow(pixels, y * w, w, row, noise, n & 4095);
  }
  return { pixels, width: w, height: h };
}

/** The color at (u, v) between those points, each of which reaches that far, into field at o. */
function blend(
  points: { u: number; v: number; c: Rgb }[],
  reach: number,
  u: number,
  v: number,
  field: Float32Array,
  o: number,
): void {
  let sum = 0;
  let [r, g, b] = [0, 0, 0];
  for (const p of points) {
    const k = Math.exp(
      -((u - p.u) ** 2 + (v - p.v) ** 2) / (2 * reach * reach),
    );
    sum += k;
    r += p.c[0] * k;
    g += p.c[1] * k;
    b += p.c[2] * k;
  }
  field[o] = r / sum;
  field[o + 1] = g / sum;
  field[o + 2] = b / sum;
}

/** Where a smooth curve through `path` is, t of its way (Catmull and Rom's). */
function along(path: [number, number][], t: number): [number, number] {
  const n = path.length - 1;
  const at = Math.min(n - 1e-6, Math.max(0, t * n));
  const i = Math.floor(at);
  const f = at - i;
  const p = (k: number): [number, number] =>
    path[Math.max(0, Math.min(n, i + k))];
  const axis = (k: 0 | 1): number => {
    const [a, b, c, d] = [p(-1)[k], p(0)[k], p(1)[k], p(2)[k]];
    return (
      b +
      0.5 *
        f *
        (c - a + f * (2 * a - 5 * b + 4 * c - d + f * (3 * (b - c) + d - a)))
    );
  };
  return [axis(0), axis(1)];
}

/** Draws a stroke's light into `white`, where the brighter of two stays. */
function stroke(white: Uint8Array, w: number, h: number, r: Stroke): void {
  // (A step of the way is less than a pixel.)
  const steps = Math.ceil((w + h) * 1.5);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const [u, v] = along(r.path, t);
    const half = Math.max(0.55, (r.width(t) * h) / 2);
    const power = r.power(t) * 255;
    const glow = (r.glow ?? 0) * power;
    const reach = half + 1 + (glow > 0 ? half * 2 + 3 : half);
    const cx = u * w;
    const cy = v * h;
    const [x0, x1] = [Math.floor(cx - reach), Math.ceil(cx + reach)];
    const [y0, y1] = [Math.floor(cy - reach), Math.ceil(cy + reach)];
    if (x1 < 0 || y1 < 0 || x0 >= w || y0 >= h || power < 1) continue;
    for (let y = Math.max(0, y0); y <= y1 && y < h; y++)
      for (let x = Math.max(0, x0); x <= x1 && x < w; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        // As bright as it is in its middle half, and soft outside of it.
        const core = clamp((half * 1.5 + 0.5 - d) / (half + 0.5));
        const around = clamp(1 - d / reach);
        const p = Math.max(power * core * core, glow * around * around);
        const o = y * w + x;
        if (p > white[o]) white[o] = p;
      }
  }
}

function sparkle(white: Uint8Array, w: number, h: number, s: Sparkles): void {
  const next = random(s.seed);
  const middle = (): number => (next() + next() + next() - 1.5) / 1.5;
  for (let i = 0; i < s.n; i++) {
    const x = Math.floor((s.u + middle() * s.spread) * w);
    const y = Math.floor((s.v + middle() * s.spread) * h);
    const p = 40 + 150 * next() ** 3;
    if (x < 0 || y < 0 || x >= w - 1 || y >= h - 1) continue;
    const o = y * w + x;
    white[o] = Math.max(white[o], p);
    if (p > 120)
      for (const q of [o + 1, o + w, o - 1])
        white[q] = Math.max(white[q], p / 3);
  }
}

function whiteRow(
  row: Float32Array,
  w: number,
  white: Uint8Array,
  at: number,
): void {
  for (let x = 0; x < w; x++) {
    const p = white[at + x];
    if (p === 0) continue;
    const k = p / 255;
    const o = x * 3;
    row[o] += (255 - row[o]) * k;
    row[o + 1] += (255 - row[o + 1]) * k;
    row[o + 2] += (255 - row[o + 2]) * k;
  }
}

function fieldRow(
  row: Float32Array,
  w: number,
  field: Float32Array,
  gw: number,
  y: number,
): void {
  const j = Math.floor(y / STEP);
  const t = (y - j * STEP) / STEP;
  const a = j * gw * 3;
  const b = a + gw * 3;
  for (let x = 0; x < w; x++) {
    const i = Math.floor(x / STEP);
    const q = (x - i * STEP) / STEP;
    for (let c = 0; c < 3; c++) {
      const k = i * 3 + c;
      const up = field[a + k] + (field[a + k + 3] - field[a + k]) * q;
      const down = field[b + k] + (field[b + k + 3] - field[b + k]) * q;
      row[x * 3 + c] = up + (down - up) * t;
    }
  }
}

function ribbonRow(
  row: Float32Array,
  w: number,
  y: number,
  edge: Float32Array,
  power: Float32Array,
  c: Rgb,
  below: number,
  above: number,
): void {
  const [r, g, b] = c;
  for (let x = 0; x < w; x++) {
    const d = y - edge[x];
    let p = 0;
    if (d >= 0) {
      if (d > below) continue;
      // Bright at its edge, and out like a sheet of light seen from its side.
      const t = 1 - d / below;
      p = t * t * (0.35 + 0.65 * t * t);
    } else {
      if (-d > above + 1) continue;
      const t = 1 + d / (above + 1);
      p = t * t;
    }
    p *= power[x];
    const o = x * 3;
    row[o] += (r - row[o]) * p;
    row[o + 1] += (g - row[o + 1]) * p;
    row[o + 2] += (b - row[o + 2]) * p;
  }
}

function hillRow(
  row: Float32Array,
  w: number,
  y: number,
  edge: Float32Array,
  top: Rgb,
  bottom: Rgb,
  deep: number,
  shine: number,
): void {
  for (let x = 0; x < w; x++) {
    const d = y - edge[x] + 0.5;
    if (d <= 0) continue;
    const p = d < 1 ? d : 1;
    const t = d < deep ? d / deep : 1;
    const light = d < shine * 4 ? 60 * (1 - d / (shine * 4)) ** 2 : 0;
    const o = x * 3;
    for (let c = 0; c < 3; c++) {
      const v = top[c] + (bottom[c] - top[c]) * Math.sqrt(t) + light;
      row[o + c] += ((v > 255 ? 255 : v) - row[o + c]) * p;
    }
  }
}

/** A bubble's row: nearly clear in the middle, a light rim, a shine at its top left and light gathered at its bottom right. */
function bubbleRow(
  row: Float32Array,
  w: number,
  y: number,
  cx: number,
  cy: number,
  r: number,
  power: number,
): void {
  const x0 = Math.max(0, Math.floor(cx - r - 1));
  const x1 = Math.min(w, Math.ceil(cx + r + 1));
  const ny = (y - cy) / r;
  for (let x = x0; x < x1; x++) {
    const nx = (x - cx) / r;
    const d2 = nx * nx + ny * ny;
    if (d2 > 1.1) continue;
    const inside = (1 - Math.sqrt(d2)) * r + 0.5;
    if (inside <= 0) continue;
    const cover = inside < 1 ? inside : 1;
    const rim = d2 * d2 * d2;
    let p = 0.07 + 0.42 * rim;
    // The shine, an ellipse across the upper left, and a smaller one across from it.
    const sx = (nx + 0.36) * 0.8 + (ny + 0.48) * 0.6;
    const sy = (ny + 0.48) * 0.8 - (nx + 0.36) * 0.6;
    const shine = 1 - (sx * sx) / 0.16 - (sy * sy) / 0.045;
    if (shine > 0) p += 0.75 * shine;
    const gx = nx - 0.42;
    const gy = ny - 0.52;
    const gathered = 1 - (gx * gx + gy * gy) / 0.11;
    if (gathered > 0) p += 0.3 * gathered * gathered;
    p = (p > 1 ? 1 : p) * power * cover;
    const o = x * 3;
    row[o] += (255 - row[o]) * p;
    row[o + 1] += (255 - row[o + 1]) * p;
    row[o + 2] += (255 - row[o + 2]) * p;
  }
}

function writeRow(
  pixels: Uint32Array,
  at: number,
  w: number,
  row: Float32Array,
  noise: Float32Array,
  shift: number,
): void {
  for (let x = 0; x < w; x++) {
    const o = x * 3;
    const n = shift + x * 7;
    let r = (row[o] + noise[n & 4095]) | 0;
    let g = (row[o + 1] + noise[(n + 1361) & 4095]) | 0;
    let b = (row[o + 2] + noise[(n + 2719) & 4095]) | 0;
    if (r > 255) r = 255;
    if (g > 255) g = 255;
    if (b > 255) b = 255;
    pixels[at + x] = (0xff000000 | (r << 16) | (g << 8) | b) >>> 0;
  }
}
