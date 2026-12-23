// The faces text is set in, and lines of text shaped with them: the fonts
// (fonts/, embedded in the kernel by platform/fontdata.c) read where they
// lie, a face at a time when first used, in each agent that sets text.
//
// Faces, in fontdata.c's order: DejaVu Sans, Sans Mono and Serif (regular,
// bold, italic, bold italic: 0-11), Noto Sans Arabic, Hebrew, Devanagari and
// Thai (regular and bold: 12-19), the pixel fonts' strikes (MS Sans Serif at
// 8, 10 and 12 point, then Fixedsys: 20-35) and Segoe UI (36-39; where the
// build didn't find it, Selawik, as wide, which has no italics). A font number is family * 4 + bold + 2 * italic, families
// being 0 sans, 1 monospace, 2 serif, 3 pixel, 4 pixel-mono, 5 segoe. The
// pixel families draw at the size of a strike on whole pixels, so they stay
// crisp: pixel at 11 pixels per em for sizes 11-16, 13 for 17-20 and 16 for
// 21-26; pixel-mono (Fixedsys, 8x15 cells) at 12 for 10-20. At other sizes
// they are DejaVu Sans and Sans Mono. Segoe UI's family is upright where it
// has no italics, and DejaVu Sans without any of it.
//
// A line is split into runs where the direction, the script or the face
// changes, each grapheme cluster set in the first face of its font's stack
// that has all of it (the face, DejaVu Sans Mono under Fixedsys, DejaVu Sans
// under the others, then the Noto faces); runs are shaped by ./shaper and
// laid out in visual order (the bidi algorithm's rule L2 over the runs).
import { fontFile } from "jsos:intrinsics";
import { Face } from "./sfnt";
import { rasterize as rasterizeOutline } from "./raster";
import { Breaker, BreakFlag, Dir, isHardBreak } from "./segment";
import { Shaper } from "./ucd";
import { clearRun, configFor, pushGlyph, run, shapeRun } from "./shaper";

export const FONTS = 24;
const PIXEL_FONT = 12;
const SEGOE_FONT = 20;
const FALLBACK_FIRST = 12;
const FALLBACK_SCRIPTS = 4;
export const PIXEL_FIRST = 20;
export const SEGOE_FIRST = 36;
export const FACES = 40;

const faces: (Face | null)[] = [];
const loaded = new Uint8Array(FACES);

/** Face `i`, or null if it isn't there. */
export function face(i: number): Face | null {
  if (i < 0 || i >= FACES) return null;
  if (!loaded[i]) {
    loaded[i] = 1;
    const data = fontFile(i);
    let f: Face | null = null;
    if (data !== undefined) {
      f = new Face(data);
      if (!f.ok) f = null;
    }
    while (faces.length <= i) faces.push(null);
    faces[i] = f;
  }
  return i < faces.length ? faces[i] : null;
}

export const isPixel = (fi: number): boolean =>
  fi >= PIXEL_FIRST && fi < SEGOE_FIRST;

// The pixel strikes, in face order: the sizes each draws, and its em.
const STRIKE_LO = [11, 17, 21, 10];
const STRIKE_HI = [16, 20, 26, 20];
const STRIKE_EM = [11, 13, 16, 12];
const FAMILY_STRIKES = [0, 3, 4];

/** The DejaVu font number for a pixel family's: Sans for pixel, Sans Mono for pixel-mono. */
const dejavuFor = (font: number): number =>
  (font >= PIXEL_FONT + 4 ? 4 : 0) + (font & 3);

let drawnSize = 0;

/** The face `font` is set in at `size`, the size to draw it at in drawnSize. */
function faceFor(font: number, size: number): number {
  drawnSize = size;
  if (font < PIXEL_FONT) return font;
  if (font >= SEGOE_FONT) {
    for (const style of [font & 3, font & 1])
      if (face(SEGOE_FIRST + style) !== null) return SEGOE_FIRST + style;
    return font & 3;
  }
  const fam = (font >> 2) - 3;
  for (let s = FAMILY_STRIKES[fam]; s < FAMILY_STRIKES[fam + 1]; s++) {
    if (size < STRIKE_LO[s] || size > STRIKE_HI[s]) continue;
    const fi = PIXEL_FIRST + 4 * s + (font & 3);
    if (face(fi) === null) break;
    drawnSize = STRIKE_EM[s];
    return fi;
  }
  return dejavuFor(font);
}

/** Text sizes: undefined is 16, below 1 (or NaN) too, above 512 is 512; truncated. */
export function textSize(size: number | undefined): number {
  if (size === undefined) return 16;
  const d = +size;
  if (!(d >= 1)) return 16;
  return d > 512 ? 512 : Math.trunc(d);
}

/** A font number that has a usable face; 0 (sans) otherwise. */
function toFont(v: number): number {
  const d = +v;
  const font = d >= 0 && d < FONTS ? Math.trunc(d) : 0;
  const base =
    font >= PIXEL_FONT
      ? font >= SEGOE_FONT
        ? font & 3
        : dejavuFor(font)
      : font;
  return face(base) !== null ? font : 0;
}

/**
 * For font number `font` at `size`: out[0] the face (-1: no fonts), out[1]
 * the size that face is drawn at, out[2] the baseline from a line's top,
 * out[3] the line's height, out[4] 1 for a pixel face (glyphs go on whole
 * pixels), in float32 arithmetic.
 */
export function fontInfo(
  fontNumber: number,
  sizeIn: number,
  out: Float64Array,
): void {
  const size = textSize(sizeIn);
  const font = toFont(fontNumber);
  if (face(0) === null) {
    out[0] = -1;
    out[1] = size;
    out[2] = size;
    out[3] = size;
    out[4] = 0;
    return;
  }
  const fi = faceFor(font, size);
  const drawn = drawnSize;
  const f = face(fi) as Face;
  const scale = Math.fround(f.em * drawn);
  out[0] = fi;
  out[1] = drawn;
  out[2] = Math.ceil(
    Math.fround(scale * Math.fround(f.ascent + Math.fround(f.lineGap / 2))),
  );
  out[3] = Math.ceil(
    Math.fround(scale * Math.fround(f.ascent - f.descent + f.lineGap)),
  );
  out[4] = isPixel(fi) ? 1 : 0;
}

// ---- Shaping ----

/** Each face's stack of faces, highest priority first. */
const stacks: (number[] | null)[] = [];

function stackFor(fi: number): number[] {
  while (stacks.length <= fi) stacks.push(null);
  let s = stacks[fi];
  if (s === null) {
    s = [];
    if (face(fi) !== null) s.push(fi);
    if (
      fi >= PIXEL_FIRST + 12 &&
      fi < SEGOE_FIRST &&
      face(4 + (fi & 3)) !== null
    )
      s.push(4 + (fi & 3));
    if (fi >= 4 && face(fi & 3) !== null) s.push(fi & 3);
    for (let i = 0; i < FALLBACK_SCRIPTS; i++) {
      const f = FALLBACK_FIRST + 2 * i + (fi & 1);
      if (face(f) !== null) s.push(f);
    }
    stacks[fi] = s;
  }
  return s;
}

// The code points of the parts shaped together (with one more after them),
// the part of each, and what segmentation says of each: a hard line break
// before it, the script, direction and paragraph direction it changes to
// (0: none), the face of the grapheme cluster it starts (-1: none).
let cps = new Int32Array(256);
let owner = new Int32Array(256);
let lineBreak = new Uint8Array(257);
let scripts = new Uint8Array(257);
let directions = new Uint8Array(257);
let paragraphs = new Uint8Array(257);
let fontOf = new Int16Array(257);
let count = 0;
const breaker = new Breaker();
let stack: number[] = [];
let lastGrapheme = 0;

function reserve(n: number): void {
  if (n + 1 <= fontOf.length && n <= cps.length) return;
  let size = cps.length;
  while (size < n + 1) size *= 2;
  const c = new Int32Array(size);
  const o = new Int32Array(size);
  const l = new Uint8Array(size + 1);
  const s = new Uint8Array(size + 1);
  const d = new Uint8Array(size + 1);
  const p = new Uint8Array(size + 1);
  const f = new Int16Array(size + 1);
  c.set(cps);
  o.set(owner);
  l.set(lineBreak);
  s.set(scripts);
  d.set(directions);
  p.set(paragraphs);
  f.set(fontOf);
  cps = c;
  owner = o;
  lineBreak = l;
  scripts = s;
  directions = d;
  paragraphs = p;
  fontOf = f;
}

/** Whether a face has a grapheme cluster: a glyph for each of its code points. */
function covers(f: Face, from: number, to: number): boolean {
  for (let i = from; i < to; i++) if (!f.glyphId(cps[i])) return false;
  return true;
}

/** Takes the breaks segmentation found. */
function takeBreaks(): void {
  const b = breaker;
  while (b.next()) {
    const at = b.outPosition;
    const flags = b.outFlags;
    if (flags & BreakFlag.GRAPHEME) {
      // The cluster just ended goes in the first face that has it all, or
      // the first.
      let match = stack[0];
      for (let i = 0; i < stack.length; i++)
        if (covers(face(stack[i]) as Face, lastGrapheme, at)) {
          match = stack[i];
          break;
        }
      fontOf[lastGrapheme] = match;
      lastGrapheme = at;
    }
    if (flags & BreakFlag.SCRIPT) scripts[at] = b.outScript;
    if (flags & BreakFlag.DIRECTION) {
      directions[at] = b.outDirection;
      lineBreak[at] |= 2;
    }
    if (flags & BreakFlag.PARAGRAPH_DIRECTION)
      paragraphs[at] = b.outParagraphDirection;
  }
}

/** Adds code point `cp` of part `part`. */
function addCodepoint(cp: number, part: number): void {
  reserve(count + 1);
  const i = count++;
  cps[i] = cp;
  owner[i] = part;
  scripts[i] = 0;
  directions[i] = 0;
  paragraphs[i] = 0;
  fontOf[i] = -1;
  // After a hard line break (but CR LF's), a new paragraph.
  lineBreak[i] =
    i > 0 && isHardBreak(cps[i - 1]) && !(cps[i - 1] === 0x0d && cp === 0x0a)
      ? 1
      : 0;
  breaker.codepoint(cp, 1, false);
  takeBreaks();
}

// Run segmentation's state between runs.
let at = 0;
let started = false;
let runFace = 0;
let runScript = 0;
let runDirection = 0;
let runParagraph = 0;
/** The run nextRun() made: its face and direction. */
let outFace = 0;
let outDirection = 0;

/** Pushes the next run's glyphs onto ./shaper's run; false when there are no more. */
function nextRun(): boolean {
  let face_ = runFace;
  let script = runScript;
  let paragraph = runParagraph;
  let direction = runDirection;
  let initialized = true;
  if (!started) {
    started = true;
    initialized = false;
  }
  let config = null as ReturnType<typeof configFor> | null;
  let any = false;
  clearRun();
  while (at < count) {
    const i = at++;
    if (lineBreak[i] & 2 && directions[i] === Dir.NONE)
      directions[i] = paragraph;
    const first = !any;
    any = true;
    const newLine = !first && (lineBreak[i] & 1) !== 0;
    if (first && lineBreak[i] & 1) {
      // A new paragraph starts afresh.
      runFace = stack[0];
      runScript = 0;
      runParagraph = 0;
      runDirection = 0;
      face_ = runFace;
      script = 0;
      direction = 0;
      initialized = false;
    }
    const cf = fontOf[i];
    const cs = scripts[i];
    const cd = directions[i];
    const cpd = paragraphs[i];
    if (
      (cf >= 0 && cf !== face_) ||
      (cs && cs !== script) ||
      (cd && cd !== direction) ||
      (cpd && cpd !== paragraph) ||
      newLine
    ) {
      if (cf >= 0) runFace = cf;
      if (cs) runScript = cs;
      if (cd) runDirection = cd;
      if (cpd) runParagraph = cpd;
      if (initialized || newLine) {
        at--;
        break;
      }
      face_ = runFace;
      script = runScript;
      direction = runDirection;
      paragraph = runParagraph;
      config = configFor(face(face_) as Face, face_, script);
      pushGlyph(face(face_) as Face, cps[i], i);
      initialized = true;
    } else {
      if (config === null) {
        config = configFor(face(face_) as Face, face_, script);
        initialized = true;
      }
      pushGlyph(face(face_) as Face, cps[i], i);
    }
  }
  if (!any) return false;
  if (config === null) config = configFor(face(face_) as Face, face_, script);
  if (!direction)
    direction =
      config.shaper === Shaper.ARABIC || config.shaper === Shaper.HEBREW
        ? Dir.RTL
        : Dir.LTR;
  shapeRun(config, direction);
  outFace = face_;
  outDirection = direction;
  return true;
}

/** Runs: their glyphs [start, start + count) of the output, and bidi levels. */
let runStart = new Int32Array(64);
let runCount = new Int32Array(64);
let runLevel = new Int32Array(64);
let ordered = new Int32Array(64);
let runs = 0;

function addRun(start: number, n: number, level: number): void {
  if (runs === runStart.length) {
    const a = new Int32Array(runs * 2);
    const b = new Int32Array(runs * 2);
    const c = new Int32Array(runs * 2);
    a.set(runStart);
    b.set(runCount);
    c.set(runLevel);
    runStart = a;
    runCount = b;
    runLevel = c;
    ordered = new Int32Array(runs * 2);
  }
  runStart[runs] = start;
  runCount[runs] = n;
  runLevel[runs] = level;
  runs++;
}

/** The shaped line: out[0] its width, then 8 numbers a glyph (see shape()). */
let out = new Float64Array(1 + 8 * 256);
let glyphCount = 0;

/**
 * Shapes parts (texts[i] in face faces[i] at sizes[i], from fontInfo) in
 * logical order, laid out in visual order for paragraph direction `rtl`;
 * parts in a row with the same face and size are shaped together, so text
 * joins across them. The result: out()[0] the line's width, then 8 numbers
 * a glyph from out()[1]: glyph id, face, size, the part it came from, its
 * pen position from the line's start, its offset from the pen (x, and y
 * up), its advance. Returns the glyph count.
 */
export function shapeParts(
  texts: string[],
  faceList: number[],
  sizes: number[],
  n: number,
  rtl: boolean,
): number {
  glyphCount = 0;
  runs = 0;
  for (let p = 0; p < n;) {
    const fi = faceList[p];
    const size = sizes[p];
    stack = stackFor(fi);
    // Segmentation of these parts as one paragraph.
    count = 0;
    lastGrapheme = 0;
    breaker.begin(rtl ? Dir.RTL : Dir.LTR);
    for (; p < n && faceList[p] === fi && sizes[p] === size; p++) {
      const s = texts[p];
      const len = s.length;
      for (let i = 0; i < len;) {
        let cp = s.charCodeAt(i++);
        if (cp >= 0xd800 && cp < 0xdc00 && i < len) {
          const lo = s.charCodeAt(i);
          if (lo >= 0xdc00 && lo < 0xe000) {
            cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
            i++;
          }
        }
        addCodepoint(cp, p);
      }
    }
    reserve(count + 1);
    scripts[count] = 0;
    directions[count] = 0;
    paragraphs[count] = 0;
    fontOf[count] = -1;
    lineBreak[count] = 0;
    breaker.end();
    takeBreaks();
    if (!stack.length) continue;
    at = 0;
    started = false;
    runFace = stack[0];
    runScript = 0;
    runDirection = 0;
    runParagraph = 0;
    while (nextRun()) {
      const f = face(outFace) as Face;
      const scale = Math.fround(f.em * size);
      const start = glyphCount;
      for (let g = run.next; g !== run; g = g.next) {
        if (1 + 8 * (glyphCount + 1) > out.length) {
          const a = new Float64Array(out.length * 2);
          a.set(out);
          out = a;
        }
        const o = 1 + 8 * glyphCount++;
        out[o] = g.id;
        out[o + 1] = outFace;
        out[o + 2] = size;
        out[o + 3] = g.user >= 0 && g.user < count ? owner[g.user] : 0;
        out[o + 4] = 0;
        out[o + 5] = Math.fround(scale * g.offsetX);
        out[o + 6] = Math.fround(scale * g.offsetY);
        out[o + 7] = Math.fround(scale * g.advanceX);
      }
      clearRun();
      if (glyphCount === start) continue;
      const r = outDirection === Dir.RTL;
      addRun(start, glyphCount - start, rtl ? (r ? 1 : 2) : r ? 1 : 0);
    }
  }
  // Runs in visual order: each stretch at level k and above reversed, for
  // k from the highest level down to 1 (rule L2).
  let top = 0;
  for (let i = 0; i < runs; i++) {
    ordered[i] = i;
    if (runLevel[i] > top) top = runLevel[i];
  }
  for (let k = top; k >= 1; k--) {
    for (let i = 0; i < runs;) {
      if (runLevel[ordered[i]] < k) {
        i++;
        continue;
      }
      let j = i;
      while (j < runs && runLevel[ordered[j]] >= k) j++;
      for (let a = i, b = j - 1; a < b; a++, b--) {
        const t = ordered[a];
        ordered[a] = ordered[b];
        ordered[b] = t;
      }
      i = j;
    }
  }
  let x = 0;
  for (let r = 0; r < runs; r++) {
    const ri = ordered[r];
    for (let i = 0; i < runCount[ri]; i++) {
      const o = 1 + 8 * (runStart[ri] + i);
      out[o + 4] = Math.fround(x);
      x += out[o + 7];
    }
  }
  out[0] = x;
  return glyphCount;
}

/** shapeParts()'s output buffer. */
export const shaped = (): Float64Array => out;

// ---- Rasterizing ----

const SUBPIXELS = 4;
// Windows draws text darker than its coverage (its gamma and contrast
// settings): Segoe UI's coverage goes through a 0.6 gamma, which matched a
// Windows 11 title bar's text best (without hinting, which is most of the
// difference left).
let segoeLut: Uint8Array | null = null;

/**
 * Glyph `glyph` of face `fi` at `size` pixels per em, shifted right by
 * sub/4 pixel: its coverage, box[2] x box[3] bytes (null: no pixels), whose
 * top left is box[0], box[1] from the pen on the baseline.
 */
export function rasterize(
  fi: number,
  glyph: number,
  sizeIn: number,
  sub: number,
  box: Int32Array,
): Uint8Array | null {
  box[0] = box[1] = box[2] = box[3] = 0;
  const f = face(fi);
  if (f === null) return null;
  const size = textSize(sizeIn);
  const coverage = rasterizeOutline(
    f,
    glyph,
    size,
    (sub & (SUBPIXELS - 1)) / SUBPIXELS,
    box,
  );
  if (coverage !== null && fi >= SEGOE_FIRST) {
    let lut = segoeLut;
    if (lut === null) {
      lut = new Uint8Array(256);
      for (let i = 0; i < 256; i++)
        lut[i] = Math.trunc(Math.pow(i / 255, 0.6) * 255 + 0.5);
      segoeLut = lut;
    }
    for (let i = 0; i < coverage.length; i++) coverage[i] = lut[coverage[i]];
  }
  return coverage;
}
