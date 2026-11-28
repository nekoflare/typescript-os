// The framebuffer, for the kernel's own code (./react-fb renders React on it).
// The drawing itself is in C (platform/fb.c): per-pixel loops in JS would be
// far too slow for now.
import { fbClip, fbFill, fbHeight, fbPresent, fbText, fbWidth } from "jsos:intrinsics";

/** The font's cell size in pixels (Spleen 8x16, platform/font.h). */
export const GLYPH_WIDTH = 8;
export const GLYPH_HEIGHT = 16;

export type Screen = { width: number; height: number };

/** The screen, or null when Limine gave no usable framebuffer. */
export function screen(): Screen | null {
  const width = fbWidth();
  return width === 0 ? null : { width, height: fbHeight() };
}

export const fill = fbFill;
export const text = fbText;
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
