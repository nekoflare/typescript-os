// The shell's looks and the theme Settings can change.
//
// Four looks: "classic" (a gray, beveled 90s desktop on teal), "original"
// (Catppuccin Mocha, rounded and antialiased), "modern" (Windows 11's
// dark mode: its window decorations, measured pixel for pixel, and Segoe UI;
// ./fluent.ts) and "aero" (Windows 7's: glass, white windows, light blue
// highlights and Segoe UI; ./aero/). Components read the look's
// colors by role from the theme context, `const C = useColors()` (base: a
// window's background, text, subtext, surface0-2 for controls, mantle for
// cards, crust for the darkest wells, and named hues), so switching looks
// re-renders whatever uses them, memoized or not. Chrome that differs in
// shape (windows, the taskbar, the start menu, buttons) asks useClassic()
// and useAero().
import { createContext, useContext } from "react";
import type { Surface } from "@/fb";

export type Look = "classic" | "original" | "modern" | "aero";
export const LOOK_NAMES: readonly Look[] = [
  "classic",
  "original",
  "modern",
  "aero",
];
export const isLook = (v: unknown): v is Look =>
  (LOOK_NAMES as readonly unknown[]).includes(v);

const ORIGINAL = {
  crust: 0x11111b,
  mantle: 0x181825,
  base: 0x1e1e2e,
  surface0: 0x313244,
  surface1: 0x45475a,
  surface2: 0x585b70,
  overlay0: 0x6c7086,
  overlay1: 0x7f849c,
  subtext: 0xa6adc8,
  text: 0xcdd6f4,
  lavender: 0xb4befe,
  blue: 0x89b4fa,
  sapphire: 0x74c7ec,
  sky: 0x89dceb,
  teal: 0x94e2d5,
  green: 0xa6e3a1,
  yellow: 0xf9e2af,
  peach: 0xfab387,
  maroon: 0xeba0ac,
  red: 0xf38ba8,
  mauve: 0xcba6f7,
  pink: 0xf5c2e7,
};

export type Palette = typeof ORIGINAL;
/** A color by what it is for: one of the palette's names. */
export type Role = keyof Palette;

// The 16-color era: gray chrome, black text, deep hues that read on gray.
const CLASSIC: Palette = {
  crust: 0x000000,
  mantle: 0xffffff,
  base: 0xc0c0c0,
  surface0: 0xc0c0c0,
  surface1: 0xd4d0c8,
  surface2: 0x808080,
  overlay0: 0x808080,
  overlay1: 0x808080,
  subtext: 0x404040,
  text: 0x000000,
  lavender: 0x6060c0,
  blue: 0x000080,
  sapphire: 0x0060a0,
  sky: 0x0080c0,
  teal: 0x008080,
  green: 0x008000,
  yellow: 0x808000,
  peach: 0xc05000,
  maroon: 0x800000,
  red: 0xc00000,
  mauve: 0x800080,
  pink: 0xc00080,
};

// Windows 11's dark mode: the Mica gray windows are, controls a shade
// lighter, white text, and its dark-theme accent and status colors. Crust,
// the darkest well, is also the text on accent-colored buttons (black on
// Windows' light accents, as it does).
const MODERN: Palette = {
  crust: 0x1c1c1c,
  mantle: 0x2b2b2b,
  base: 0x202020,
  surface0: 0x2d2d2d,
  surface1: 0x383838,
  surface2: 0x454545,
  overlay0: 0x5d5d5d,
  overlay1: 0x787878,
  subtext: 0xcfcfcf,
  text: 0xffffff,
  lavender: 0xa7b4ff,
  blue: 0x60cdff,
  sapphire: 0x4cc2ff,
  sky: 0x99ebff,
  teal: 0x5ee6d0,
  green: 0x6ccb5f,
  yellow: 0xfce100,
  peach: 0xffb46b,
  maroon: 0xff99a4,
  red: 0xff6b6b,
  mauve: 0xc6a8ff,
  pink: 0xff8fc8,
};

// Windows 7's: f0f0f0 dialogs (its button face), white fields and lists, black
// text and a0a0a0 lines; its links' blue, and the blue of what's selected. The
// other hues are dark enough to be read on white.
const AERO: Palette = {
  crust: 0x000000,
  mantle: 0xffffff,
  base: 0xf0f0f0,
  surface0: 0xe5e5e5,
  surface1: 0xd9d9d9,
  surface2: 0xa0a0a0,
  overlay0: 0x8e8f8f,
  overlay1: 0x838383,
  subtext: 0x5a5a5a,
  text: 0x000000,
  lavender: 0x6a5acd,
  blue: 0x0066cc,
  sapphire: 0x3399ff,
  sky: 0x1e7fc2,
  teal: 0x0f8a8a,
  green: 0x1f8b24,
  yellow: 0x8a6d00,
  peach: 0xc25a00,
  maroon: 0x9b2020,
  red: 0xc42b1c,
  mauve: 0x7a3fa0,
  pink: 0xb8307a,
};

export const PALETTES: Record<Look, Palette> = {
  classic: CLASSIC,
  original: ORIGINAL,
  modern: MODERN,
  aero: AERO,
};

/**
 * The terminal's colors, which stay a dark console in every look (classic:
 * cmd's gray on black, for everything, and aero, whose cmd is the same but in
 * color; modern: Windows Terminal's Campbell
 * scheme); the accent is the theme's.
 */
export type TerminalColors = {
  background: number;
  text: number;
  subtext: number;
  red: number;
  green: number;
  sky: number;
  accent: number;
};

function terminalColors(theme: Theme): TerminalColors {
  if (theme.look === "classic")
    return {
      background: 0x000000,
      text: 0xc0c0c0,
      subtext: 0xc0c0c0,
      red: 0xc0c0c0,
      green: 0xc0c0c0,
      sky: 0xc0c0c0,
      accent: 0xc0c0c0,
    };
  if (theme.look === "aero")
    return {
      background: 0x000000,
      text: 0xc0c0c0,
      subtext: 0xc0c0c0,
      red: 0xff0000,
      green: 0x00ff00,
      sky: 0x00ffff,
      accent: 0xffffff,
    };
  if (theme.look === "modern")
    return {
      background: 0x0c0c0c,
      text: 0xcccccc,
      subtext: 0x767676,
      red: 0xe74856,
      green: 0x16c60c,
      sky: 0x61d6d6,
      accent: theme.accent,
    };
  return {
    background: ORIGINAL.crust,
    text: ORIGINAL.text,
    subtext: ORIGINAL.subtext,
    red: ORIGINAL.red,
    green: ORIGINAL.green,
    sky: ORIGINAL.sky,
    accent: theme.accent,
  };
}

/**
 * A wallpaper: colors (a vertical gradient), maybe a pattern over them
 * (Windows' 8x8 desktop patterns: a byte a row, the high bit leftmost, set
 * bits black), and maybe a picture over that (Paint's Set As Wallpaper,
 * Display Properties' Background), tiled or centered. One with `art` is made
 * for the size of the screen, by that name (./aero/wallpaper.ts), and its
 * colors stand for it where it's small, or not made yet. `unread` is the picture
 * the settings name, where it couldn't be read this time: they go on naming it.
 */
export type Wallpaper = {
  name: string;
  colors: [number, number];
  image?: Surface;
  unread?: string;
  tile?: boolean;
  pattern?: { name: string; bits: number[] };
  art?: ArtName;
};
/** The wallpapers that are made in code. */
export type ArtName =
  "logon" | "aurora" | "bubbles" | "rays" | "meadow" | "dusk";

/**
 * Windows 7's window colors, as its Personalization has them: the glass's color, and
 * how much of it there is over what's blurred behind (0-255, its Color intensity).
 */
export const GLASS_COLORS: readonly {
  name: string;
  color: number;
  intensity: number;
}[] = [
  { name: "Sky", color: 0x74b8fc, intensity: 0x6b },
  { name: "Twilight", color: 0x0046ad, intensity: 0xa8 },
  { name: "Sea", color: 0x32cdcd, intensity: 0x80 },
  { name: "Leaf", color: 0x14a600, intensity: 0x66 },
  { name: "Lime", color: 0x97d937, intensity: 0x66 },
  { name: "Sun", color: 0xfadc0e, intensity: 0x54 },
  { name: "Pumpkin", color: 0xff9c00, intensity: 0x80 },
  { name: "Ruby", color: 0xce0f0f, intensity: 0xa8 },
  { name: "Fuchsia", color: 0xff0099, intensity: 0x66 },
  { name: "Blush", color: 0xfcc7f8, intensity: 0x70 },
  { name: "Violet", color: 0x6e3ba1, intensity: 0x85 },
  { name: "Lavender", color: 0x8d5a94, intensity: 0x52 },
  { name: "Taupe", color: 0x98844c, intensity: 0x66 },
  { name: "Chocolate", color: 0x4f1b1b, intensity: 0xa8 },
  { name: "Slate", color: 0x555555, intensity: 0x80 },
  { name: "Frost", color: 0xfcfcfc, intensity: 0x54 },
];
/** The glass's color for the aero look's accent (one that isn't Windows' has Sky's intensity). */
export const glassColor = (
  accent: number,
): { name: string; color: number; intensity: number } =>
  GLASS_COLORS.find((g) => g.color === accent) ?? {
    name: "Custom",
    color: accent,
    intensity: 0x6b,
  };

const LOOKS: Record<Look, { accents: number[]; wallpapers: Wallpaper[] }> = {
  classic: {
    // Title bar colors.
    accents: [
      0x000080, 0x800080, 0x008000, 0x804000, 0x800040, 0x008080, 0x800000,
      0x404040,
    ],
    wallpapers: [
      { name: "Teal", colors: [0x008080, 0x008080] },
      { name: "Ocean", colors: [0x004a7f, 0x004a7f] },
      { name: "Forest", colors: [0x2f5f2f, 0x2f5f2f] },
      { name: "Plum", colors: [0x5a2a5a, 0x5a2a5a] },
      { name: "Slate", colors: [0x3a4a5a, 0x3a4a5a] },
    ],
  },
  original: {
    accents: [
      ORIGINAL.blue,
      ORIGINAL.mauve,
      ORIGINAL.green,
      ORIGINAL.peach,
      ORIGINAL.pink,
      ORIGINAL.teal,
      ORIGINAL.red,
      ORIGINAL.yellow,
    ],
    wallpapers: [
      { name: "Dusk", colors: [0x313270, 0x11111b] },
      { name: "Ocean", colors: [0x0f5c7a, 0x0b1622] },
      { name: "Forest", colors: [0x2f5d46, 0x0c1610] },
      { name: "Ember", colors: [0x6b2f45, 0x140b10] },
      { name: "Slate", colors: [0x45475a, 0x181825] },
    ],
  },
  modern: {
    // Windows' accent colors, in the lighter shades dark mode shows them in.
    accents: [
      0x60cdff, 0xc6a8ff, 0x6ccb5f, 0xffb46b, 0xff8fc8, 0x5ee6d0, 0xff99a4,
      0xffd86b,
    ],
    wallpapers: [
      { name: "Night", colors: [0x0b2350, 0x04060c] },
      { name: "Glow", colors: [0x3b2266, 0x0a0612] },
      { name: "Sunrise", colors: [0x6a3317, 0x0e0705] },
      { name: "Flow", colors: [0x0e4b4b, 0x050c0c] },
      { name: "Graphite", colors: [0x2b2b2b, 0x0f0f0f] },
    ],
  },
  aero: {
    // The windows' glass.
    accents: GLASS_COLORS.map((g) => g.color),
    wallpapers: [
      { name: "Harmony", colors: [0x0a4aa8, 0x0a84e8], art: "aurora" },
      { name: "Bubbles", colors: [0x1c86d8, 0xa8e6f6], art: "bubbles" },
      { name: "Rays", colors: [0x0a4f9e, 0x2fa8e0], art: "rays" },
      { name: "Meadow", colors: [0x3a9be8, 0x7cc142], art: "meadow" },
      { name: "Dusk", colors: [0x1a2a6c, 0xe08a6a], art: "dusk" },
    ],
  },
};

export const accentsFor = (look: Look): number[] => LOOKS[look].accents;
export const wallpapersFor = (look: Look): Wallpaper[] =>
  LOOKS[look].wallpapers;

export type Theme = {
  look: Look;
  accent: number;
  wallpaper: Wallpaper;
  /** The aero look's: how much of its color the glass has, 0-255, if that's not what the color has by itself (GLASS_COLORS). */
  intensity?: number;
  /** The aero look's: nothing shows through the glass (without "Enable transparency"). */
  opaque?: boolean;
};

/** A look's own theme: its first accent and wallpaper. */
export function themeFor(look: Look): Theme {
  return {
    look,
    accent: LOOKS[look].accents[0],
    wallpaper: LOOKS[look].wallpapers[0],
  };
}
export const DEFAULT_THEME: Theme = themeFor("classic");

export type ThemeState = {
  theme: Theme;
  setTheme: (t: Theme) => void;
  colors: Palette;
  terminal: TerminalColors;
};

/** What the theme context holds for `theme`. */
export function themeState(
  theme: Theme,
  setTheme: (t: Theme) => void,
): ThemeState {
  return {
    theme,
    setTheme,
    colors: PALETTES[theme.look],
    terminal: terminalColors(theme),
  };
}

/** How big the aero look's text is: Windows 7's 9 points. */
export const AERO_FONT_SIZE = 12;

/**
 * The text style a look's UI inherits from its root (the desktop's, and an
 * app's in an agent of its own, app-agent.ts): its text color, and its font
 * (MS Sans Serif in the classic look; Windows 11's body text, Segoe UI at
 * 14 pixels, in the modern one; Windows 7's, Segoe UI at 9 points, in aero).
 */
export function rootTextStyle(
  look: Look,
  colors: Palette,
): {
  color: number;
  fontFamily: "pixel" | "segoe" | "sans-serif";
  fontSize?: number;
} {
  return {
    color: colors.text,
    fontFamily:
      look === "classic"
        ? "pixel"
        : look === "modern" || look === "aero"
          ? "segoe"
          : "sans-serif",
    fontSize:
      look === "modern" ? 14 : look === "aero" ? AERO_FONT_SIZE : undefined,
  };
}

export const ThemeContext = createContext<ThemeState>(
  themeState(DEFAULT_THEME, () => {}),
);
export const useTheme = (): ThemeState => useContext(ThemeContext);
/** The look's colors, by role. */
export const useColors = (): Palette => useContext(ThemeContext).colors;
/** The terminal's colors. */
export const useTerminalColors = (): TerminalColors =>
  useContext(ThemeContext).terminal;
/** Whether the classic look is on. */
export const useClassic = (): boolean =>
  useContext(ThemeContext).theme.look === "classic";
/** Whether the aero look is on. */
export const useAero = (): boolean =>
  useContext(ThemeContext).theme.look === "aero";
/** The look that is on. */
export const useLook = (): Look => useContext(ThemeContext).theme.look;

/** The accent as a color to write in: the aero look's is its glass's, which can't be read on white, and there it's the links' blue. */
export const accentText = (theme: Theme): number =>
  theme.look === "aero" ? AERO.blue : theme.accent;

/** `color` mixed towards `other` by t (0..1). */
export function mix(color: number, other: number, t: number): number {
  const ch = (c: number, s: number) => (c >> s) & 0xff;
  const m = (s: number) =>
    Math.round(ch(color, s) * (1 - t) + ch(other, s) * t) << s;
  return m(16) | m(8) | m(0);
}
