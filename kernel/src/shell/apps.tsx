// The apps the shell can open: how each looks, how big its window starts,
// and its component (which gets the size of its window's content area).
import type { ReactNode } from "react";
import { About } from "./apps/about";
import { Calculator } from "./apps/calculator";
import { Devices } from "./apps/devices";
import { Fonts } from "./apps/fonts";
import { Minesweeper } from "./apps/minesweeper";
import { Monitor } from "./apps/monitor";
import { Notes } from "./apps/notes";
import { Packages } from "./apps/packages";
import { Settings } from "./apps/settings";
import { Terminal } from "./apps/terminal";
import { C } from "./theme";
import type { IconSpec } from "./ui";

export type AppProps = { id: number; width: number; height: number };

export type App = {
  id: string;
  title: string;
  /** What the start menu says under the title. */
  blurb: string;
  icon: IconSpec;
  size: [number, number];
  /** One window at most: opening it again focuses that one. */
  single: boolean;
  component: (props: AppProps) => ReactNode;
};

export const APPS: App[] = [
  { id: "terminal", title: "Terminal", blurb: "A shell in TypeScript", icon: { glyph: ">_", color: C.green, mono: true }, size: [640, 400], single: false, component: Terminal },
  { id: "notes", title: "Notes", blurb: "Write something down", icon: { glyph: "✎", color: C.yellow }, size: [460, 360], single: false, component: Notes },
  { id: "calculator", title: "Calculator", blurb: "Numbers, as JS does them", icon: { glyph: "±", color: C.peach }, size: [276, 382], single: true, component: Calculator },
  { id: "minesweeper", title: "Minesweeper", blurb: "Don't click the mines", icon: { glyph: "⚑", color: C.red }, size: [312, 388], single: true, component: Minesweeper },
  { id: "monitor", title: "System Monitor", blurb: "Memory, GC, frames", icon: { glyph: "≋", color: C.teal }, size: [500, 500], single: true, component: Monitor },
  { id: "devices", title: "Devices", blurb: "PCI, ACPI, interrupts", icon: { glyph: "⚡", color: C.sapphire }, size: [580, 580], single: true, component: Devices },
  { id: "packages", title: "Packages", blurb: "Every npm package in jsOS", icon: { glyph: "▦", color: C.maroon }, size: [560, 560], single: true, component: Packages },
  { id: "fonts", title: "Fonts & Scripts", blurb: "Text in many languages", icon: { glyph: "Aa", color: C.mauve }, size: [500, 470], single: true, component: Fonts },
  { id: "settings", title: "Settings", blurb: "Accent and wallpaper", icon: { glyph: "⚙", color: C.overlay1 }, size: [420, 330], single: true, component: Settings },
  { id: "about", title: "About jsOS", blurb: "What this is", icon: { glyph: "i", color: C.blue }, size: [500, 440], single: true, component: About },
];

export function app(id: string): App {
  const a = APPS.find((x) => x.id === id);
  if (a === undefined) throw new Error(`no app ${id}`);
  return a;
}
