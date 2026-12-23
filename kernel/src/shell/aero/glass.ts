// The aero look's chrome in numbers: Windows 7's glass, its windows' frames,
// caption buttons and taskbar buttons, at 96 dots per inch. They were
// measured, not chosen: of the pictures aero.msstyles has (as SMOD and
// AeroThemePlasma draw them), and of screenshots of Windows 7. A gradient's
// stops are the rows of such a picture, top to bottom.
import type { Glass } from "@/scene";
import type { Style } from "@/react-fb";
import { glassColor } from "../theme";
import type { Theme } from "../theme";

type Stops = NonNullable<Style["gradient"]>;

// ---- Glass ----

/** Sky's color intensity, which the balances below are for. */
const SKY = 0x6b;
/** What Windows 7 has in its registry for Sky: how much of the color there is, how much of it lights up with what's behind (the afterglow), and what's left is what's behind, blurred. */
const COLOR_BALANCE = 0.08;
const AFTERGLOW_BALANCE = 0.43;
/** The highest intensity one of its colors has (Twilight). */
const MOST = 0xa8;
/** What the color is mixed with where nothing shows through. */
const PALE = 0xe4e8ec;
/** `t` of the way from color `a` to `b`. */
function mix(a: number, b: number, t: number): number {
  const at = (s: number): number => {
    const from = (a >> s) & 255;
    return Math.round(from + (((b >> s) & 255) - from) * t) << s;
  };
  return at(16) | at(8) | at(0);
}

/** The glass windows, the taskbar and the start menu are of; an inactive window's has less color in it, so it's paler. */
export function glassOf(
  theme: Theme,
  {
    active = true,
    radius = 0,
    streaks = 0.09,
    clear = false,
  }: {
    active?: boolean;
    radius?: number;
    streaks?: number;
    /** What it's for has to show what's behind, though the user has no transparency. */
    clear?: boolean;
  } = {},
): Glass {
  const own = glassColor(theme.accent);
  const { color } = own;
  const intensity = theme.intensity ?? own.intensity;
  const part = active ? 1 : 0.6;
  if (theme.opaque === true && !clear)
    return {
      color: mix(PALE, color, Math.min(1, (intensity / 255) * 1.3) * part),
      alpha: 1,
      afterglow: 0,
      blur: 6,
      saturation: 1,
      streaks,
      radius,
    };
  // (More intensity is more of the color, and less of what's behind.)
  const k = (intensity / SKY) * part;
  // Beyond the most a color of Windows' has, it goes on to nearly all of it.
  const beyond = Math.max(0, (intensity - MOST) / (255 - MOST)) * part;
  const alpha = COLOR_BALANCE * k + 0.5 * beyond;
  return {
    color,
    alpha,
    afterglow: Math.min(0.48, 0.95 - alpha, AFTERGLOW_BALANCE * k),
    blur: 6,
    saturation: 1,
    streaks,
    radius,
  };
}

// ---- Windows ----

// A window has 8 pixels of frame on the left, right and bottom, and 30 on the
// top: a dark line, a light one, glass, a light line and a dark one, inside
// which is what's in it. Maximized there's only the title bar, whose first 8
// pixels are beyond the screen.
export const BORDER = 8;
export const TITLE_H = 30;
export const MAX_TITLE_H = TITLE_H - BORDER;
/** The frame's corners: the outer line's radius. */
export const CORNER = 7;
/** The shadow: how far it reaches, and what it's like (react-fb.ts's shadowLook). */
export const SHADOW = { active: 16, inactive: 9 };
export const SHADOW_LOOK = {
  active: { depth: 13, x: 2, y: 3, alpha: 175 },
  inactive: { depth: 7, x: 1, y: 1, alpha: 88 },
};
/** The outer dark line and the light one in it, by how opaque they are. */
export const OUTLINE = { active: 204, inactive: 153 };
/** The lines around what's in a window: light, then dark. */
export const CLIENT_LIGHT = { color: 0xfefefe, alpha: 145 };
export const CLIENT_DARK = { color: 0x181818, alpha: 146 };

/** The content area of a w x h window. */
export function contentSize(
  max: boolean,
  w: number,
  h: number,
): { w: number; h: number } {
  return max
    ? { w, h: h - MAX_TITLE_H }
    : { w: w - 2 * BORDER, h: h - TITLE_H - BORDER };
}
/** The window that has a w x h content area. */
export function frameSize(w: number, h: number): { w: number; h: number } {
  return { w: w + 2 * BORDER, h: h + TITLE_H + BORDER };
}

const stops = (list: [number, number, number][]): Stops =>
  list.map(([at, color, alpha]) => ({ at, color, alpha }));

/** The light along a window's sides: it rises from the title bar on, a quarter of the way down. */
export const SIDE_LIGHT = {
  active: stops([
    [0, 0xffffff, 0],
    [0.23, 0xffffff, 2],
    [0.5, 0xffffff, 41],
    [0.75, 0xffffff, 120],
    [0.97, 0xffffff, 190],
    [1, 0xffffff, 74],
  ]),
  inactive: stops([
    [0, 0xffffff, 0],
    [0.23, 0xffffff, 2],
    [0.5, 0xffffff, 18],
    [0.75, 0xffffff, 36],
    [0.97, 0xffffff, 50],
    [1, 0xffffff, 16],
  ]),
};
/** The light in a window's top corners. */
export const CORNER_LIGHT = { width: 211, height: 150, alpha: 100 };

// ---- Caption buttons ----

// They hang from the frame's light line: 29, 27 and 49 pixels wide and 20
// high with the light line below them, 6 from the window's right side.
export const CAPTION_H = 20;
export const CAPTION_W = { min: 29, max: 27, restore: 27, close: 49 };
export const CAPTION_RIGHT = 6;

export type CaptionState = "rest" | "hover" | "pressed" | "inactive";
type CaptionLook = {
  gradient?: Stops;
  /** The light line inside its edge, and the edge. */
  inner: { color: number; alpha: number };
  edge: { color: number; alpha: number };
  /** The light at the bottom, in the middle. */
  glow?: Style["glow"];
};
// The picture's rows 1 to 17: an edge halfway, where the shine ends.
const HALF = 8 / 17;

/** Minimize, maximize and restore. */
export const CAPTION: Record<CaptionState, CaptionLook> = {
  rest: {
    gradient: stops([
      [0, 0xf4f4f4, 146],
      [3 / 17, 0xf4f4f4, 146],
      [HALF, 0xd3d3d3, 116],
      [HALF, 0x000000, 46],
      [11 / 17, 0x101018, 50],
      [14 / 17, 0x5a5d74, 68],
      [1, 0x8f96ad, 78],
    ]),
    inner: { color: 0xf5f5f5, alpha: 110 },
    edge: { color: 0x000000, alpha: 150 },
  },
  hover: {
    gradient: stops([
      [0, 0xaacde6, 246],
      [3 / 17, 0xa8cee6, 246],
      [HALF, 0x86b6d6, 243],
      [HALF, 0x1f72b0, 235],
      [1, 0x2184bb, 240],
    ]),
    inner: { color: 0xe6f6ff, alpha: 120 },
    edge: { color: 0x13344f, alpha: 250 },
    glow: { color: 0x22f0ee, alpha: 235, radius: 11 },
  },
  pressed: {
    gradient: stops([
      [0, 0x8fafc4, 255],
      [3 / 17, 0x8fafc4, 255],
      [HALF, 0x6289a3, 255],
      [HALF, 0x0c3a5a, 255],
      [1, 0x134968, 255],
    ]),
    inner: { color: 0xc4d6e2, alpha: 110 },
    edge: { color: 0x0b1e30, alpha: 255 },
    glow: { color: 0x0be8e0, alpha: 235, radius: 11 },
  },
  inactive: {
    inner: { color: 0xfefefe, alpha: 58 },
    edge: { color: 0x000000, alpha: 86 },
  },
};
/** Close. */
export const CAPTION_CLOSE: Record<CaptionState, CaptionLook> = {
  rest: {
    gradient: stops([
      [0, 0xf0a496, 204],
      [3 / 17, 0xe99a8b, 204],
      [HALF, 0xdc7563, 204],
      [HALF, 0xb62a10, 204],
      [11 / 17, 0xba2f14, 204],
      [14 / 17, 0xc6492c, 204],
      [1, 0xd2634a, 204],
    ]),
    inner: { color: 0xffe2dc, alpha: 120 },
    edge: { color: 0x4e2f29, alpha: 249 },
    glow: { color: 0xe8553a, alpha: 90, radius: 14 },
  },
  hover: {
    gradient: stops([
      [0, 0xf59a89, 255],
      [3 / 17, 0xf39584, 255],
      [HALF, 0xe36f59, 255],
      [HALF, 0xb01d08, 255],
      [11 / 17, 0xba2c0c, 255],
      [1, 0xc2461c, 255],
    ]),
    inner: { color: 0xffe0d8, alpha: 130 },
    edge: { color: 0x4a1c10, alpha: 255 },
    glow: { color: 0xfcd45c, alpha: 200, radius: 10 },
  },
  pressed: {
    gradient: stops([
      [0, 0xc09880, 255],
      [3 / 17, 0xc09880, 255],
      [HALF, 0xa96d55, 255],
      [HALF, 0x6c1500, 255],
      [1, 0x742a08, 255],
    ]),
    inner: { color: 0xe4d0c4, alpha: 110 },
    edge: { color: 0x2c1208, alpha: 255 },
    glow: { color: 0xf0c020, alpha: 190, radius: 10 },
  },
  inactive: CAPTION.inactive,
};
/** The light around a button under the pointer: its color, how opaque next to it, and how far it reaches. */
export const CAPTION_HALO = {
  button: { color: 0x61cefb, alpha: 175 },
  close: { color: 0xfc8062, alpha: 165 },
  reach: 9,
};

// The glyphs, pixel for pixel: # is their outline, o the white inside, which
// darkens from row to row, and - an outline's corner, half as opaque.
export const GLYPH_OUTLINE = 0x535666;
/** One of a button that does nothing: gray, and all of it see-through. */
export const GLYPH_OFF = { outline: 0x7f7f7f, alpha: 102 };
export const GLYPHS: Record<
  "min" | "max" | "restore" | "close",
  { rows: string[]; whites: number[]; x: number; y: number }
> = {
  min: {
    x: 9,
    y: 9,
    rows: [
      "############",
      "#oooooooooo#",
      "#oooooooooo#",
      "#oooooooooo#",
      "############",
    ],
    whites: [0, 0xffffff, 0xeeeeee, 0xe4e4e4, 0],
  },
  max: {
    x: 8,
    y: 4,
    rows: [
      "-##########-",
      "#oooooooooo#",
      "#oooooooooo#",
      "#oo######oo#",
      "#oo#    #oo#",
      "#oo#    #oo#",
      "#oo######oo#",
      "#oooooooooo#",
      "#oooooooooo#",
      "-##########-",
    ],
    whites: [
      0, 0xffffff, 0xffffff, 0xffffff, 0xf0f0f0, 0xe8e8e8, 0xe3e3e3, 0xdedede,
      0xdadada, 0,
    ],
  },
  restore: {
    x: 8,
    y: 3,
    rows: [
      "  -########-",
      "  #oooooooo#",
      "-#########o#",
      "#oooooooo#o#",
      "#oooooooo#o#",
      "#oo####oo#o#",
      "#oo#  #oo#o#",
      "#oo#  #oo#o#",
      "#oo####oo#o#",
      "#oooooooo##-",
      "#oooooooo#  ",
      "-########-  ",
    ],
    whites: [
      0, 0xffffff, 0xffffff, 0xffffff, 0xffffff, 0xf3f3f3, 0xeaeaea, 0xe5e5e5,
      0xe1e1e1, 0xdddddd, 0xd9d9d9, 0,
    ],
  },
  close: {
    x: 19,
    y: 4,
    rows: [
      "-###- -###-",
      "#ooo#-#ooo#",
      "-#ooo#ooo#-",
      " -#ooooo#- ",
      "  -#ooo#-  ",
      "  -#ooo#-  ",
      " -#ooooo#- ",
      "-#ooo#ooo#-",
      "#ooo#-#ooo#",
      "-###- -###-",
    ],
    whites: [
      0, 0xffffff, 0xffffff, 0xffffff, 0xf0f0f0, 0xe8e8e8, 0xe3e3e3, 0xdedede,
      0xdadada, 0,
    ],
  },
};

// ---- The taskbar ----

export const TASKBAR_H = 40;
/** The lines along its top: dark, then light. */
export const TASKBAR_TOP = { dark: 153, light: 102 };
/** Where the first button is, how wide one is, and how far apart. */
export const TASKS_LEFT = 59;
export const TASK_W = 60;
export const TASK_GAP = 2;
export const ORB = { size: 54, left: 0, top: -7 };
export const SHOW_DESKTOP_W = 15;

/** The dark behind the orb and behind the notification area: how opaque it is, where it's all there from the bar's left end on, and over how many pixels it fades out there. */
export const HAZE = { orb: 72, tray: 60, orbW: 50, fade: 48 };

export type TaskState = "running" | "active";
/** A window's button: its glass, edge and the light line inside that. */
export const TASK: Record<TaskState, { gradient: Stops; inner: number }> = {
  running: {
    gradient: stops([
      [0, 0xffffff, 106],
      [0.24, 0xffffff, 88],
      [0.28, 0xffffff, 48],
      [0.52, 0xffffff, 20],
      [1, 0xffffff, 20],
    ]),
    inner: 125,
  },
  active: {
    gradient: stops([
      [0, 0xffffff, 182],
      [0.24, 0xffffff, 147],
      [0.48, 0xffffff, 100],
      [0.7, 0xffffff, 79],
      [1, 0xffffff, 79],
    ]),
    inner: 235,
  },
};
export const TASK_EDGE = { running: 146, active: 204 };

/** Show Desktop, at rest, under the pointer and pressed. */
export const SHOW_DESKTOP: Record<
  "rest" | "hover" | "pressed",
  { gradient: Stops; light: number }
> = {
  rest: {
    gradient: stops([
      [0, 0xffffff, 122],
      [0.1, 0xffffff, 96],
      [0.2, 0xffffff, 44],
      [0.28, 0x000000, 24],
      [0.6, 0x000000, 20],
      [0.75, 0xffffff, 0],
      [1, 0xffffff, 26],
    ]),
    light: 115,
  },
  hover: {
    gradient: stops([
      [0, 0xffffff, 122],
      [0.17, 0xffffff, 78],
      [0.2, 0xffffff, 50],
      [0.5, 0xffffff, 27],
      [1, 0xffffff, 23],
    ]),
    light: 150,
  },
  pressed: {
    gradient: stops([
      [0, 0xffffff, 179],
      [0.17, 0xffffff, 151],
      [0.2, 0xffffff, 133],
      [0.5, 0xffffff, 115],
      [1, 0xffffff, 110],
    ]),
    light: 200,
  },
};

// ---- The start menu ----

/** Its size, and the white pane's in it (from a screenshot at 96 dots per inch). */
export const START = {
  width: 411,
  height: 476,
  pane: { x: 8, y: 8, width: 250, height: 458 },
  /** The search field's part of the pane, at its foot. */
  search: 45,
};
/** The shade over the right column's glass. */
export const START_SHADE: Stops = stops([
  [0, 0x000000, 0x26],
  [0.11, 0x000000, 0x53],
  [0.2775, 0x000000, 0x82],
  [0.445, 0x000000, 0x99],
  [0.51, 0x000000, 0x99],
  [0.84, 0x000000, 0x4f],
  [1, 0x000000, 0],
]);
/** An item of the right column under the pointer: a black edge, a light line, and this. */
export const START_PLACE_HOT: Stops = stops([
  [0, 0xf8fdff, 107],
  [0.5, 0xdeffff, 39],
  [0.5, 0x0a1414, 52],
  [0.75, 0x9bb9b4, 51],
  [1, 0xf1ffff, 73],
]);
/** Shut down, and the arrow beside it. */
export const START_BUTTON: Record<
  "rest" | "hover" | "pressed",
  { gradient: Stops; edge: number; light: number }
> = {
  rest: {
    gradient: stops([
      [0, 0xf1f1f1, 110],
      [0.5, 0x4e4e4e, 36],
      [0.5, 0x000000, 44],
      [1, 0x000000, 14],
    ]),
    edge: 130,
    light: 85,
  },
  hover: {
    gradient: stops([
      [0, 0xfcfcfc, 170],
      [0.5, 0x929292, 54],
      [0.5, 0x000000, 75],
      [1, 0xc0c0c0, 50],
    ]),
    edge: 184,
    light: 176,
  },
  pressed: {
    gradient: stops([
      [0, 0xdedede, 107],
      [0.5, 0x6c6c6c, 59],
      [0.5, 0x000000, 75],
      [1, 0x000000, 30],
    ]),
    edge: 184,
    light: 60,
  },
};

// ---- Lists and menus ----

/** What's under the pointer in a list, a menu of the shell's or the start menu, and what's selected in one: edge, light line, and the blue. */
export const HOT = {
  edge: 0xaecff7,
  light: { color: 0xffffff, alpha: 170 },
  gradient: stops([
    [0, 0xf5faff, 255],
    [1, 0xe4effd, 255],
  ]),
};
export const SELECTED = {
  edge: 0x7da2ce,
  light: { color: 0xffffff, alpha: 130 },
  gradient: stops([
    [0, 0xdcebfd, 255],
    [1, 0xc1dcfc, 255],
  ]),
};
/** The same on the glass of the desktop and Alt+Tab, see-through. */
export const GLASS_HOT = {
  edge: { color: 0x98c4fb, alpha: 174 },
  light: { color: 0xfcfcff, alpha: 130 },
  gradient: stops([
    [0, 0xf5faff, 102],
    [1, 0xd2e6ff, 102],
  ]),
};
export const GLASS_SELECTED = {
  edge: { color: 0x6f98c9, alpha: 230 },
  light: { color: 0xe7f2fd, alpha: 160 },
  gradient: stops([
    [0, 0xd2e4fc, 170],
    [1, 0xafd3fc, 170],
  ]),
};
