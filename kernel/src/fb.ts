// The framebuffer, for the kernel's own code (./react-fb renders React on it).
// The drawing itself is in C (platform/fb.c): per-pixel loops in JS would be
// far too slow for now.
import { fbClip, fbFill, fbHeight, fbLineHeight, fbPresent, fbText, fbTextWidth, fbWidth } from "jsos:intrinsics";

/** The font size (pixels per em) text gets by default. */
export const DEFAULT_FONT_SIZE = 16;

export type Screen = { width: number; height: number };

/** The screen, or null when Limine gave no usable framebuffer. */
export function screen(): Screen | null {
  const width = fbWidth();
  return width === 0 ? null : { width, height: fbHeight() };
}

export const fill = fbFill;
/** Draws a line of text (top at y); returns the x the pen ended up at. */
export const text = fbText;
/** How far `text` would advance the pen. */
export const textWidth = fbTextWidth;
export const lineHeight = fbLineHeight;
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
