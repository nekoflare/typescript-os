// The shell's looks and the theme Settings can change.
//
// Two looks: "classic" (a gray, beveled 90s desktop on teal) and "modern"
// (Catppuccin Mocha, rounded and antialiased). Components read the look's
// colors by role from the theme context, `const C = useColors()` (base: a
// window's background, text, subtext, surface0-2 for controls, mantle for
// cards, crust for the darkest wells, and named hues), so switching looks
// re-renders whatever uses them, memoized or not. Chrome that differs in
// shape (windows, the taskbar, the start menu, buttons) asks useClassic().
import { createContext, useContext } from "react";
import type { Surface } from "../fb";

export type Look = "classic" | "modern";

const MODERN = {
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

export type Palette = typeof MODERN;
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

export const PALETTES: Record<Look, Palette> = { classic: CLASSIC, modern: MODERN };

/**
 * The terminal's colors, which stay a dark console in either look (classic:
 * cmd's gray on black, for everything); the modern accent is the theme's.
 */
export type TerminalColors = { background: number; text: number; subtext: number; red: number; green: number; sky: number; accent: number };

function terminalColors(theme: Theme): TerminalColors {
  return theme.look === "classic"
    ? { background: 0x000000, text: 0xc0c0c0, subtext: 0xc0c0c0, red: 0xc0c0c0, green: 0xc0c0c0, sky: 0xc0c0c0, accent: 0xc0c0c0 }
    : { background: MODERN.crust, text: MODERN.text, subtext: MODERN.subtext, red: MODERN.red, green: MODERN.green, sky: MODERN.sky, accent: theme.accent };
}

/** A wallpaper: colors (a vertical gradient), and maybe a picture over them (Paint's Set As Wallpaper), tiled or centered. */
export type Wallpaper = { name: string; colors: [number, number]; image?: Surface; tile?: boolean };

const LOOKS: Record<Look, { accents: number[]; wallpapers: Wallpaper[] }> = {
  classic: {
    // Title bar colors.
    accents: [0x000080, 0x800080, 0x008000, 0x804000, 0x800040, 0x008080, 0x800000, 0x404040],
    wallpapers: [
      { name: "Teal", colors: [0x008080, 0x008080] },
      { name: "Ocean", colors: [0x004a7f, 0x004a7f] },
      { name: "Forest", colors: [0x2f5f2f, 0x2f5f2f] },
      { name: "Plum", colors: [0x5a2a5a, 0x5a2a5a] },
      { name: "Slate", colors: [0x3a4a5a, 0x3a4a5a] },
    ],
  },
  modern: {
    accents: [MODERN.blue, MODERN.mauve, MODERN.green, MODERN.peach, MODERN.pink, MODERN.teal, MODERN.red, MODERN.yellow],
    wallpapers: [
      { name: "Dusk", colors: [0x313270, 0x11111b] },
      { name: "Ocean", colors: [0x0f5c7a, 0x0b1622] },
      { name: "Forest", colors: [0x2f5d46, 0x0c1610] },
      { name: "Ember", colors: [0x6b2f45, 0x140b10] },
      { name: "Slate", colors: [0x45475a, 0x181825] },
    ],
  },
};

export const accentsFor = (look: Look): number[] => LOOKS[look].accents;
export const wallpapersFor = (look: Look): Wallpaper[] => LOOKS[look].wallpapers;

export type Theme = { look: Look; accent: number; wallpaper: Wallpaper };

/** A look's own theme: its first accent and wallpaper. */
export function themeFor(look: Look): Theme {
  return { look, accent: LOOKS[look].accents[0], wallpaper: LOOKS[look].wallpapers[0] };
}
export const DEFAULT_THEME: Theme = themeFor("classic");

export type ThemeState = { theme: Theme; setTheme: (t: Theme) => void; colors: Palette; terminal: TerminalColors };

/** What the theme context holds for `theme`. */
export function themeState(theme: Theme, setTheme: (t: Theme) => void): ThemeState {
  return { theme, setTheme, colors: PALETTES[theme.look], terminal: terminalColors(theme) };
}

export const ThemeContext = createContext<ThemeState>(themeState(DEFAULT_THEME, () => {}));
export const useTheme = (): ThemeState => useContext(ThemeContext);
/** The look's colors, by role. */
export const useColors = (): Palette => useContext(ThemeContext).colors;
/** The terminal's colors. */
export const useTerminalColors = (): TerminalColors => useContext(ThemeContext).terminal;
/** Whether the classic look is on. */
export const useClassic = (): boolean => useContext(ThemeContext).theme.look === "classic";

/** `color` mixed towards `other` by t (0..1). */
export function mix(color: number, other: number, t: number): number {
  const ch = (c: number, s: number) => (c >> s) & 0xff;
  const m = (s: number) => Math.round(ch(color, s) * (1 - t) + ch(other, s) * t) << s;
  return m(16) | m(8) | m(0);
}
