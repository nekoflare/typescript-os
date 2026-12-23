// The list of the apps, for whoever asks what one is called, or looks like:
// apps.tsx, which has them all, puts them in. So this imports none of them,
// and neither does what asks. (Modules that import each other in a circle
// are compiled as one, which nearly all of the desktop's once were.)
import type { ReactNode } from "react";
import type { IconName, Surface } from "@/fb";
import { hasUserland } from "@/fs/service";
import { aeroName } from "./aero/controls-names";
import { SWITCH_TO_AERO, SWITCH_TO_CLASSIC } from "./art";
import { usePrograms } from "./programs";
import type { Program } from "./programs";
import { otherLook, sessionTheme, switchLook } from "./settings";
import type { Look } from "./theme";

/** `arg` is what the window was opened with (WM's open), if anything. */
export type AppProps = {
  id: number;
  width: number;
  height: number;
  arg?: string;
};

export type App = {
  id: string;
  title: string;
  /** What the start menu says under the title. */
  blurb: string;
  /** A Windows 95 icon (../fb's ICONS). */
  icon: IconName | Surface;
  size: [number, number];
  /** The same in the aero look, if it's another: Windows 7's programs' own sizes. */
  aeroSize?: [number, number];
  /** Whether it's `fixed` in the aero look, if that's another. */
  aeroFixed?: boolean;
  /** One window at most: opening it again focuses that one. */
  single: boolean;
  /** The window fits the app's content (the app sizes it with the WM's `fit`): no grip, no maximize. */
  fixed?: boolean;
  /**
   * The app runs in an agent of its own (app-agent.ts): its own heap and
   * React tree, preemptively scheduled, drawing into memory its window
   * shows; End Task ends it. Not yet for apps that show popups over the
   * desktop (the WM's `popup`).
   */
  agent?: boolean;
  /** For an app in an agent of its own: what only the desktop's agent knows and it needs, asked as it starts: its `arg`, opened without one. */
  told?: () => string;
  /** Wayland clients' windows (wayland.ts): what's in them is theirs. */
  wayland?: boolean;
  /** Not in the start menu or on the desktop (open it by id: the terminal's `open`). */
  hidden?: boolean;
  component: (props: AppProps) => ReactNode;
  /** A program of the userland's, whose windows are its own: how it's started. */
  start?: () => void;
};

/** Those the kernel has: none until apps.tsx was imported, which the desktop's and apps' agents do as they start. */
export const APPS: App[] = [];

let sevens: App[] = [];
/** The apps as the aero look calls them. */
function apps7(): App[] {
  if (sevens.length !== APPS.length)
    sevens = APPS.map((a) => ({
      ...a,
      title: aeroName(a.id, a.title),
      fixed: a.aeroFixed ?? a.fixed,
    }));
  return sevens;
}
const named = (look: Look): App[] => (look === "aero" ? apps7() : APPS);
/** What app `id` is called in a look, if it's one of the desktop's own. */
export const titleIn = (look: Look, id: string): string | undefined =>
  named(look).find((a) => a.id === id)?.title;

let known: Program[] = [];
let started: App[] = [];
/** The userland's programs, as apps. */
function userland(): App[] {
  const { programs } = usePrograms.getState();
  if (programs !== known) {
    known = programs;
    started = programs.map((p) => ({
      id: `run:${p.id}`,
      title: p.title,
      blurb: p.blurb,
      icon: p.icon ?? "programs",
      size: [0, 0],
      single: false,
      component: () => null,
      start: p.start,
    }));
  }
  return started;
}

/**
 * What goes to the other look and back, on the desktop and in the menus: its
 * title says where to, and its icon is that one's.
 */
export function switchApp(look: Look): App {
  const aero = otherLook(look) === "aero";
  return {
    id: "switch-look",
    title: aero ? "Switch to W7" : "Switch to W95",
    blurb: aero ? "Glass, as in 2009" : "Gray, as in 1995",
    icon: aero ? SWITCH_TO_AERO : SWITCH_TO_CLASSIC,
    size: [0, 0],
    single: true,
    component: () => null,
    start: switchLook,
  };
}

/** The apps the desktop offers: Bash and the installer only with a userland. */
export const SHOWN_APPS = (look = sessionTheme().look): App[] =>
  named(look).filter(
    (a) =>
      a.hidden !== true &&
      ((a.id !== "bash" && a.id !== "bash-admin" && a.id !== "installer") ||
        hasUserland()),
  );
/** The apps the menus offer: those, the way to the other look, and the userland's. */
export const MENU_APPS = (): App[] => [
  ...SHOWN_APPS(),
  switchApp(sessionTheme().look),
  ...userland(),
];

export function app(id: string): App {
  const a =
    named(sessionTheme().look).find((x) => x.id === id) ??
    (id === "switch-look"
      ? switchApp(sessionTheme().look)
      : id.startsWith("run:")
        ? userland().find((x) => x.id === id)
        : undefined);
  if (a === undefined) throw new Error(`no app ${id}`);
  return a;
}
