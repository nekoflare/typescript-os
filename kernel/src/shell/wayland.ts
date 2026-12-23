// The desktop's side of Wayland clients' windows (the server is in the POSIX
// agent: ../wayland/server.ts). A client's toplevel is a window here like any
// app's, of the app "wayland" with the toplevel's number as what it was
// opened with; agent-app.tsx shows it, and the windows it owns, as it does an
// agent's.
import { frontOf } from "./flip";
import type { Surface } from "@/fb";
import type { FromWayland, ToWayland, WindowState } from "@/wayland/messages";
import { onWayland, toWayland } from "@/posix/service";
import { systemSound } from "@/aud/sounds";
import type { FromApp, ToApp } from "./app-protocol";
import type { Desk } from "./agent-app";
import { showError } from "./apps/message";
import { shapeCursor } from "./cursors";
import { usePrograms } from "./programs";
import { rootOf } from "./wm";
import type { WM, WinLook } from "./wm";

/** What a toplevel's windows are shown by (agent-app.tsx), while they are. */
type Shown = {
  receive(m: FromApp): boolean;
  surface(key: number, s: Surface): void;
  grab(key: number, g: { what: "move" | "resize"; edges: number }): void;
};
type Root = {
  number: number;
  window: WindowState;
  icon: Surface | null;
  /** Its window's id, and what shows it, once that's so. */
  id: number | null;
  shown: Shown | null;
  /** What was said before. */
  queued: FromApp[];
  told: number;
};

const roots = new Map<number, Root>();

const surfaceOf = (w: WindowState): Surface =>
  frontOf(undefined, w.pixels, w.w, w.h);
const lookOf = (r: Root): WinLook => ({
  frameless: r.window.frameless,
  resizable: r.window.resizable,
  ...(r.icon === null ? {} : { icon: r.icon }),
});

function say(r: Root, m: FromApp): void {
  if (r.shown !== null) r.shown.receive(m);
  else r.queued.push(m);
}

/** Opens clients' windows on the desktop from now on; returns the way to stop. */
export function attachWayland(wm: WM): () => void {
  const windowOf = (r: Root, key: number) =>
    wm
      .state()
      .wins.find((w) =>
        key === 0
          ? w.id === r.id
          : w.owner !== null &&
            w.key === key &&
            rootOf(wm.state().wins, w.id)?.id === r.id,
      );
  onWayland((m: FromWayland) => {
    if (m.type === "wl-bell") return systemSound("ding");
    if (m.type === "wl-reset") {
      for (const r of [...roots.values()]) {
        roots.delete(r.number);
        if (r.id !== null) wm.close(r.id);
      }
      if (m.missing !== undefined) showError(wm, "System32", m.missing);
      return;
    }
    if (m.type === "wl-open") {
      const icon =
        m.icon ??
        usePrograms.getState().programs.find((p) => p.id === m.appId)?.icon ??
        null;
      const r: Root = {
        number: m.root,
        window: m.window,
        icon,
        id: null,
        shown: null,
        queued: [],
        told: 0,
      };
      roots.set(m.root, r);
      wm.openSized(
        "wayland",
        String(m.root),
        m.window.title,
        m.window.w,
        m.window.h,
        { ...lookOf(r), fullscreen: m.fullscreen },
      );
      return;
    }
    const r = roots.get(m.root);
    if (r === undefined) return;
    if (m.type === "wl-app") say(r, m.m);
    else if (m.type === "wl-shape")
      say(r, { type: "cursor", win: m.win, cursor: shapeCursor(m.shape) });
    else if (m.type === "wl-state") {
      r.window = m.window;
      say(r, {
        type: "update",
        win: 0,
        title: m.window.title,
        w: m.window.w,
        h: m.window.h,
        pixels: m.window.pixels,
        frameless: m.window.frameless,
        resizable: m.window.resizable,
        configured: m.window.configured,
      });
    } else if (m.type === "wl-icon") {
      r.icon = m.icon;
      if (r.id !== null && m.icon !== null) wm.setLook(r.id, { icon: m.icon });
    } else if (m.type === "wl-closed") {
      roots.delete(m.root);
      if (r.id !== null) wm.close(r.id);
    } else {
      const w = windowOf(r, m.win);
      if (w === undefined) return;
      switch (m.what) {
        case "move":
        case "resize":
          r.shown?.grab(m.win, { what: m.what, edges: m.edges });
          break;
        case "minimize":
          wm.minimize(w.id);
          break;
        case "maximize":
        case "unmaximize":
          if (w.maximized !== (m.what === "maximize")) wm.maximize(w.id);
          break;
        case "fullscreen":
        case "unfullscreen":
          wm.setLook(w.id, { fullscreen: m.what === "fullscreen" });
          break;
        case "activate":
          wm.focus(w.id);
          break;
      }
    }
  });
  return () => onWayland(null);
}

/** How big the desktop is, the part of it that's windows', and how many frames a second are shown. */
export function desktopSize(
  w: number,
  h: number,
  areaW: number,
  areaH: number,
  rate: number,
): void {
  toWayland({ type: "wl-desktop", w, h, areaW, areaH, rate });
}

/** Toplevel `number` has window `id`: what's said to it, and to whom it says things once that's connected. */
export function waylandRoot(
  number: number,
  id: number,
  wm: WM,
): { send(m: ToApp): void; desk: Desk; connect(s: Shown): void; gone(): void } {
  const r = roots.get(number);
  const post = (m: ToWayland): void => toWayland(m);
  if (r === undefined) {
    // It's gone already.
    const nothing = (): void => {};
    return {
      send: nothing,
      desk: {
        configure: () => 0,
        focus: nothing,
        show: nothing,
        place: nothing,
      },
      connect: () => wm.close(id),
      gone: nothing,
    };
  }
  r.id = id;
  return {
    send: (m) => post({ type: "wl-app", root: number, m }),
    desk: {
      configure: (win, w, h, maximized, fullscreen) => {
        post({
          type: "wl-configure",
          root: number,
          win,
          n: ++r.told,
          w,
          h,
          maximized,
          fullscreen,
        });
        return r.told;
      },
      focus: (win, active) =>
        post({ type: "wl-focus", root: number, win, active }),
      show: (win, shown) => post({ type: "wl-show", root: number, win, shown }),
      place: (win, x, y) => post({ type: "wl-place", root: number, win, x, y }),
    },
    connect: (s) => {
      r.shown = s;
      s.surface(0, surfaceOf(r.window));
      for (const m of r.queued.splice(0)) s.receive(m);
    },
    gone: () => {
      r.shown = null;
      if (roots.delete(number)) post({ type: "wl-gone", root: number });
    },
  };
}
