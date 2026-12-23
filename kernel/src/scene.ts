// What a screen is made of when a GPU composites it, as Windows 7's Desktop
// Window Manager does: layers, the lowest first, each with the pixels
// react-fb drew for it. react-fb says what they are, once a frame (`Scene`);
// who shows them is a Compositor: it keeps a texture of each, gives the GPU
// only what changed, and has the GPU draw them over each other onto the
// screen, with the glass, the shadows and the movement that Aero has. Nothing
// is read back. Without one (no GPU, or a look that has no use for it), the
// layers are composited in memory by react-fb, as ever.
//
// Coordinates are the screen's logical pixels; pixels are premultiplied
// 0xAARRGGBB.
import type { Surface } from "./fb";
import type { Rect } from "./react-fb";

/**
 * Glass: where a layer's own pixels aren't opaque, what's behind it shows
 * through, blurred, with this over it. (Aero's is in the look's file.)
 */
export type Glass = {
  /** 0xRRGGBB, and how much of it there is, 0 to 1. */
  color: number;
  alpha: number;
  /**
   * How much of the color there is besides for how bright what's behind is
   * (Windows 7's afterglow), 0 if it isn't given. With B what's behind,
   * blurred and with `saturation` of its colors, and L its luminance (.299,
   * .587, .114), glass is
   * color * (alpha + afterglow * L) + B * (1 - alpha - afterglow).
   */
  afterglow?: number;
  /** How far what's behind is blurred: a Gaussian's standard deviation, in logical pixels. */
  blur: number;
  /** How much of its own colors what's behind keeps: 1 all, 0 it's gray. */
  saturation: number;
  /** How bright the light's streaks are that lie across the whole screen, and that glass moves under; 0: none. */
  streaks: number;
  /** The glass's corners' radius, and the parts of the layer's box along its sides that have none (its shadow's). */
  radius: number;
};

/** How a layer is shown for now, on its way somewhere: only a compositor does, else it's as if it weren't there. */
export type Motion = {
  /** Smaller or bigger, around its middle. */
  scale?: number;
  /** Moved, in logical pixels. */
  x?: number;
  y?: number;
  /** Turned around the axis from left to right through its middle, in degrees: its top away from who looks at it, for more than 0. */
  tilt?: number;
};

export type SceneLayer = {
  /** The same as long as it's the same layer: what a compositor keeps for it is by this. */
  key: object;
  /** Its pixels: the first `rect.w` of each of the first `rect.h` rows (a surface may be bigger). */
  surface: Surface;
  /** Where it is, its shadow included. */
  rect: Rect;
  /** The box itself, without its shadow: where glass is. */
  box: Rect;
  /** What changed in it since the frame before, relative to its top left; all of it if the surface is another. */
  damage: Rect[];
  /** Nothing behind it shows (the wallpaper). */
  opaque: boolean;
  glass: Glass | null;
  /** 0 to 1, of all of it. */
  opacity: number;
  motion: Motion | null;
};

export type Scene = { width: number; height: number; layers: SceneLayer[] };

export interface Compositor {
  /** Shows a scene; what's told before the last is shown may be left out, its damage not. The scene's pixels are read before this returns. */
  present(scene: Scene): void;
  /** The screen's size or scale changed, or it's shown whole again (after the panic screen, a mode): nothing on it is known. */
  invalidate(): void;
  /** It's of no more use: the screen is shown from memory again. */
  release(): void;
}
