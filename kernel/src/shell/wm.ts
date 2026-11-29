// The window manager's state: open windows in stacking order (last on top),
// which one is focused, and what can happen to them. The shell keeps it in
// a reducer; components reach the actions through WMContext.
import { createContext, useContext } from "react";
import type { ReactNode } from "react";
import { log } from "./log";

export type Win = {
  id: number;
  app: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  minimized: boolean;
  maximized: boolean;
  /** What the app was opened with (the image viewer: a file name). */
  arg?: string;
};

export type WMState = { wins: Win[]; focus: number | null; nextId: number; area: { w: number; h: number } };

export type WMAction =
  | { type: "open"; app: string; title: string; w: number; h: number; single: boolean; arg?: string }
  | { type: "close"; id: number }
  | { type: "focus"; id: number }
  | { type: "move"; id: number; x: number; y: number }
  | { type: "resize"; id: number; w: number; h: number; exact?: boolean }
  | { type: "minimize"; id: number }
  | { type: "maximize"; id: number }
  | { type: "title"; id: number; title: string }
  | { type: "area"; w: number; h: number };

/** Where a window may go in a w x h desktop: its title bar stays reachable. */
export function clampPosition(w: number, h: number, x: number, y: number): { x: number; y: number } {
  return { x: Math.max(80 - w, Math.min(x, w - 80)), y: Math.max(0, Math.min(y, h - 40)) };
}

/** The topmost window that isn't minimized. */
function topmost(wins: Win[]): number | null {
  for (let i = wins.length - 1; i >= 0; i--) if (!wins[i].minimized) return wins[i].id;
  return null;
}

function raise(wins: Win[], id: number): Win[] {
  const w = wins.find((x) => x.id === id);
  return w === undefined ? wins : [...wins.filter((x) => x.id !== id), w];
}

export function wmReducer(s: WMState, a: WMAction): WMState {
  const update = (id: number, f: (w: Win) => Win) => s.wins.map((w) => (w.id === id ? f(w) : w));
  switch (a.type) {
    case "open": {
      const existing = a.single ? s.wins.find((w) => w.app === a.app) : undefined;
      if (existing !== undefined) {
        const wins = raise(update(existing.id, (w) => ({ ...w, minimized: false })), existing.id);
        return { ...s, wins, focus: existing.id };
      }
      // Cascade new windows from the top left, within the desktop.
      const n = s.wins.length;
      const w = Math.min(a.w, s.area.w - 40);
      const h = Math.min(a.h, s.area.h - 40);
      const x = Math.min(140 + ((n * 36) % 300), s.area.w - w - 20);
      const y = Math.min(40 + ((n * 30) % 240), s.area.h - h - 20);
      const win: Win = { id: s.nextId, app: a.app, title: a.title, x, y, w, h, minimized: false, maximized: false, arg: a.arg };
      return { ...s, wins: [...s.wins, win], focus: win.id, nextId: s.nextId + 1 };
    }
    case "close": {
      const wins = s.wins.filter((w) => w.id !== a.id);
      return { ...s, wins, focus: s.focus === a.id ? topmost(wins) : s.focus };
    }
    case "focus":
      if (s.focus === a.id && s.wins.length && s.wins[s.wins.length - 1].id === a.id) return s;
      return { ...s, wins: raise(update(a.id, (w) => ({ ...w, minimized: false })), a.id), focus: a.id };
    case "move": {
      const { x, y } = clampPosition(s.area.w, s.area.h, a.x, a.y);
      return { ...s, wins: update(a.id, (w) => ({ ...w, x, y })) };
    }
    case "area":
      return a.w === s.area.w && a.h === s.area.h ? s : { ...s, area: { w: a.w, h: a.h } };
    case "resize":
      if (a.exact)
        // An app sizing its own window (Minesweeper to its field): any size,
        // moved back onto the desktop if it now sticks out.
        return {
          ...s,
          wins: update(a.id, (w) =>
            w.w === a.w && w.h === a.h ? w : { ...w, w: a.w, h: a.h, x: Math.max(0, Math.min(w.x, s.area.w - a.w)), y: Math.max(0, Math.min(w.y, s.area.h - a.h)) },
          ),
        };
      return { ...s, wins: update(a.id, (w) => ({ ...w, w: Math.max(240, a.w), h: Math.max(160, a.h) })) };
    case "minimize": {
      const wins = update(a.id, (w) => ({ ...w, minimized: true }));
      return { ...s, wins, focus: s.focus === a.id ? topmost(wins) : s.focus };
    }
    case "maximize":
      return { ...s, wins: raise(update(a.id, (w) => ({ ...w, maximized: !w.maximized })), a.id), focus: a.id };
    case "title":
      return { ...s, wins: update(a.id, (w) => ({ ...w, title: a.title })) };
  }
}

export type WM = {
  /** Opens app `app`, with `arg` for apps that open something (the image viewer: a file name). */
  open(app: string, arg?: string): void;
  close(id: number): void;
  focus(id: number): void;
  move(id: number, x: number, y: number): void;
  resize(id: number, w: number, h: number): void;
  /** Sizes a window so its content area is w x h, whatever the look (for apps whose window fits their content). */
  fit(id: number, w: number, h: number): void;
  /**
   * Shows `node` over everything, in a box covering the screen (which takes
   * the pointer while it is there), or takes it away (null): menus that may
   * reach past their window.
   */
  popup(key: string, node: ReactNode | null): void;
  minimize(id: number): void;
  maximize(id: number): void;
  setTitle(id: number, title: string): void;
  /** The shell's own actions, for apps that drive it (the terminal's `open`). */
  shutdown(): void;
  /** The windows as of the last render (for apps that list them: Task Manager polls it). */
  state(): WMState;
};

export const WMContext = createContext<WM | null>(null);

export function useWM(): WM {
  const wm = useContext(WMContext);
  if (wm === null) throw new Error("useWM outside the shell");
  return wm;
}

/** Logs window manager actions as they are dispatched. */
export function describe(a: WMAction, s: WMState): string | null {
  const title = (id: number) => {
    const w = s.wins.find((x) => x.id === id);
    return w === undefined ? `#${id}` : w.title;
  };
  switch (a.type) {
    case "open":
      return a.arg === undefined ? `open ${a.title}` : `open ${a.title}: ${a.arg}`;
    case "close":
      return `close ${title(a.id)}`;
    case "minimize":
      return `minimize ${title(a.id)}`;
    case "maximize":
      return `maximize ${title(a.id)}`;
    case "focus":
      return s.focus === a.id ? null : `focus ${title(a.id)}`;
    default:
      return null;
  }
}

export { log };
