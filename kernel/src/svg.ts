// SVG pictures, drawn into a surface in TypeScript. The document is parsed
// by parse5 (an <svg> in HTML is parsed as SVG, with its names' cases as SVG
// has them); then its shapes, paths, nested <svg>s and <use>s are filled
// and stroked, anti-aliased (four rows a pixel, exact across): solid colors
// and linear and radial gradients, opacity (a group's drawn apart and laid
// on), clip paths, transforms, and <style> sheets of simple selectors (tags,
// classes, ids, descendants). Not drawn: text, filters, masks, patterns,
// markers, dashes and <image>. What a picture can make us keep is bounded:
// its size (drawn smaller past MAX_PIXELS), how deep <use>s go, and how many
// elements and points are drawn.
import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import colorString from "color-string";
import type { Surface } from "./fb";

type Node = DefaultTreeAdapterTypes.ChildNode;
type El = DefaultTreeAdapterTypes.Element;
/** An affine transform: x' = a x + c y + e, y' = b x + d y + f. */
type Mat = [number, number, number, number, number, number];
/** A flattened subpath: x, y, x, y, ... (on the picture, in pixels), and whether it's closed. */
type Poly = { pts: number[]; closed: boolean };
/** Where drawing is cut to: a rectangle of pixels, and a coverage (0-1) of each, or null for all of it. */
type Clip = {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  mask: Float32Array | null;
};
/** A paint at a pixel, premultiplied (r, g, b, a in 0-1) into `out`. */
type Paint = (x: number, y: number, out: Float32Array) => void;

const MAX_PIXELS = 1 << 21;
const MAX_ELEMENTS = 50000;
const MAX_POINTS = 1 << 21;
const MAX_DEPTH = 24;
/** Rows a pixel is sampled at. */
const SS = 4;

const IDENTITY: Mat = [1, 0, 0, 1, 0, 0];

/** Whether `bytes` look like an SVG document: text that starts with "<" and has an <svg in its first kilobyte. */
export function isSvg(bytes: Uint8Array): boolean {
  let i = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  while (
    i < bytes.length &&
    (bytes[i] === 0x20 ||
      bytes[i] === 0x09 ||
      bytes[i] === 0x0a ||
      bytes[i] === 0x0d)
  )
    i++;
  if (bytes[i] !== 0x3c) return false;
  let head = "";
  for (let j = i; j < Math.min(bytes.length, 1024); j++)
    head += String.fromCharCode(bytes[j]);
  return /<svg[\s>\/]/i.test(head);
}

/** The SVG document in `bytes`, drawn at its own size (or smaller, to fit MAX_PIXELS). Throws on one that has no <svg>. */
export function decodeSvg(bytes: Uint8Array): Surface {
  const text = new TextDecoder().decode(bytes);
  const doc = parse(text);
  const root = find(
    doc as unknown as DefaultTreeAdapterTypes.ParentNode,
    (e) => e.tagName === "svg",
  );
  if (root === null) throw new Error("no <svg> element");
  const r = new Renderer(doc as unknown as DefaultTreeAdapterTypes.ParentNode);
  return r.draw(root);
}

function find(
  n: DefaultTreeAdapterTypes.ParentNode,
  ok: (e: El) => boolean,
): El | null {
  for (const c of n.childNodes) {
    if (!("tagName" in c)) continue;
    if (ok(c)) return c;
    const f = find(c, ok);
    if (f !== null) return f;
  }
  return null;
}

function attr(el: El, name: string): string | null {
  for (const a of el.attrs) if (a.name === name) return a.value;
  return null;
}

function elements(el: El): El[] {
  const out: El[] = [];
  for (const c of el.childNodes) if ("tagName" in c) out.push(c);
  return out;
}

function textOf(n: Node): string {
  if (n.nodeName === "#text")
    return (n as DefaultTreeAdapterTypes.TextNode).value;
  if (!("childNodes" in n)) return "";
  let s = "";
  for (const c of n.childNodes) s += textOf(c);
  return s;
}

// ---- Numbers, lengths, transforms ----

const NUMBER = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;

function numbers(s: string): number[] {
  return (s.match(NUMBER) ?? []).map(Number);
}

const UNITS: Record<string, number> = {
  "": 1,
  px: 1,
  pt: 4 / 3,
  pc: 16,
  mm: 96 / 25.4,
  cm: 96 / 2.54,
  in: 96,
  em: 16,
  ex: 8,
  rem: 16,
};

/** A length: a number of user units, or `of` (what 100% is) times a percentage. Null if it isn't one. */
function length(s: string | null, of: number): number | null {
  if (s === null) return null;
  const m =
    /^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*(%|[a-z]*)\s*$/i.exec(s);
  if (m === null) return null;
  const n = Number(m[1]);
  if (m[2] === "%") return (n / 100) * of;
  const u = UNITS[m[2].toLowerCase()];
  return u === undefined ? null : n * u;
}

function mul(m: Mat, n: Mat): Mat {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

function invert(m: Mat): Mat | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (det === 0 || !Number.isFinite(det)) return null;
  const a = m[3] / det;
  const b = -m[1] / det;
  const c = -m[2] / det;
  const d = m[0] / det;
  return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
}

/** The transform attribute's list (matrix, translate, scale, rotate, skewX, skewY), as one matrix. */
function transformOf(s: string | null): Mat {
  let m = IDENTITY;
  if (s === null) return m;
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  for (let r = re.exec(s); r !== null; r = re.exec(s)) {
    const a = numbers(r[2]);
    let t: Mat | null = null;
    switch (r[1]) {
      case "matrix":
        if (a.length === 6) t = [a[0], a[1], a[2], a[3], a[4], a[5]];
        break;
      case "translate":
        if (a.length >= 1) t = [1, 0, 0, 1, a[0], a[1] ?? 0];
        break;
      case "scale":
        if (a.length >= 1) t = [a[0], 0, 0, a[1] ?? a[0], 0, 0];
        break;
      case "rotate":
        if (a.length >= 1) {
          const rad = (a[0] * Math.PI) / 180;
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);
          t = [cos, sin, -sin, cos, 0, 0];
          if (a.length >= 3)
            t = mul(mul([1, 0, 0, 1, a[1], a[2]], t), [
              1,
              0,
              0,
              1,
              -a[1],
              -a[2],
            ]);
        }
        break;
      case "skewX":
        if (a.length >= 1)
          t = [1, 0, Math.tan((a[0] * Math.PI) / 180), 1, 0, 0];
        break;
      case "skewY":
        if (a.length >= 1)
          t = [1, Math.tan((a[0] * Math.PI) / 180), 0, 1, 0, 0];
        break;
    }
    if (t !== null) m = mul(m, t);
  }
  return m;
}

/** The transform a viewBox and preserveAspectRatio make, from user units to a w x h viewport. */
function viewBoxOf(
  vb: string | null,
  par: string | null,
  w: number,
  h: number,
): Mat {
  const v = vb === null ? [] : numbers(vb);
  if (v.length !== 4 || v[2] <= 0 || v[3] <= 0) return IDENTITY;
  const [vx, vy, vw, vh] = v;
  const p = (par ?? "").trim().split(/\s+/);
  const align = p[0] === "" || p[0] === undefined ? "xMidYMid" : p[0];
  let sx = w / vw;
  let sy = h / vh;
  if (align !== "none") {
    const s = p[1] === "slice" ? Math.max(sx, sy) : Math.min(sx, sy);
    sx = sy = s;
  }
  let tx = -vx * sx;
  let ty = -vy * sy;
  if (align.includes("xMid")) tx += (w - vw * sx) / 2;
  else if (align.includes("xMax")) tx += w - vw * sx;
  if (align.includes("YMid")) ty += (h - vh * sy) / 2;
  else if (align.includes("YMax")) ty += h - vh * sy;
  return [sx, 0, 0, sy, tx, ty];
}

// ---- Paths ----

/** A path in user units: subpaths of points with the cubic curves between them (each segment: [x1, y1, x2, y2, x, y]; lines have their ends as controls). */
type Sub = { x: number; y: number; segs: number[]; closed: boolean };

/** Path data's commands, as subpaths of cubics (quadratics and arcs turned into cubics). What follows an error is left out, as SVG says. */
function pathOf(d: string): Sub[] {
  const subs: Sub[] = [];
  let i = 0;
  const n = d.length;
  const space = () => {
    while (i < n) {
      const c = d.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 44)
        i++;
      else break;
    }
  };
  const num = (): number | null => {
    space();
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(d);
    if (m === null || m.index !== i) return null;
    i += m[0].length;
    return Number(m[0]);
  };
  const flag = (): number | null => {
    space();
    const c = d[i];
    if (c !== "0" && c !== "1") return null;
    i++;
    return c === "1" ? 1 : 0;
  };
  let cur: Sub | null = null;
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  // The last control point, for S and T (reflected), and which kind it was.
  let cx = 0;
  let cy = 0;
  let last = "";
  const start = (px: number, py: number) => {
    cur = { x: px, y: py, segs: [], closed: false };
    subs.push(cur);
    sx = x = px;
    sy = y = py;
  };
  const ensure = (): Sub => {
    if (cur === null) start(x, y);
    return cur as unknown as Sub;
  };
  const cubic = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    ex: number,
    ey: number,
  ) => {
    ensure().segs.push(x1, y1, x2, y2, ex, ey);
    x = ex;
    y = ey;
  };
  const line = (ex: number, ey: number) => cubic(x, y, ex, ey, ex, ey);
  let cmd = "";
  for (;;) {
    space();
    if (i >= n) break;
    const ch = d[i];
    if (/[MmZzLlHhVvCcSsQqTtAa]/.test(ch)) {
      cmd = ch;
      i++;
    } else if (cmd === "" || cmd === "Z" || cmd === "z") break;
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? x : 0;
    const oy = rel ? y : 0;
    const C = cmd.toUpperCase();
    if (C === "Z") {
      if (cur !== null) (cur as Sub).closed = true;
      x = sx;
      y = sy;
      cur = null;
      last = "";
      continue;
    }
    if (C === "M") {
      const a = num();
      const b = num();
      if (a === null || b === null) break;
      start(ox + a, oy + b);
      // Coordinates after the first pair are lines.
      cmd = rel ? "l" : "L";
      last = "";
      continue;
    }
    if (C === "L" || C === "H" || C === "V") {
      if (C === "L") {
        const a = num();
        const b = num();
        if (a === null || b === null) break;
        line(ox + a, oy + b);
      } else {
        const a = num();
        if (a === null) break;
        if (C === "H") line(ox + a, y);
        else line(x, oy + a);
      }
      last = "";
      continue;
    }
    if (C === "C" || C === "S") {
      let x1: number;
      let y1: number;
      if (C === "C") {
        const a = num();
        const b = num();
        if (a === null || b === null) break;
        x1 = ox + a;
        y1 = oy + b;
      } else {
        x1 = last === "C" ? 2 * x - cx : x;
        y1 = last === "C" ? 2 * y - cy : y;
      }
      const v = [num(), num(), num(), num()];
      if (v.some((t) => t === null)) break;
      const x2 = ox + (v[0] as number);
      const y2 = oy + (v[1] as number);
      cubic(x1, y1, x2, y2, ox + (v[2] as number), oy + (v[3] as number));
      cx = x2;
      cy = y2;
      last = "C";
      continue;
    }
    if (C === "Q" || C === "T") {
      let qx: number;
      let qy: number;
      if (C === "Q") {
        const a = num();
        const b = num();
        if (a === null || b === null) break;
        qx = ox + a;
        qy = oy + b;
      } else {
        qx = last === "Q" ? 2 * x - cx : x;
        qy = last === "Q" ? 2 * y - cy : y;
      }
      const a = num();
      const b = num();
      if (a === null || b === null) break;
      const ex = ox + a;
      const ey = oy + b;
      cubic(
        x + ((qx - x) * 2) / 3,
        y + ((qy - y) * 2) / 3,
        ex + ((qx - ex) * 2) / 3,
        ey + ((qy - ey) * 2) / 3,
        ex,
        ey,
      );
      cx = qx;
      cy = qy;
      last = "Q";
      continue;
    }
    if (C === "A") {
      const rx = num();
      const ry = num();
      const rot = num();
      const large = flag();
      const sweep = flag();
      const a = num();
      const b = num();
      if (
        rx === null ||
        ry === null ||
        rot === null ||
        large === null ||
        sweep === null ||
        a === null ||
        b === null
      )
        break;
      arc(x, y, rx, ry, rot, large, sweep, ox + a, oy + b, cubic);
      x = ox + a;
      y = oy + b;
      last = "";
      continue;
    }
    break;
  }
  return subs;
}

/** An elliptical arc from (x0, y0) to (x, y), as cubics (SVG's endpoint parameterization, its radii scaled up when too small). */
function arc(
  x0: number,
  y0: number,
  rx: number,
  ry: number,
  rot: number,
  large: number,
  sweep: number,
  x: number,
  y: number,
  cubic: (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    ex: number,
    ey: number,
  ) => void,
): void {
  if (x0 === x && y0 === y) return;
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  if (rx === 0 || ry === 0) {
    cubic(x0, y0, x, y, x, y);
    return;
  }
  const phi = (rot * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (x0 - x) / 2;
  const dy = (y0 - y) / 2;
  const x1 = cos * dx + sin * dy;
  const y1 = -sin * dx + cos * dy;
  const lambda = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (lambda > 1) {
    const s = Math.sqrt(lambda);
    rx *= s;
    ry *= s;
  }
  const num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
  const den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
  let k = Math.sqrt(Math.max(0, num / den));
  if (large === sweep) k = -k;
  const cx1 = (k * rx * y1) / ry;
  const cy1 = (-k * ry * x1) / rx;
  const cx = cos * cx1 - sin * cy1 + (x0 + x) / 2;
  const cy = sin * cx1 + cos * cy1 + (y0 + y) / 2;
  const angle = (ux: number, uy: number, vx: number, vy: number) => {
    const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    return a;
  };
  const t1 = angle(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry);
  let dt = angle(
    (x1 - cx1) / rx,
    (y1 - cy1) / ry,
    (-x1 - cx1) / rx,
    (-y1 - cy1) / ry,
  );
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  else if (sweep && dt < 0) dt += 2 * Math.PI;
  const parts = Math.max(1, Math.ceil(Math.abs(dt) / (Math.PI / 2) - 1e-9));
  const step = dt / parts;
  const kappa = (4 / 3) * Math.tan(step / 4);
  const pt = (t: number): [number, number, number, number] => {
    const ct = Math.cos(t);
    const st = Math.sin(t);
    // The point, and the derivative's direction.
    return [
      cx + rx * ct * cos - ry * st * sin,
      cy + rx * ct * sin + ry * st * cos,
      -rx * st * cos - ry * ct * sin,
      -rx * st * sin + ry * ct * cos,
    ];
  };
  let t = t1;
  let p = pt(t);
  for (let i = 0; i < parts; i++) {
    const t2 = t + step;
    const q = pt(t2);
    const last = i === parts - 1;
    cubic(
      p[0] + kappa * p[2],
      p[1] + kappa * p[3],
      q[0] - kappa * q[2],
      q[1] - kappa * q[3],
      last ? x : q[0],
      last ? y : q[1],
    );
    t = t2;
    p = q;
  }
}

/** A shape element's path (rect, circle, ellipse, line, polyline, polygon, path); null for one that draws nothing. */
function shapeOf(el: El, vw: number, vh: number): Sub[] | null {
  const diag = Math.sqrt((vw * vw + vh * vh) / 2);
  const L = (name: string, of: number, dflt = 0) =>
    length(attr(el, name), of) ?? dflt;
  const K = 0.5522847498;
  const ellipse = (cx: number, cy: number, rx: number, ry: number): Sub[] => {
    if (rx <= 0 || ry <= 0) return [];
    const s: Sub = { x: cx + rx, y: cy, segs: [], closed: true };
    s.segs.push(cx + rx, cy + K * ry, cx + K * rx, cy + ry, cx, cy + ry);
    s.segs.push(cx - K * rx, cy + ry, cx - rx, cy + K * ry, cx - rx, cy);
    s.segs.push(cx - rx, cy - K * ry, cx - K * rx, cy - ry, cx, cy - ry);
    s.segs.push(cx + K * rx, cy - ry, cx + rx, cy - K * ry, cx + rx, cy);
    return [s];
  };
  const lines = (pts: number[], closed: boolean): Sub[] => {
    if (pts.length < 4) return [];
    const s: Sub = { x: pts[0], y: pts[1], segs: [], closed };
    for (let i = 2; i + 1 < pts.length; i += 2)
      s.segs.push(
        pts[i - 2],
        pts[i - 1],
        pts[i],
        pts[i + 1],
        pts[i],
        pts[i + 1],
      );
    return [s];
  };
  switch (el.tagName) {
    case "path":
      return pathOf(attr(el, "d") ?? "");
    case "rect": {
      const x = L("x", vw);
      const y = L("y", vh);
      const w = L("width", vw);
      const h = L("height", vh);
      if (w <= 0 || h <= 0) return null;
      let rx = length(attr(el, "rx"), vw);
      let ry = length(attr(el, "ry"), vh);
      if (rx === null) rx = ry;
      if (ry === null) ry = rx;
      rx = Math.min(Math.max(0, rx ?? 0), w / 2);
      ry = Math.min(Math.max(0, ry ?? 0), h / 2);
      if (rx === 0 || ry === 0)
        return lines([x, y, x + w, y, x + w, y + h, x, y + h], true);
      const s: Sub = { x: x + rx, y, segs: [], closed: true };
      const seg = (...v: number[]) => s.segs.push(...v);
      seg(x + w - rx, y, x + w - rx, y, x + w - rx, y);
      seg(x + w - rx + K * rx, y, x + w, y + ry - K * ry, x + w, y + ry);
      seg(x + w, y + h - ry, x + w, y + h - ry, x + w, y + h - ry);
      seg(
        x + w,
        y + h - ry + K * ry,
        x + w - rx + K * rx,
        y + h,
        x + w - rx,
        y + h,
      );
      seg(x + rx, y + h, x + rx, y + h, x + rx, y + h);
      seg(x + rx - K * rx, y + h, x, y + h - ry + K * ry, x, y + h - ry);
      seg(x, y + ry, x, y + ry, x, y + ry);
      seg(x, y + ry - K * ry, x + rx - K * rx, y, x + rx, y);
      return [s];
    }
    case "circle":
      return ellipse(L("cx", vw), L("cy", vh), L("r", diag), L("r", diag));
    case "ellipse": {
      let rx = length(attr(el, "rx"), vw);
      let ry = length(attr(el, "ry"), vh);
      if (rx === null) rx = ry;
      if (ry === null) ry = rx;
      return ellipse(L("cx", vw), L("cy", vh), rx ?? 0, ry ?? 0);
    }
    case "line":
      return lines([L("x1", vw), L("y1", vh), L("x2", vw), L("y2", vh)], false);
    case "polyline":
    case "polygon": {
      const v = numbers(attr(el, "points") ?? "");
      if (v.length % 2 === 1) v.pop();
      return lines(v, el.tagName === "polygon");
    }
  }
  return null;
}

/** A user-unit path's bounds (from its points and control points): x, y, w, h. */
function boundsOf(subs: Sub[]): [number, number, number, number] {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const add = (x: number, y: number) => {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  };
  for (const s of subs) {
    add(s.x, s.y);
    for (let i = 0; i < s.segs.length; i += 2) add(s.segs[i], s.segs[i + 1]);
  }
  return x0 > x1 ? [0, 0, 0, 0] : [x0, y0, x1 - x0, y1 - y0];
}

// ---- Rasterizing ----

/** The coverage (0-1) of the pixels `polys` fill (nonzero or evenodd), in the rectangle `clip` has. */
function coverage(
  polys: Poly[],
  evenodd: boolean,
  clip: Clip,
  out: Float32Array,
  width: number,
): { x0: number; y0: number; x1: number; y1: number } | null {
  // Edges going down (y0 < y1), each with which way it went.
  const edges: number[] = [];
  let bx0 = Infinity;
  let by0 = Infinity;
  let bx1 = -Infinity;
  let by1 = -Infinity;
  for (const p of polys) {
    const v = p.pts;
    const n = v.length / 2;
    if (n < 2) continue;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ax = v[2 * i];
      const ay = v[2 * i + 1];
      const bx = v[2 * j];
      const by = v[2 * j + 1];
      if (ax < bx0) bx0 = ax;
      if (ax > bx1) bx1 = ax;
      if (ay < by0) by0 = ay;
      if (ay > by1) by1 = ay;
      if (ay === by) continue;
      if (ay < by) edges.push(ax, ay, bx, by, 1);
      else edges.push(bx, by, ax, ay, -1);
    }
  }
  const x0 = Math.max(clip.x0, Math.floor(bx0));
  const y0 = Math.max(clip.y0, Math.floor(by0));
  const x1 = Math.min(clip.x1, Math.ceil(bx1));
  const y1 = Math.min(clip.y1, Math.ceil(by1));
  if (x0 >= x1 || y0 >= y1 || edges.length === 0) return null;
  for (let y = y0; y < y1; y++) out.fill(0, y * width + x0, y * width + x1);
  // Edges by where they start, and the ones a row crosses.
  const ne = edges.length / 5;
  const order: number[] = [];
  for (let i = 0; i < ne; i++) order.push(i);
  order.sort((a, b) => edges[a * 5 + 1] - edges[b * 5 + 1]);
  let next = 0;
  let active: number[] = [];
  const xs: number[] = [];
  const ws: number[] = [];
  const w = 1 / SS;
  for (let y = y0; y < y1; y++) {
    const row = y * width;
    for (let s = 0; s < SS; s++) {
      const sy = y + (s + 0.5) / SS;
      while (next < ne && edges[order[next] * 5 + 1] <= sy)
        active.push(order[next++]);
      active = active.filter((e) => edges[e * 5 + 3] > sy);
      xs.length = 0;
      ws.length = 0;
      for (const e of active) {
        const k = e * 5;
        const ay = edges[k + 1];
        if (ay > sy) continue;
        const t = (sy - ay) / (edges[k + 3] - ay);
        xs.push(edges[k] + t * (edges[k + 2] - edges[k]));
        ws.push(edges[k + 4]);
      }
      if (xs.length < 2) continue;
      // Crossings left to right (insertion sort: there are few).
      for (let i = 1; i < xs.length; i++) {
        const xv = xs[i];
        const wv = ws[i];
        let j = i - 1;
        while (j >= 0 && xs[j] > xv) {
          xs[j + 1] = xs[j];
          ws[j + 1] = ws[j];
          j--;
        }
        xs[j + 1] = xv;
        ws[j + 1] = wv;
      }
      let wind = 0;
      for (let i = 0; i < xs.length - 1; i++) {
        wind += ws[i];
        const inside = evenodd ? (wind & 1) !== 0 : wind !== 0;
        if (!inside) continue;
        // The span [xa, xb), covering pixels by how much of each it crosses.
        const xa = Math.max(x0, xs[i]);
        const xb = Math.min(x1, xs[i + 1]);
        if (xa >= xb) continue;
        const pa = Math.floor(xa);
        const pb = Math.floor(xb);
        if (pa === pb) {
          out[row + pa] += (xb - xa) * w;
          continue;
        }
        out[row + pa] += (pa + 1 - xa) * w;
        for (let px = pa + 1; px < pb; px++) out[row + px] += w;
        if (pb < x1) out[row + pb] += (xb - pb) * w;
      }
    }
  }
  return { x0, y0, x1, y1 };
}

/** Curves in user units, flattened onto the picture by `m`. */
function flatten(subs: Sub[], m: Mat, budget: { points: number }): Poly[] {
  const out: Poly[] = [];
  const tx = (x: number, y: number) => m[0] * x + m[2] * y + m[4];
  const ty = (x: number, y: number) => m[1] * x + m[3] * y + m[5];
  for (const s of subs) {
    let px = tx(s.x, s.y);
    let py = ty(s.x, s.y);
    const pts = [px, py];
    for (let i = 0; i < s.segs.length; i += 6) {
      const v = s.segs;
      const x1 = tx(v[i], v[i + 1]);
      const y1 = ty(v[i], v[i + 1]);
      const x2 = tx(v[i + 2], v[i + 3]);
      const y2 = ty(v[i + 2], v[i + 3]);
      const x3 = tx(v[i + 4], v[i + 5]);
      const y3 = ty(v[i + 4], v[i + 5]);
      // A line has its ends as its controls.
      if (x1 === px && y1 === py && x2 === x3 && y2 === y3) pts.push(x3, y3);
      else {
        // Pieces enough that each is a few pixels at most, by the control polygon's length.
        const len =
          Math.hypot(x1 - px, y1 - py) +
          Math.hypot(x2 - x1, y2 - y1) +
          Math.hypot(x3 - x2, y3 - y2);
        const n = Math.max(2, Math.min(128, Math.ceil(Math.sqrt(len) * 1.5)));
        for (let k = 1; k <= n; k++) {
          const t = k / n;
          const u = 1 - t;
          const a = u * u * u;
          const b = 3 * u * u * t;
          const c = 3 * u * t * t;
          const d = t * t * t;
          pts.push(
            a * px + b * x1 + c * x2 + d * x3,
            a * py + b * y1 + c * y2 + d * y3,
          );
        }
      }
      px = x3;
      py = y3;
    }
    budget.points -= pts.length / 2;
    if (budget.points < 0) break;
    out.push({ pts, closed: s.closed });
  }
  return out;
}

/** The outline of `polys` stroked `width` wide, as polygons that, all turning the same way, fill (nonzero) the stroke. */
function strokeOf(
  polys: Poly[],
  width: number,
  cap: string,
  join: string,
  miter: number,
): Poly[] {
  const hw = width / 2;
  const out: Poly[] = [];
  const add = (pts: number[]) => {
    // All anticlockwise (positive area), so that they add up.
    let a = 0;
    for (let i = 0; i < pts.length; i += 2) {
      const j = (i + 2) % pts.length;
      a += pts[i] * pts[j + 1] - pts[j] * pts[i + 1];
    }
    if (a < 0) {
      const r: number[] = [];
      for (let i = pts.length - 2; i >= 0; i -= 2) r.push(pts[i], pts[i + 1]);
      pts = r;
    }
    out.push({ pts, closed: true });
  };
  const circle = (x: number, y: number) => {
    const n = Math.max(8, Math.min(64, Math.ceil(hw * 2)));
    const pts: number[] = [];
    for (let i = 0; i < n; i++)
      pts.push(
        x + hw * Math.cos((2 * Math.PI * i) / n),
        y + hw * Math.sin((2 * Math.PI * i) / n),
      );
    add(pts);
  };
  for (const p of polys) {
    // Points with repeats left out.
    const v: number[] = [];
    for (let i = 0; i < p.pts.length; i += 2) {
      const x = p.pts[i];
      const y = p.pts[i + 1];
      if (
        v.length === 0 ||
        Math.abs(v[v.length - 2] - x) > 1e-6 ||
        Math.abs(v[v.length - 1] - y) > 1e-6
      )
        v.push(x, y);
    }
    let n = v.length / 2;
    if (
      p.closed &&
      n > 1 &&
      Math.abs(v[0] - v[2 * n - 2]) < 1e-6 &&
      Math.abs(v[1] - v[2 * n - 1]) < 1e-6
    ) {
      v.length -= 2;
      n--;
    }
    if (n === 1) {
      if (cap === "round") circle(v[0], v[1]);
      else if (cap === "square")
        add([
          v[0] - hw,
          v[1] - hw,
          v[0] + hw,
          v[1] - hw,
          v[0] + hw,
          v[1] + hw,
          v[0] - hw,
          v[1] + hw,
        ]);
      continue;
    }
    const closed = p.closed && n > 2;
    const segs = closed ? n : n - 1;
    for (let i = 0; i < segs; i++) {
      let ax = v[2 * i];
      let ay = v[2 * i + 1];
      let bx = v[(2 * i + 2) % (2 * n)];
      let by = v[(2 * i + 3) % (2 * n)];
      const len = Math.hypot(bx - ax, by - ay);
      const ux = (bx - ax) / len;
      const uy = (by - ay) / len;
      if (!closed && cap === "square") {
        if (i === 0) {
          ax -= ux * hw;
          ay -= uy * hw;
        }
        if (i === segs - 1) {
          bx += ux * hw;
          by += uy * hw;
        }
      }
      const nx = -uy * hw;
      const ny = ux * hw;
      add([
        ax + nx,
        ay + ny,
        bx + nx,
        by + ny,
        bx - nx,
        by - ny,
        ax - nx,
        ay - ny,
      ]);
    }
    if (!closed && cap === "round") {
      circle(v[0], v[1]);
      circle(v[2 * n - 2], v[2 * n - 1]);
    }
    // The joins, at each point between two segments.
    const first = closed ? 0 : 1;
    const lastJ = closed ? n : n - 1;
    for (let i = first; i < lastJ; i++) {
      const px = v[2 * i];
      const py = v[2 * i + 1];
      const prev = (i - 1 + n) % n;
      const nxt = (i + 1) % n;
      const ax = v[2 * prev];
      const ay = v[2 * prev + 1];
      const bx = v[2 * nxt];
      const by = v[2 * nxt + 1];
      const l1 = Math.hypot(px - ax, py - ay);
      const l2 = Math.hypot(bx - px, by - py);
      const u1x = (px - ax) / l1;
      const u1y = (py - ay) / l1;
      const u2x = (bx - px) / l2;
      const u2y = (by - py) / l2;
      const cross = u1x * u2y - u1y * u2x;
      if (Math.abs(cross) < 1e-9 && u1x * u2x + u1y * u2y > 0) continue;
      if (join === "round") {
        circle(px, py);
        continue;
      }
      // The outer side: the one the turn is away from.
      const sgn = cross > 0 ? -1 : 1;
      const n1x = -u1y * hw * sgn;
      const n1y = u1x * hw * sgn;
      const n2x = -u2y * hw * sgn;
      const n2y = u2x * hw * sgn;
      const cosT = u1x * u2x + u1y * u2y;
      // The miter's length over the stroke's width is 1 / sin(half the angle between the segments).
      const ratio = 1 / Math.sqrt(Math.max(1e-12, (1 - cosT) / 2));
      const half = Math.sqrt(Math.max(1e-12, (1 + cosT) / 2));
      if (join !== "bevel" && ratio <= miter && half > 1e-6) {
        const mx = n1x + n2x;
        const my = n1y + n2y;
        const ml = Math.hypot(mx, my);
        const d = hw / half;
        add([
          px,
          py,
          px + n1x,
          py + n1y,
          px + (mx / ml) * d,
          py + (my / ml) * d,
          px + n2x,
          py + n2y,
        ]);
      } else add([px, py, px + n1x, py + n1y, px + n2x, py + n2y]);
    }
  }
  return out;
}

// ---- Style ----

type Rule = {
  sel: string[][];
  spec: number;
  order: number;
  decls: [string, string][];
};

const INHERITED = new Set([
  "fill",
  "stroke",
  "stroke-width",
  "fill-opacity",
  "stroke-opacity",
  "fill-rule",
  "clip-rule",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "visibility",
  "color",
]);
const PROPS = new Set([
  ...INHERITED,
  "opacity",
  "display",
  "stop-color",
  "stop-opacity",
  "clip-path",
  "transform",
]);

function declsOf(s: string): [string, string][] {
  const out: [string, string][] = [];
  for (const d of s.split(";")) {
    const k = d.indexOf(":");
    if (k < 0) continue;
    const name = d.slice(0, k).trim().toLowerCase();
    const value = d
      .slice(k + 1)
      .replace(/!important/i, "")
      .trim();
    if (PROPS.has(name)) out.push([name, value]);
  }
  return out;
}

/** <style>'s rules: their selectors (each a list of compound selectors, descendants of each other), with at-rules left out. */
function rulesOf(css: string, rules: Rule[]): void {
  const s = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let i = 0;
  while (i < s.length) {
    const open = s.indexOf("{", i);
    if (open < 0) break;
    const prelude = s.slice(i, open).trim();
    // The block's end, nested blocks and all.
    let depth = 1;
    let j = open + 1;
    while (j < s.length && depth > 0) {
      if (s[j] === "{") depth++;
      else if (s[j] === "}") depth--;
      j++;
    }
    const body = s.slice(open + 1, j - 1);
    i = j;
    if (prelude.startsWith("@")) continue;
    const decls = declsOf(body);
    if (decls.length === 0) continue;
    for (const sel of prelude.split(",")) {
      const parts = sel
        .trim()
        .split(/\s+/)
        .filter((p) => p !== "" && p !== ">");
      if (
        parts.length === 0 ||
        parts.some((p) => !/^[\w-]*(?:[.#][\w-]+)*$/.test(p) || p === "")
      )
        continue;
      let spec = 0;
      for (const p of parts)
        for (const m of p.match(/[.#]?[\w-]+/g) ?? [])
          spec += m[0] === "#" ? 10000 : m[0] === "." ? 100 : 1;
      rules.push({
        sel: parts.map((p) => p.match(/[.#]?[\w-]+/g) ?? []),
        spec,
        order: rules.length,
        decls,
      });
    }
  }
}

function matchesCompound(el: El, c: string[]): boolean {
  for (const t of c) {
    if (t[0] === "#") {
      if (attr(el, "id") !== t.slice(1)) return false;
    } else if (t[0] === ".") {
      if (!(attr(el, "class") ?? "").split(/\s+/).includes(t.slice(1)))
        return false;
    } else if (t !== "*" && el.tagName !== t) return false;
  }
  return true;
}

// ---- Drawing ----

type Style = Map<string, string>;

class Renderer {
  private ids = new Map<string, El>();
  private rules: Rule[] = [];
  private parents = new Map<El, El>();
  private styles = new Map<El, Style>();
  private width = 0;
  private height = 0;
  private elements = MAX_ELEMENTS;
  private budget = { points: MAX_POINTS };
  private cov = new Float32Array(0);
  private rgba = new Float32Array(4);

  constructor(doc: DefaultTreeAdapterTypes.ParentNode) {
    const walk = (n: DefaultTreeAdapterTypes.ParentNode) => {
      for (const c of n.childNodes) {
        if (!("tagName" in c)) continue;
        if ("tagName" in n) this.parents.set(c, n as El);
        const id = attr(c, "id");
        if (id !== null && !this.ids.has(id)) this.ids.set(id, c);
        if (c.tagName === "style") rulesOf(textOf(c), this.rules);
        walk(c);
      }
    };
    walk(doc);
    this.rules.sort((a, b) => a.spec - b.spec || a.order - b.order);
  }

  draw(root: El): Surface {
    const vb = numbers(attr(root, "viewBox") ?? "");
    const hasVb = vb.length === 4 && vb[2] > 0 && vb[3] > 0;
    // Its size: width and height, or the viewBox's (a percentage is of that, as there's nothing else), or 300 x 150.
    let w =
      length(attr(root, "width"), hasVb ? vb[2] : 300) ?? (hasVb ? vb[2] : 300);
    let h =
      length(attr(root, "height"), hasVb ? vb[3] : 150) ??
      (hasVb ? vb[3] : 150);
    if (attr(root, "width") === null && attr(root, "height") !== null && hasVb)
      w = (h * vb[2]) / vb[3];
    if (attr(root, "height") === null && attr(root, "width") !== null && hasVb)
      h = (w * vb[3]) / vb[2];
    if (!(w > 0) || !(h > 0)) {
      w = 300;
      h = 150;
    }
    let scale = 1;
    if (w * h > MAX_PIXELS) scale = Math.sqrt(MAX_PIXELS / (w * h));
    const width = Math.max(1, Math.round(w * scale));
    const height = Math.max(1, Math.round(h * scale));
    this.width = width;
    this.height = height;
    this.cov = new Float32Array(width * height);
    const layer = new Float32Array(width * height * 4);
    const m = mul(
      [scale, 0, 0, scale, 0, 0],
      viewBoxOf(attr(root, "viewBox"), attr(root, "preserveAspectRatio"), w, h),
    );
    const clip: Clip = { x0: 0, y0: 0, x1: width, y1: height, mask: null };
    const [, , vw, vh] = hasVb ? vb : [0, 0, w, h];
    this.children(root, m, clip, layer, vw, vh, 0);
    const out = new Uint32Array(width * height);
    for (let i = 0; i < out.length; i++) {
      const a = layer[4 * i + 3];
      if (a <= 0) continue;
      const to = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));
      out[i] =
        ((to(a) << 24) |
          (to(layer[4 * i]) << 16) |
          (to(layer[4 * i + 1]) << 8) |
          to(layer[4 * i + 2])) >>>
        0;
    }
    return { pixels: out, width, height };
  }

  /** `el`'s properties: the presentation attributes, then the sheets' rules, then its style attribute; with what's inherited from its parent (or, for what a <use> draws, the <use>). */
  private style(el: El, parent: Style | null): Style {
    const own = new Map<string, string>();
    for (const a of el.attrs)
      if (PROPS.has(a.name) && a.name !== "transform")
        own.set(a.name, a.value.trim());
    for (const r of this.rules)
      if (this.matches(el, r.sel))
        for (const [k, v] of r.decls) if (k !== "transform") own.set(k, v);
    const st = attr(el, "style");
    if (st !== null)
      for (const [k, v] of declsOf(st)) if (k !== "transform") own.set(k, v);
    const s: Style = new Map();
    if (parent !== null)
      for (const [k, v] of parent) if (INHERITED.has(k)) s.set(k, v);
    for (const [k, v] of own) {
      if (v === "inherit") {
        const p = parent?.get(k);
        if (p !== undefined) s.set(k, p);
        else s.delete(k);
      } else s.set(k, v);
    }
    return s;
  }

  private matches(el: El, sel: string[][]): boolean {
    if (!matchesCompound(el, sel[sel.length - 1])) return false;
    let k = sel.length - 2;
    let p = this.parents.get(el);
    while (k >= 0 && p !== undefined) {
      if (matchesCompound(p, sel[k])) k--;
      p = this.parents.get(p);
    }
    return k < 0;
  }

  private styleOf(el: El, parent: Style | null): Style {
    let s = this.styles.get(el);
    if (s === undefined || parent !== null) {
      s = this.style(el, parent);
      if (parent === null) this.styles.set(el, s);
    }
    return s;
  }

  private children(
    el: El,
    m: Mat,
    clip: Clip,
    layer: Float32Array,
    vw: number,
    vh: number,
    depth: number,
    inherited: Style | null = null,
  ): void {
    const s = inherited ?? this.styleOf(el, this.parentStyle(el));
    for (const c of elements(el))
      this.element(c, m, clip, layer, vw, vh, depth, s);
  }

  private parentStyle(el: El): Style | null {
    const p = this.parents.get(el);
    if (p === undefined || p.tagName === "body" || p.tagName === "html")
      return null;
    return this.styleOf(p, this.parentStyle(p));
  }

  /** Draws `el` (with the style it inherits, `ps`) onto `layer`, by `m`, cut to `clip`; `vw` x `vh`: the viewport percentages are of. */
  private element(
    el: El,
    m: Mat,
    clip: Clip,
    layer: Float32Array,
    vw: number,
    vh: number,
    depth: number,
    ps: Style,
  ): void {
    if (--this.elements < 0 || depth > MAX_DEPTH) return;
    const tag = el.tagName;
    if (
      ![
        "g",
        "a",
        "svg",
        "use",
        "switch",
        "path",
        "rect",
        "circle",
        "ellipse",
        "line",
        "polyline",
        "polygon",
      ].includes(tag)
    )
      return;
    const s = this.style(el, ps);
    if (s.get("display") === "none") return;
    let mm = mul(m, transformOf(attr(el, "transform")));
    const opacity = clamp01(Number(s.get("opacity") ?? "1"));
    if (opacity <= 0) return;
    let cl = clip;
    const cp = urlRef(s.get("clip-path") ?? null);
    if (cp !== null) {
      const c = this.clipPath(cp, mm, clip, vw, vh, depth);
      if (c === null) return;
      cl = c;
    }
    const container =
      tag === "g" ||
      tag === "a" ||
      tag === "svg" ||
      tag === "use" ||
      tag === "switch";
    // A group with opacity is drawn by itself, then laid on.
    let target = layer;
    if (container && opacity < 1) target = new Float32Array(layer.length);
    const shapeOpacity = container ? 1 : opacity;
    switch (tag) {
      case "g":
      case "a":
        for (const c of elements(el))
          this.element(c, mm, cl, target, vw, vh, depth + 1, s);
        break;
      case "switch": {
        const first = elements(el)[0];
        if (first !== undefined)
          this.element(first, mm, cl, target, vw, vh, depth + 1, s);
        break;
      }
      case "svg": {
        const x = length(attr(el, "x"), vw) ?? 0;
        const y = length(attr(el, "y"), vh) ?? 0;
        const w = length(attr(el, "width"), vw) ?? vw;
        const h = length(attr(el, "height"), vh) ?? vh;
        if (w <= 0 || h <= 0) return;
        mm = mul(mm, [1, 0, 0, 1, x, y]);
        // What's outside its viewport isn't drawn.
        cl = this.clipRect(cl, mm, w, h);
        mm = mul(
          mm,
          viewBoxOf(attr(el, "viewBox"), attr(el, "preserveAspectRatio"), w, h),
        );
        const vb = numbers(attr(el, "viewBox") ?? "");
        const [nw, nh] = vb.length === 4 ? [vb[2], vb[3]] : [w, h];
        for (const c of elements(el))
          this.element(c, mm, cl, target, nw, nh, depth + 1, s);
        break;
      }
      case "use": {
        const ref = attr(el, "href");
        const id = ref !== null && ref.startsWith("#") ? ref.slice(1) : null;
        const t = id === null ? undefined : this.ids.get(id);
        if (t === undefined || this.isAncestor(t, el)) return;
        mm = mul(mm, [
          1,
          0,
          0,
          1,
          length(attr(el, "x"), vw) ?? 0,
          length(attr(el, "y"), vh) ?? 0,
        ]);
        if (t.tagName === "symbol") {
          const w = length(attr(el, "width"), vw) ?? vw;
          const h = length(attr(el, "height"), vh) ?? vh;
          const ts = this.style(t, s);
          const vm = mul(
            mm,
            viewBoxOf(attr(t, "viewBox"), attr(t, "preserveAspectRatio"), w, h),
          );
          for (const c of elements(t))
            this.element(c, vm, cl, target, w, h, depth + 1, ts);
        } else this.element(t, mm, cl, target, vw, vh, depth + 1, s);
        break;
      }
      default:
        this.shape(el, s, mm, cl, target, vw, vh, shapeOpacity);
    }
    if (target !== layer) {
      for (let i = 0; i < layer.length; i += 4) {
        const a = target[i + 3] * opacity;
        if (a <= 0) continue;
        const k = 1 - a;
        layer[i] = target[i] * opacity + layer[i] * k;
        layer[i + 1] = target[i + 1] * opacity + layer[i + 1] * k;
        layer[i + 2] = target[i + 2] * opacity + layer[i + 2] * k;
        layer[i + 3] = a + layer[i + 3] * k;
      }
    }
  }

  private isAncestor(a: El, el: El): boolean {
    for (let p: El | undefined = el; p !== undefined; p = this.parents.get(p))
      if (p === a) return true;
    return false;
  }

  /** `clip` cut to the rectangle (0, 0, w, h) under `m` (its bounds, if `m` turns it). */
  private clipRect(clip: Clip, m: Mat, w: number, h: number): Clip {
    const xs = [
      m[4],
      m[0] * w + m[4],
      m[2] * h + m[4],
      m[0] * w + m[2] * h + m[4],
    ];
    const ys = [
      m[5],
      m[1] * w + m[5],
      m[3] * h + m[5],
      m[1] * w + m[3] * h + m[5],
    ];
    return {
      x0: Math.max(clip.x0, Math.floor(Math.min(...xs) + 1e-6)),
      y0: Math.max(clip.y0, Math.floor(Math.min(...ys) + 1e-6)),
      x1: Math.min(clip.x1, Math.ceil(Math.max(...xs) - 1e-6)),
      y1: Math.min(clip.y1, Math.ceil(Math.max(...ys) - 1e-6)),
      mask: clip.mask,
    };
  }

  /** `clip` with clip path `id` (its shapes, by `m`) cut out of it; null if nothing's left or there's no such clip path. */
  private clipPath(
    id: string,
    m: Mat,
    clip: Clip,
    vw: number,
    vh: number,
    depth: number,
  ): Clip | null {
    const cp = this.ids.get(id);
    if (cp === undefined || cp.tagName !== "clipPath") return clip;
    const n = this.width * this.height;
    const mask = new Float32Array(n);
    const cm = mul(m, transformOf(attr(cp, "transform")));
    const ps = this.styleOf(cp, null);
    let bx0 = Infinity;
    let by0 = Infinity;
    let bx1 = -Infinity;
    let by1 = -Infinity;
    const shapes = (el: El, mm: Mat, d: number) => {
      if (d > MAX_DEPTH || --this.elements < 0) return;
      const t = mul(mm, transformOf(attr(el, "transform")));
      if (el.tagName === "use") {
        const ref = attr(el, "href");
        const u =
          ref !== null && ref.startsWith("#")
            ? this.ids.get(ref.slice(1))
            : undefined;
        if (u !== undefined && !this.isAncestor(u, el))
          shapes(
            u,
            mul(t, [
              1,
              0,
              0,
              1,
              length(attr(el, "x"), vw) ?? 0,
              length(attr(el, "y"), vh) ?? 0,
            ]),
            d + 1,
          );
        return;
      }
      const subs = shapeOf(el, vw, vh);
      if (subs === null) return;
      const st = this.style(el, ps);
      if (st.get("display") === "none") return;
      const polys = flatten(subs, t, this.budget);
      const b = coverage(
        polys,
        (st.get("clip-rule") ?? "nonzero") === "evenodd",
        clip,
        this.cov,
        this.width,
      );
      if (b === null) return;
      for (let y = b.y0; y < b.y1; y++)
        for (let x = b.x0; x < b.x1; x++) {
          const i = y * this.width + x;
          const c = Math.min(1, this.cov[i]);
          if (c > mask[i]) mask[i] = c;
        }
      bx0 = Math.min(bx0, b.x0);
      by0 = Math.min(by0, b.y0);
      bx1 = Math.max(bx1, b.x1);
      by1 = Math.max(by1, b.y1);
    };
    for (const c of elements(cp)) shapes(c, cm, depth + 1);
    if (bx0 >= bx1 || by0 >= by1) return null;
    if (clip.mask !== null) for (let i = 0; i < n; i++) mask[i] *= clip.mask[i];
    return {
      x0: Math.max(clip.x0, bx0),
      y0: Math.max(clip.y0, by0),
      x1: Math.min(clip.x1, bx1),
      y1: Math.min(clip.y1, by1),
      mask,
    };
  }

  private shape(
    el: El,
    s: Style,
    m: Mat,
    clip: Clip,
    layer: Float32Array,
    vw: number,
    vh: number,
    opacity: number,
  ): void {
    if (s.get("visibility") === "hidden" || s.get("visibility") === "collapse")
      return;
    const subs = shapeOf(el, vw, vh);
    if (subs === null || subs.length === 0) return;
    const bbox = boundsOf(subs);
    const fill = this.paint(
      s.get("fill") ?? "black",
      s,
      m,
      bbox,
      clamp01(Number(s.get("fill-opacity") ?? "1")) * opacity,
      vw,
      vh,
    );
    if (fill !== null && el.tagName !== "line")
      this.fill(
        flatten(subs, m, this.budget),
        (s.get("fill-rule") ?? "nonzero") === "evenodd",
        fill,
        clip,
        layer,
      );
    const stroke = this.paint(
      s.get("stroke") ?? "none",
      s,
      m,
      bbox,
      clamp01(Number(s.get("stroke-opacity") ?? "1")) * opacity,
      vw,
      vh,
    );
    if (stroke !== null) {
      const sw =
        length(
          s.get("stroke-width") ?? "1",
          Math.sqrt((vw * vw + vh * vh) / 2),
        ) ?? 1;
      if (sw <= 0) return;
      // Its width on the picture: as the transform scales areas.
      const w = sw * Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
      const miter = Number(s.get("stroke-miterlimit") ?? "4");
      const polys = strokeOf(
        flatten(subs, m, this.budget),
        w,
        s.get("stroke-linecap") ?? "butt",
        s.get("stroke-linejoin") ?? "miter",
        miter >= 1 ? miter : 4,
      );
      this.fill(polys, false, stroke, clip, layer);
    }
  }

  private fill(
    polys: Poly[],
    evenodd: boolean,
    paint: Paint,
    clip: Clip,
    layer: Float32Array,
  ): void {
    if (polys.length === 0) return;
    const b = coverage(polys, evenodd, clip, this.cov, this.width);
    if (b === null) return;
    const c = this.rgba;
    const mask = clip.mask;
    for (let y = b.y0; y < b.y1; y++)
      for (let x = b.x0; x < b.x1; x++) {
        const i = y * this.width + x;
        let a = Math.min(1, this.cov[i]);
        if (mask !== null) a *= mask[i];
        if (a <= 0) continue;
        paint(x + 0.5, y + 0.5, c);
        const sa = c[3] * a;
        if (sa <= 0) continue;
        const k = 1 - sa;
        const j = 4 * i;
        layer[j] = c[0] * a + layer[j] * k;
        layer[j + 1] = c[1] * a + layer[j + 1] * k;
        layer[j + 2] = c[2] * a + layer[j + 2] * k;
        layer[j + 3] = sa + layer[j + 3] * k;
      }
  }

  /** A fill or stroke: a color, or a gradient (url(#id), with its fallback); null for none. */
  private paint(
    v: string,
    s: Style,
    m: Mat,
    bbox: [number, number, number, number],
    opacity: number,
    vw: number,
    vh: number,
  ): Paint | null {
    v = v.trim();
    if (opacity <= 0) return null;
    const ref = /^url\(\s*['"]?#([^'")]+)['"]?\s*\)\s*(.*)$/.exec(v);
    if (ref !== null) {
      const g = this.ids.get(ref[1]);
      if (
        g !== undefined &&
        (g.tagName === "linearGradient" || g.tagName === "radialGradient")
      )
        return this.gradient(g, m, bbox, opacity, vw, vh);
      return ref[2] === ""
        ? null
        : this.paint(ref[2], s, m, bbox, opacity, vw, vh);
    }
    const c = colorOf(v === "currentColor" ? (s.get("color") ?? "black") : v);
    if (c === null) return null;
    const a = c[3] * opacity;
    const r = c[0] * a;
    const g = c[1] * a;
    const b = c[2] * a;
    return (_x, _y, out) => {
      out[0] = r;
      out[1] = g;
      out[2] = b;
      out[3] = a;
    };
  }

  /** A gradient's attribute, from it or the ones it refers to (href). */
  private gradAttr(g: El, name: string): string | null {
    for (let k = 0, e: El | undefined = g; k < 8 && e !== undefined; k++) {
      const v = attr(e, name);
      if (v !== null) return v;
      const h = attr(e, "href");
      e =
        h !== null && h.startsWith("#") ? this.ids.get(h.slice(1)) : undefined;
    }
    return null;
  }

  private gradient(
    g: El,
    m: Mat,
    bbox: [number, number, number, number],
    opacity: number,
    vw: number,
    vh: number,
  ): Paint | null {
    // Its stops: its own, or those of the one it refers to.
    let stopsEl: El | undefined = g;
    for (
      let k = 0;
      k < 8 &&
      stopsEl !== undefined &&
      !elements(stopsEl).some((e) => e.tagName === "stop");
      k++
    ) {
      const h = attr(stopsEl, "href");
      stopsEl =
        h !== null && h.startsWith("#") ? this.ids.get(h.slice(1)) : undefined;
    }
    const stops: { at: number; c: [number, number, number, number] }[] = [];
    if (stopsEl !== undefined)
      for (const st of elements(stopsEl)) {
        if (st.tagName !== "stop") continue;
        const ss = this.style(st, null);
        const off = attr(st, "offset") ?? "0";
        let at = off.trim().endsWith("%")
          ? Number(off.trim().slice(0, -1)) / 100
          : Number(off);
        if (!Number.isFinite(at)) at = 0;
        at = Math.max(
          clamp01(at),
          stops.length > 0 ? stops[stops.length - 1].at : 0,
        );
        const col = ss.get("stop-color") ?? "black";
        const c = colorOf(
          col === "currentColor" ? (ss.get("color") ?? "black") : col,
        ) ?? [0, 0, 0, 1];
        stops.push({
          at,
          c: [
            c[0],
            c[1],
            c[2],
            c[3] * clamp01(Number(ss.get("stop-opacity") ?? "1")) * opacity,
          ],
        });
      }
    if (stops.length === 0) return null;
    // A table of 256 colors along it, premultiplied.
    const lut = new Float32Array(256 * 4);
    for (let i = 0; i < 256; i++) {
      const t = i / 255;
      let c = stops[stops.length - 1].c;
      if (t <= stops[0].at) c = stops[0].c;
      else
        for (let k = 1; k < stops.length; k++)
          if (t <= stops[k].at) {
            const a = stops[k - 1];
            const b = stops[k];
            const u = b.at > a.at ? (t - a.at) / (b.at - a.at) : 1;
            c = [
              a.c[0] + (b.c[0] - a.c[0]) * u,
              a.c[1] + (b.c[1] - a.c[1]) * u,
              a.c[2] + (b.c[2] - a.c[2]) * u,
              a.c[3] + (b.c[3] - a.c[3]) * u,
            ];
            break;
          }
      lut[4 * i] = c[0] * c[3];
      lut[4 * i + 1] = c[1] * c[3];
      lut[4 * i + 2] = c[2] * c[3];
      lut[4 * i + 3] = c[3];
    }
    const bboxUnits =
      (this.gradAttr(g, "gradientUnits") ?? "objectBoundingBox") !==
      "userSpaceOnUse";
    if (bboxUnits && (bbox[2] === 0 || bbox[3] === 0)) return null;
    let gm = bboxUnits ? mul(m, [bbox[2], 0, 0, bbox[3], bbox[0], bbox[1]]) : m;
    gm = mul(gm, transformOf(this.gradAttr(g, "gradientTransform")));
    const inv = invert(gm);
    if (inv === null) return null;
    const [ow, oh] = bboxUnits ? [1, 1] : [vw, vh];
    const od = bboxUnits ? 1 : Math.sqrt((vw * vw + vh * vh) / 2);
    const L = (name: string, of: number, dflt: string) =>
      length(this.gradAttr(g, name) ?? dflt, of) ?? length(dflt, of) ?? 0;
    const spread = this.gradAttr(g, "spreadMethod") ?? "pad";
    const at = (t: number) => {
      if (spread === "repeat") t -= Math.floor(t);
      else if (spread === "reflect") {
        t = Math.abs(t) % 2;
        if (t > 1) t = 2 - t;
      }
      return Math.max(0, Math.min(255, Math.round(t * 255))) * 4;
    };
    if (g.tagName === "linearGradient") {
      const x1 = L("x1", ow, "0%");
      const y1 = L("y1", oh, "0%");
      const x2 = L("x2", ow, "100%");
      const y2 = L("y2", oh, "0%");
      const dx = x2 - x1;
      const dy = y2 - y1;
      const dd = dx * dx + dy * dy;
      return (x, y, out) => {
        const u = inv[0] * x + inv[2] * y + inv[4];
        const v = inv[1] * x + inv[3] * y + inv[5];
        const k = at(dd === 0 ? 1 : ((u - x1) * dx + (v - y1) * dy) / dd);
        out[0] = lut[k];
        out[1] = lut[k + 1];
        out[2] = lut[k + 2];
        out[3] = lut[k + 3];
      };
    }
    const cx = L("cx", ow, "50%");
    const cy = L("cy", oh, "50%");
    const r = L("r", od, "50%");
    if (r <= 0) {
      const k = 255 * 4;
      return (_x, _y, out) => {
        out[0] = lut[k];
        out[1] = lut[k + 1];
        out[2] = lut[k + 2];
        out[3] = lut[k + 3];
      };
    }
    return (x, y, out) => {
      const u = inv[0] * x + inv[2] * y + inv[4];
      const v = inv[1] * x + inv[3] * y + inv[5];
      const k = at(Math.hypot(u - cx, v - cy) / r);
      out[0] = lut[k];
      out[1] = lut[k + 1];
      out[2] = lut[k + 2];
      out[3] = lut[k + 3];
    };
  }
}

function clamp01(v: number): number {
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
}

function urlRef(v: string | null): string | null {
  if (v === null) return null;
  const m = /^url\(\s*['"]?#([^'")]+)['"]?\s*\)/.exec(v.trim());
  return m === null ? null : m[1];
}

/** A color as r, g, b (0-1) and alpha; null for none, transparent or one that isn't a color. */
function colorOf(v: string): [number, number, number, number] | null {
  const s = v.trim();
  if (s === "" || s === "none" || s === "transparent") return null;
  const c = colorString.get.rgb(s);
  if (c === null) return null;
  const a = c.length > 3 ? c[3] : 1;
  if (a <= 0) return null;
  return [c[0] / 255, c[1] / 255, c[2] / 255, a];
}
