// The framebuffer, for the kernel's own code (./react-fb renders React on it).
//
// The drawing state is here: what drawing goes to (the back buffer, or a
// surface: an offscreen image in a Uint32Array) and the clip rectangle, both
// told to platform/fb.c, which draws text, icons and antialiased shapes into
// the same pixels. The simple primitives (fill, dither, clear) are drawn
// here, in the number-and-typed-array style the compiler turns into tight
// loops (compiler/src/codegen/typed.rs); the rest are still C.
import {
  fbBackBuffer,
  fbClip,
  fbCompare,
  fbCompose,
  fbGradient,
  fbHeight,
  fbIcon,
  fbLineHeight,
  fbPresent,
  fbRoundRect,
  fbShadow,
  fbSnapshot,
  fbTarget,
  fbText,
  fbTextDirection,
  fbTextLine,
  fbTextWidth,
  fbTouch,
  fbWidth,
} from "jsos:intrinsics";

/** The font size (pixels per em) text gets by default. */
export const DEFAULT_FONT_SIZE = 16;

export type FontFamily = "sans-serif" | "serif" | "monospace" | "pixel" | "pixel-mono";
const FAMILIES: Record<FontFamily, number> = { "sans-serif": 0, monospace: 1, serif: 2, pixel: 3, "pixel-mono": 4 };

/**
 * The number the text intrinsics take for a font: DejaVu Sans, Sans Mono or
 * Serif, or "pixel" (Wine's MS Sans Serif bitmaps: at 11-26px it draws a
 * crisp 8, 10 or 12 point strike, at other sizes DejaVu Sans) or
 * "pixel-mono" (Wine's Fixedsys, a console's 8x15 cells, at 10-20px; DejaVu
 * Sans Mono at other sizes); regular, bold, italic or bold italic.
 */
export function font(family: FontFamily, bold: boolean, italic: boolean): number {
  return (FAMILIES[family] ?? 0) * 4 + (bold ? 1 : 0) + (italic ? 2 : 0);
}
export const DEFAULT_FONT = 0;

export type Screen = { width: number; height: number };

/** The screen, or null when Limine gave no usable framebuffer. */
export function screen(): Screen | null {
  const width = fbWidth();
  return width === 0 ? null : { width, height: fbHeight() };
}

/** A gradient from `top` to `bottom` color, with rounded (antialiased) corners of radius `r`. */
export const gradient = fbGradient;
/** Draws a line of text (top at y); returns the x the pen ended up at. */
export const text = fbText;
/** How far `text` would advance the pen. */
export const textWidth = fbTextWidth;
export const lineHeight = fbLineHeight;
/** Whether `s` is a right-to-left paragraph (its first strong character is). */
export const isRtl = (s: string): boolean => fbTextDirection(s) === 1;
/**
 * Draws a line of a paragraph made of differently styled pieces,
 * [text, fg, bg, font, ...], shaped and bidi-reordered together;
 * right-to-left lines align to the right of `width`.
 */
export const textLine = fbTextLine;
export const present = fbPresent;
/** Saves the back buffer for `compare`. */
export const snapshot = fbSnapshot;
/** Where the back buffer differs from the last snapshot (by more than a tolerance), or undefined; puts the snapshot back. */
export const compare = fbCompare;

// ---------------------------------------------------------------- state

const OPAQUE = 0xff000000 | 0;
const WIDTH = fbWidth();
const HEIGHT = fbHeight();
/** The back buffer (empty without a framebuffer). */
const back: Uint32Array = fbBackBuffer() ?? new Uint32Array(0);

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

function touched(x0: number, y0: number, x1: number, y1: number): void {
  if (onScreen) fbTouch(x0, y0, x1, y1);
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
    fbTarget();
  } else {
    pixels = s.pixels;
    tw = s.width;
    th = s.height;
    ox = coord(x);
    oy = coord(y);
    onScreen = false;
    fbTarget(s.pixels, tw, th, ox, oy);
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
  fbClip(cx0, cy0, cx1, cy1);
}

/** Blends a surface over the target, its top left at (x, y), clipped. */
export function compose(s: Surface, x: number, y: number): void {
  fbCompose(s.pixels, s.width, s.height, x, y);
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

function fillRows(px: Uint32Array, stride: number, x0: number, y0: number, x1: number, y1: number, c: number): void {
  for (let y = y0; y < y1; y++) {
    const row = y * stride;
    for (let x = row + x0; x < row + x1; x++) px[x] = c;
  }
}

/** A solid rectangle (color 0xRRGGBB). */
export function fill(x: number, y: number, w: number, h: number, color: number): void {
  if (!clipped(x, y, w, h)) return;
  fillRows(pixels, tw, rx0, ry0, rx1, ry1, (color & 0xffffff) | OPAQUE);
  touched(rx0, ry0, rx1, ry1);
}

/** Makes a rectangle of the target transparent. */
export function clear(x: number, y: number, w: number, h: number): void {
  if (!clipped(x, y, w, h)) return;
  fillRows(pixels, tw, rx0, ry0, rx1, ry1, 0);
  touched(rx0, ry0, rx1, ry1);
}

function ditherRows(px: Uint32Array, stride: number, x0: number, y0: number, x1: number, y1: number, parity: number, a: number, b: number): void {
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
export function dither(x: number, y: number, w: number, h: number, a: number, b: number): void {
  if (!clipped(x, y, w, h)) return;
  ditherRows(pixels, tw, rx0, ry0, rx1, ry1, (ox + oy) & 1, (a & 0xffffff) | OPAQUE, (b & 0xffffff) | OPAQUE);
  touched(rx0, ry0, rx1, ry1);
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
] as const;
export type IconName = (typeof ICONS)[number];

/**
 * Draws an icon centered in the size x size square at (x, y): its 32x32 image
 * from 32 pixels up, else its 16x16 one, scaled up by a whole factor (16 and 32
 * are pixel for pixel); `select` dithers it with that color, as Windows shows
 * a selected icon.
 */
export function icon(name: IconName, x: number, y: number, size: number, select?: number): void {
  fbIcon(ICONS.indexOf(name), x, y, size, select);
}

/** A rectangle outline `t` pixels thick. */
export function frame(x: number, y: number, w: number, h: number, t: number, color: number): void {
  fill(x, y, w, t, color);
  fill(x, y + h - t, w, t, color);
  fill(x, y + t, t, h - 2 * t, color);
  fill(x + w - t, y + t, t, h - 2 * t, color);
}

/**
 * A rectangle with rounded, antialiased corners of radius `r`, filled with
 * `fillColor` (if given) inside a `t` pixels thick outline in `lineColor`
 * (if t > 0).
 */
export const roundRect = fbRoundRect;
/**
 * The soft shadow of a box with corners of radius `r`, cast `dy` pixels down,
 * fading out over `depth` pixels; leaves what the box covers alone.
 */
export const shadow = fbShadow;
