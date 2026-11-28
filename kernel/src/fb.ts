// The framebuffer, for the kernel's own code (./react-fb renders React on it).
// The drawing itself is in C (platform/fb.c): per-pixel loops in JS would be
// far too slow for now.
import {
  fbClip,
  fbFill,
  fbGradient,
  fbHeight,
  fbLineHeight,
  fbPresent,
  fbShade,
  fbText,
  fbTextDirection,
  fbTextLine,
  fbTextWidth,
  fbWidth,
} from "jsos:intrinsics";

/** The font size (pixels per em) text gets by default. */
export const DEFAULT_FONT_SIZE = 16;

export type FontFamily = "sans-serif" | "serif" | "monospace";
const FAMILIES: Record<FontFamily, number> = { "sans-serif": 0, monospace: 1, serif: 2 };

/**
 * The number the text intrinsics take for a font: DejaVu Sans, Sans Mono or
 * Serif, regular, bold, italic or bold italic.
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

export const fill = fbFill;
/** A vertical gradient from `top` to `bottom` color. */
export const gradient = fbGradient;
/** `color` blended over a rectangle at opacity alpha (0-255). */
export const shade = fbShade;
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
/** Limits drawing to a rectangle; with no arguments, to the whole screen. */
export const clip = fbClip;

/** A rectangle outline `t` pixels thick. */
export function frame(x: number, y: number, w: number, h: number, t: number, color: number): void {
  fbFill(x, y, w, t, color);
  fbFill(x, y + h - t, w, t, color);
  fbFill(x, y + t, t, h - 2 * t, color);
  fbFill(x + w - t, y + t, t, h - 2 * t, color);
}

/** How far row `row` of a box `h` tall with corners of radius `r` is cut in on each side. */
function cut(row: number, h: number, r: number): number {
  const d = row < r ? r - row - 0.5 : row >= h - r ? row - (h - r) + 0.5 : -1;
  return d < 0 ? 0 : Math.round(r - Math.sqrt(r * r - d * d));
}

/**
 * A rectangle with rounded corners of radius `r`, filled with `fillColor`
 * (if given) and with a `t` pixels thick outline in `lineColor` (if t > 0).
 */
export function roundRect(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fillColor: number | undefined,
  t: number,
  lineColor: number,
): void {
  r = Math.max(0, Math.min(r, Math.floor(w / 2), Math.floor(h / 2)));
  const ir = Math.max(0, r - t);
  const iw = w - 2 * t;
  const ih = h - 2 * t;
  // Corner rows one at a time, the straight middle in one go.
  const row = (i: number) => {
    const o = cut(i, h, r);
    const inside = t > 0 && iw > 0 && i >= t && i < h - t;
    if (!t || inside) {
      const n = inside ? t + cut(i - t, ih, ir) : o;
      if (t) {
        fbFill(x + o, y + i, n - o, 1, lineColor);
        fbFill(x + w - n, y + i, n - o, 1, lineColor);
      }
      if (fillColor !== undefined && w - 2 * n > 0) fbFill(x + n, y + i, w - 2 * n, 1, fillColor);
    } else fbFill(x + o, y + i, w - 2 * o, 1, lineColor);
  };
  // Rows above (and below) z are not plain straight sides.
  const z = Math.max(r, t);
  for (let i = 0; i < Math.min(z, h); i++) row(i);
  for (let i = Math.max(z, h - z); i < h; i++) row(i);
  const mh = h - 2 * z;
  if (mh <= 0) return;
  if (t) {
    fbFill(x, y + z, Math.min(t, w), mh, lineColor);
    fbFill(x + w - Math.min(t, w), y + z, Math.min(t, w), mh, lineColor);
  }
  if (fillColor !== undefined && iw > 0) fbFill(x + t, y + z, iw, mh, fillColor);
}
