// The framebuffer, for the kernel's own code (./react-fb renders React on it).
// The drawing itself is in C (platform/fb.c): per-pixel loops in JS would be
// far too slow for now.
import {
  fbClear,
  fbClip,
  fbCompare,
  fbCompose,
  fbDither,
  fbFill,
  fbGradient,
  fbHeight,
  fbIcon,
  fbLineHeight,
  fbPresent,
  fbRoundRect,
  fbShadow,
  fbShade,
  fbSnapshot,
  fbSurface,
  fbSurfaceFree,
  fbTarget,
  fbText,
  fbTextDirection,
  fbTextLine,
  fbTextWidth,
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

export const fill = fbFill;
/** A checkerboard of colors `a` and `b`, `a` where x + y is even on screen. */
export const dither = fbDither;
/** A vertical gradient from `top` to `bottom` color, with rounded (antialiased) corners of radius `r`. */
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
/** Saves the back buffer for `compare`. */
export const snapshot = fbSnapshot;
/** Where the back buffer differs from the last snapshot (by more than a tolerance), or undefined; puts the snapshot back. */
export const compare = fbCompare;

// Surfaces: offscreen images (with transparency) to draw into and blend onto the screen.
export const newSurface = fbSurface;
export const freeSurface = fbSurfaceFree;
/** Draws into a surface placed with its top left at (x, y) on the screen; target() draws on the screen again. */
export const target = fbTarget;
/** Makes a rectangle of the target transparent. */
export const clear = fbClear;
/** Blends a surface over the target, its top left at (x, y), clipped. */
export const compose = fbCompose;
/** Limits drawing to a rectangle; with no arguments, to the whole screen. */
export const clip = fbClip;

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
  fbFill(x, y, w, t, color);
  fbFill(x, y + h - t, w, t, color);
  fbFill(x, y + t, t, h - 2 * t, color);
  fbFill(x + w - t, y + t, t, h - 2 * t, color);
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
