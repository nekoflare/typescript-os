// The shell's looks and the theme Settings can change.
//
// Three looks: "classic" (a gray, beveled 90s desktop on teal), "original"
// (Catppuccin Mocha, rounded and antialiased) and "modern" (Windows 11's
// dark mode: its window decorations, measured pixel for pixel, and Segoe UI;
// ./fluent.ts). Components read the look's
// colors by role from the theme context, `const C = useColors()` (base: a
// window's background, text, subtext, surface0-2 for controls, mantle for
// cards, crust for the darkest wells, and named hues), so switching looks
// re-renders whatever uses them, memoized or not. Chrome that differs in
// shape (windows, the taskbar, the start menu, buttons) asks useClassic().
import { createContext, useContext } from "react";
import type { Surface } from "@/fb";

export type Look = "classic" | "original" | "modern";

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

export const PALETTES: Record<Look, Palette> = {
  classic: CLASSIC,
  original: ORIGINAL,
  modern: MODERN,
};

/**
 * The terminal's colors, which stay a dark console in every look (classic:
 * cmd's gray on black, for everything; modern: Windows Terminal's Campbell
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
 * Display Properties' Background), tiled or centered.
 */
export type Wallpaper = {
  name: string;
  colors: [number, number];
  image?: Surface;
  tile?: boolean;
  pattern?: { name: string; bits: number[] };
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
};

export const accentsFor = (look: Look): number[] => LOOKS[look].accents;
export const wallpapersFor = (look: Look): Wallpaper[] =>
  LOOKS[look].wallpapers;

export type Theme = { look: Look; accent: number; wallpaper: Wallpaper };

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

/**
 * The text style a look's UI inherits from its root (the desktop's, and an
 * app's in an agent of its own, app-agent.ts): its text color, and its font
 * (MS Sans Serif in the classic look; Windows 11's body text, Segoe UI at
 * 14 pixels, in the modern one).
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
      look === "classic" ? "pixel" : look === "modern" ? "segoe" : "sans-serif",
    fontSize: look === "modern" ? 14 : undefined,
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
/** The look that is on. */
export const useLook = (): Look => useContext(ThemeContext).theme.look;

/** `color` mixed towards `other` by t (0..1). */
export function mix(color: number, other: number, t: number): number {
  const ch = (c: number, s: number) => (c >> s) & 0xff;
  const m = (s: number) =>
    Math.round(ch(color, s) * (1 - t) + ch(other, s) * t) << s;
  return m(16) | m(8) | m(0);
}
