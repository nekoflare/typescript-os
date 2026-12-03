// A TrueType font file (sfnt), read where it lies: the tables shaping,
// metrics and rasterizing use, found once, and glyphs' outlines decoded when
// asked for.

export const u16 = (d: Uint8Array, o: number): number => (d[o] << 8) | d[o + 1];
export const s16 = (d: Uint8Array, o: number): number =>
  (((d[o] << 8) | d[o + 1]) << 16) >> 16;
export const u32 = (d: Uint8Array, o: number): number =>
  ((d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]) >>> 0;

/** The precedence of cmap formats 0-13 (the one with the most wins, the last of equals). */
const CMAP_PRECEDENCE = [1, 0, 1, 0, 2, 0, 1, 0, 3, 0, 3, 0, 4, 5];

/** GDEF glyph classes. */
export const enum GlyphClass {
  NONE = 0,
  BASE = 1,
  LIGATURE = 2,
  MARK = 3,
  COMPONENT = 4,
}

/** A glyph's outline: contours of points, on the curve or quadratic control points between them, in font units. */
export class Outline {
  /** Points: x, y. */
  x = new Float64Array(64);
  y = new Float64Array(64);
  onCurve = new Uint8Array(64);
  /** Each contour's last point + 1. */
  ends = new Uint32Array(16);
  points = 0;
  contours = 0;

  clear(): void {
    this.points = 0;
    this.contours = 0;
  }

  reserve(points: number, contours: number): void {
    if (points > this.x.length) {
      let n = this.x.length;
      while (n < points) n *= 2;
      const x = new Float64Array(n);
      const y = new Float64Array(n);
      const on = new Uint8Array(n);
      x.set(this.x);
      y.set(this.y);
      on.set(this.onCurve);
      this.x = x;
      this.y = y;
      this.onCurve = on;
    }
    if (contours > this.ends.length) {
      let n = this.ends.length;
      while (n < contours) n *= 2;
      const e = new Uint32Array(n);
      e.set(this.ends);
      this.ends = e;
    }
  }
}

export class Face {
  data: Uint8Array;
  ok = false;
  unitsPerEm = 1000;
  numGlyphs = 0;
  /** hhea's, in font units. */
  ascent = 0;
  descent = 0;
  lineGap = 0;
  /** Pixels per font unit at one pixel per em, as a float32 (metrics are float32 arithmetic). */
  em = 0;
  cmap = 0;
  cmapFormat = 0;
  hmtx = 0;
  /** Glyphs with an advance of their own in hmtx. */
  metrics = 0;
  loca = 0;
  glyf = 0;
  glyfEnd = 0;
  longLoca = false;
  gdef = 0;
  gsub = 0;
  gpos = 0;
  /** GDEF's class definitions and mark glyph sets (absolute offsets, 0: none). */
  glyphClassDef = 0;
  markAttachClassDef = 0;
  markGlyphSets = 0;

  constructor(data: Uint8Array) {
    this.data = data;
    if (data.length >= 12) this.parse();
  }

  private parse(): void {
    const d = this.data;
    const n = u16(d, 4);
    if (12 + 16 * n > d.length) return;
    let head = 0;
    let hhea = 0;
    let maxp = 0;
    let cmap = 0;
    let cmapEnd = 0;
    let hmtxLength = 0;
    for (let i = 0; i < n; i++) {
      const r = 12 + 16 * i;
      const tag = u32(d, r);
      const offset = u32(d, r + 8);
      const length = u32(d, r + 12);
      if (offset + length > d.length) continue;
      switch (tag) {
        case 0x68656164: // head
          head = offset;
          break;
        case 0x68686561: // hhea
          hhea = offset;
          break;
        case 0x6d617870: // maxp
          maxp = offset;
          break;
        case 0x636d6170: // cmap
          cmap = offset;
          cmapEnd = offset + length;
          break;
        case 0x686d7478: // hmtx
          this.hmtx = offset;
          hmtxLength = length;
          break;
        case 0x6c6f6361: // loca
          this.loca = offset;
          break;
        case 0x676c7966: // glyf
          this.glyf = offset;
          this.glyfEnd = offset + length;
          break;
        case 0x47444546: // GDEF
          this.gdef = offset;
          break;
        case 0x47535542: // GSUB
          this.gsub = offset;
          break;
        case 0x47504f53: // GPOS
          this.gpos = offset;
          break;
      }
    }
    if (!head || !hhea || !maxp || !cmap) return;
    this.unitsPerEm = u16(d, head + 18) || 1000;
    this.longLoca = s16(d, head + 50) !== 0;
    this.numGlyphs = u16(d, maxp + 4);
    this.ascent = s16(d, hhea + 4);
    this.descent = s16(d, hhea + 6);
    this.lineGap = s16(d, hhea + 8);
    this.metrics = Math.min(u16(d, hhea + 34), hmtxLength >> 2);
    this.em = Math.fround(1 / this.unitsPerEm);
    // The cmap subtable: the last of the best (format 14, variation
    // sequences, isn't one).
    const count = u16(d, cmap + 2);
    let chosen = 0;
    for (let i = 0; i < count; i++) {
      const r = cmap + 4 + 8 * i;
      if (r + 8 > cmapEnd) break;
      const platform = u16(d, r);
      const sub = cmap + u32(d, r + 4);
      if (sub + 2 > cmapEnd) continue;
      const format = u16(d, sub);
      if (format === 14) continue;
      if (!chosen) chosen = sub;
      else if (
        format < CMAP_PRECEDENCE.length &&
        (CMAP_PRECEDENCE[format] > 0 || platform === 3)
      )
        chosen = sub;
    }
    if (!chosen) return;
    this.cmap = chosen;
    this.cmapFormat = u16(d, chosen);
    if (this.gdef) {
      const g = this.gdef;
      const cd = u16(d, g + 4);
      const ma = u16(d, g + 10);
      if (cd) this.glyphClassDef = g + cd;
      if (ma) this.markAttachClassDef = g + ma;
      if (u32(d, g) >= 0x00010002) {
        const ms = u16(d, g + 12);
        if (ms) this.markGlyphSets = g + ms;
      }
    }
    this.ok = true;
  }

  /** The glyph for a code point (0: none). */
  glyphId(cp: number): number {
    const d = this.data;
    const t = this.cmap;
    switch (this.cmapFormat) {
      case 0:
        return cp < 256 ? d[t + 6 + cp] : 0;
      case 4: {
        const segs = u16(d, t + 6) >> 1;
        if (!segs || cp > 0xffff) return 0;
        const ends = t + 14;
        const startsAt = ends + 2 * segs + 2;
        let lo = 0;
        let n = segs;
        // The first segment whose end isn't below cp.
        while (n > 1) {
          const half = n >> 1;
          if (u16(d, ends + 2 * (lo + half - 1)) < cp) lo += half;
          n -= half;
        }
        const start = u16(d, startsAt + 2 * lo);
        if (cp < start || cp > u16(d, ends + 2 * lo)) return 0;
        const delta = u16(d, startsAt + 2 * segs + 2 * lo);
        const rangeAt = startsAt + 4 * segs + 2 * lo;
        const range = u16(d, rangeAt);
        if (!range) return (delta + cp) & 0xffff;
        const at = rangeAt + range + 2 * (cp - start);
        return (delta + u16(d, at)) & 0xffff;
      }
      case 6: {
        const first = u16(d, t + 6);
        const i = cp - first;
        return i >= 0 && i < u16(d, t + 8) ? u16(d, t + 10 + 2 * i) : 0;
      }
      case 12: {
        let groups = u32(d, t + 12);
        if (!groups) return 0;
        let g = t + 16;
        while (groups > 1) {
          const half = groups >>> 1;
          if (u32(d, g + 12 * (half - 1) + 4) < cp) g += 12 * half;
          groups -= half;
        }
        const start = u32(d, g);
        if (cp < start || cp > u32(d, g + 4)) return 0;
        return u32(d, g + 8) + cp - start;
      }
    }
    return 0;
  }

  /** A glyph's advance in font units. */
  advance(glyph: number): number {
    const m = this.metrics;
    if (!m) return this.unitsPerEm >> 1;
    return u16(this.data, this.hmtx + 4 * (glyph < m ? glyph : m - 1));
  }

  /** GDEF's class of a glyph. */
  glyphClass(glyph: number): number {
    return this.glyphClassDef
      ? classOf(this.data, this.glyphClassDef, glyph)
      : 0;
  }

  /** GDEF's mark attachment class of a mark. */
  markAttachClass(glyph: number): number {
    return this.markAttachClassDef
      ? classOf(this.data, this.markAttachClassDef, glyph)
      : 0;
  }

  /** Mark glyph set `set`'s coverage (absolute offset; 0: none). */
  markSet(set: number): number {
    const s = this.markGlyphSets;
    if (!s || set >= u16(this.data, s + 2)) return 0;
    return s + u32(this.data, s + 4 + 4 * set);
  }

  private glyphRange(glyph: number, out: Int32Array): boolean {
    if (!this.glyf || !this.loca || glyph >= this.numGlyphs) return false;
    const d = this.data;
    let a: number;
    let b: number;
    if (this.longLoca) {
      a = u32(d, this.loca + 4 * glyph);
      b = u32(d, this.loca + 4 * glyph + 4);
    } else {
      a = 2 * u16(d, this.loca + 2 * glyph);
      b = 2 * u16(d, this.loca + 2 * glyph + 2);
    }
    if (b <= a || this.glyf + b > this.glyfEnd) return false;
    out[0] = this.glyf + a;
    out[1] = this.glyf + b;
    return true;
  }

  /**
   * Appends glyph `glyph`'s outline, transformed by (a b c d) and moved by
   * (dx, dy), to `o`; false if it has none (or is broken). Composite glyphs
   * are their components'.
   */
  outline(
    glyph: number,
    o: Outline,
    a: number,
    b: number,
    c: number,
    d: number,
    dx: number,
    dy: number,
    depth: number,
  ): boolean {
    const range = rangeScratch;
    if (depth > 8 || !this.glyphRange(glyph, range)) return false;
    const data = this.data;
    const at = range[0];
    const end = range[1];
    if (at + 10 > end) return false;
    const contours = s16(data, at);
    if (contours >= 0) {
      if (!contours) return false;
      const endsAt = at + 10;
      const insLength = u16(data, endsAt + 2 * contours);
      let p = endsAt + 2 * contours + 2 + insLength;
      const count = u16(data, endsAt + 2 * contours - 2) + 1;
      if (p > end) return false;
      const first = o.points;
      o.reserve(first + count, o.contours + contours);
      const xs = o.x;
      const ys = o.y;
      const on = o.onCurve;
      // Flags, then x coordinates, then y.
      for (let i = 0; i < count;) {
        if (p >= end) return false;
        const f = data[p++];
        let repeat = 1;
        if (f & 8) {
          if (p >= end) return false;
          repeat += data[p++];
        }
        for (; repeat > 0 && i < count; repeat--) on[first + i++] = f;
      }
      let v = 0;
      for (let i = 0; i < count; i++) {
        const f = on[first + i];
        if (f & 2) {
          if (p >= end) return false;
          v += f & 16 ? data[p++] : -data[p++];
        } else if (!(f & 16)) {
          if (p + 2 > end) return false;
          v += s16(data, p);
          p += 2;
        }
        xs[first + i] = v;
      }
      v = 0;
      for (let i = 0; i < count; i++) {
        const f = on[first + i];
        if (f & 4) {
          if (p >= end) return false;
          v += f & 32 ? data[p++] : -data[p++];
        } else if (!(f & 32)) {
          if (p + 2 > end) return false;
          v += s16(data, p);
          p += 2;
        }
        ys[first + i] = v;
      }
      for (let i = 0; i < count; i++) {
        const k = first + i;
        const x = xs[k];
        const y = ys[k];
        xs[k] = a * x + c * y + dx;
        ys[k] = b * x + d * y + dy;
        on[k] &= 1;
      }
      for (let i = 0; i < contours; i++) {
        const e = u16(data, endsAt + 2 * i) + 1;
        if (e > count) return false;
        o.ends[o.contours++] = first + e;
      }
      o.points = first + count;
      return true;
    }
    // A composite: each component with its own transform.
    const base = o.points;
    let p = at + 10;
    let any = false;
    for (;;) {
      if (p + 4 > end) return any;
      const flags = u16(data, p);
      const component = u16(data, p + 2);
      p += 4;
      let arg1: number;
      let arg2: number;
      if (flags & 1) {
        arg1 = s16(data, p);
        arg2 = s16(data, p + 2);
        p += 4;
      } else {
        arg1 = (data[p] << 24) >> 24;
        arg2 = (data[p + 1] << 24) >> 24;
        p += 2;
      }
      let ca = 1;
      let cb = 0;
      let cc = 0;
      let cd = 1;
      if (flags & 8) {
        ca = cd = s16(data, p) / 16384;
        p += 2;
      } else if (flags & 0x40) {
        ca = s16(data, p) / 16384;
        cd = s16(data, p + 2) / 16384;
        p += 4;
      } else if (flags & 0x80) {
        ca = s16(data, p) / 16384;
        cb = s16(data, p + 2) / 16384;
        cc = s16(data, p + 4) / 16384;
        cd = s16(data, p + 6) / 16384;
        p += 8;
      }
      const before = o.points;
      // The component in this glyph's space, then this glyph's transform.
      const na = a * ca + c * cb;
      const nb = b * ca + d * cb;
      const nc = a * cc + c * cd;
      const nd = b * cc + d * cd;
      if (this.outline(component, o, na, nb, nc, nd, 0, 0, depth + 1)) {
        let ox = 0;
        let oy = 0;
        if (flags & 2) {
          // Offsets, in this glyph's units (scaled by the component's
          // transform if it asks), then this glyph's transform.
          let x = arg1;
          let y = arg2;
          if (flags & 0x800 && !(flags & 0x1000)) {
            x = ca * arg1 + cc * arg2;
            y = cb * arg1 + cd * arg2;
          }
          ox = a * x + c * y + dx;
          oy = b * x + d * y + dy;
        } else {
          // Point matching: the component's point arg2 onto this glyph's
          // point arg1 (they're transformed already).
          const parent = base + arg1;
          const child = before + arg2;
          if (parent < before && child < o.points) {
            ox = o.x[parent] - o.x[child];
            oy = o.y[parent] - o.y[child];
          }
        }
        for (let i = before; i < o.points; i++) {
          o.x[i] += ox;
          o.y[i] += oy;
        }
        any = true;
      }
      if (!(flags & 0x20)) return any;
    }
  }
}

const rangeScratch = new Int32Array(2);

/** A glyph's class in a ClassDef table (0: none). */
export function classOf(d: Uint8Array, t: number, glyph: number): number {
  const format = u16(d, t);
  if (format === 1) {
    const i = glyph - u16(d, t + 2);
    return i >= 0 && i < u16(d, t + 4) ? u16(d, t + 6 + 2 * i) : 0;
  }
  if (format === 2) {
    let n = u16(d, t + 2);
    let r = t + 4;
    while (n > 1) {
      const half = n >> 1;
      if (u16(d, r + 6 * (half - 1) + 2) < glyph) r += 6 * half;
      n -= half;
    }
    if (n && glyph >= u16(d, r) && glyph <= u16(d, r + 2)) return u16(d, r + 4);
  }
  return 0;
}

/** A glyph's index in a Coverage table, or -1. */
export function coverage(d: Uint8Array, t: number, glyph: number): number {
  const format = u16(d, t);
  let n = u16(d, t + 2);
  if (format === 1) {
    let lo = 0;
    let hi = n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const g = u16(d, t + 4 + 2 * mid);
      if (g === glyph) return mid;
      if (g < glyph) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }
  if (format === 2) {
    let r = t + 4;
    while (n > 1) {
      const half = n >> 1;
      if (u16(d, r + 6 * (half - 1) + 2) < glyph) r += 6 * half;
      n -= half;
    }
    if (n && glyph >= u16(d, r) && glyph <= u16(d, r + 2))
      return u16(d, r + 4) + glyph - u16(d, r);
  }
  return -1;
}
