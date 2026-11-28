// The shell's colors (Catppuccin Mocha) and the theme Settings can change.
import { createContext, useContext } from "react";

export const C = {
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

export const ACCENTS = [C.blue, C.mauve, C.green, C.peach, C.pink, C.teal, C.red, C.yellow];

export type Wallpaper = { name: string; colors: [number, number] };
export const WALLPAPERS: Wallpaper[] = [
  { name: "Dusk", colors: [0x313270, 0x11111b] },
  { name: "Ocean", colors: [0x0f5c7a, 0x0b1622] },
  { name: "Forest", colors: [0x2f5d46, 0x0c1610] },
  { name: "Ember", colors: [0x6b2f45, 0x140b10] },
  { name: "Slate", colors: [0x45475a, 0x181825] },
];

export type Theme = { accent: number; wallpaper: Wallpaper };
export const DEFAULT_THEME: Theme = { accent: C.blue, wallpaper: WALLPAPERS[0] };

export type ThemeState = { theme: Theme; setTheme: (t: Theme) => void };
export const ThemeContext = createContext<ThemeState>({ theme: DEFAULT_THEME, setTheme: () => {} });
export const useTheme = (): ThemeState => useContext(ThemeContext);

/** `color` mixed towards `other` by t (0..1). */
export function mix(color: number, other: number, t: number): number {
  const ch = (c: number, s: number) => (c >> s) & 0xff;
  const m = (s: number) => Math.round(ch(color, s) * (1 - t) + ch(other, s) * t) << s;
  return m(16) | m(8) | m(0);
}
