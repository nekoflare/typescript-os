// Glyph rasterizing: the exact coverage of each pixel by a glyph's outline,
// filled by the nonzero rule. Quadratic curves are cut into lines finely
// enough (1/512 pixel off the curve at most) that their area is right to
// less than half a level of the 255; each pixel row is cut, where edges
// start, end or cross, into bands no edge crosses, and in each band the
// edges where the winding number leaves or returns to zero bound what's
// filled. So overlapping contours (composites, overlapping strokes) count
// once, thin features keep their exact area, and outlines on whole pixels
// (the pixel fonts') give only 0 and 255.
import { Face, Outline } from "./sfnt";

/** Pixels a flattened curve may be off the curve. */
const TOLERANCE = 1 / 512;

/** Line segments, in pixels from the bitmap's top left, y down. */
class Edges {
  x0 = new Float64Array(256);
  y0 = new Float64Array(256);
  x1 = new Float64Array(256);
  y1 = new Float64Array(256);
  /** +1 going down, -1 going up (y0 < y1 always). */
  dir = new Float64Array(256);
  count = 0;

  add(ax: number, ay: number, bx: number, by: number): void {
    if (ay === by) return;
    if (this.count === this.x0.length) this.grow();
    const i = this.count++;
    if (ay < by) {
      this.x0[i] = ax;
      this.y0[i] = ay;
      this.x1[i] = bx;
      this.y1[i] = by;
      this.dir[i] = 1;
    } else {
      this.x0[i] = bx;
      this.y0[i] = by;
      this.x1[i] = ax;
      this.y1[i] = ay;
      this.dir[i] = -1;
    }
  }

  private grow(): void {
    const n = this.x0.length * 2;
    const x0 = new Float64Array(n);
    const y0 = new Float64Array(n);
    const x1 = new Float64Array(n);
    const y1 = new Float64Array(n);
    const dir = new Float64Array(n);
    x0.set(this.x0);
    y0.set(this.y0);
    x1.set(this.x1);
    y1.set(this.y1);
    dir.set(this.dir);
    this.x0 = x0;
    this.y0 = y0;
    this.x1 = x1;
    this.y1 = y1;
    this.dir = dir;
  }
}

const outline = new Outline();
const edges = new Edges();
/** Edges sorted by their top, and the row's active ones. */
let order = new Int32Array(256);
let active = new Int32Array(64);
/** The current band's edges, by x, and where they cross it. */
let band = new Int32Array(64);
let bandTop = new Float64Array(64);
let bandBottom = new Float64Array(64);
let breaks = new Float64Array(256);
/** A row's area accumulated: each cell's coverage is the sum of it and the cells to its left. */
let acc = new Float64Array(64);

/**
 * Glyph `glyph` of `face` at `size` pixels per em, shifted right by `shift`
 * pixels: its coverage, w x h bytes (null: no pixels), whose top left is
 * box[0], box[1] from the pen on the baseline (y down); box[2], box[3] are
 * w and h.
 */
export function rasterize(
  face: Face,
  glyph: number,
  size: number,
  shift: number,
  box: Int32Array,
): Uint8Array | null {
  box[0] = box[1] = box[2] = box[3] = 0;
  const o = outline;
  o.clear();
  if (!face.outline(glyph, o, 1, 0, 0, 1, 0, 0, 0) || o.points === 0)
    return null;
  const scale = size / face.unitsPerEm;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < o.points; i++) {
    const x = o.x[i] * scale + shift;
    const y = -o.y[i] * scale;
    o.x[i] = x;
    o.y[i] = y;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const bx = Math.floor(minX);
  const by = Math.floor(minY);
  const w = Math.ceil(maxX) - bx;
  const h = Math.ceil(maxY) - by;
  if (w <= 0 || h <= 0 || w >= 65536 || h >= 65536) return null;
  for (let i = 0; i < o.points; i++) {
    o.x[i] -= bx;
    o.y[i] -= by;
  }
  flatten(o);
  const out = new Uint8Array(w * h);
  fill(out, w, h);
  box[0] = bx;
  box[1] = by;
  box[2] = w;
  box[3] = h;
  return out;
}

/** The outline as lines (edges). */
function flatten(o: Outline): void {
  const e = edges;
  e.count = 0;
  const xs = o.x;
  const ys = o.y;
  const on = o.onCurve;
  let start = 0;
  for (let c = 0; c < o.contours; c++) {
    const end = o.ends[c];
    const n = end - start;
    if (n < 2) {
      start = end;
      continue;
    }
    // Start on a point on the curve, or between two off it.
    let first = -1;
    for (let i = start; i < end; i++)
      if (on[i]) {
        first = i;
        break;
      }
    let sx: number;
    let sy: number;
    if (first < 0) {
      sx = (xs[start] + xs[end - 1]) / 2;
      sy = (ys[start] + ys[end - 1]) / 2;
      first = start;
    } else {
      sx = xs[first];
      sy = ys[first];
      first = first + 1 < end ? first + 1 : start;
    }
    let px = sx;
    let py = sy;
    let cx = 0;
    let cy = 0;
    let control = false;
    for (let k = 0; k < n; k++) {
      let i = first + k;
      if (i >= end) i -= n;
      const x = xs[i];
      const y = ys[i];
      if (on[i]) {
        if (control) {
          curve(px, py, cx, cy, x, y);
          control = false;
        } else e.add(px, py, x, y);
        px = x;
        py = y;
      } else if (control) {
        const mx = (cx + x) / 2;
        const my = (cy + y) / 2;
        curve(px, py, cx, cy, mx, my);
        px = mx;
        py = my;
        cx = x;
        cy = y;
      } else {
        cx = x;
        cy = y;
        control = true;
      }
    }
    if (control) curve(px, py, cx, cy, sx, sy);
    else e.add(px, py, sx, sy);
    start = end;
  }
}

/** A quadratic curve as lines no further than TOLERANCE from it. */
function curve(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): void {
  const ddx = ax - 2 * bx + cx;
  const ddy = ay - 2 * by + cy;
  const dd = Math.sqrt(ddx * ddx + ddy * ddy);
  const n = Math.ceil(Math.sqrt(dd / (8 * TOLERANCE)));
  if (n <= 1) {
    edges.add(ax, ay, cx, cy);
    return;
  }
  let px = ax;
  let py = ay;
  for (let i = 1; i < n; i++) {
    const t = i / n;
    const u = 1 - t;
    const x = u * u * ax + 2 * u * t * bx + t * t * cx;
    const y = u * u * ay + 2 * u * t * by + t * t * cy;
    edges.add(px, py, x, y);
    px = x;
    py = y;
  }
  edges.add(px, py, cx, cy);
}

/** Covers `out` (w x h) with the edges. */
function fill(out: Uint8Array, w: number, h: number): void {
  const e = edges;
  const n = e.count;
  if (order.length < n) order = new Int32Array(n * 2);
  for (let i = 0; i < n; i++) order[i] = i;
  // By top: insertion sort, edges mostly come in runs already sorted.
  const y0 = e.y0;
  for (let i = 1; i < n; i++) {
    const k = order[i];
    const v = y0[k];
    let j = i - 1;
    while (j >= 0 && y0[order[j]] > v) {
      order[j + 1] = order[j];
      j--;
    }
    order[j + 1] = k;
  }
  if (acc.length < w + 2) acc = new Float64Array(w * 2 + 2);
  let next = 0;
  let activeCount = 0;
  for (let row = 0; row < h; row++) {
    const top = row;
    const bottom = row + 1;
    // Drop edges that ended above this row; take those starting in it.
    let k = 0;
    for (let i = 0; i < activeCount; i++)
      if (e.y1[active[i]] > top) active[k++] = active[i];
    activeCount = k;
    while (next < n && y0[order[next]] < bottom) {
      const edge = order[next++];
      if (e.y1[edge] <= top) continue;
      if (activeCount === active.length) {
        const a = new Int32Array(active.length * 2);
        a.set(active);
        active = a;
      }
      active[activeCount++] = edge;
    }
    if (!activeCount) continue;
    fillRow(out, w, row, activeCount);
  }
}

/** One row of pixels, from the edges crossing it. */
function fillRow(out: Uint8Array, w: number, row: number, count: number): void {
  const e = edges;
  const ex0 = e.x0;
  const ey0 = e.y0;
  const ex1 = e.x1;
  const ey1 = e.y1;
  const top = row;
  const bottom = row + 1;
  // Where the bands start and end: the row's top and bottom, where edges
  // start or end in it, and where two cross.
  if (breaks.length < 2 * count + 2 + count * count)
    breaks = new Float64Array(2 * (2 * count + 2 + count * count));
  let nb = 0;
  breaks[nb++] = top;
  breaks[nb++] = bottom;
  for (let i = 0; i < count; i++) {
    const a = active[i];
    if (ey0[a] > top) breaks[nb++] = ey0[a];
    if (ey1[a] < bottom) breaks[nb++] = ey1[a];
  }
  for (let i = 0; i < count; i++) {
    const a = active[i];
    const ka = (ex1[a] - ex0[a]) / (ey1[a] - ey0[a]);
    const aTop = ey0[a] > top ? ey0[a] : top;
    const aBottom = ey1[a] < bottom ? ey1[a] : bottom;
    for (let j = i + 1; j < count; j++) {
      const b = active[j];
      const t = ey0[b] > aTop ? ey0[b] : aTop;
      const u = ey1[b] < aBottom ? ey1[b] : aBottom;
      if (u <= t) continue;
      const kb = (ex1[b] - ex0[b]) / (ey1[b] - ey0[b]);
      // Their distance apart at both ends of the span they share.
      const dt = ex0[a] + (t - ey0[a]) * ka - (ex0[b] + (t - ey0[b]) * kb);
      const du = ex0[a] + (u - ey0[a]) * ka - (ex0[b] + (u - ey0[b]) * kb);
      if ((dt < 0 && du > 0) || (dt > 0 && du < 0)) {
        const y = t + ((u - t) * dt) / (dt - du);
        if (y > t && y < u) breaks[nb++] = y;
      }
    }
  }
  // Sorted (few, mostly in order).
  for (let i = 1; i < nb; i++) {
    const v = breaks[i];
    let j = i - 1;
    while (j >= 0 && breaks[j] > v) {
      breaks[j + 1] = breaks[j];
      j--;
    }
    breaks[j + 1] = v;
  }
  if (band.length < count) {
    band = new Int32Array(count * 2);
    bandTop = new Float64Array(count * 2);
    bandBottom = new Float64Array(count * 2);
  }
  const a = acc;
  for (let i = 0; i <= w + 1; i++) a[i] = 0;
  for (let bi = 0; bi + 1 < nb; bi++) {
    const y0 = breaks[bi];
    const y1 = breaks[bi + 1];
    if (y1 - y0 < 1e-12) continue;
    // The edges across the band, by x halfway down it.
    let m = 0;
    for (let i = 0; i < count; i++) {
      const edge = active[i];
      if (ey0[edge] > y0 + 1e-12 || ey1[edge] < y1 - 1e-12) continue;
      const k = (ex1[edge] - ex0[edge]) / (ey1[edge] - ey0[edge]);
      const xt = ex0[edge] + (y0 - ey0[edge]) * k;
      const xb = ex0[edge] + (y1 - ey0[edge]) * k;
      const mid = xt + xb;
      let j = m - 1;
      while (j >= 0 && bandTop[j] + bandBottom[j] > mid) {
        band[j + 1] = band[j];
        bandTop[j + 1] = bandTop[j];
        bandBottom[j + 1] = bandBottom[j];
        j--;
      }
      band[j + 1] = edge;
      bandTop[j + 1] = xt;
      bandBottom[j + 1] = xb;
      m++;
    }
    // Where the winding number leaves zero, what's filled starts; where it
    // comes back, it ends.
    let winding = 0;
    for (let i = 0; i < m; i++) {
      const was = winding;
      winding += e.dir[band[i]];
      if (was === 0 && winding !== 0)
        line(a, bandTop[i], y0, bandBottom[i], y1, 1);
      else if (was !== 0 && winding === 0)
        line(a, bandTop[i], y0, bandBottom[i], y1, -1);
    }
  }
  let sum = 0;
  const o = row * w;
  for (let x = 0; x < w; x++) {
    sum += a[x];
    const v = sum < 0 ? -sum : sum;
    out[o + x] = v >= 1 ? 255 : Math.trunc(v * 255 + 0.5);
  }
}

/**
 * Adds the area right of a line going down from (xa, ya) to (xb, yb), within
 * a row (yb - ya <= 1), times `d`, to the row's cells: each cell gets what's
 * in it, and what's right of it goes to the next (summed from the left, the
 * cells have their coverage).
 */
function line(
  a: Float64Array,
  xa: number,
  ya: number,
  xb: number,
  yb: number,
  d: number,
): void {
  const dy = (yb - ya) * d;
  let x0 = xa;
  let x1 = xb;
  if (x0 > x1) {
    x0 = xb;
    x1 = xa;
  }
  const x0f = Math.floor(x0);
  const x0i = x0f;
  const x1c = Math.ceil(x1);
  const x1i = x1c;
  if (x1i <= x0i + 1) {
    // Within one cell: what's left of the line's middle there isn't covered.
    const xm = 0.5 * (xa + xb) - x0f;
    a[x0i] += dy - dy * xm;
    a[x0i + 1] += dy * xm;
    return;
  }
  // Across cells: the triangle in the first, a trapezoid in each between,
  // the triangle's complement in the last.
  const s = 1 / (x1 - x0);
  const f0 = x0 - x0f;
  const a0 = 0.5 * s * (1 - f0) * (1 - f0);
  const f1 = x1 - x1c + 1;
  const am = 0.5 * s * f1 * f1;
  a[x0i] += dy * a0;
  if (x1i === x0i + 2) a[x0i + 1] += dy * (1 - a0 - am);
  else {
    const a1 = s * (1.5 - f0);
    a[x0i + 1] += dy * (a1 - a0);
    for (let x = x0i + 2; x < x1i - 1; x++) a[x] += dy * s;
    const a2 = a1 + (x1i - x0i - 3) * s;
    a[x1i - 1] += dy * (1 - a2 - am);
  }
  a[x1i] += dy * am;
}
