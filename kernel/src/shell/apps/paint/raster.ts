// Paint's pixels: what the tools draw with, on an image of opaque 0xFFRRGGBB
// pixels (a Surface, so react-fb shows it as it is). Everything is drawn the
// way Windows 95's Paint drew it: with whole pixels, no antialiasing.
import type { Surface } from "@/fb";
import { opaque } from "@/fb";

export type Img = Surface;

/** A changed area of the image, [x0, x1) x [y0, y1); empty when x0 >= x1. */
export type Box = { x0: number; y0: number; x1: number; y1: number };

export const EMPTY: Box = { x0: 0, y0: 0, x1: 0, y1: 0 };

export function newImage(w: number, h: number, color: number): Img {
  const img = { pixels: new Uint32Array(w * h), width: w, height: h };
  img.pixels.fill(opaque(color));
  return img;
}

export function copyImage(img: Img): Img {
  return { pixels: img.pixels.slice(), width: img.width, height: img.height };
}

export function boxUnion(a: Box, b: Box): Box {
  if (a.x0 >= a.x1) return b;
  if (b.x0 >= b.x1) return a;
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

/** The box of the points, grown by `pad` on every side. */
export function boxOf(points: number[], pad: number): Box {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < points.length; i += 2) {
    x0 = Math.min(x0, points[i]);
    x1 = Math.max(x1, points[i]);
    y0 = Math.min(y0, points[i + 1]);
    y1 = Math.max(y1, points[i + 1]);
  }
  if (x0 === Infinity) return EMPTY;
  return {
    x0: Math.floor(x0 - pad),
    y0: Math.floor(y0 - pad),
    x1: Math.ceil(x1 + pad + 1),
    y1: Math.ceil(y1 + pad + 1),
  };
}

export function getPixel(img: Img, x: number, y: number): number {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return 0;
  return img.pixels[y * img.width + x] & 0xffffff;
}

function fillSpan(
  img: Img,
  y: number,
  x0: number,
  x1: number,
  c: number,
): void {
  if (y < 0 || y >= img.height) return;
  if (x0 < 0) x0 = 0;
  if (x1 > img.width) x1 = img.width;
  const px = img.pixels;
  const row = y * img.width;
  for (let x = x0; x < x1; x++) px[row + x] = c;
}

export function fillRect(
  img: Img,
  x: number,
  y: number,
  w: number,
  h: number,
  color: number,
): void {
  const c = opaque(color);
  for (let r = y; r < y + h; r++) fillSpan(img, r, x, x + w, c);
}

// ---- Brushes ----

/** A brush: what one dab of it covers, as spans [dy, dx0, dx1) around the point. */
export type Brush = number[];

const brushes = new Map<string, Brush>();

/** A filled circle of diameter d, as GDI draws a small one. */
function circleSpans(d: number): Brush {
  const out: Brush = [];
  if (d <= 1) return [0, 0, 1];
  const r = d / 2;
  const off = Math.floor((d - 1) / 2);
  for (let y = 0; y < d; y++) {
    const cy = y + 0.5 - r;
    const half = Math.sqrt(Math.max(0, r * r - cy * cy));
    const x0 = Math.round(r - half);
    const x1 = Math.round(r + half);
    if (x1 > x0) out.push(y - off, x0 - off, x1 - off);
  }
  return out;
}

/** The brush of a shape and size: round, square, or a slash (forward or back) of a line. */
export function brush(
  kind: "round" | "square" | "slash" | "backslash",
  size: number,
): Brush {
  const key = `${kind}${size}`;
  let b = brushes.get(key);
  if (b !== undefined) return b;
  const off = Math.floor((size - 1) / 2);
  b = [];
  if (kind === "round") b = circleSpans(size);
  else if (kind === "square")
    for (let y = 0; y < size; y++) b.push(y - off, -off, size - off);
  else
    for (let i = 0; i < size; i++) {
      const x = kind === "slash" ? size - 1 - i : i;
      b.push(i - off, x - off, x - off + 1);
    }
  brushes.set(key, b);
  return b;
}

export function dab(
  img: Img,
  x: number,
  y: number,
  b: Brush,
  color: number,
): void {
  const c = opaque(color);
  for (let i = 0; i < b.length; i += 3)
    fillSpan(img, y + b[i], x + b[i + 1], x + b[i + 2], c);
}

/** Calls `f` at every pixel of the line from (x0, y0) to (x1, y1) (Bresenham). */
export function walk(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  f: (x: number, y: number) => void,
): void {
  const dx = Math.abs(x1 - x0);
  const dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    f(x0, y0);
    if (x0 === x1 && y0 === y1) return;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x0 += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y0 += sy;
    }
  }
}

/** A line drawn with a brush; returns the box it touched. */
export function line(
  img: Img,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  b: Brush,
  color: number,
): Box {
  walk(x0, y0, x1, y1, (x, y) => dab(img, x, y, b, color));
  return boxOf([x0, y0, x1, y1], 12);
}

// ---- Shapes ----

/** Pen widths for shapes: a round pen, as Paint's. */
export const pen = (width: number): Brush =>
  width <= 1 ? [0, 0, 1] : brush("round", width);

/**
 * The horizontal extent of a shape at each row: `span(y)` gives [x0, x1) or
 * null. Rows are y0..y1-1.
 */
type Spans = (y: number) => [number, number] | null;

/** Draws a shape from its outer and inner extents: the band between them in `line`, inside the inner one in `fill`. */
function bandFill(
  img: Img,
  y0: number,
  y1: number,
  outer: Spans,
  inner: Spans,
  line: number | undefined,
  fill: number | undefined,
): void {
  const lc = line === undefined ? 0 : opaque(line);
  const fc = fill === undefined ? 0 : opaque(fill);
  for (let y = y0; y < y1; y++) {
    const o = outer(y);
    if (o === null) continue;
    const i = inner(y);
    if (i === null || i[0] >= i[1]) {
      if (line !== undefined) fillSpan(img, y, o[0], o[1], lc);
      else if (fill !== undefined) fillSpan(img, y, o[0], o[1], fc);
      continue;
    }
    if (line !== undefined) {
      fillSpan(img, y, o[0], i[0], lc);
      fillSpan(img, y, i[1], o[1], lc);
    }
    if (fill !== undefined) fillSpan(img, y, i[0], i[1], fc);
  }
}

/** Order two corners into a box: x0 <= x1, y0 <= y1, both included. */
export function norm(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): [number, number, number, number] {
  return [
    Math.min(x0, x1),
    Math.min(y0, y1),
    Math.max(x0, x1),
    Math.max(y0, y1),
  ];
}

export function rect(
  img: Img,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  w: number,
  line: number | undefined,
  fill: number | undefined,
): Box {
  [x0, y0, x1, y1] = norm(x0, y0, x1, y1);
  const outer: Spans = () => [x0, x1 + 1];
  const inner: Spans = (y) =>
    y < y0 + w || y > y1 - w ? null : [x0 + w, x1 + 1 - w];
  bandFill(
    img,
    y0,
    y1 + 1,
    outer,
    line === undefined ? () => [x0, x1 + 1] : inner,
    line,
    fill,
  );
  return { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

/** The extent of the ellipse inscribed in [x0, x1] x [y0, y1] at row y. */
function ellipseSpan(x0: number, y0: number, x1: number, y1: number): Spans {
  const cx = (x0 + x1 + 1) / 2;
  const cy = (y0 + y1 + 1) / 2;
  const rx = (x1 + 1 - x0) / 2;
  const ry = (y1 + 1 - y0) / 2;
  return (y) => {
    if (rx <= 0 || ry <= 0 || y < y0 || y > y1) return null;
    const t = (y + 0.5 - cy) / ry;
    const half = rx * Math.sqrt(Math.max(0, 1 - t * t));
    const a = Math.round(cx - half);
    const b = Math.round(cx + half);
    return b > a ? [a, b] : [Math.floor(cx), Math.floor(cx) + 1];
  };
}

export function ellipse(
  img: Img,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  w: number,
  line: number | undefined,
  fill: number | undefined,
): Box {
  [x0, y0, x1, y1] = norm(x0, y0, x1, y1);
  const outer = ellipseSpan(x0, y0, x1, y1);
  const inner =
    line === undefined ? outer : ellipseSpan(x0 + w, y0 + w, x1 - w, y1 - w);
  bandFill(img, y0, y1 + 1, outer, inner, line, fill);
  return { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

/** The extent of a rectangle with corners rounded by radius r. */
function roundSpan(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  r: number,
): Spans {
  r = Math.max(0, Math.min(r, (x1 + 1 - x0) / 2, (y1 + 1 - y0) / 2));
  return (y) => {
    if (y < y0 || y > y1 || x1 < x0) return null;
    let dy = 0;
    if (y + 0.5 < y0 + r) dy = y0 + r - (y + 0.5);
    else if (y + 0.5 > y1 + 1 - r) dy = y + 0.5 - (y1 + 1 - r);
    const inset = dy > 0 ? r - Math.sqrt(Math.max(0, r * r - dy * dy)) : 0;
    const a = Math.round(x0 + inset);
    const b = Math.round(x1 + 1 - inset);
    return b > a ? [a, b] : null;
  };
}

export function roundRect(
  img: Img,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  w: number,
  line: number | undefined,
  fill: number | undefined,
): Box {
  [x0, y0, x1, y1] = norm(x0, y0, x1, y1);
  const R = 8;
  const outer = roundSpan(x0, y0, x1, y1, R);
  const inner =
    line === undefined
      ? outer
      : roundSpan(x0 + w, y0 + w, x1 - w, y1 - w, Math.max(0, R - w));
  bandFill(img, y0, y1 + 1, outer, inner, line, fill);
  return { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

/** Fills a polygon (even-odd, pixel centers inside). */
export function fillPolygon(img: Img, pts: number[], color: number): void {
  const c = opaque(color);
  const n = pts.length / 2;
  if (n < 3) return;
  const b = boxOf(pts, 0);
  const xs: number[] = [];
  for (let y = b.y0; y < b.y1; y++) {
    const cy = y + 0.5;
    xs.length = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ax = pts[2 * j] + 0.5;
      const ay = pts[2 * j + 1] + 0.5;
      const bx = pts[2 * i] + 0.5;
      const by = pts[2 * i + 1] + 0.5;
      if (ay <= cy !== by <= cy)
        xs.push(ax + ((cy - ay) * (bx - ax)) / (by - ay));
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2)
      fillSpan(img, y, Math.ceil(xs[k] - 0.5), Math.ceil(xs[k + 1] - 0.5), c);
  }
}

export function polygon(
  img: Img,
  pts: number[],
  w: number,
  line: number | undefined,
  fill: number | undefined,
  closed: boolean,
): Box {
  if (fill !== undefined && closed) fillPolygon(img, pts, fill);
  if (line !== undefined || fill === undefined || !closed) {
    const lc = line ?? fill ?? 0;
    const b = pen(w);
    const n = pts.length / 2;
    for (let i = 0; i + 1 < n; i++)
      walk(pts[2 * i], pts[2 * i + 1], pts[2 * i + 2], pts[2 * i + 3], (x, y) =>
        dab(img, x, y, b, lc),
      );
    if (closed && n > 2)
      walk(pts[2 * n - 2], pts[2 * n - 1], pts[0], pts[1], (x, y) =>
        dab(img, x, y, b, lc),
      );
    if (n === 1) dab(img, pts[0], pts[1], b, lc);
  }
  return boxOf(pts, w + 1);
}

/** A cubic Bézier through four points, as line segments. */
export function curve(img: Img, p: number[], w: number, color: number): Box {
  const b = pen(w);
  const steps = Math.max(
    8,
    Math.ceil(
      (Math.abs(p[6] - p[0]) +
        Math.abs(p[7] - p[1]) +
        Math.abs(p[2] - p[0]) +
        Math.abs(p[5] - p[3])) /
        2,
    ),
  );
  let px = p[0];
  let py = p[1];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const a = u * u * u;
    const bb = 3 * u * u * t;
    const cc = 3 * u * t * t;
    const d = t * t * t;
    const x = Math.round(a * p[0] + bb * p[2] + cc * p[4] + d * p[6]);
    const y = Math.round(a * p[1] + bb * p[3] + cc * p[5] + d * p[7]);
    walk(px, py, x, y, (xx, yy) => dab(img, xx, yy, b, color));
    px = x;
    py = y;
  }
  return boxOf(p, w + 2);
}

// ---- Fill, spray, erasing ----

/** Fills the 4-connected area of the color at (x, y) with `color`; returns its box. */
export function floodFill(img: Img, x: number, y: number, color: number): Box {
  const W = img.width;
  const H = img.height;
  if (x < 0 || y < 0 || x >= W || y >= H) return EMPTY;
  const px = img.pixels;
  const target = px[y * W + x];
  const c = opaque(color);
  if (target === c) return EMPTY;
  let bx0 = x;
  let by0 = y;
  let bx1 = x + 1;
  let by1 = y + 1;
  const stack = [x, y];
  while (stack.length) {
    const sy = stack.pop() as number;
    const sx = stack.pop() as number;
    const row = sy * W;
    if (px[row + sx] !== target) continue;
    let l = sx;
    while (l > 0 && px[row + l - 1] === target) l--;
    let r = sx + 1;
    while (r < W && px[row + r] === target) r++;
    for (let i = l; i < r; i++) px[row + i] = c;
    if (l < bx0) bx0 = l;
    if (r > bx1) bx1 = r;
    if (sy < by0) by0 = sy;
    if (sy + 1 > by1) by1 = sy + 1;
    for (const ny of [sy - 1, sy + 1]) {
      if (ny < 0 || ny >= H) continue;
      const nrow = ny * W;
      let inRun = false;
      for (let i = l; i < r; i++) {
        const match = px[nrow + i] === target;
        if (match && !inRun) stack.push(i, ny);
        inRun = match;
      }
    }
  }
  return { x0: bx0, y0: by0, x1: bx1, y1: by1 };
}

/** One puff of the airbrush: dots scattered in a circle of radius r. */
export function spray(
  img: Img,
  x: number,
  y: number,
  r: number,
  color: number,
): Box {
  const c = opaque(color);
  const n = Math.max(4, Math.round(r * 1.2));
  for (let i = 0; i < n; i++) {
    // A point in the circle: tried in its square until one lands inside.
    let dx = 0;
    let dy = 0;
    do {
      dx = (Math.random() * 2 - 1) * r;
      dy = (Math.random() * 2 - 1) * r;
    } while (dx * dx + dy * dy > r * r);
    const px = Math.round(x + dx);
    const py = Math.round(y + dy);
    if (px >= 0 && py >= 0 && px < img.width && py < img.height)
      img.pixels[py * img.width + px] = c;
  }
  return { x0: x - r - 1, y0: y - r - 1, x1: x + r + 2, y1: y + r + 2 };
}

/** The color eraser: pixels of `from` in the size x size square at (x, y) become `to`. */
export function replaceSquare(
  img: Img,
  x: number,
  y: number,
  size: number,
  from: number,
  to: number,
): void {
  const f = opaque(from);
  const t = opaque(to);
  const off = Math.floor(size / 2);
  for (let yy = y - off; yy < y - off + size; yy++) {
    if (yy < 0 || yy >= img.height) continue;
    for (let xx = x - off; xx < x - off + size; xx++) {
      if (xx < 0 || xx >= img.width) continue;
      const i = yy * img.width + xx;
      if (img.pixels[i] === f) img.pixels[i] = t;
    }
  }
}

// ---- Whole-image (or selection) operations ----

export function invert(img: Img): void {
  const px = img.pixels;
  for (let i = 0; i < px.length; i++) px[i] = (px[i] ^ 0x00ffffff) >>> 0;
}

export function flipH(img: Img): Img {
  const out = copyImage(img);
  const W = img.width;
  for (let y = 0; y < img.height; y++)
    for (let x = 0; x < W; x++)
      out.pixels[y * W + x] = img.pixels[y * W + (W - 1 - x)];
  return out;
}

export function flipV(img: Img): Img {
  const out = copyImage(img);
  const W = img.width;
  const H = img.height;
  for (let y = 0; y < H; y++)
    out.pixels.set(img.pixels.subarray((H - 1 - y) * W, (H - y) * W), y * W);
  return out;
}

/** Rotated clockwise by 90, 180 or 270 degrees. */
export function rotate(img: Img, deg: number): Img {
  if (deg === 180) return flipH(flipV(img));
  const W = img.width;
  const H = img.height;
  const out = { pixels: new Uint32Array(W * H), width: H, height: W };
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const v = img.pixels[y * W + x];
      if (deg === 90) out.pixels[x * H + (H - 1 - y)] = v;
      else out.pixels[(W - 1 - x) * H + y] = v;
    }
  return out;
}

/** Nearest-neighbour scaled to w x h. */
export function stretch(img: Img, w: number, h: number): Img {
  w = Math.max(1, Math.round(w));
  h = Math.max(1, Math.round(h));
  const out = { pixels: new Uint32Array(w * h), width: w, height: h };
  for (let y = 0; y < h; y++) {
    const sy = Math.min(img.height - 1, Math.floor((y * img.height) / h));
    for (let x = 0; x < w; x++)
      out.pixels[y * w + x] =
        img.pixels[
          sy * img.width +
            Math.min(img.width - 1, Math.floor((x * img.width) / w))
        ];
  }
  return out;
}

/** tan of an angle in degrees, |deg| < 90 (Math has no trigonometry yet: series for sin and cos). */
function tanDeg(deg: number): number {
  const x = (deg * Math.PI) / 180;
  let sin = 0;
  let cos = 0;
  let term = 1;
  for (let k = 0; k < 24; k++) {
    // term = x^k / k!
    if (k % 4 === 0) cos += term;
    else if (k % 4 === 1) sin += term;
    else if (k % 4 === 2) cos -= term;
    else sin -= term;
    term = (term * x) / (k + 1);
  }
  return sin / cos;
}

/** Skewed by `hdeg` horizontally and `vdeg` vertically, the new room filled with `bg`. */
export function skew(img: Img, hdeg: number, vdeg: number, bg: number): Img {
  const th = tanDeg(hdeg);
  const tv = tanDeg(vdeg);
  const W = img.width;
  const H = img.height;
  const dx = Math.round(Math.abs(th) * H);
  const dy = Math.round(Math.abs(tv) * W);
  const out = newImage(W + dx, H + dy, bg);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const nx = x + Math.round(th >= 0 ? th * (H - 1 - y) : -th * y);
      const ny = y + Math.round(tv >= 0 ? tv * (W - 1 - x) : -tv * x);
      out.pixels[ny * out.width + nx] = img.pixels[y * W + x];
    }
  return out;
}

/** The image cropped or extended (with `bg`) to w x h, its top left kept. */
export function resize(img: Img, w: number, h: number, bg: number): Img {
  const out = newImage(w, h, bg);
  blit(out, img, 0, 0, null, undefined);
  return out;
}

/** A w x h piece of the image at (x, y) (outside it: `bg`). */
export function crop(
  img: Img,
  x: number,
  y: number,
  w: number,
  h: number,
  bg: number,
): Img {
  const out = newImage(w, h, bg);
  for (let r = 0; r < h; r++) {
    const sy = y + r;
    if (sy < 0 || sy >= img.height) continue;
    for (let c = 0; c < w; c++) {
      const sx = x + c;
      if (sx >= 0 && sx < img.width)
        out.pixels[r * w + c] = img.pixels[sy * img.width + sx];
    }
  }
  return out;
}

/**
 * Draws `src` onto `dst` at (x, y): where `mask` (one byte a pixel) is set,
 * and, with `transparent`, not where src has that color.
 */
export function blit(
  dst: Img,
  src: Img,
  x: number,
  y: number,
  mask: Uint8Array | null,
  transparent: number | undefined,
): void {
  const t = transparent === undefined ? -1 : opaque(transparent);
  for (let r = 0; r < src.height; r++) {
    const dy = y + r;
    if (dy < 0 || dy >= dst.height) continue;
    for (let c = 0; c < src.width; c++) {
      const dx = x + c;
      if (dx < 0 || dx >= dst.width) continue;
      const i = r * src.width + c;
      if (mask !== null && !mask[i]) continue;
      const v = src.pixels[i];
      if (v === t) continue;
      dst.pixels[dy * dst.width + dx] = v;
    }
  }
}

/** A mask (one byte a pixel) of the polygon, relative to its w x h box at (x, y). */
export function polygonMask(
  pts: number[],
  x: number,
  y: number,
  w: number,
  h: number,
): Uint8Array {
  const tmp = { pixels: new Uint32Array(w * h), width: w, height: h };
  const local: number[] = [];
  for (let i = 0; i < pts.length; i += 2)
    local.push(pts[i] - x, pts[i + 1] - y);
  fillPolygon(tmp, local, 0xffffff);
  polygon(tmp, local, 1, 0xffffff, undefined, true);
  const m = new Uint8Array(w * h);
  for (let i = 0; i < m.length; i++) m[i] = tmp.pixels[i] ? 1 : 0;
  return m;
}

/** Pixels of the image in the box, made gray-scale: Image > Attributes' black and white. */
export function blackAndWhite(img: Img): void {
  const px = img.pixels;
  for (let i = 0; i < px.length; i++) {
    const v = px[i];
    const l =
      ((v >> 16) & 255) * 0.299 + ((v >> 8) & 255) * 0.587 + (v & 255) * 0.114;
    px[i] = l >= 128 ? 0xffffffff : 0xff000000;
  }
}
