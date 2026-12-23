// The framebuffer, for the kernel's own code (./react-fb renders React on it).
//
// The drawing state is here: what drawing goes to (the back buffer, or a
// surface: an offscreen image in a Uint32Array) and the clip rectangle;
// platform/fb.c only presents the back buffer (what fbDirty says was drawn)
// and draws the pointer over the screen. Everything is drawn here: fills, text (glyphs from ./text,
// which ./font shapes and rasterizes), gradients, antialiased
// rounded shapes, shadows, icons and compositing,
// written in the number-and-typed-array style the compiler turns into tight
// loops (compiler/src/typed.ts; the pixel loops take their buffers
// and numbers as parameters, and inline their color math rather than call).
import {
  fbBackBuffer,
  fbCursor,
  fbCursorImage,
  fbDirty,
  fbFlushed,
  fbHeight,
  fbIconFile,
  fbPresent,
  fbWidth,
} from "jsos:intrinsics";
import {
  glyph,
  isPixelFace,
  metrics,
  paragraphRtl,
  shape,
  textSize,
} from "./text";
import type { Shaped } from "./text";
import { glassPart, glassRows } from "./glass";
import type { GlassPart } from "./glass";
import type { Glass } from "./scene";

/** The font size (pixels per em) text gets by default. */
export const DEFAULT_FONT_SIZE = 16;

export type FontFamily =
  "sans-serif" | "serif" | "monospace" | "pixel" | "pixel-mono" | "segoe";
const FAMILIES: Record<FontFamily, number> = {
  "sans-serif": 0,
  monospace: 1,
  serif: 2,
  pixel: 3,
  "pixel-mono": 4,
  segoe: 5,
};

/**
 * The number the text intrinsics take for a font: DejaVu Sans, Sans Mono or
 * Serif, or "pixel" (Wine's MS Sans Serif bitmaps: at 11-26px it draws a
 * crisp 8, 10 or 12 point strike, at other sizes DejaVu Sans) or
 * "pixel-mono" (Wine's Fixedsys, a console's 8x15 cells, at 10-20px; DejaVu
 * Sans Mono at other sizes), or "segoe" (Segoe UI, Windows' UI font, bold
 * being its Semibold; copied from a Windows installation at build time, and
 * DejaVu Sans when the build had none); regular, bold, italic or bold italic.
 */
export function font(
  family: FontFamily,
  bold: boolean,
  italic: boolean,
): number {
  return (FAMILIES[family] ?? 0) * 4 + (bold ? 1 : 0) + (italic ? 2 : 0);
}
export const DEFAULT_FONT = 0;

/**
 * Where drawing with no other target goes, and what present() shows: the
 * framebuffer's back buffer, or an offscreen surface whose frames go to
 * hooks (an agent drawing a window the desktop composites). An agent with
 * several windows has a screen for each, and setScreen picks one.
 */
export type Screen = {
  width: number;
  height: number;
  pixels: Uint32Array;
  /** What waits to be presented, [x0, y0, x1, y1] (empty when x0 >= x1). */
  dirty: Int32Array;
  hooks: OffscreenHooks | null;
  /** The cursor last asked for over it. */
  cursor: Cursor | undefined;
};

/** The screen drawing goes to now (the framebuffer, or the offscreen one setScreen picked), or null when there's none. */
export function screen(): Screen | null {
  return WIDTH === 0 ? null : current;
}

/** The screen drawing goes to now, even a 0 x 0 one (for going back to it after setScreen). */
export function currentScreen(): Screen {
  return current;
}

/** Shows what was drawn on the screen since the last present: fbPresent, or the offscreen screen's present hook. */
export function present(): void {
  if (offscreen === null) {
    fbPresent();
    flush();
    return;
  }
  if (dirty[0] < dirty[2] && dirty[1] < dirty[3])
    offscreen.present(dirty[0], dirty[1], dirty[2], dirty[3]);
  dirty.fill(0);
}

// ---------------------------------------------------------------- state

const OPAQUE = 0xff000000 | 0;
// The current screen's fields, copied here by setScreen for the primitives:
// the back buffer (empty without a framebuffer), or an offscreen surface.
let WIDTH = fbWidth();
let HEIGHT = fbHeight();
let back: Uint32Array = fbBackBuffer() ?? new Uint32Array(0);

/** An offscreen image: width * height premultiplied 0xAARRGGBB pixels, transparent when new. */
export type Surface = { pixels: Uint32Array; width: number; height: number };

// The target: its pixels, size and top left on the screen (the primitives
// take screen coordinates), and the clip, [cx0, cx1) x [cy0, cy1) in the
// target's coordinates, always inside it.
let pixels = back;
let tw = WIDTH;
let th = HEIGHT;
let ox = 0;
let oy = 0;
let onScreen = true;
let cx0 = 0;
let cy0 = 0;
let cx1 = WIDTH;
let cy1 = HEIGHT;

/** ToNumber, truncated and clamped to what pixel coordinates need (as fb.c's to_coord). */
function coord(v: number): number {
  const d = +v;
  if (!(d > -1e9)) return d !== d ? 0 : -1e9;
  if (d > 1e9) return 1e9;
  return d | 0;
}

/** What waits to be presented on the current screen: for the framebuffer, fb.c's, which fbPresent copies to the screen. */
let dirty = fbDirty();

/** What an offscreen screen tells its owner. */
export type OffscreenHooks = {
  /** [x0, x1) x [y0, y1) of the surface was drawn since the last present. */
  present(x0: number, y0: number, x1: number, y1: number): void;
  /** The pointer over it should look like this (undefined: the default arrow). */
  cursor(c: Cursor | undefined): void;
};
let offscreen: OffscreenHooks | null = null;

/** The framebuffer's screen (0 x 0 without one). */
const fbScreen: Screen = {
  width: WIDTH,
  height: HEIGHT,
  pixels: back,
  dirty,
  hooks: null,
  cursor: undefined,
};
let current: Screen = fbScreen;

/**
 * A screen drawing into surface `s`, whose present() and setCursor() go to
 * `hooks`: for an agent that renders for someone else (an app whose
 * windows the desktop composites). setScreen makes it the one drawn on.
 */
export function newScreen(s: Surface, hooks: OffscreenHooks): Screen {
  return {
    width: s.width,
    height: s.height,
    pixels: s.pixels,
    dirty: new Int32Array(4),
    hooks,
    cursor: undefined,
  };
}

/** Makes `scr` the screen drawing with no other target goes to (and the target). */
export function setScreen(scr: Screen): void {
  current = scr;
  back = scr.pixels;
  WIDTH = scr.width;
  HEIGHT = scr.height;
  dirty = scr.dirty;
  offscreen = scr.hooks;
  target();
}

/** An offscreen screen draws into surface `s` from now on (its window was resized); nothing waits to be presented. */
export function resizeScreen(scr: Screen, s: Surface): void {
  scr.width = s.width;
  scr.height = s.height;
  scr.pixels = s.pixels;
  scr.dirty.fill(0);
  if (scr === current) setScreen(scr);
}

/**
 * Picks up the framebuffer a display driver attached (fbAttach: src/hw/
 * ramfb.ts) after this module started without one: the framebuffer's
 * screen gets its size and back buffer (and is drawn on again if current).
 */
export function refreshScreen(): void {
  fbScreen.width = fbWidth();
  fbScreen.height = fbHeight();
  fbScreen.pixels = fbBackBuffer() ?? new Uint32Array(0);
  if (current === fbScreen) setScreen(fbScreen);
}

// ---------------------------------------------------------------- the display's hooks

/**
 * What the display is told, when it wants to be (./display, for a display
 * adapter that doesn't see writes to its framebuffer or draws the pointer
 * itself: virtio-gpu's): screen pixels fb.c wrote, and the pointer.
 */
export type DisplayHooks = {
  /** Screen pixels [x0, x1) x [y0, y1) were written. */
  flush?(x0: number, y0: number, x1: number, y1: number): void;
  /** The pointer looks like this now (undefined: the arrow). */
  cursor?(c: Cursor | undefined): void;
  /** The pointer's hot spot is at logical (x, y), or it's hidden (undefined). */
  pointer?(x: number | undefined, y: number | undefined): void;
};
let hooks: DisplayHooks = {};
const flushed = fbFlushed();
/** The framebuffer's pointer: where (undefined: hidden) and what it looks like. */
let pointerX: number | undefined;
let pointerY: number | undefined;
let fbCursorNow: Cursor | undefined;

/** Tells `h` from now on (and at once, what the pointer is). */
export function setDisplayHooks(h: DisplayHooks): void {
  hooks = h;
  flushed[0] = flushed[2] = 0;
  h.cursor?.(fbCursorNow);
  h.pointer?.(pointerX, pointerY);
}

/** Tells the display what fb.c wrote to the screen, if it wants to know. */
function flush(): void {
  if (flushed[0] >= flushed[2]) return;
  hooks.flush?.(flushed[0], flushed[1], flushed[2], flushed[3]);
  flushed[0] = flushed[2] = 0;
}

/** The framebuffer's pointer has its hot spot at (x, y), on top of everything; with no arguments, it's hidden. */
export function pointerAt(x?: number, y?: number): void {
  pointerX = x;
  pointerY = x === undefined ? undefined : y;
  if (x === undefined) fbCursor();
  else fbCursor(x, y);
  hooks.pointer?.(pointerX, pointerY);
  flush();
}

/** Drew in [x0, x1) x [y0, y1) of the target: on the back buffer, that waits to be presented. */
function touched(x0: number, y0: number, x1: number, y1: number): void {
  if (!onScreen) return;
  if (dirty[0] >= dirty[2]) {
    dirty[0] = x0;
    dirty[1] = y0;
    dirty[2] = x1;
    dirty[3] = y1;
    return;
  }
  if (x0 < dirty[0]) dirty[0] = x0;
  if (y0 < dirty[1]) dirty[1] = y0;
  if (x1 > dirty[2]) dirty[2] = x1;
  if (y1 > dirty[3]) dirty[3] = y1;
}

/** A new transparent surface (at least 1 x 1). */
export function newSurface(w: number, h: number): Surface {
  const width = Math.max(1, coord(w));
  const height = Math.max(1, coord(h));
  if (width > 16384 || height > 16384) throw new RangeError("surface too big");
  return { pixels: new Uint32Array(width * height), width, height };
}

/** Lets a surface go (the GC frees it); drawing goes back to the screen if it went there. */
export function freeSurface(s: Surface): void {
  if (pixels === s.pixels) target();
}

/** Draws into a surface placed with its top left at (x, y) on the screen; target() draws on the screen again. */
export function target(s?: Surface, x = 0, y = 0): void {
  if (s === undefined) {
    pixels = back;
    tw = WIDTH;
    th = HEIGHT;
    ox = 0;
    oy = 0;
    onScreen = true;
  } else {
    pixels = s.pixels;
    tw = s.width;
    th = s.height;
    ox = coord(x);
    oy = coord(y);
    onScreen = false;
  }
  cx0 = 0;
  cy0 = 0;
  cx1 = tw;
  cy1 = th;
}

/** Limits drawing to a rectangle (within the target); with no arguments, to the whole target. */
export function clip(x?: number, y?: number, w?: number, h?: number): void {
  if (x === undefined) {
    cx0 = 0;
    cy0 = 0;
    cx1 = tw;
    cy1 = th;
  } else {
    const left = coord(x) - ox;
    const top = coord(y as number) - oy;
    const wd = coord(w as number);
    const ht = coord(h as number);
    const right = wd > 0 ? left + wd : left;
    const bottom = ht > 0 ? top + ht : top;
    cx0 = left < 0 ? 0 : left;
    cy0 = top < 0 ? 0 : top;
    cx1 = right > tw ? tw : right;
    cy1 = bottom > th ? th : bottom;
  }
}

// ---------------------------------------------------------------- primitives

// The clipped rectangle a primitive draws, in target coordinates, set by
// `clipped` (module variables: no allocation per call).
let rx0 = 0;
let ry0 = 0;
let rx1 = 0;
let ry1 = 0;

/** Clips the rectangle at screen (x, y), w x h, into rx0..ry1; false if nothing is left. */
function clipped(x: number, y: number, w: number, h: number): boolean {
  const left = coord(x) - ox;
  const top = coord(y) - oy;
  const wd = coord(w);
  const ht = coord(h);
  const right = wd > 0 ? left + wd : left;
  const bottom = ht > 0 ? top + ht : top;
  rx0 = left < cx0 ? cx0 : left;
  ry0 = top < cy0 ? cy0 : top;
  rx1 = right > cx1 ? cx1 : right;
  ry1 = bottom > cy1 ? cy1 : bottom;
  return rx0 < rx1 && ry0 < ry1;
}

function fillRows(
  px: Uint32Array,
  stride: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  c: number,
): void {
  // (As an int32: storing one is a loop the C compiler makes wide stores of.)
  const v = c | 0;
  for (let y = y0; y < y1; y++) {
    const row = y * stride;
    for (let x = row + x0; x < row + x1; x++) px[x] = v;
  }
}

// Most of what images and surfaces show is opaque: rows of that are copied,
// and only the rest is blended a pixel at a time. Looking a row through and
// copying it are loops the C compiler makes wide loads and stores of, where
// a test for each pixel can't be. A row narrower than this isn't worth it.
const WHOLE = 32;

/** Whether n pixels from place s on are all opaque. */
function opaqueRow(src: Uint32Array, s: number, n: number): boolean {
  let all = -1;
  for (let i = 0; i < n; i++) all &= src[s + i] | 0;
  return all >>> 24 === 255;
}
function copyRow(
  dst: Uint32Array,
  d: number,
  src: Uint32Array,
  s: number,
  n: number,
): void {
  for (let i = 0; i < n; i++) dst[d + i] = src[s + i];
}

/** A solid rectangle (color 0xRRGGBB). */
export function fill(
  x: number,
  y: number,
  w: number,
  h: number,
  color: number,
): void {
  if (!clipped(x, y, w, h)) return;
  fillRows(pixels, tw, rx0, ry0, rx1, ry1, (color & 0xffffff) | OPAQUE);
  touched(rx0, ry0, rx1, ry1);
}

/** A translucent rectangle: color 0xRRGGBB at opacity `alpha` (0-255) over what is there (source-over). */
export function wash(
  x: number,
  y: number,
  w: number,
  h: number,
  color: number,
  alpha: number,
): void {
  const al = coord(alpha);
  if (al <= 0) return;
  if (al >= 255) return fill(x, y, w, h, color);
  if (!clipped(x, y, w, h)) return;
  // Premultiplied: the color scaled by alpha, and what is there by 255 - alpha.
  const k = 255 - al;
  const rb = ((((color & 0xff00ff) * al + 0x800080) >>> 8) & 0xff00ff) | 0;
  const g = ((((color & 0xff00) * al + 0x8000) >>> 8) & 0xff00) | 0;
  const src = (al << 24) | rb | g;
  for (let y = ry0; y < ry1; y++) {
    const row = y * tw;
    for (let x = row + rx0; x < row + rx1; x++) {
      const p = pixels[x] | 0;
      let prb = (p & 0xff00ff) * k + 0x800080;
      let pag = ((p >>> 8) & 0xff00ff) * k + 0x800080;
      prb = ((prb + ((prb >>> 8) & 0xff00ff)) >>> 8) & 0xff00ff;
      pag = ((pag + ((pag >>> 8) & 0xff00ff)) >>> 8) & 0xff00ff;
      pixels[x] = (src + (prb | (pag << 8))) | 0;
    }
  }
  touched(rx0, ry0, rx1, ry1);
}

/** Makes a rectangle of the target transparent. */
export function clear(x: number, y: number, w: number, h: number): void {
  if (!clipped(x, y, w, h)) return;
  fillRows(pixels, tw, rx0, ry0, rx1, ry1, 0);
  touched(rx0, ry0, rx1, ry1);
}

function ditherRows(
  px: Uint32Array,
  stride: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  parity: number,
  a: number,
  b: number,
): void {
  for (let y = y0; y < y1; y++) {
    const row = y * stride;
    let odd = (x0 + y + parity) & 1;
    for (let x = x0; x < x1; x++) {
      px[row + x] = odd ? b : a;
      odd ^= 1;
    }
  }
}

/** A checkerboard of colors `a` and `b`, `a` where x + y is even on screen. */
export function dither(
  x: number,
  y: number,
  w: number,
  h: number,
  a: number,
  b: number,
): void {
  if (!clipped(x, y, w, h)) return;
  ditherRows(
    pixels,
    tw,
    rx0,
    ry0,
    rx1,
    ry1,
    (ox + oy) & 1,
    (a & 0xffffff) | OPAQUE,
    (b & 0xffffff) | OPAQUE,
  );
  touched(rx0, ry0, rx1, ry1);
}

/** Inverts every other pixel of a rectangle (what is there, XORed in a checkerboard): Windows' DrawFocusRect, for 1-pixel-thin edges. With `alone`, what's under them isn't in the target but below it (a layer a compositor puts over others), and where nothing is, they're black. */
export function invertDots(
  x: number,
  y: number,
  w: number,
  h: number,
  alone = false,
): void {
  if (!clipped(x, y, w, h)) return;
  const parity = (ox + oy) & 1;
  for (let y = ry0; y < ry1; y++) {
    const row = y * tw;
    for (let x = rx0 + ((rx0 + y + parity) & 1); x < rx1; x += 2)
      if (alone && pixels[row + x] === 0) pixels[row + x] = OPAQUE;
      else pixels[row + x] ^= 0xffffff;
  }
  touched(rx0, ry0, rx1, ry1);
}

/** Blends a surface over the target, its top left at (x, y), clipped (source-over), all of it at `opacity` (0-255). */
export function compose(s: Surface, x: number, y: number, opacity = 255): void {
  if (opacity <= 0 || !clipped(x, y, s.width, s.height)) return;
  if (opacity < 255) {
    const sx = coord(x) - ox;
    const sy = coord(y) - oy;
    for (let row = ry0; row < ry1; row++)
      fadedRow(
        pixels,
        row * tw + rx0,
        s.pixels,
        (row - sy) * s.width + rx0 - sx,
        rx1 - rx0,
        opacity,
      );
    touched(rx0, ry0, rx1, ry1);
    return;
  }
  composeRows(
    pixels,
    tw,
    s.pixels,
    s.width,
    coord(x) - ox,
    coord(y) - oy,
    rx0,
    ry0,
    rx1,
    ry1,
  );
  touched(rx0, ry0, rx1, ry1);
}

function composeRows(
  dst: Uint32Array,
  stride: number,
  src: Uint32Array,
  w: number,
  sx: number,
  sy: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): void {
  for (let y = y0; y < y1; y++) {
    const drow = y * stride;
    const srow = (y - sy) * w - sx;
    // A window's shadow and round corners are at its ends: what's between
    // them is copied, if it's all opaque.
    let from = x0;
    let to = x1;
    while (from < to && src[srow + from] >>> 24 !== 255) from++;
    while (to > from && src[srow + to - 1] >>> 24 !== 255) to--;
    if (to - from >= WHOLE && opaqueRow(src, srow + from, to - from)) {
      copyRow(dst, drow + from, src, srow + from, to - from);
      if (from > x0) overRow(dst, drow + x0, src, srow + x0, from - x0);
      if (to < x1) overRow(dst, drow + to, src, srow + to, x1 - to);
    } else overRow(dst, drow + x0, src, srow + x0, x1 - x0);
  }
}

/** Draws n premultiplied pixels over others. */
function overRow(
  dst: Uint32Array,
  d: number,
  src: Uint32Array,
  s: number,
  n: number,
): void {
  for (let i = 0; i < n; i++) {
    const c = src[s + i] | 0;
    const a = c >>> 24;
    if (a === 255) dst[d + i] = c;
    else if (a !== 0) {
      // c + the pixel's channels scaled by (255 - a)/255 (all integers in
      // known bounds: the compiler keeps them in integer registers).
      const p = dst[d + i] | 0;
      const k = 255 - a;
      let rb = (p & 0xff00ff) * k + 0x800080;
      let ag = ((p >>> 8) & 0xff00ff) * k + 0x800080;
      rb = ((rb + ((rb >>> 8) & 0xff00ff)) >>> 8) & 0xff00ff;
      ag = ((ag + ((ag >>> 8) & 0xff00ff)) >>> 8) & 0xff00ff;
      dst[d + i] = c + ((ag << 8) | rb);
    }
  }
}

/** Draws n premultiplied pixels over others, at opacity `o` (0-255). */
function fadedRow(
  dst: Uint32Array,
  d: number,
  src: Uint32Array,
  s: number,
  n: number,
  o: number,
): void {
  const f = o & 255;
  for (let i = 0; i < n; i++) {
    const q = src[s + i] | 0;
    let crb = (q & 0xff00ff) * f + 0x800080;
    let cag = ((q >>> 8) & 0xff00ff) * f + 0x800080;
    crb = ((crb + ((crb >>> 8) & 0xff00ff)) >>> 8) & 0xff00ff;
    cag = ((cag + ((cag >>> 8) & 0xff00ff)) >>> 8) & 0xff00ff;
    const p = dst[d + i] | 0;
    const k = 255 - (cag >>> 16);
    let rb = (p & 0xff00ff) * k + 0x800080;
    let ag = ((p >>> 8) & 0xff00ff) * k + 0x800080;
    rb = ((rb + ((rb >>> 8) & 0xff00ff)) >>> 8) & 0xff00ff;
    ag = ((ag + ((ag >>> 8) & 0xff00ff)) >>> 8) & 0xff00ff;
    dst[d + i] = ((cag + ag) << 8) | (crb + rb) | 0;
  }
}

// ---------------------------------------------------------------- antialiased shapes

/** a * (1 - t/scale) + b * t/scale in all four channels. */
function mix(a: number, b: number, t: number, scale: number): number {
  const u = scale - t;
  const half = Math.floor(scale / 2);
  const al = Math.floor(((a >>> 24) * u + (b >>> 24) * t + half) / scale);
  const r = Math.floor(
    (((a >>> 16) & 255) * u + ((b >>> 16) & 255) * t + half) / scale,
  );
  const g = Math.floor(
    (((a >>> 8) & 255) * u + ((b >>> 8) & 255) * t + half) / scale,
  );
  const bl = Math.floor(((a & 255) * u + (b & 255) * t + half) / scale);
  return ((al << 24) | (r << 16) | (g << 8) | bl) >>> 0;
}

/** c over the pixel bg at weight a/255. */
function over(bg: number, c: number, a: number): number {
  return a === 0 ? bg : a >= 255 ? c : mix(bg, c, a, 255);
}

/**
 * Signed distance from (px, py), relative to a rounded rectangle's center,
 * to its edge (negative inside); hw, hh are half its size, r its corner radius.
 */
function rrectDistance(
  px: number,
  py: number,
  hw: number,
  hh: number,
  r: number,
): number {
  const qx = Math.abs(px) - (hw - r);
  const qy = Math.abs(py) - (hh - r);
  if (qx <= 0 || qy <= 0) return Math.max(qx, qy) - r; // beside a straight edge: no sqrt
  return Math.sqrt(qx * qx + qy * qy) - r;
}

/** How much of a pixel lies inside a shape, from the signed distance from its center to the edge. */
function coverage(d: number): number {
  return Math.min(Math.max(0.5 - d, 0), 1);
}

/** The corner radius r of a w x h box, kept within half its sides. */
function radius(r: number, w: number, h: number): number {
  let k = r < 0 ? 0 : r;
  if (k > Math.floor(w / 2)) k = Math.floor(w / 2);
  if (k > Math.floor(h / 2)) k = Math.floor(h / 2);
  return k;
}

/**
 * A rectangle shading from `top` to `bottom` color, row by row, with
 * antialiased corners of radius `r` (if given).
 */
export function gradient(
  x: number,
  y: number,
  w: number,
  h: number,
  top: number,
  bottom: number,
  r?: number,
): void {
  const wd = coord(w);
  const ht = coord(h);
  if (wd <= 0 || ht <= 0 || !clipped(x, y, wd, ht)) return;
  const R = radius(r === undefined ? 0 : coord(r), wd, ht);
  gradientRows(
    pixels,
    tw,
    rx0,
    ry0,
    rx1,
    ry1,
    coord(x) - ox,
    coord(y) - oy,
    wd,
    ht,
    (top | OPAQUE) >>> 0,
    (bottom | OPAQUE) >>> 0,
    R,
  );
  touched(rx0, ry0, rx1, ry1);
}

function gradientRows(
  px: Uint32Array,
  stride: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x: number,
  y: number,
  w: number,
  h: number,
  top: number,
  bottom: number,
  r: number,
): void {
  const hw = w * 0.5;
  const hh = h * 0.5;
  const cx = x + hw;
  const cy = y + hh;
  const span = h > 1 ? h - 1 : 1;
  for (let row = y0; row < y1; row++) {
    const c = mix(top, bottom, row - y, span);
    const base = row * stride;
    if (row < y + r || row >= y + h - r) {
      for (let col = x0; col < x1; col++) {
        if (col < x + r || col >= x + w - r) {
          const co = coverage(
            rrectDistance(col + 0.5 - cx, row + 0.5 - cy, hw, hh, r),
          );
          px[base + col] = over(px[base + col], c, Math.floor(co * 255 + 0.5));
        } else {
          px[base + col] = c;
        }
      }
    } else {
      for (let col = x0; col < x1; col++) px[base + col] = c;
    }
  }
}

/**
 * A rectangle with rounded, antialiased corners of radius `r`, filled with
 * `fillColor` (if given) inside a `t` pixels thick outline in `lineColor`
 * (if t > 0). Corner pixels blend into what is under them by how much of
 * each the shape covers.
 */
export function roundRect(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fillColor?: number,
  t?: number,
  lineColor?: number,
): void {
  const wd = coord(w);
  const ht = coord(h);
  if (wd <= 0 || ht <= 0 || !clipped(x, y, wd, ht)) return;
  const R = radius(coord(r), wd, ht);
  let T = t === undefined ? 0 : coord(t);
  if (T < 0) T = 0;
  if (T > Math.floor(wd / 2)) T = Math.floor((wd + 1) / 2);
  if (T > Math.floor(ht / 2)) T = Math.floor((ht + 1) / 2);
  const hasFill = fillColor !== undefined ? 1 : 0;
  const fill = hasFill ? ((fillColor as number) | OPAQUE) >>> 0 : 0;
  const line = ((lineColor === undefined ? 0 : lineColor) | OPAQUE) >>> 0;
  roundRectRows(
    pixels,
    tw,
    rx0,
    ry0,
    rx1,
    ry1,
    coord(x) - ox,
    coord(y) - oy,
    wd,
    ht,
    R,
    T,
    hasFill,
    fill,
    line,
  );
  touched(rx0, ry0, rx1, ry1);
}

function roundRectRows(
  px: Uint32Array,
  stride: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  t: number,
  hasFill: number,
  fill: number,
  line: number,
): void {
  // Inside the outline: inset by t, its corners' radius shrunk to match.
  const hw = w * 0.5;
  const hh = h * 0.5;
  const cx = x + hw;
  const cy = y + hh;
  const ihw = hw - t;
  const ihh = hh - t;
  const ir = r > t ? r - t : 0;
  const innerEmpty = ihw <= 0 || ihh <= 0 ? 1 : 0;
  // Pixels outside the corner squares (k x k) are all line or all fill.
  const k = r > t ? r : t;
  for (let row = y0; row < y1; row++) {
    const base = row * stride;
    const ry = row - y;
    const edgeRow = ry < t || ry >= h - t ? 1 : 0;
    const cornerRow = ry < k || ry >= h - k ? 1 : 0;
    for (let col = x0; col < x1; col++) {
      const rx = col - x;
      if (cornerRow && (rx < k || rx >= w - k)) {
        const qx = col + 0.5 - cx;
        const qy = row + 0.5 - cy;
        const co = coverage(rrectDistance(qx, qy, hw, hh, r));
        if (co <= 0) continue;
        const ci =
          t === 0
            ? co
            : innerEmpty
              ? 0
              : coverage(rrectDistance(qx, qy, ihw, ihh, ir));
        // bg * (1 - co) + fill * ci + line * (co - ci): the fill goes over the
        // background first (scaled so the line on top leaves it ci), then the line.
        const l = co - ci;
        let c = px[base + col] >>> 0;
        if (hasFill && ci > 0 && l < 1)
          c = over(c, fill, Math.floor((ci / (1 - l)) * 255 + 0.5));
        px[base + col] = over(c, line, Math.floor(l * 255 + 0.5));
      } else if (edgeRow || rx < t || rx >= w - t) {
        px[base + col] = line;
      } else if (hasFill) {
        px[base + col] = fill;
      }
    }
  }
}

// ---------------------------------------------------------------- soft light
//
// What glass looks are drawn with: shapes that let what's under them
// through, on pixels that may do so themselves (a layer's, premultiplied),
// each corner with a radius of its own.

/** The radii of a box's corners: top left, top right, bottom right, bottom left. */
export type Radii = readonly [number, number, number, number];

/** 0xRRGGBB at opacity `alpha` (0-255), premultiplied. */
export function premultiplied(color: number, alpha: number): number {
  const a = alpha <= 0 ? 0 : alpha >= 255 ? 255 : Math.round(alpha);
  return scale4((color | OPAQUE) >>> 0, a);
}

/** Draws one premultiplied color over n pixels. */
function overRun(px: Uint32Array, from: number, n: number, src: number): void {
  const c = src | 0;
  const k = 255 - (c >>> 24);
  if (k === 0) {
    for (let i = 0; i < n; i++) px[from + i] = c;
    return;
  }
  if (c === 0) return;
  for (let i = 0; i < n; i++) {
    const p = px[from + i] | 0;
    let rb = (p & 0xff00ff) * k + 0x800080;
    let ag = ((p >>> 8) & 0xff00ff) * k + 0x800080;
    rb = ((rb + ((rb >>> 8) & 0xff00ff)) >>> 8) & 0xff00ff;
    ag = ((ag + ((ag >>> 8) & 0xff00ff)) >>> 8) & 0xff00ff;
    px[from + i] = (c + (rb | (ag << 8))) | 0;
  }
}

/** How much of the pixel at (col, row) a box w x h covers, 0 to 255, both from its top left, that's inset by t in one whose corners are r0 to r3 (Radii). */
function covered(
  col: number,
  row: number,
  w: number,
  h: number,
  t: number,
  r0: number,
  r1: number,
  r2: number,
  r3: number,
): number {
  const left = col * 2 < w;
  const outer = row * 2 < h ? (left ? r0 : r1) : left ? r3 : r2;
  const hw = w * 0.5 - t;
  const hh = h * 0.5 - t;
  if (hw <= 0 || hh <= 0) return 0;
  const r = outer > t ? outer - t : 0;
  return Math.floor(
    coverage(
      rrectDistance(col + 0.5 - w * 0.5, row + 0.5 - h * 0.5, hw, hh, r),
    ) *
      255 +
      0.5,
  );
}

/** A color for each row of what's drawn, from the clip's first on. */
let rowColors = new Uint32Array(64);

/** A color of a gradient, how opaque it is there (0-255), and where that is, from 0 to 1. */
export type GradientStop = {
  readonly at: number;
  readonly color: number;
  readonly alpha: number;
};

/** The premultiplied color at `t` (0 to 1) of a gradient. */
function gradientAt(stops: readonly GradientStop[], t: number): number {
  let k = 0;
  while (k < stops.length && stops[k].at <= t) k++;
  if (k === 0) return premultiplied(stops[0].color, stops[0].alpha);
  const a = stops[k - 1];
  const from = premultiplied(a.color, a.alpha);
  if (k === stops.length) return from;
  const b = stops[k];
  return mix(
    from,
    premultiplied(b.color, b.alpha),
    Math.round(((t - a.at) / (b.at - a.at)) * 4096),
    4096,
  );
}

/**
 * A box with everything that may shine through: inside an outline `t` pixels
 * thick of the premultiplied color `line`, a fill, one premultiplied color
 * or a gradient over the box's whole height, and on that, along the
 * outline, a line one pixel wide of the premultiplied color `inner` (0:
 * none). Each covers its part of a pixel at the corners, beside the others.
 */
export function panel(
  x: number,
  y: number,
  w: number,
  h: number,
  radii: Radii,
  fillWith: number | readonly GradientStop[],
  t: number,
  line: number,
  inner: number,
): void {
  const wd = coord(w);
  const ht = coord(h);
  if (wd <= 0 || ht <= 0 || !clipped(x, y, wd, ht)) return;
  const top = coord(y) - oy;
  const n = ry1 - ry0;
  if (rowColors.length < n) rowColors = new Uint32Array(n);
  if (typeof fillWith === "number") rowColors.fill(fillWith, 0, n);
  else if (fillWith.length === 0) rowColors.fill(0, 0, n);
  else
    for (let i = 0; i < n; i++)
      rowColors[i] = gradientAt(
        fillWith,
        (ry0 + i - top) / (ht > 1 ? ht - 1 : 1),
      );
  panelRows(
    pixels,
    tw,
    rx0,
    ry0,
    rx1,
    ry1,
    coord(x) - ox,
    top,
    wd,
    ht,
    radius(coord(radii[0]), wd, ht),
    radius(coord(radii[1]), wd, ht),
    radius(coord(radii[2]), wd, ht),
    radius(coord(radii[3]), wd, ht),
    Math.max(0, coord(t)),
    rowColors,
    line >>> 0,
    inner >>> 0,
  );
  touched(rx0, ry0, rx1, ry1);
}

function panelRows(
  px: Uint32Array,
  stride: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x: number,
  y: number,
  w: number,
  h: number,
  r0: number,
  r1: number,
  r2: number,
  r3: number,
  t: number,
  colors: Uint32Array,
  line: number,
  inner: number,
): void {
  const rim = inner === 0 ? t : t + 1;
  const innerAlpha = inner >>> 24;
  for (let row = y0; row < y1; row++) {
    const base = row * stride;
    const ry = row - y;
    const fill = colors[row - y0] >>> 0;
    // The columns at the row's ends that aren't as those between them.
    const l = ry < r0 ? r0 : ry >= h - r3 ? r3 : 0;
    const r = ry < r1 ? r1 : ry >= h - r2 ? r2 : 0;
    let from = x + (l > rim ? l : rim);
    let to = x + w - (r > rim ? r : rim);
    if (from > x1) from = x1;
    if (from < x0) from = x0;
    if (to > x1) to = x1;
    if (to < from) to = from;
    let between = fill;
    if (ry < t || ry >= h - t) between = line;
    else if (ry < rim || ry >= h - rim)
      between = (inner + scale4(fill, 255 - innerAlpha)) >>> 0;
    if (to > from) overRun(px, base + from, to - from, between);
    for (let col = x0; col < x1; col++) {
      if (col === from) {
        col = to;
        if (col >= x1) break;
      }
      const rx = col - x;
      const co = covered(rx, ry, w, h, 0, r0, r1, r2, r3);
      if (co === 0) continue;
      const ci = t === 0 ? co : covered(rx, ry, w, h, t, r0, r1, r2, r3);
      const cf = rim === t ? ci : covered(rx, ry, w, h, rim, r0, r1, r2, r3);
      // Of 255: the outline, the line inside it, and the fill, also where that line lets it through.
      const edge = ci < co ? co - ci : 0;
      const lit = cf < ci ? ci - cf : 0;
      const c =
        scale4(line, edge) +
        scale4(inner, lit) +
        scale4(fill, ci - Math.floor((lit * innerAlpha + 127) / 255));
      px[base + col] = c + scale4(px[base + col], 255 - (c >>> 24));
    }
  }
}

/**
 * A soft light in the box at (x, y), w x h, inset by `t` from one with the
 * corners `radii`: an ellipse around (cx, cy), rx and ry from its middle to
 * its edge, `alpha` (0-255) of `color` there and fading out smoothly; `flat`:
 * nearly as bright over half of the way, and only then fading.
 */
export function glow(
  x: number,
  y: number,
  w: number,
  h: number,
  radii: Radii,
  t: number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  color: number,
  alpha: number,
  flat = false,
): void {
  const wd = coord(w);
  const ht = coord(h);
  const T = Math.max(0, coord(t));
  if (rx <= 0 || ry <= 0 || alpha <= 0) return;
  if (!clipped(coord(x) + T, coord(y) + T, wd - 2 * T, ht - 2 * T)) return;
  glowRows(
    pixels,
    tw,
    rx0,
    ry0,
    rx1,
    ry1,
    coord(x) - ox,
    coord(y) - oy,
    wd,
    ht,
    radius(coord(radii[0]), wd, ht),
    radius(coord(radii[1]), wd, ht),
    radius(coord(radii[2]), wd, ht),
    radius(coord(radii[3]), wd, ht),
    T,
    cx - ox,
    cy - oy,
    rx,
    ry,
    (color | OPAQUE) >>> 0,
    Math.min(255, alpha),
    flat ? 1 : 0,
  );
  touched(rx0, ry0, rx1, ry1);
}

function glowRows(
  px: Uint32Array,
  stride: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x: number,
  y: number,
  w: number,
  h: number,
  r0: number,
  r1: number,
  r2: number,
  r3: number,
  t: number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  color: number,
  alpha: number,
  flat: number,
): void {
  for (let row = y0; row < y1; row++) {
    const v = (row + 0.5 - cy) / ry;
    const above = 1 - v * v;
    if (above <= 0) continue;
    const reach = rx * Math.sqrt(above);
    const from = Math.max(x0, Math.floor(cx - reach));
    const to = Math.min(x1, Math.ceil(cx + reach));
    const line = row - y;
    const l = line < r0 ? r0 : line >= h - r3 ? r3 : 0;
    const r = line < r1 ? r1 : line >= h - r2 ? r2 : 0;
    const base = row * stride;
    for (let col = from; col < to; col++) {
      const u = (col + 0.5 - cx) / rx;
      const inside = above - u * u;
      if (inside <= 0) continue;
      const f = flat === 1 ? inside * (2 - inside) : inside;
      let a = Math.floor(f * f * alpha + 0.5);
      if (col < x + l || col >= x + w - r)
        a = Math.floor(
          (a * covered(col - x, line, w, h, t, r0, r1, r2, r3) + 127) / 255,
        );
      if (a === 0) continue;
      px[base + col] = scale4(color, a) + scale4(px[base + col], 255 - a);
    }
  }
}

/** Makes what the box covers transparent again, its corners cut as they're rounded: glass is there, and not the shadow it casts. */
export function cutOut(
  x: number,
  y: number,
  w: number,
  h: number,
  radii: Radii,
): void {
  const wd = coord(w);
  const ht = coord(h);
  if (wd <= 0 || ht <= 0 || !clipped(x, y, wd, ht)) return;
  const X = coord(x) - ox;
  const Y = coord(y) - oy;
  const [r0, r1, r2, r3] = radii.map((r) => radius(coord(r), wd, ht));
  for (let row = ry0; row < ry1; row++) {
    const line = row - Y;
    const l = line < r0 ? r0 : line >= ht - r3 ? r3 : 0;
    const r = line < r1 ? r1 : line >= ht - r2 ? r2 : 0;
    const base = row * tw;
    const from = Math.max(rx0, Math.min(rx1, X + l));
    const to = Math.max(from, Math.min(rx1, X + wd - r));
    pixels.fill(0, base + from, base + to);
    for (let col = rx0; col < rx1; col++) {
      if (col === from) {
        col = to;
        if (col >= rx1) break;
      }
      const c = covered(col - X, line, wd, ht, 0, r0, r1, r2, r3);
      pixels[base + col] = scale4(pixels[base + col], 255 - c);
    }
  }
  touched(rx0, ry0, rx1, ry1);
}

// ---------------------------------------------------------------- glass

let glassLine = new Uint32Array(0);

/** A part of the screen: [x0, x1) x [y0, y1). */
export type GlassArea = { x0: number; y0: number; x1: number; y1: number };

/**
 * Turns what's in the target into glass in `areas` (screen coordinates,
 * apart from each other and inside the clip and the target), with what's
 * around them for as far as the glass's blur reaches (glassReach). The glass
 * is the box (x, y, w, h), its corners rounded by its radius, and drawn at
 * `opacity` (0-255). The screen's W x H, whose edges the blur stops at.
 */
export function backdrop(
  g: Glass,
  x: number,
  y: number,
  w: number,
  h: number,
  opacity: number,
  areas: GlassArea[],
  W: number,
  H: number,
): void {
  const R = radius(coord(g.radius), w, h);
  const parts: GlassPart[] = [];
  for (const a of areas)
    parts.push(glassPart(g, pixels, tw, ox, oy, W, H, a.x0, a.y0, a.x1, a.y1));
  for (const p of parts) {
    const n = p.x1 - p.x0;
    if (glassLine.length < n) glassLine = new Uint32Array(n);
    const out = glassLine;
    glassRows(g, p, W, H, out, (row) => {
      const at = (row - oy) * tw - ox + p.x0;
      const line = row - y;
      const corner = line < R || line >= h - R ? R : 0;
      if (opacity >= 255 && corner === 0) {
        copyRow(pixels, at, out, 0, n);
        return;
      }
      const from = Math.min(n, Math.max(0, x + corner - p.x0));
      const to = Math.max(from, Math.min(n, x + w - corner - p.x0));
      const mixed = (i: number): void => {
        const c = covered(p.x0 + i - x, line, w, h, 0, R, R, R, R);
        const o = opacity >= 255 ? c : Math.floor((c * opacity + 127) / 255);
        pixels[at + i] = over(pixels[at + i], out[i], o);
      };
      for (let i = 0; i < from; i++) mixed(i);
      if (opacity >= 255) copyRow(pixels, at + from, out, from, to - from);
      else fadedRow(pixels, at + from, out, from, to - from, opacity);
      for (let i = to; i < n; i++) mixed(i);
    });
    touched(p.x0 - ox, p.y0 - oy, p.x1 - ox, p.y1 - oy);
  }
}

/** Copies w x h pixels at (x, y) of the screen from a surface whose top left is at (sx, sy) there to the target. */
export function copyFrom(
  s: Surface,
  sx: number,
  sy: number,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  if (!clipped(x, y, w, h)) return;
  for (let row = ry0; row < ry1; row++)
    copyRow(
      pixels,
      row * tw + rx0,
      s.pixels,
      (row + oy - sy) * s.width + rx0 + ox - sx,
      rx1 - rx0,
    );
  touched(rx0, ry0, rx1, ry1);
}

/** What was drawn on the current screen since the last present needn't be presented: a compositor shows it. */
export function discard(): void {
  dirty.fill(0);
}

/** Whether s is the framebuffer's screen. */
export function isFramebuffer(s: Screen): boolean {
  return s === fbScreen;
}

/**
 * The soft shadow of a box with corners of radius `r`, cast `dy` pixels down:
 * `alpha` (0-255) of black, fading out over `depth` pixels around it
 * (smoothly, like a blur). Pixels the box itself covers, clear of its corners,
 * are left alone: the opaque box drawn on top hides them anyway.
 */
export function shadow(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  depth: number,
  dy: number,
  alpha: number,
): void {
  const wd = coord(w);
  const ht = coord(h);
  const d = coord(depth);
  let a = alpha >>> 0;
  if (a > 255) a = 255;
  if (wd <= 0 || ht <= 0 || d <= 0 || !a) return;
  const R = radius(coord(r), wd, ht);
  let down = coord(dy);
  if (down < 0) down = 0;
  if (!clipped(coord(x) - d, coord(y) + down - d, wd + 2 * d, ht + 2 * d))
    return;
  const X = coord(x) - ox;
  const Y = coord(y) - oy;
  shadowRows(
    pixels,
    tw,
    rx0,
    ry0,
    rx1,
    ry1,
    X,
    Y + down,
    wd,
    ht,
    R,
    d,
    a,
    X + R,
    X + wd - R,
    Y + down + R,
    Y + ht - R,
  );
  touched(rx0, ry0, rx1, ry1);
}

function shadowRows(
  px: Uint32Array,
  stride: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  depth: number,
  alpha: number,
  skipX0: number,
  skipX1: number,
  skipY0: number,
  skipY1: number,
): void {
  const hw = w * 0.5;
  const hh = h * 0.5;
  const cx = x + hw;
  const cy = y + hh;
  const span = depth * 1.5;
  for (let row = y0; row < y1; row++) {
    const base = row * stride;
    const py = row + 0.5 - cy;
    const qy = Math.abs(py) - (hh - r);
    // Columns [skipX0, skipX1) of the rows the box covers are skipped.
    const skip = row >= skipY0 && row < skipY1 ? 1 : 0;
    const end = skip ? Math.max(x0, Math.min(x1, skipX0)) : x1;
    for (let pass = 0; pass < 2; pass++) {
      const from = pass === 0 ? x0 : skip ? Math.max(x0, skipX1) : x1;
      const to = pass === 0 ? end : x1;
      for (let col = from; col < to; col++) {
        const qx = Math.abs(col + 0.5 - cx) - (hw - r);
        const dist =
          qx <= 0 || qy <= 0
            ? Math.max(qx, qy) - r
            : Math.sqrt(qx * qx + qy * qy) - r;
        // 1 from depth/2 inside the edge, 0 from depth outside, smoothstep between.
        const s = Math.min(Math.max((depth - dist) / span, 0), 1);
        const a = Math.floor(s * s * (3 - 2 * s) * alpha + 0.5);
        if (a !== 0) {
          // The pixel mixed with opaque black at a/255.
          const p = px[base + col] >>> 0;
          const u = 255 - a;
          const al = Math.floor(((p >>> 24) * u + 255 * a + 127) / 255);
          const rr = Math.floor((((p >>> 16) & 255) * u + 127) / 255);
          const gg = Math.floor((((p >>> 8) & 255) * u + 127) / 255);
          const bb = Math.floor(((p & 255) * u + 127) / 255);
          px[base + col] = (al << 24) | (rr << 16) | (gg << 8) | bb;
        }
      }
    }
  }
}

/** Windows 95's icons (kernel/icons), in the order of platform/fb.c's ICON_FILES. */
export const ICONS = [
  "msdos",
  "notepad",
  "calculator",
  "minesweeper",
  "sysmon",
  "chip",
  "package",
  "fonts",
  "settings",
  "help",
  "programs",
  "shutdown",
  "paint",
  "pipes",
  // A Doom icon from 1994 (idgames graphics/doomicon.zip): 32x32 only
  "doom",
  // Internet Explorer 5.5's (iexplore.exe's first icon): 16 colors, 16x16 and 32x32
  "ie",
  // Device Manager's device classes (Windows 98's, the same pictures as 95's)
  "dev_computer",
  "dev_cdrom",
  "dev_disk",
  "dev_display",
  "dev_monitor",
  "dev_floppy",
  "dev_hdc",
  "dev_keyboard",
  "dev_modem",
  "dev_mouse",
  "dev_network",
  "dev_ports",
  "dev_printer",
  "dev_scsi",
  "dev_sound",
  "dev_system",
  "dev_usb",
  "dev_hid",
  "dev_processor",
  "dev_infrared",
  "dev_pcmcia",
  "dev_other",
  // Windows 98's volume applet and Volume Control (win95-winxp_icons: w98_loudspeaker_rays, w98_loudspeaker_muted, w98_mixer_sound)
  "speaker",
  "speaker_muted",
  "mixer",
  // Files, places and people (shell/art.ts). Windows 95's shell32 (folder, folder_open, file,
  // program_file, disk, script_file: an MS-DOS batch file's, shortcut: the arrow of a link), and
  // Windows 98's: keys (Passwords), users (Users), user and admin (the address book's and Users'
  // with a key), no, text_file (Notepad's), picture_file (Paint's), video_file (Media Player's),
  // sound_file (Sound Recorder's), home (the address book's house)
  "keys",
  "users",
  "user",
  "admin",
  "no",
  "folder",
  "folder_open",
  "file",
  "text_file",
  "script_file",
  "picture_file",
  "video_file",
  "sound_file",
  "program_file",
  "disk",
  "home",
  "shortcut",
  // Windows 95's Recycle Bin, empty and full (shell32's; win95-winxp_icons: w95_32, w95_33)
  "recycle_empty",
  "recycle_full",
  // Windows 98's Dial-Up Networking (win95-winxp_icons): its folder (w98_directory_dial-up_networking),
  // a connection (w98_conn_dialup), Make New Connection (w98_internet_connection_wiz), and the tray's
  // two computers, their screens lit as bytes go out (left) and come in (right): w98_conn_pcs_*
  "dialup",
  "dialup_conn",
  "dialup_new",
  "dialup_idle",
  "dialup_tx",
  "dialup_rx",
  "dialup_both",
  // Windows 98's expansion board (win95-winxp_icons: w98_expansion_board): GPUInfo's
  "graphics_card",
  // Windows 98's joystick (win95-winxp_icons: w98_joystick): Chromeball's
  "joystick",
  // Windows 98's flag, which is 95's (win95-winxp_icons: w98_windows): Switch to W95's
  "windows_flag",
  // Windows 7's, for the aero look (shell/aero/icons.ts says which stands for which), unchanged:
  // its DLLs' own (imageres, shell32, netcenter, pnidui, SndVolSSO, ActionCenter), as
  // github.com/FadeMind/W-ICO, github.com/Visnalize/resources and github.com/Alfly-Alyx/shell64.dll
  // have them; the last has each one's fingerprint, by which they were checked. Programs' and
  // devices' are from the first two. The start orb is explorer.exe's picture of it, at rest, under
  // the pointer and pressed (github.com/Win761/Windows-7-skin), the calculator is from
  // github.com/elated-emu/KDE-Win7-Icons, and the flag, on its orb, from
  // github.com/B00merang-Artwork/Windows-7: PNGs, put into .ico files with their pixels as they were
  // mIRC's is mIRC 7.86's own (mirc.exe's first)
  // Internet Explorer's home and page are the ieframe.dll's (100 and 110), and its globe the
  // inetcpl.cpl's (1313), of Internet Explorer 8 (IE8-WindowsXP-x86-ENU.exe, download.microsoft.com)
  "aero_calculator",
  "aero_card",
  "aero_cdrom",
  "aero_chess",
  "aero_chip",
  "aero_computer",
  "aero_connection",
  "aero_connection_new",
  "aero_console",
  "aero_control_panel",
  "aero_cross",
  "aero_desktop",
  "aero_devices",
  "aero_disk",
  "aero_display",
  "aero_downloads",
  "aero_error",
  "aero_explorer",
  "aero_file",
  "aero_flag",
  "aero_floppy",
  "aero_folder",
  "aero_folder_open",
  "aero_fonts",
  "aero_games",
  "aero_go",
  "aero_help",
  "aero_ie",
  "aero_ie_globe",
  "aero_ie_home",
  "aero_ie_page",
  "aero_info",
  "aero_infrared",
  "aero_key",
  "aero_keyboard",
  "aero_library_documents",
  "aero_library_music",
  "aero_library_pictures",
  "aero_library_videos",
  "aero_media",
  "aero_minesweeper",
  "aero_mirc",
  "aero_modem",
  "aero_monitor",
  "aero_mouse",
  "aero_music_cd",
  "aero_network",
  "aero_network_connections",
  "aero_no",
  "aero_notepad",
  "aero_package",
  "aero_paint",
  "aero_performance",
  "aero_personalization",
  "aero_picture_file",
  "aero_pictures",
  "aero_plug",
  "aero_power",
  "aero_powershell",
  "aero_preview_pane",
  "aero_printer",
  "aero_program",
  "aero_recycle_empty",
  "aero_recycle_full",
  "aero_refresh",
  "aero_screensaver",
  "aero_script_file",
  "aero_search",
  "aero_shield",
  "aero_shortcut",
  "aero_sound_file",
  "aero_sound_off",
  "aero_sound_on",
  "aero_speaker",
  "aero_speakers",
  "aero_star",
  "aero_start_orb",
  "aero_start_orb_hot",
  "aero_start_orb_pressed",
  "aero_system_disk",
  "aero_system_sounds",
  "aero_text_file",
  "aero_tray_flag",
  "aero_tray_flag_alert",
  "aero_tray_network",
  "aero_tray_network_limited",
  "aero_tray_network_none",
  "aero_tray_speaker_0",
  "aero_tray_speaker_1",
  "aero_tray_speaker_2",
  "aero_tray_speaker_3",
  "aero_tray_speaker_muted",
  "aero_tray_speaker_none",
  "aero_usb",
  "aero_user",
  "aero_user_folder",
  "aero_users",
  "aero_video_file",
  "aero_view_details",
  "aero_view_icons",
  "aero_view_list",
  "aero_warning",
  "aero_wmp_library",
  "aero_wmp_music",
  "aero_wmp_pictures",
  "aero_wmp_playlist",
  "aero_wmp_videos",
] as const;
export type IconName = (typeof ICONS)[number];

const rd16 = (f: Uint8Array, p: number): number => f[p] | (f[p + 1] << 8);
const rd32 = (f: Uint8Array, p: number): number =>
  (rd16(f, p) | (rd16(f, p + 2) << 16)) >>> 0;

/**
 * The n x n image of an .ico (a BMP one: an XOR bitmap of 1, 4, 8, 24 or 32
 * bits a pixel, bottom-up, then a 1-bit AND mask, set where it's
 * transparent), premultiplied 0xAARRGGBB, preferring 16 colors, as Windows
 * 95 would show it; null if the file has none.
 */
function decodeIcon(f: Uint8Array, n: number): Uint32Array | null {
  const size = f.length;
  if (size < 6 || rd16(f, 2) !== 1) return null;
  const count = rd16(f, 4);
  let best = 0;
  let bestOff = 0;
  let bestScore = 0;
  for (let i = 0; i < count && 6 + 16 * (i + 1) <= size; i++) {
    const e = 6 + 16 * i;
    const off = rd32(f, e + 12);
    if (f[e] !== n || f[e + 1] !== n || off + 40 > size || rd32(f, off) < 40)
      continue; // wrong size, or a PNG
    const bpp = rd16(f, off + 14);
    const score = bpp === 4 ? 100 : bpp <= 8 ? 50 + bpp : bpp;
    if (rd32(f, off + 16) !== 0) continue; // compressed
    if (score > bestScore) {
      bestScore = score;
      best = bpp;
      bestOff = off;
    }
  }
  if (!bestScore) return null;
  const bpp = best;
  let colors = rd32(f, bestOff + 32);
  if (bpp <= 8 && !colors) colors = 1 << bpp;
  if (bpp > 8) colors = 0;
  const pal = bestOff + rd32(f, bestOff);
  const xor = pal + colors * 4;
  const xstride = Math.floor((n * bpp + 31) / 32) * 4;
  const astride = Math.floor((n + 31) / 32) * 4;
  const and = xor + xstride * n;
  if (and + astride * n > size) return null;
  let alpha = false; // a 32-bit image with an alpha channel ignores the mask
  if (bpp === 32)
    for (let i = 0; i < n * n && !alpha; i++) alpha = f[xor + i * 4 + 3] !== 0;
  const out = new Uint32Array(n * n);
  for (let y = 0; y < n; y++) {
    const xr = xor + xstride * (n - 1 - y);
    const ar = and + astride * (n - 1 - y);
    for (let x = 0; x < n; x++) {
      let c: number;
      let a = 255;
      if (bpp <= 8) {
        const idx =
          (f[xr + Math.floor((x * bpp) / 8)] >> (8 - bpp - ((x * bpp) % 8))) &
          ((1 << bpp) - 1);
        c = pal + 4 * (idx < colors ? idx : 0);
      } else {
        c = xr + x * (bpp / 8);
        if (alpha) a = f[c + 3];
      }
      if (!alpha && (f[ar + (x >> 3)] >> (7 - (x & 7))) & 1) a = 0;
      const premul = (v: number): number => Math.floor((v * a) / 255);
      out[y * n + x] =
        (a << 24) |
        (premul(f[c + 2]) << 16) |
        (premul(f[c + 1]) << 8) |
        premul(f[c]);
    }
  }
  return out;
}

/** Decoded strikes: [16x16, 32x32] per icon; undefined until decoded, null if missing. */
const strikes: (Uint32Array | null | undefined)[][] = ICONS.map(() => [
  undefined,
  undefined,
]);

function strike(id: number, big: number): Uint32Array | null {
  let s = strikes[id][big];
  if (s === undefined) {
    const file = fbIconFile(id);
    s = file === undefined ? null : decodeIcon(file, big ? 32 : 16);
    if (s === null && !big) {
      // A 32x32-only icon (Windows 3.1's, like DOOM.ICO): every other pixel.
      const s32 = strike(id, 1);
      if (s32 !== null) {
        s = new Uint32Array(16 * 16);
        for (let y = 0; y < 16; y++)
          for (let x = 0; x < 16; x++) s[y * 16 + x] = s32[y * 64 + x * 2];
      }
    }
    strikes[id][big] = s;
  }
  return s;
}

/**
 * An icon's n x n image (16 or 32) as a surface of its own, premultiplied; a
 * 32x32-only icon's 16x16 is every other pixel. Shared: never draw into it.
 */
export function iconImage(name: IconName, n: 16 | 32): Surface | null {
  const id = ICONS.indexOf(name);
  const px = id < 0 ? null : strike(id, n === 32 ? 1 : 0);
  return px === null ? null : { pixels: px, width: n, height: n };
}

/** The channels of premultiplied c scaled by k/255 (as fb.c's scale4). */
function scale4(c: number, k: number): number {
  let rb = (c & 0x00ff00ff) * k + 0x00800080;
  let ag = ((c >>> 8) & 0x00ff00ff) * k + 0x00800080;
  rb = ((rb + ((rb >>> 8) & 0x00ff00ff)) >>> 8) & 0x00ff00ff;
  ag = ((ag + ((ag >>> 8) & 0x00ff00ff)) >>> 8) & 0x00ff00ff;
  return ((ag << 8) | rb) >>> 0;
}

/**
 * Draws strike `src` (n x n, scaled up k times, its top left at target (sx, sy))
 * over [x0, x1) x [y0, y1) of the target; with `select`, every other pixel
 * (by screen parity) is that color instead.
 */
function iconRows(
  dst: Uint32Array,
  stride: number,
  src: Uint32Array,
  n: number,
  k: number,
  sx: number,
  sy: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  parity: number,
  selected: number,
  sel: number,
): void {
  for (let y = y0; y < y1; y++) {
    const srow = Math.floor((y - sy) / k) * n;
    const row = y * stride;
    for (let x = x0; x < x1; x++) {
      let c = src[srow + Math.floor((x - sx) / k)] >>> 0;
      let a = c >>> 24;
      if (a === 0) continue;
      if (selected && (y + x + parity) & 1) {
        c = sel;
        a = 255;
      }
      dst[row + x] = a === 255 ? c : c + scale4(dst[row + x], 255 - a);
    }
  }
}

/**
 * Draws an icon centered in the size x size square at (x, y): its 32x32 image
 * from 32 pixels up, else its 16x16 one, scaled up by a whole factor (16 and 32
 * are pixel for pixel); `select` dithers it with that color, as Windows shows
 * a selected icon.
 */
export function icon(
  name: IconName,
  x: number,
  y: number,
  size: number,
  select?: number,
): void {
  const id = ICONS.indexOf(name);
  const sz = coord(size);
  if (WIDTH === 0 || id < 0 || sz <= 0) return;
  const big = sz >= 32 ? 1 : 0;
  let n = big ? 32 : 16;
  let k = Math.floor(sz / n) > 0 ? Math.floor(sz / n) : 1;
  let px = strike(id, big);
  if (px === null) {
    // Only the other strike: drawn at its size.
    px = strike(id, 1 - big);
    if (px === null) return;
    n = big ? 16 : 32;
    k = 1;
  }
  const side = n * k;
  const off = ((sz - side) / 2) | 0; // truncated, as C divides
  if (!clipped(coord(x) + off, coord(y) + off, side, side)) return;
  const sx = coord(x) - ox + off;
  const sy = coord(y) - oy + off;
  const selected = select !== undefined;
  iconRows(
    pixels,
    tw,
    px,
    n,
    k,
    sx,
    sy,
    rx0,
    ry0,
    rx1,
    ry1,
    (ox + oy) & 1,
    selected ? 1 : 0,
    selected ? (select | OPAQUE) >>> 0 : 0,
  );
  touched(rx0, ry0, rx1, ry1);
}

// ---------------------------------------------------------------- images

function imageRows(
  dst: Uint32Array,
  stride: number,
  src: Uint32Array,
  sw: number,
  sh: number,
  k: number,
  ix: number,
  iy: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): void {
  for (let y = y0; y < y1; y++) {
    const srow = (Math.floor((y - iy) / k) % sh) * sw;
    const row = y * stride;
    const first = Math.floor((x0 - ix) / k);
    if (k === 1 && x1 - x0 >= WHOLE) {
      const s = srow + (first % sw);
      if ((first % sw) + x1 - x0 <= sw && opaqueRow(src, s, x1 - x0)) {
        copyRow(dst, row + x0, src, s, x1 - x0);
        continue;
      }
    }
    let sub = x0 - ix - first * k;
    let sx = first % sw;
    for (let x = x0; x < x1; x++) {
      const c = src[srow + sx] >>> 0;
      const a = c >>> 24;
      if (a === 255) dst[row + x] = c;
      else if (a !== 0) dst[row + x] = c + scale4(dst[row + x], 255 - a);
      sub++;
      if (sub === k) {
        sub = 0;
        sx++;
        if (sx === sw) sx = 0;
      }
    }
  }
}

/**
 * Draws a surface (premultiplied pixels, blended over what is there) with
 * its top left at (x, y), each pixel a `scale` x `scale` square, inside the
 * rectangle (x, y, w, h): only once, or repeated to fill it (`tile`).
 */
export function image(
  s: Surface,
  x: number,
  y: number,
  w: number,
  h: number,
  scale = 1,
  tile = false,
): void {
  const k = Math.max(1, coord(scale));
  const cw = tile ? coord(w) : Math.min(coord(w), s.width * k);
  const ch = tile ? coord(h) : Math.min(coord(h), s.height * k);
  if (!clipped(x, y, cw, ch)) return;
  imageRows(
    pixels,
    tw,
    s.pixels,
    s.width,
    s.height,
    k,
    coord(x) - ox,
    coord(y) - oy,
    rx0,
    ry0,
    rx1,
    ry1,
  );
  touched(rx0, ry0, rx1, ry1);
}

/** Opaque 0xRRGGBB, for a surface's pixels. */
export const opaque = (rgb: number): number =>
  ((rgb & 0xffffff) | OPAQUE) >>> 0;
/** A cursor pixel that inverts what is under it. */
export const INVERT = 0x00ffffff;

/**
 * A surface from pixel art: one string a row, a character a pixel, looked up
 * in `colors` (0xRRGGBB, or INVERT); characters not in it are transparent.
 */
export function bitmap(
  rows: string[],
  colors: Record<string, number>,
): Surface {
  const height = rows.length;
  let width = 1;
  for (const r of rows) if (r.length > width) width = r.length;
  const out = new Uint32Array(width * height);
  for (let y = 0; y < height; y++) {
    const r = rows[y];
    for (let x = 0; x < r.length; x++) {
      const c = colors[r[x]];
      if (c !== undefined)
        out[y * width + x] = c === INVERT ? INVERT : opaque(c);
    }
  }
  return { pixels: out, width, height };
}

/** A mouse pointer: an image (at most 32 x 32) and the pixel in it that points. */
export type Cursor = Surface & { hotX: number; hotY: number };

/** The arrow, the pointer when no cursor is set: fb.c's (Windows 9x's: X black, o white), for a display that draws the pointer itself. */
export const ARROW: Cursor = ((): Cursor => {
  const rows = [
    "X          ",
    "XX         ",
    "XoX        ",
    "XooX       ",
    "XoooX      ",
    "XooooX     ",
    "XoooooX    ",
    "XooooooX   ",
    "XoooooooX  ",
    "XooooooooX ",
    "XoooooXXXXX",
    "XooXooX    ",
    "XoX XooX   ",
    "XX  XooX   ",
    "X    XooX  ",
    "     XooX  ",
    "      XooX ",
    "      XooX ",
    "       XX  ",
  ];
  const width = rows[0].length;
  const pixels = new Uint32Array(width * rows.length);
  // (Not bitmap(): its white would be INVERT.)
  for (let y = 0; y < rows.length; y++)
    for (let x = 0; x < width; x++) {
      const ch = rows[y][x];
      pixels[y * width + x] =
        ch === "X" ? 0xff000000 : ch === "o" ? 0xffffffff : 0;
    }
  return { pixels, width, height: rows.length, hotX: 0, hotY: 0 };
})();

/** Makes the mouse pointer this cursor (undefined: the arrow). */
export function setCursor(c: Cursor | undefined): void {
  if (c === current.cursor) return;
  current.cursor = c;
  if (offscreen !== null) {
    offscreen.cursor(c);
    return;
  }
  if (WIDTH === 0) return;
  fbCursorNow = c;
  if (c === undefined) fbCursorImage();
  else fbCursorImage(c.pixels, c.width, c.height, c.hotX, c.hotY);
  hooks.cursor?.(c);
  flush();
}

// ---------------------------------------------------------------- checking repaints

// snapshot() saves the back buffer and what waits to be presented; compare()
// compares the back buffer with it, puts it back and says where they differ.
// In between, the renderer repaints everything: a pixel that comes out
// different was left stale by an incremental repaint.
let saved: Uint32Array | null = null;
const savedDirty = new Int32Array(4);

/** Saves the back buffer (and what waits to be presented) for `compare`. */
export function snapshot(): void {
  if (WIDTH === 0) return;
  if (saved === null || saved.length !== back.length)
    saved = new Uint32Array(back.length);
  saved.set(back);
  savedDirty.set(dirty);
}

// The bounding box diffRows found, [dx0, dx1) x [dy0, dy1).
let dx0 = 0;
let dy0 = 0;
let dx1 = 0;
let dy1 = 0;

/** How many pixels of a and b differ by more than `tol` in a color channel; their box goes to dx0..dy1. */
function diffRows(
  a: Uint32Array,
  b: Uint32Array,
  w: number,
  h: number,
  tol: number,
): number {
  let count = 0;
  let x0 = w;
  let y0 = h;
  let x1 = 0;
  let y1 = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = a[row + x] | 0;
      const q = b[row + x] | 0;
      if (((p ^ q) & 0xffffff) === 0) continue;
      const dr = ((p >>> 16) & 255) - ((q >>> 16) & 255);
      const dg = ((p >>> 8) & 255) - ((q >>> 8) & 255);
      const db = (p & 255) - (q & 255);
      if (
        (dr < 0 ? -dr : dr) <= tol &&
        (dg < 0 ? -dg : dg) <= tol &&
        (db < 0 ? -db : db) <= tol
      )
        continue;
      count++;
      if (x < x0) x0 = x;
      if (x >= x1) x1 = x + 1;
      if (y < y0) y0 = y;
      if (y >= y1) y1 = y + 1;
    }
  }
  dx0 = x0;
  dy0 = y0;
  dx1 = x1;
  dy1 = y1;
  return count;
}

/**
 * Where the back buffer differs from the last snapshot by more than
 * `tolerance` in a color channel (bounding box and pixel count), or
 * undefined; puts the snapshot (and what waited to be presented) back.
 */
export function compare(
  tolerance?: number,
): { x: number; y: number; w: number; h: number; pixels: number } | undefined {
  if (WIDTH === 0 || saved === null) return undefined;
  const count = diffRows(
    back,
    saved,
    WIDTH,
    HEIGHT,
    tolerance === undefined ? 0 : coord(tolerance),
  );
  back.set(saved);
  dirty.set(savedDirty);
  return count === 0
    ? undefined
    : { x: dx0, y: dy0, w: dx1 - dx0, h: dy1 - dy0, pixels: count };
}

/** A rectangle outline `t` pixels thick. */
export function frame(
  x: number,
  y: number,
  w: number,
  h: number,
  t: number,
  color: number,
): void {
  fill(x, y, w, t, color);
  fill(x, y + h - t, w, t, color);
  fill(x, y + t, t, h - 2 * t, color);
  fill(x + w - t, y + t, t, h - 2 * t, color);
}

/**
 * A window's edge drawn from a measured corner: Windows 11's rounded corners
 * and translucent one-pixel border (shell/fluent.ts has the numbers). The
 * tile is the top left corner, size x size, row by row: `mask` is how much
 * of each pixel the window's content covers (0-255), `ring` the border's
 * premultiplied gray there, its alpha ring * ringAlpha / 256. The other
 * corners are the tile mirrored, and the straight edges between them the
 * tile's last ring pixel.
 */
export type FrameTile = {
  size: number;
  mask: Uint8Array;
  ring: Uint8Array;
  ringAlpha: number;
};

// What was under the four corners before the content went over it.
let frameUnder = new Uint32Array(0);

/** Calls `f(i, x, y)` for each pixel of the four corners inside the clip: x, y in the target, i its place in the tile. */
function eachCorner(
  t: FrameTile,
  x: number,
  y: number,
  w: number,
  h: number,
  f: (k: number, i: number, x: number, y: number) => void,
): void {
  const n = t.size;
  const X = coord(x) - ox;
  const Y = coord(y) - oy;
  const W = coord(w);
  const H = coord(h);
  for (let c = 0; c < 4; c++) {
    for (let j = 0; j < n; j++) {
      const py = c < 2 ? Y + j : Y + H - 1 - j;
      if (py < cy0 || py >= cy1) continue;
      for (let i = 0; i < n; i++) {
        const px = (c & 1) === 0 ? X + i : X + W - 1 - i;
        if (px < cx0 || px >= cx1) continue;
        f(c * n * n + j * n + i, j * n + i, px, py);
      }
    }
  }
}

/** Keeps what is under a w x h window's corners at (x, y), for frameApply; call it before drawing the window's content. */
export function frameSave(
  t: FrameTile,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  if (frameUnder.length < 4 * t.size * t.size)
    frameUnder = new Uint32Array(4 * t.size * t.size);
  eachCorner(t, x, y, w, h, (k, _i, px, py) => {
    frameUnder[k] = pixels[py * tw + px];
  });
}

/** `b` over `u`, premultiplied, b's alpha a. */
function overPremul(b: number, a: number, u: number): number {
  const k = 255 - a;
  const ch = (s: number) =>
    Math.min(
      255,
      ((b >>> s) & 255) + Math.floor((((u >>> s) & 255) * k + 127) / 255),
    );
  return ((ch(24) << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)) >>> 0;
}

/** `c` mixed with `u`, c weighted m / 255 (premultiplied). */
function mixPremul(c: number, u: number, m: number): number {
  const k = 255 - m;
  const ch = (s: number) =>
    Math.floor((((c >>> s) & 255) * m + ((u >>> s) & 255) * k + 127) / 255);
  return ((ch(24) << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)) >>> 0;
}

/** The border's premultiplied pixel for ring value g. */
function ringPixel(t: FrameTile, g: number): { p: number; a: number } {
  const a = Math.min(255, Math.floor((g * t.ringAlpha + 128) / 256));
  return { p: ((a << 24) | (g << 16) | (g << 8) | g) >>> 0, a };
}

/**
 * Cuts a w x h window's content at (x, y) to its rounded corners and draws
 * its border over what was under it (kept by frameSave). The content must
 * leave the outermost pixel row and column on each side alone.
 */
export function frameApply(
  t: FrameTile,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  if (!clipped(x, y, w, h)) return;
  eachCorner(t, x, y, w, h, (k, i, px, py) => {
    const g = t.ring[i];
    const r = ringPixel(t, g);
    const under = g === 0 ? frameUnder[k] : overPremul(r.p, r.a, frameUnder[k]);
    const at = py * tw + px;
    pixels[at] = mixPremul(pixels[at], under, t.mask[i]);
  });
  // The straight edges: the border over whatever is there.
  const n = t.size;
  const edge = ringPixel(t, t.ring[n - 1]);
  const X = coord(x) - ox;
  const Y = coord(y) - oy;
  const W = coord(w);
  const H = coord(h);
  const put = (px: number, py: number) => {
    if (px < cx0 || px >= cx1 || py < cy0 || py >= cy1) return;
    const at = py * tw + px;
    pixels[at] = overPremul(edge.p, edge.a, pixels[at]);
  };
  for (let px = X + n; px < X + W - n; px++) {
    put(px, Y);
    put(px, Y + H - 1);
  }
  for (let py = Y + n; py < Y + H - n; py++) {
    put(X, py);
    put(X + W - 1, py);
  }
  touched(rx0, ry0, rx1, ry1);
}

// ---------------------------------------------------------------- text

/** A font number as the text functions take it: 0 (sans) for anything but 0-23. */
function fontNumber(f: unknown): number {
  if (f === undefined) return 0;
  const d = +(f as number);
  return d >= 0 && d < 24 ? Math.trunc(d) : 0;
}

/** ToNumber, NaN as 0, clamped to +-1e9. */
function position(v: number): number {
  const d = +v;
  if (d !== d) return 0;
  return d < -1e9 ? -1e9 : d > 1e9 ? 1e9 : d;
}

function blendRows(
  px: Uint32Array,
  stride: number,
  mask: Uint8Array,
  mw: number,
  mx: number,
  my: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: number,
): void {
  const fr = (color >>> 16) & 255;
  const fg = (color >>> 8) & 255;
  const fb = color & 255;
  for (let y = y0; y < y1; y++) {
    const row = y * stride;
    const m = (y - my) * mw - mx;
    for (let x = x0; x < x1; x++) {
      const a = mask[m + x];
      if (a === 0) continue;
      if (a === 255) {
        px[row + x] = color;
        continue;
      }
      // v / 255 rounded, as integers: (t + (t >> 8) + 1) >> 8 is t / 255
      // floored for every t up to 255 * 255 + 127.
      const c = px[row + x];
      const na = 255 - a;
      let t = 255 * a + (c >>> 24) * na + 127;
      const al = (t + (t >> 8) + 1) >> 8;
      t = fr * a + ((c >>> 16) & 255) * na + 127;
      const r = (t + (t >> 8) + 1) >> 8;
      t = fg * a + ((c >>> 8) & 255) * na + 127;
      const g = (t + (t >> 8) + 1) >> 8;
      t = fb * a + (c & 255) * na + 127;
      const b = (t + (t >> 8) + 1) >> 8;
      px[row + x] = (al << 24) | (r << 16) | (g << 8) | b;
    }
  }
}

/** blendRows, of a color that's `alpha` (0-255) opaque. */
function blendSoftRows(
  px: Uint32Array,
  stride: number,
  mask: Uint8Array,
  mw: number,
  mx: number,
  my: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: number,
  alpha: number,
): void {
  for (let y = y0; y < y1; y++) {
    const row = y * stride;
    const m = (y - my) * mw - mx;
    for (let x = x0; x < x1; x++) {
      const a = Math.floor((mask[m + x] * alpha + 127) / 255);
      if (a !== 0)
        px[row + x] = scale4(color, a) + scale4(px[row + x], 255 - a);
    }
  }
}

/** Blends coverage `mask` (w x h) in color 0xRRGGBB, `alpha` (0-255) opaque, with its top left at screen (x, y), clipped. */
function blendMask(
  x: number,
  y: number,
  mask: Uint8Array,
  w: number,
  h: number,
  color: number,
  alpha: number,
): void {
  const left = x - ox;
  const top = y - oy;
  const x0 = left < cx0 ? cx0 : left;
  const y0 = top < cy0 ? cy0 : top;
  const x1 = left + w > cx1 ? cx1 : left + w;
  const y1 = top + h > cy1 ? cy1 : top + h;
  if (x0 >= x1 || y0 >= y1) return;
  if (alpha < 255) {
    blendSoftRows(
      pixels,
      tw,
      mask,
      w,
      left,
      top,
      x0,
      y0,
      x1,
      y1,
      (color | OPAQUE) >>> 0,
      alpha,
    );
    touched(x0, y0, x1, y1);
    return;
  }
  blendRows(
    pixels,
    tw,
    mask,
    w,
    left,
    top,
    x0,
    y0,
    x1,
    y1,
    (color & 0xffffff) | OPAQUE,
  );
  touched(x0, y0, x1, y1);
}

/**
 * Draws a shaped line with its start at x and top at y, the line box being
 * in `lineFont`: each part's background (undefined: none) fills the line
 * box behind its glyphs, which sit on the box's baseline in the part's color.
 */
function drawShaped(
  line: Shaped,
  x: number,
  y: number,
  lineFont: number,
  size: number,
  fgs: number[],
  bgs: (number | undefined)[],
  alpha: number,
): void {
  const m = metrics(lineFont, size);
  const g = line.glyphs;
  for (let i = 0; i < line.count; i++) {
    const o = 1 + 8 * i;
    const bg = bgs[g[o + 3]];
    if (bg === undefined || g[o + 7] <= 0) continue;
    const x0 = Math.floor(x + g[o + 4]);
    fill(x0, y, Math.ceil(x + g[o + 4] + g[o + 7]) - x0, m.lineHeight, bg);
  }
  eachGlyph(line, x, y + m.baseline, (gx, gy, mask, w, h, part) =>
    blendMask(gx, gy, mask, w, h, fgs[part], alpha),
  );
}

/** Calls `f` for each of a shaped line's glyphs that has a picture, its start at x and its baseline at y: where its coverage goes, that, and which part it's of. */
function eachGlyph(
  line: Shaped,
  x: number,
  y: number,
  f: (
    x: number,
    y: number,
    mask: Uint8Array,
    w: number,
    h: number,
    part: number,
  ) => void,
): void {
  const g = line.glyphs;
  for (let i = 0; i < line.count; i++) {
    const o = 1 + 8 * i;
    const face = g[o + 1];
    let gx = x + g[o + 4] + g[o + 5];
    if (isPixelFace(face)) gx = Math.floor(gx + 0.5); // on whole pixels, as drawn
    const px = Math.floor(gx);
    const gl = glyph(face, g[o], g[o + 2], Math.trunc((gx - px) * 4));
    if (gl.coverage === null) continue;
    const gy = y - Math.floor(Math.fround(g[o + 6] + 0.5));
    f(px + gl.x, gy + gl.y, gl.coverage, gl.w, gl.h, g[o + 3]);
  }
}

/** Draws a line of text (top at y; with bg, its line box filled behind it first); returns the x the pen ended up at. */
export function text(
  x: number,
  y: number,
  s: unknown,
  fg: number,
  bg?: number,
  size?: number,
  f?: number,
): number {
  const px = position(x);
  const sz = textSize(size);
  const fn = fontNumber(f);
  if (metrics(0, sz).face < 0) return px;
  const str = String(s);
  const line = shape([str], [fn], sz, paragraphRtl([str]));
  drawShaped(
    line,
    px,
    Math.trunc(position(y)),
    fn,
    sz,
    [(fg >>> 0) & 0xffffff],
    [bg === undefined ? undefined : (bg >>> 0) & 0xffffff],
    255,
  );
  return px + line.width;
}

/** How far `text` would advance the pen. */
export function textWidth(s: unknown, size?: number, f?: number): number {
  const sz = textSize(size);
  if (metrics(0, sz).face < 0) return 0;
  const str = String(s);
  return shape([str], [fontNumber(f)], sz, paragraphRtl([str])).width;
}

/** The height of a line of text, in whole pixels. */
export function lineHeight(size?: number, f?: number): number {
  return metrics(fontNumber(f), textSize(size)).lineHeight;
}

/** Whether `s` is a right-to-left paragraph (its first strong character is). */
export function isRtl(s: string): boolean {
  return paragraphRtl([String(s)]);
}

/** A line made of differently styled pieces, shaped, and where it goes. */
type Line = {
  shaped: Shaped;
  x: number;
  y: number;
  size: number;
  font: number;
  fgs: number[];
  bgs: (number | undefined)[];
};

/** textLine's arguments, made a line of; null if there's nothing in it. */
function lineOf(
  x: number,
  y: number,
  width: number,
  parts: unknown[],
  size?: number,
  lineFont?: number,
  rtl?: boolean,
): Line | null {
  const sz = textSize(size);
  if (metrics(0, sz).face < 0 || !Array.isArray(parts)) return null;
  const texts: string[] = [];
  const fonts: number[] = [];
  const fgs: number[] = [];
  const bgs: (number | undefined)[] = [];
  const n = Math.floor(parts.length / 4);
  for (let k = 0; k < n; k++) {
    const i = 4 * k;
    const t = parts[i];
    if (typeof t !== "string") continue;
    texts.push(t);
    fgs.push(((parts[i + 1] as number) >>> 0) & 0xffffff);
    const bg = parts[i + 2];
    bgs.push(bg === undefined ? undefined : ((bg as number) >>> 0) & 0xffffff);
    fonts.push(fontNumber(parts[i + 3]));
  }
  if (!texts.length) return null;
  const r = rtl === undefined ? paragraphRtl(texts) : !!rtl;
  const shaped = shape(texts, fonts, sz, r);
  let px = position(x);
  const w = position(width);
  if (r && shaped.width < w) px += w - shaped.width;
  return {
    shaped,
    x: px,
    y: Math.trunc(position(y)),
    size: sz,
    font: fontNumber(lineFont),
    fgs,
    bgs,
  };
}

/**
 * Draws a line of a paragraph made of differently styled pieces,
 * [text, fg, bg, font, ...] (bg undefined for none; pieces whose text isn't
 * a string are left out), shaped and bidi-reordered together in a paragraph
 * of direction `rtl` (undefined: the line's own); right-to-left lines align
 * to the right of `width`. The line box is that of `lineFont`. The letters
 * are `alpha` (0-255) opaque.
 */
export function textLine(
  x: number,
  y: number,
  width: number,
  parts: unknown[],
  size?: number,
  lineFont?: number,
  rtl?: boolean,
  alpha = 255,
): void {
  const l = lineOf(x, y, width, parts, size, lineFont, rtl);
  if (l !== null)
    drawShaped(l.shaped, l.x, l.y, l.font, l.size, l.fgs, l.bgs, alpha);
}

// What textGlow works in: a line's coverage with room around it, and sums.
let cloud = new Uint8Array(0);
let cloudToo = new Uint8Array(0);

/**
 * Averages each of n lines of `len` numbers (`step` apart, the lines `next`
 * apart) over 2b + 1 of them, what's outside counting as 0.
 */
function averageLines(
  src: Uint8Array,
  dst: Uint8Array,
  n: number,
  next: number,
  len: number,
  step: number,
  b: number,
): void {
  const all = 2 * b + 1;
  const part = Math.floor(65536 / all);
  for (let j = 0; j < n; j++) {
    const at = j * next;
    let sum = 0;
    for (let i = 0; i < b && i < len; i++) sum += src[at + i * step];
    for (let i = 0; i < len; i++) {
      if (i + b < len) sum += src[at + (i + b) * step];
      if (i > b) sum -= src[at + (i - b - 1) * step];
      dst[at + i * step] = (sum * part + 32768) >>> 16;
    }
  }
}

/**
 * The soft cloud behind a line's letters (textLine's arguments): `alpha`
 * (0-255) of `color` where they are, and fading out over `radius` pixels
 * around them. Draw it before the line, and before the others of its text.
 */
export function textGlow(
  x: number,
  y: number,
  width: number,
  parts: unknown[],
  size: number | undefined,
  lineFont: number | undefined,
  rtl: boolean | undefined,
  color: number,
  alpha: number,
  reach: number,
): void {
  const l = lineOf(x, y, width, parts, size, lineFont, rtl);
  const b = Math.min(32, Math.ceil(coord(reach) / 2));
  if (l === null || b <= 0 || alpha <= 0) return;
  const m = metrics(l.font, l.size);
  // Letters lean out of their line's box, but not by more than the cloud reaches, or they're cut.
  const left = Math.floor(l.x) - 2 * b;
  const top = l.y - 2 * b;
  const w = Math.ceil(l.shaped.width) + 4 * b + 1;
  const h = m.lineHeight + 4 * b;
  // None of it shows here.
  if (!clipped(left, top, w, h)) return;
  if (cloud.length < w * h) {
    cloud = new Uint8Array(w * h);
    cloudToo = new Uint8Array(w * h);
  }
  const mask = cloud;
  mask.fill(0, 0, w * h);
  eachGlyph(l.shaped, l.x, l.y + m.baseline, (gx, gy, src, gw, gh) => {
    const from = Math.max(0, left - gx);
    const to = Math.min(gw, left + w - gx);
    for (let j = Math.max(0, top - gy); j < gh && gy + j < top + h; j++) {
      const at = (gy + j - top) * w + gx - left;
      for (let i = from; i < to; i++) {
        const v = src[j * gw + i];
        if (v > mask[at + i]) mask[at + i] = v;
      }
    }
  });
  for (let k = 0; k < 2; k++) {
    averageLines(mask, cloudToo, h, w, w, 1, b);
    averageLines(cloudToo, mask, w, 1, h, w, b);
  }
  // Letters cover but a part of where they are: the cloud is as thick as if it were most of it.
  for (let i = 0; i < w * h; i++) {
    const v = 255 - mask[i];
    if (v === 255) continue;
    const v2 = v * v;
    mask[i] = 255 - Math.floor((v2 * v2 * v2) / (255 * 255 * 255 * 255 * 255));
  }
  blendMask(left, top, mask, w, h, color, Math.min(254, Math.round(alpha)));
}
