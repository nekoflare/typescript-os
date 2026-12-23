// The window manager's state: open windows in stacking order (last on top),
// which one is focused, and what can happen to them. The shell keeps it in
// a reducer; components reach the actions through WMContext.
//
// A window may be owned by another (an app's dialogs and menus, which the
// app draws in windows of their own): it stays above its owner, is raised
// with it, hidden while the owner is minimized and closed with it, and has
// no taskbar button. A dialog has a title bar (only a close button); a
// modal one blocks its owner: focusing the owner focuses the dialog, and a
// press on the owner flashes the dialog's title bar (and the system dings).
// A popup (a menu) has no decorations, is above every other window and
// never takes the focus from its owner; the app closes it.
//
// A window that's maximized, or tiled (in a half or a quarter of the desktop:
// snap.ts), keeps the place and size it goes back to.
import { createContext, useContext } from "react";
import type { Surface } from "@/fb";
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
  /** The part of the desktop it's in (null: where it was put). */
  tiled: Tile | null;
  /** What the app was opened with (the image viewer: a file name). */
  arg?: string;
  /** The window that owns it (null: a top-level window). */
  owner: number | null;
  kind: WinKind;
  /** A dialog that blocks its owner. */
  modal: boolean;
  /** Which of its app's windows it is, as the app numbers them (0: its main window). */
  key: number;
} & WinLook;

/** What a window's decorations are like, where that's not its app's (or kind's) to say. */
export type WinLook = {
  /** The app draws its title bar itself: there's only a border around it. */
  frameless?: boolean;
  /** Whether it has a grip (a dialog has none unless this says so). */
  resizable?: boolean;
  /** Over the whole screen, without decorations. */
  fullscreen?: boolean;
  icon?: Surface;
  /**
   * That many pixels at the top of the content are the frame's glass, in the
   * aero look: the title bar goes on into them, without the title and the
   * icon, and the window is dragged by them. What's in the content is
   * transparent there but for what it draws on the glass (./aero/windows.ts's
   * useGlassTop).
   */
  glassTop?: number;
  /** With that: the title bar has its title and icon all the same (Internet Explorer's). */
  glassTitled?: boolean;
  /** In the aero look: the title bar has only a close button (a wizard's, the Volume Mixer's). */
  closeOnly?: boolean;
  /** In the aero look: the title bar has its icon, but not the title, which is still said wherever else the window is (Now Playing's). */
  untitled?: boolean;
};

export type WinKind = "normal" | "dialog" | "popup";

/** Halves and quarters of the desktop. */
export type Tile =
  "left" | "right" | "top-left" | "top-right" | "bottom-left" | "bottom-right";
/** What a window can be told to be: all of the desktop, a tile of it, or (null) what it was before. */
export type Arrangement = Tile | "maximized" | null;

export type Place = { x: number; y: number; w: number; h: number };

/** Where a window that's arranged like that is on a w x h desktop. */
export function placeFor(
  to: Exclude<Arrangement, null>,
  w: number,
  h: number,
): Place {
  if (to === "maximized") return { x: 0, y: 0, w, h };
  const [cw, ch] = [Math.floor(w / 2), Math.floor(h / 2)];
  const [top, bottom] = [to.startsWith("top"), to.startsWith("bottom")];
  const right = to.endsWith("right");
  return {
    x: right ? cw : 0,
    y: bottom ? ch : 0,
    w: right ? w - cw : cw,
    h: top ? ch : bottom ? h - ch : h,
  };
}

/** Where a window is on a w x h desktop. */
export function placeOf(win: Win, w: number, h: number): Place {
  if (win.maximized || win.fullscreen === true)
    return placeFor("maximized", w, h);
  return win.tiled !== null
    ? placeFor(win.tiled, w, h)
    : { x: win.x, y: win.y, w: win.w, h: win.h };
}

export type WMState = {
  wins: Win[];
  focus: number | null;
  nextId: number;
  area: { w: number; h: number };
  /** The window whose title bar flashes, and how many times one has (each new flash restarts it). */
  flash: { id: number; n: number } | null;
};

export type WMAction =
  | {
      type: "open";
      app: string;
      title: string;
      w: number;
      h: number;
      single: boolean;
      arg?: string;
      look?: WinLook;
    }
  | { type: "close"; id: number }
  | { type: "focus"; id: number }
  | { type: "move"; id: number; x: number; y: number }
  | { type: "resize"; id: number; w: number; h: number; exact?: boolean }
  | { type: "minimize"; id: number }
  | { type: "maximize"; id: number }
  /** A window is maximized or tiled, or goes back to what it was before (or to `at`). */
  | { type: "arrange"; id: number; to: Arrangement; at?: Place }
  | { type: "title"; id: number; title: string }
  | { type: "look"; id: number; look: WinLook }
  | { type: "area"; w: number; h: number }
  /** A window owned by `owner` (its app's), at (x, y) on the desktop. */
  | {
      type: "open-owned";
      owner: number;
      kind: WinKind;
      modal: boolean;
      key: number;
      title: string;
      x: number;
      y: number;
      w: number;
      h: number;
      look?: WinLook;
    }
  /** Flashes window `id`'s title bar (a press on the window it blocks). */
  | { type: "flash"; id: number };

/** Where a window may go in a w x h desktop: its title bar stays reachable. */
export function clampPosition(
  w: number,
  h: number,
  x: number,
  y: number,
): { x: number; y: number } {
  return {
    x: Math.max(80 - w, Math.min(x, w - 80)),
    y: Math.max(0, Math.min(y, h - 40)),
  };
}

/** The top-level window `id` is in: its owner's owner's... (itself, if it has no owner). */
export function rootOf(wins: Win[], id: number): Win | undefined {
  let w = wins.find((x) => x.id === id);
  while (w !== undefined && w.owner !== null) {
    const owner = w.owner;
    w = wins.find((x) => x.id === owner);
  }
  return w;
}

/** The windows `id` owns, and the ones they own, and so on. */
function ownedBy(wins: Win[], id: number): Set<number> {
  const out = new Set<number>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const w of wins) {
      if (
        w.owner !== null &&
        (w.owner === id || out.has(w.owner)) &&
        !out.has(w.id)
      ) {
        out.add(w.id);
        grew = true;
      }
    }
  }
  return out;
}

/** The modal dialog that blocks window `id` (the last of a chain of them: a dialog's own modal dialog), or null. */
export function blockerOf(wins: Win[], id: number): number | null {
  let blocker: number | null = null;
  for (let at = id; ;) {
    const d = wins.find(
      (w) => w.owner === at && w.kind === "dialog" && w.modal,
    );
    if (d === undefined) return blocker;
    blocker = d.id;
    at = d.id;
  }
}

/** Whether window `w` shows: its top-level window isn't minimized. */
export function isShown(wins: Win[], w: Win): boolean {
  const r = w.owner === null ? w : rootOf(wins, w.id);
  return r !== undefined && !r.minimized;
}

/** Whether screen point (x, y) is the desktop's own: on it (not the taskbar), with no window that shows over it. */
export function onDesktop(s: WMState, x: number, y: number): boolean {
  if (x < 0 || y < 0 || x >= s.area.w || y >= s.area.h) return false;
  return !s.wins.some((w) => {
    if (!isShown(s.wins, w)) return false;
    const p = placeOf(w, s.area.w, s.area.h);
    return x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h;
  });
}

/** The topmost window that shows and can take the focus (not a popup). */
function topmost(wins: Win[]): number | null {
  for (let i = wins.length - 1; i >= 0; i--)
    if (wins[i].kind !== "popup" && isShown(wins, wins[i])) return wins[i].id;
  return null;
}

/**
 * Raises `id` with everything in its top-level window's group (the window
 * and what it owns), `id` and what it owns on top of the rest of it; popups
 * stay above every other window.
 */
function raise(wins: Win[], id: number): Win[] {
  const root = rootOf(wins, id);
  if (root === undefined) return wins;
  const group = ownedBy(wins, root.id);
  group.add(root.id);
  const top = ownedBy(wins, id);
  top.add(id);
  const rest = wins.filter((w) => !group.has(w.id));
  const below = wins.filter((w) => group.has(w.id) && !top.has(w.id));
  const above = wins.filter((w) => top.has(w.id));
  const all = [...rest, ...below, ...above];
  return [
    ...all.filter((w) => w.kind !== "popup"),
    ...all.filter((w) => w.kind === "popup"),
  ];
}

/** Focuses window `id` (or the modal dialog blocking it), raising its group and showing it again if minimized. */
function focus(s: WMState, id: number): WMState {
  const w = s.wins.find((x) => x.id === id);
  if (w === undefined || w.kind === "popup") return s;
  const target = blockerOf(s.wins, id) ?? id;
  const root = rootOf(s.wins, target);
  let wins =
    root !== undefined && root.minimized
      ? s.wins.map((x) => (x.id === root.id ? { ...x, minimized: false } : x))
      : s.wins;
  wins = raise(wins, target);
  if (s.focus === target && wins.every((x, i) => x === s.wins[i])) return s;
  return { ...s, wins, focus: target };
}

export function wmReducer(s: WMState, a: WMAction): WMState {
  const update = (id: number, f: (w: Win) => Win) =>
    s.wins.map((w) => (w.id === id ? f(w) : w));
  switch (a.type) {
    case "open": {
      const existing = a.single
        ? s.wins.find((w) => w.app === a.app && w.owner === null)
        : undefined;
      if (existing !== undefined) return focus(s, existing.id);
      // Cascade new windows from the top left, within the desktop.
      const n = s.wins.filter((w) => w.owner === null).length;
      const w = Math.min(a.w, s.area.w - 40);
      const h = Math.min(a.h, s.area.h - 40);
      const x = Math.min(140 + ((n * 36) % 300), s.area.w - w - 20);
      const y = Math.min(40 + ((n * 30) % 240), s.area.h - h - 20);
      const win: Win = {
        id: s.nextId,
        app: a.app,
        title: a.title,
        x,
        y,
        w,
        h,
        minimized: false,
        maximized: false,
        tiled: null,
        arg: a.arg,
        owner: null,
        kind: "normal",
        modal: false,
        key: 0,
        ...a.look,
      };
      return {
        ...s,
        wins: raise([...s.wins, win], win.id),
        focus: win.id,
        nextId: s.nextId + 1,
      };
    }
    case "open-owned": {
      const owner = s.wins.find((w) => w.id === a.owner);
      if (owner === undefined) return s;
      // On the desktop: a popup all of it (a menu opens up or left where it must), a dialog its title bar at least.
      const w = Math.max(1, Math.min(a.w, s.area.w));
      const h = Math.max(1, Math.min(a.h, s.area.h));
      const at =
        a.kind === "popup"
          ? {
              x: Math.max(0, Math.min(a.x, s.area.w - w)),
              y: Math.max(0, Math.min(a.y, s.area.h - h)),
            }
          : clampPosition(s.area.w, s.area.h, a.x, a.y);
      const win: Win = {
        id: s.nextId,
        app: owner.app,
        title: a.title,
        ...at,
        w,
        h,
        minimized: false,
        maximized: false,
        tiled: null,
        owner: owner.id,
        kind: a.kind,
        modal: a.kind === "dialog" && a.modal,
        key: a.key,
        ...a.look,
      };
      const opened = { ...s, wins: [...s.wins, win], nextId: s.nextId + 1 };
      // A dialog takes the focus; a popup leaves it with its owner.
      return a.kind === "popup"
        ? { ...opened, wins: raise(opened.wins, win.id) }
        : focus(opened, win.id);
    }
    case "close": {
      if (!s.wins.some((w) => w.id === a.id)) return s;
      const gone = ownedBy(s.wins, a.id);
      gone.add(a.id);
      const closed = s.wins.find((w) => w.id === a.id) as Win;
      const wins = s.wins.filter((w) => !gone.has(w.id));
      const next = {
        ...s,
        wins,
        flash: s.flash !== null && gone.has(s.flash.id) ? null : s.flash,
      };
      if (s.focus === null || !gone.has(s.focus)) return next;
      // The focus goes back to the owner (or what blocks it), else to the topmost window.
      if (closed.owner !== null && wins.some((w) => w.id === closed.owner))
        return focus({ ...next, focus: null }, closed.owner);
      return { ...next, focus: topmost(wins) };
    }
    case "focus":
      return focus(s, a.id);
    case "move": {
      const { x, y } = clampPosition(s.area.w, s.area.h, a.x, a.y);
      return { ...s, wins: update(a.id, (w) => ({ ...w, x, y })) };
    }
    case "area": {
      if (a.w === s.area.w && a.h === s.area.h) return s;
      // A smaller desktop (a new display mode) moves windows back onto it, as
      // Windows does. One that sticks out sticks out as far as it did.
      const back = (at: number, size: number, was: number, is: number) => {
        const out = Math.max(0, at + size - was);
        return Math.max(Math.min(0, at), Math.min(at, is - size + out));
      };
      const fit = (w: Win): Win => {
        const x = back(w.x, w.w, s.area.w, a.w);
        const y = back(w.y, w.h, s.area.h, a.h);
        return x === w.x && y === w.y ? w : { ...w, x, y };
      };
      return { ...s, area: { w: a.w, h: a.h }, wins: s.wins.map(fit) };
    }
    case "resize":
      if (a.exact)
        // An app sizing its own window (Minesweeper to its field): any size,
        // moved back onto the desktop if it now sticks out.
        return {
          ...s,
          wins: update(a.id, (w) =>
            w.w === a.w && w.h === a.h
              ? w
              : {
                  ...w,
                  w: a.w,
                  h: a.h,
                  x: Math.max(0, Math.min(w.x, s.area.w - a.w)),
                  y: Math.max(0, Math.min(w.y, s.area.h - a.h)),
                },
          ),
        };
      return {
        ...s,
        wins: update(a.id, (w) => ({
          ...w,
          w: Math.max(240, a.w),
          h: Math.max(160, a.h),
        })),
      };
    case "minimize": {
      // An owned window goes with its top-level one.
      const root = rootOf(s.wins, a.id);
      if (root === undefined) return s;
      const wins = s.wins.map((w) =>
        w.id === root.id ? { ...w, minimized: true } : w,
      );
      const group = ownedBy(s.wins, root.id);
      group.add(root.id);
      return {
        ...s,
        wins,
        focus: s.focus !== null && group.has(s.focus) ? topmost(wins) : s.focus,
      };
    }
    case "maximize": {
      const w = s.wins.find((x) => x.id === a.id);
      if (
        w === undefined ||
        w.owner !== null ||
        blockerOf(s.wins, a.id) !== null
      )
        return s;
      return {
        ...s,
        wins: raise(
          update(a.id, (x) => ({ ...x, maximized: !x.maximized, tiled: null })),
          a.id,
        ),
        focus: a.id,
      };
    }
    case "arrange": {
      const w = s.wins.find((x) => x.id === a.id);
      if (
        w === undefined ||
        w.kind === "popup" ||
        (a.to !== null && w.owner !== null) ||
        blockerOf(s.wins, a.id) !== null
      )
        return s;
      const wins = update(a.id, (x) => ({
        ...x,
        ...a.at,
        maximized: a.to === "maximized",
        tiled: a.to === "maximized" ? null : a.to,
      }));
      return { ...s, wins: raise(wins, a.id), focus: a.id };
    }
    case "title":
      return { ...s, wins: update(a.id, (w) => ({ ...w, title: a.title })) };
    case "look":
      return { ...s, wins: update(a.id, (w) => ({ ...w, ...a.look })) };
    case "flash":
      return s.wins.some((w) => w.id === a.id)
        ? { ...s, flash: { id: a.id, n: (s.flash?.n ?? 0) + 1 } }
        : s;
  }
}

export type WM = {
  /** Opens app `app`, with `arg` for apps that open something (the image viewer: a file name). */
  open(app: string, arg?: string): void;
  /** Opens a window of an app's with a title, and a content size, of its own. */
  openSized(
    app: string,
    arg: string,
    title: string,
    w: number,
    h: number,
    look: WinLook,
  ): void;
  close(id: number): void;
  focus(id: number): void;
  move(id: number, x: number, y: number): void;
  resize(id: number, w: number, h: number): void;
  /** Sizes a window so its content area is w x h, whatever the look (for apps whose window fits their content). */
  fit(id: number, w: number, h: number): void;
  minimize(id: number): void;
  maximize(id: number): void;
  arrange(id: number, to: Arrangement, at?: Place): void;
  setTitle(id: number, title: string): void;
  setLook(id: number, look: WinLook): void;
  /**
   * Opens a window owned by window `owner` (its app's: a dialog or a menu),
   * at (x, y) on the desktop, w x h with its decorations; `key` is the app's
   * own number for it. The window manager gives it an id (the next one).
   */
  openOwned(
    owner: number,
    kind: WinKind,
    modal: boolean,
    key: number,
    title: string,
    x: number,
    y: number,
    w: number,
    h: number,
    look?: WinLook,
  ): void;
  /** A press on a window a modal dialog blocks: the system dings and the dialog's title bar flashes. */
  blocked(id: number): void;
  /** The shell's own actions, for apps that drive it (the terminal's `open`). */
  /** Asks how the session is to end, with that chosen. */
  shutdown(what?: "shutdown" | "restart" | "logoff"): void;
  /** The windows as of the last render (for apps that list them: Task Manager polls it). */
  state(): WMState;
  /** A file about to be put in the Desktop folder, `name`, is to have its icon in the cell at screen point (x, y), if that's free. */
  placeIcon(name: string, x: number, y: number): void;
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
    return w === undefined
      ? `#${id}`
      : w.title === ""
        ? `${w.kind} #${w.key}`
        : w.title;
  };
  switch (a.type) {
    case "open":
      return a.arg === undefined
        ? `open ${a.title}`
        : `open ${a.title}: ${a.arg}`;
    case "close":
      return `close ${title(a.id)}`;
    case "minimize":
      return `minimize ${title(a.id)}`;
    case "maximize":
      return `maximize ${title(a.id)}`;
    case "arrange":
      return a.to === "maximized"
        ? `maximize ${title(a.id)}`
        : a.to === null
          ? `restore ${title(a.id)}`
          : `tile ${title(a.id)} ${a.to}`;
    case "focus":
      return s.focus === a.id ? null : `focus ${title(a.id)}`;
    case "open-owned":
      return `open ${a.modal ? "modal " : ""}${a.kind} ${a.title === "" ? `#${a.key}` : a.title} over ${title(a.owner)}`;
    case "flash":
      return `ding, flash ${title(a.id)}`;
    default:
      return null;
  }
}

export { log };
