// Glass drawn in memory, for when no GPU composites the screen (./scene has
// what it is): what's behind a window, blurred, grayed, tinted and with the
// light's streaks on it. ./fb has it put where the glass is.
//
// The blur is a Gaussian, made where it's cheap: what's behind is averaged
// into cells of a few pixels (as many as the blur makes no difference to),
// the cells are blurred, first along the rows, then along the columns, and
// the pixels are read off between them. The cells lie on the screen's own
// grid, and everything's integers: so a pixel comes out the same whatever
// part of the glass is drawn, and a repaint of a part is the whole's.
//
// The loops are written for the C compiler to make vector code of: over
// typed arrays they get as parameters, which are all Uint32Arrays, as jsosc
// compiles a function's loops for one kind of array (one with several goes
// by way of doubles), with what's read cut to the bits it can have, so that
// jsosc knows how big what comes of it is.
import type { Glass } from "./scene";

/** How the cells of a blur are made, and what of. */
type Kernel = {
  /** A cell is 1 << shift pixels wide and high. */
  shift: number;
  /** How many cells on each side it takes, and how much of each (4096 together). */
  n: number;
  weights: Uint16Array;
};

const kernels = new Map<number, Kernel>();

function kernelOf(blur: number): Kernel {
  let k = kernels.get(blur);
  if (k !== undefined) return k;
  const shift = blur < 2 ? 0 : blur < 5 ? 1 : blur < 16 ? 2 : 3;
  const f = 1 << shift;
  // What averaging into cells and reading between them blur already, taken
  // off the Gaussian's variance.
  const made = shift === 0 ? 0 : (f * f - 1) / 12 + (f * f) / 6;
  const variance = Math.max(0, blur * blur - made) / (f * f);
  const n = Math.min(24, Math.ceil(2.6 * Math.sqrt(variance)));
  const g: number[] = [];
  let sum = 0;
  for (let i = -n; i <= n; i++) {
    const w = n === 0 ? 1 : Math.exp((-i * i) / (2 * variance));
    g.push(w);
    sum += w;
  }
  const weights = new Uint16Array(2 * n + 1);
  let left = 4096;
  for (let i = 0; i <= 2 * n; i++) {
    weights[i] = Math.round((g[i] / sum) * 4096);
    left -= weights[i];
  }
  // (The two sides are alike, so what's left for the middle one is even.)
  weights[n] += left;
  k = { shift, n, weights };
  if (kernels.size > 32) kernels.clear();
  kernels.set(blur, k);
  return k;
}

/** How far from a pixel what's behind the glass still changes it. */
export function glassReach(g: Glass): number {
  const k = kernelOf(g.blur);
  return (k.n + 2) << k.shift;
}

// ---------------------------------------------------------------- streaks

/**
 * The streaks, as Windows 7's lie over the screen: where each begins, where
 * it's brightest and where it ends, how bright it is at its beginning (its
 * left edge is sharp where that's much), at its brightest and at its end,
 * and how far its edges run out.
 */
const STREAKS: [number, number, number, number, number, number, number][] = [
  [0.05, 0.07, 0.09, 0.1, 0.12, 0.1, 0.02],
  [0.18, 0.19, 0.215, 0.35, 0.4, 0.3, 0.008],
  [0.248, 0.29, 0.325, 0.6, 1, 0.5, 0.01],
  [0.358, 0.378, 0.389, 0.75, 1, 0.9, 0.004],
  [0.455, 0.47, 0.5, 0.95, 0.95, 0.75, 0.004],
  [0.59, 0.65, 0.685, 0.35, 1, 0.45, 0.012],
  [0.698, 0.704, 0.722, 0.8, 0.8, 0.35, 0.004],
  [0.738, 0.75, 0.795, 0.9, 1, 0.8, 0.005],
  [0.865, 0.87, 0.876, 0.4, 0.4, 0.4, 0.006],
  [0.892, 0.905, 0.95, 0.35, 0.35, 0.1, 0.006],
];

/** How far to the right the streaks go for each pixel down, in sixteenths: they lean, from the top left to the bottom right. */
const LEAN = 9;

/**
 * How bright the light's streaks are, 0 to 1, at `t`: the pixel at (x, y) of
 * a screen w x h is at (x + LEAN / 16 * (h - y)) / (w + LEAN / 16 * h). The
 * glass there gets that much (by its `streaks`) of the way to white.
 */
export function streakAt(t: number): number {
  let sum = 0;
  for (const [from, top, to, b0, b1, b2, soft] of STREAKS) {
    if (t <= from - soft || t >= to + soft) continue;
    const bright =
      t < top
        ? b0 + ((b1 - b0) * Math.max(0, t - from)) / (top - from)
        : b1 + ((b2 - b1) * (Math.min(t, to) - top)) / (to - top);
    const edge = Math.min(1, (t - from + soft) / (2 * soft));
    const end = Math.min(1, (to + soft - t) / (2 * soft));
    const k = Math.min(edge, end);
    sum += bright * k * k * (3 - 2 * k);
  }
  return Math.min(1, sum);
}

let streakTable = new Uint32Array(0);
let streakFor = "";

/** streakAt for every x + (LEAN * (h - y) >> 4) of the screen, by how much of it the glass has, to 255. */
function streakRow(w: number, h: number, streaks: number): Uint32Array {
  const what = `${w} ${h} ${streaks}`;
  if (what !== streakFor) {
    const n = w + ((LEAN * h) >> 4);
    streakTable = new Uint32Array(n + 1);
    for (let i = 0; i <= n; i++)
      streakTable[i] = Math.round(
        Math.min(1, Math.max(0, streaks * streakAt((i + 0.5) / n))) * 255,
      );
    streakFor = what;
  }
  return streakTable;
}

// ---------------------------------------------------------------- the cells

/**
 * What's behind a part of the glass, blurred and tinted: cells
 * [x0, x0 + w) x [y0, y0 + h), numbers up to 4080 (255 * 16): all the reds,
 * then the greens, then the blues.
 */
type Cells = {
  x0: number;
  y0: number;
  w: number;
  h: number;
  rgb: Uint32Array;
};
/** A part of the glass whose cells were made, to be drawn: [x0, x1) x [y0, y1) of the screen. */
export type GlassPart = {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  shift: number;
  cells: Cells;
};

// What the loops work in, kept from one time to the next, as big as was needed.
let sums = new Uint32Array(0);
let wide = new Uint32Array(0);
let half = new Uint32Array(0);
let acc = new Uint32Array(0);

/** Adds n pixels from s on to the sums from `at` on, and from `at` + `greens` on: red and blue in one number, 16 bits each, and green. */
function addPixels(
  px: Uint32Array,
  s: number,
  sum: Uint32Array,
  at: number,
  greens: number,
  n: number,
): void {
  const at2 = at + greens;
  for (let i = 0; i < n; i++) {
    const p = px[s + i] | 0;
    sum[at + i] = ((sum[at + i] | 0) + (p & 0xff00ff)) | 0;
    sum[at2 + i] = ((sum[at2 + i] | 0) + ((p >>> 8) & 255)) | 0;
  }
}

/**
 * A row of n cells, from the sums of the pixels in each of their columns,
 * f = 1 << shift to a cell: as numbers up to 4080.
 */
function gather(
  sum: Uint32Array,
  greens: number,
  dst: Uint32Array,
  at: number,
  plane: number,
  n: number,
  shift: number,
): void {
  const f = 1 << shift;
  const up = shift === 0 ? 4 : shift === 1 ? 2 : 0;
  const down = shift === 3 ? 2 : 0;
  let c = 0;
  for (let i = 0; i < n; i++) {
    let rb = 0;
    let g = 0;
    for (let p = 0; p < f; p++) {
      rb = (rb + (sum[c + p] | 0)) | 0;
      g = (g + (sum[greens + c + p] | 0)) | 0;
    }
    c += f;
    dst[at + i] = ((rb >>> 16) << up) >> down;
    dst[at + plane + i] = (g << up) >> down;
    dst[at + 2 * plane + i] = ((rb & 0xffff) << up) >> down;
  }
}

/** Adds n numbers from s on, and as many from t on, `weight` times to the sums. */
function addWeighted(
  sum: Uint32Array,
  src: Uint32Array,
  s: number,
  t: number,
  n: number,
  weight: number,
): void {
  const w = weight & 0x1fff;
  for (let i = 0; i < n; i++)
    sum[i] =
      ((sum[i] | 0) + (((src[s + i] | 0) + (src[t + i] | 0)) & 0x1fff) * w) | 0;
}

function store(sum: Uint32Array, dst: Uint32Array, d: number, n: number): void {
  for (let i = 0; i < n; i++) dst[d + i] = (sum[i] | 0) >> 12;
}

/** Blurs n numbers of src, those from `s` on being `step` before the first by k.n times, into dst from d on. */
function blurRun(
  src: Uint32Array,
  s: number,
  step: number,
  dst: Uint32Array,
  d: number,
  n: number,
  k: Kernel,
): void {
  acc.fill(2048, 0, n);
  const mid = s + k.n * step;
  for (let t = 1; t <= k.n; t++)
    addWeighted(
      acc,
      src,
      mid - t * step,
      mid + t * step,
      n,
      k.weights[k.n + t],
    );
  // (Twice half of it: the middle weight is even.)
  addWeighted(acc, src, mid, mid, n, k.weights[k.n] / 2);
  store(acc, dst, d, n);
}

/**
 * Puts the glass's color over the cells: how much of it there is grows with
 * how bright what's behind is (the afterglow), and what's behind keeps the
 * rest, with as much of its colors as `saturation` says. All the parts are
 * of 4096.
 */
function tint(
  rgb: Uint32Array,
  n: number,
  saturation: number,
  keep: number,
  color: number,
  alpha: number,
  afterglow: number,
): void {
  const sat = saturation & 8191;
  const rest = keep & 8191;
  const cr = (color >>> 16) & 255;
  const cg = (color >>> 8) & 255;
  const cb = color & 255;
  // What's there of the color whatever's behind, and at what's behind's brightest.
  const ar = cr * 16 * alpha + 2048;
  const ag = cg * 16 * alpha + 2048;
  const ab = cb * 16 * alpha + 2048;
  const lr = Math.round((cr * afterglow) / 255) & 8191;
  const lg = Math.round((cg * afterglow) / 255) & 8191;
  const lb = Math.round((cb * afterglow) / 255) & 8191;
  const n2 = 2 * n;
  for (let i = 0; i < n; i++) {
    const vr = rgb[i] & 0xfff;
    const vg = rgb[n + i] & 0xfff;
    const vb = rgb[n2 + i] & 0xfff;
    const l = (vr * 77 + vg * 150 + vb * 29) >> 8;
    rgb[i] = ((l + (((vr - l) * sat) >> 12)) * rest + l * lr + ar) >> 12;
    rgb[n + i] = ((l + (((vg - l) * sat) >> 12)) * rest + l * lg + ag) >> 12;
    rgb[n2 + i] = ((l + (((vb - l) * sat) >> 12)) * rest + l * lb + ab) >> 12;
  }
}

/**
 * Makes the cells of the glass over [x0, x1) x [y0, y1) of the screen, W x H,
 * from what's behind it: `px`, whose first pixel is the screen's (ox, oy).
 * What's glassReach away has to be there (what's beyond the screen's edges
 * is as the edge is). All the parts' cells are made before any is drawn, as
 * what one covers is behind the next.
 */
export function glassPart(
  glass: Glass,
  px: Uint32Array,
  stride: number,
  ox: number,
  oy: number,
  W: number,
  H: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): GlassPart {
  const k = kernelOf(glass.blur);
  const { shift, n } = k;
  const f = 1 << shift;
  // A pixel is between the middles of two cells: those of the first and the last.
  const cx0 = (2 * x0 + 1 - f) >> (shift + 1);
  const cy0 = (2 * y0 + 1 - f) >> (shift + 1);
  const w = ((2 * x1 - 1 - f) >> (shift + 1)) + 2 - cx0;
  const h = ((2 * y1 - 1 - f) >> (shift + 1)) + 2 - cy0;
  const from = w + 2 * n;
  const rows = h + 2 * n;
  // As many columns of pixels, from this one on; those from `first` to `last` are on the screen.
  const across = from << shift;
  const left = (cx0 - n) << shift;
  const first = Math.min(across, Math.max(0, -left));
  const last = Math.max(first, Math.min(across, W - left));
  if (sums.length < 2 * across) sums = new Uint32Array(2 * across);
  if (acc.length < from) acc = new Uint32Array(from);
  const plane = from * rows;
  if (wide.length < 3 * plane) {
    wide = new Uint32Array(3 * plane);
    half = new Uint32Array(3 * plane);
  }
  for (let j = 0; j < rows; j++) {
    sums.fill(0, 0, 2 * across);
    for (let q = 0; q < f; q++) {
      const y = Math.min(H - 1, Math.max(0, ((cy0 - n + j) << shift) + q));
      addPixels(
        px,
        (y - oy) * stride - ox + left + first,
        sums,
        first,
        across,
        last - first,
      );
    }
    // Beyond the screen's sides it's as at them.
    for (const c of [0, across]) {
      if (first > 0) sums.fill(sums[c + first], c, c + first);
      if (last < across) sums.fill(sums[c + last - 1], c + last, c + across);
    }
    gather(sums, across, wide, j * from, plane, from, shift);
  }
  const rgb = new Uint32Array(3 * w * h);
  for (let c = 0; c < 3; c++) {
    for (let y = 0; y < rows; y++)
      blurRun(wide, c * plane + y * from, 1, half, y * w, w, k);
    for (let y = 0; y < h; y++)
      blurRun(half, y * w, w, rgb, (c * h + y) * w, w, k);
  }
  const part = (v: number): number => Math.min(1, Math.max(0, v));
  const alpha = part(glass.alpha);
  const afterglow = Math.min(1 - alpha, part(glass.afterglow ?? 0));
  tint(
    rgb,
    w * h,
    Math.round(part(glass.saturation) * 4096),
    Math.round((1 - alpha - afterglow) * 4096),
    glass.color,
    Math.round(alpha * 4096),
    Math.round(afterglow * 4096),
  );
  return { x0, y0, x1, y1, shift, cells: { x0: cx0, y0: cy0, w, h, rgb } };
}

// ---------------------------------------------------------------- the pixels

/** Two rows of cells read off at every pixel across, `lineSize` numbers each: reds, greens, blues. */
let lines = new Uint32Array(0);
/** The row of cells each is of; NaN: none. */
const lineOf = [NaN, NaN];

/** A row of cells read off at n pixels, the first `at` (in halves of pixels) after the first cell's middle: up to 65280 (4080 * 16). */
function widen(
  src: Uint32Array,
  row: number,
  dst: Uint32Array,
  d: number,
  n: number,
  at: number,
  shift: number,
): void {
  const full = 2 << shift;
  const up = 3 - shift;
  let c = row + (at >> (shift + 1));
  let t = at & (full - 1);
  let a = src[c] | 0;
  let b = src[c + 1] | 0;
  for (let x = 0; x < n; x++) {
    dst[d + x] = (a * (full - t) + b * t) << up;
    t += 2;
    if (t >= full) {
      t -= full;
      c++;
      a = b;
      b = src[c + 1] | 0;
    }
  }
}

/** A row of the glass: between two rows of cells read off (from a and from b on), t of 16 from the first, with the streaks over it. */
function glassRow(
  rows: Uint32Array,
  a: number,
  b: number,
  t: number,
  streaks: Uint32Array,
  s: number,
  out: Uint32Array,
  n: number,
): void {
  const v = t & 15;
  const u = 16 - v;
  const a1 = a + n;
  const a2 = a1 + n;
  const b1 = b + n;
  const b2 = b1 + n;
  for (let x = 0; x < n; x++) {
    const l = streaks[s + x] & 255;
    const r =
      ((rows[a + x] & 0xffff) * u + (rows[b + x] & 0xffff) * v + 2048) >> 12;
    const g =
      ((rows[a1 + x] & 0xffff) * u + (rows[b1 + x] & 0xffff) * v + 2048) >> 12;
    const c =
      ((rows[a2 + x] & 0xffff) * u + (rows[b2 + x] & 0xffff) * v + 2048) >> 12;
    out[x] =
      0xff000000 |
      ((r + (((255 - r) * l + 128) >> 8)) << 16) |
      ((g + (((255 - g) * l + 128) >> 8)) << 8) |
      (c + (((255 - c) * l + 128) >> 8)) |
      0;
  }
}

/** Has the rows of a part of the glass made, from the top: `row` is given each, and which of the screen it is. */
export function glassRows(
  glass: Glass,
  p: GlassPart,
  W: number,
  H: number,
  out: Uint32Array,
  row: (y: number) => void,
): void {
  const n = p.x1 - p.x0;
  if (lines.length < 6 * n) lines = new Uint32Array(6 * n);
  const { shift, cells } = p;
  const across = 2 * p.x0 + 1 - (1 << shift) - (cells.x0 << (shift + 1));
  /** Where row j of the cells is read off: each half of `lines` has every other. */
  const read = (j: number): number => {
    const half = j & 1;
    const d = half * 3 * n;
    if (lineOf[half] !== j) {
      for (let c = 0; c < 3; c++)
        widen(
          cells.rgb,
          (c * cells.h + j - cells.y0) * cells.w,
          lines,
          d + c * n,
          n,
          across,
          shift,
        );
      lineOf[half] = j;
    }
    return d;
  };
  lineOf[0] = lineOf[1] = NaN;
  const streaks = streakRow(W, H, glass.streaks);
  for (let y = p.y0; y < p.y1; y++) {
    const at = 2 * y + 1 - (1 << shift);
    const j = at >> (shift + 1);
    glassRow(
      lines,
      read(j),
      read(j + 1),
      (at & ((2 << shift) - 1)) << (3 - shift),
      streaks,
      p.x0 + ((LEAN * (H - y)) >> 4),
      out,
      n,
    );
    row(y);
  }
}
