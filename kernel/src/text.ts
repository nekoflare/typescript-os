// Text, for fb.ts: font metrics, shaping and the glyph cache, each agent its
// own. ./font reads the fonts, shapes lines (./font/fonts, ./font/shaper)
// and rasterizes glyphs (./font/raster); this keeps what's worth keeping,
// and fb.ts blends the glyphs into its target.
//
// A font number is family * 4 + bold + 2 * italic (fb.ts `font`). Sizes are
// pixels per em. The pixel families draw at a strike's own size on whole
// pixels (metrics() says which face and size).
import {
  fontInfo,
  isPixel,
  rasterize,
  shaped,
  shapeParts,
  textSize as size,
} from "./font/fonts";
import { firstStrongRtl } from "./font/segment";

/** How text in a font number at a size is set. */
export type Metrics = {
  /** The face glyphs come from (-1: there are no fonts). */
  face: number;
  /** The size that face is drawn at. */
  drawn: number;
  /** From the top of a line box to its baseline. */
  baseline: number;
  lineHeight: number;
  /** Glyphs go on whole pixels. */
  pixel: boolean;
};

const metricsCache = new Map<number, Metrics>();
const infoOut = new Float64Array(5);

/** Undefined is 16, below 1 (or NaN) too, above 512 is 512; truncated. */
export function textSize(s: number | undefined): number {
  return size(s);
}

export function metrics(font: number, size: number): Metrics {
  const key = font * 1024 + size;
  let m = metricsCache.get(key);
  if (m === undefined) {
    fontInfo(font, size, infoOut);
    m = {
      face: infoOut[0],
      drawn: infoOut[1],
      baseline: infoOut[2],
      lineHeight: infoOut[3],
      pixel: infoOut[4] === 1,
    };
    metricsCache.set(key, m);
  }
  return m;
}

/** Whether the strings, as one paragraph, read right to left (the first strong character does). */
export function paragraphRtl(texts: string[]): boolean {
  return firstStrongRtl(texts);
}

/** A shaped line: `count` glyphs of 8 numbers from glyphs[1] (glyph, face, size, part, x, dx, dy, advance), in visual order; glyphs[0] is the width. */
export type Shaped = { width: number; count: number; glyphs: Float64Array };

const partTexts: string[] = [];
const partFaces: number[] = [];
const partSizes: number[] = [];

/**
 * Shapes pieces of text, each in a font number, at `size`, in logical
 * order, laid out in visual order for paragraph direction `rtl`. The
 * glyphs are in a buffer reused by the next call.
 */
export function shape(
  texts: string[],
  fonts: number[],
  size: number,
  rtl: boolean,
): Shaped {
  let n = 0;
  for (let i = 0; i < texts.length; i++) {
    const m = metrics(fonts[i], size);
    if (m.face < 0) continue;
    partTexts[n] = texts[i];
    partFaces[n] = m.face;
    partSizes[n] = m.drawn;
    n++;
  }
  const count = n ? shapeParts(partTexts, partFaces, partSizes, n, rtl) : 0;
  const glyphs = shaped();
  if (!count) glyphs[0] = 0;
  return { width: glyphs[0], count, glyphs };
}

/** A rasterized glyph: its coverage (null: no pixels), w x h, its top left (x, y) from the pen on the baseline. */
export type Glyph = {
  x: number;
  y: number;
  w: number;
  h: number;
  coverage: Uint8Array | null;
};

const SUBPIXELS = 4;
/** The pixel strikes' faces, whose glyphs go on whole pixels. */
export const isPixelFace = (face: number): boolean => isPixel(face);
const CACHE_MAX = 3072;
const glyphCache = new Map<number, Glyph>();
const box = new Int32Array(4);

/** Glyph `glyph` of `face` at `size`, shifted right by sub / 4 pixel (0-3), rasterized once and kept. */
export function glyph(
  face: number,
  id: number,
  size: number,
  sub: number,
): Glyph {
  const key = ((face * 65536 + id) * 1024 + size) * SUBPIXELS + sub;
  let g = glyphCache.get(key);
  if (g === undefined) {
    if (glyphCache.size >= CACHE_MAX) glyphCache.clear();
    const coverage = rasterize(face, id, size, sub, box);
    g = { x: box[0], y: box[1], w: box[2], h: box[3], coverage };
    glyphCache.set(key, g);
  }
  return g;
}
