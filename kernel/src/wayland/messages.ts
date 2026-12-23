// What the Wayland server (in the POSIX agent) and the desktop say to each
// other. A client's toplevel is a window of the desktop's (`root` numbers
// them), and what it opens over it, popups and the toplevels it's the parent
// of, are windows that window owns, about which they speak as the desktop and
// an app's agent do (shell/app-protocol.ts; the toplevel itself is window 0).
import type { Surface as Image } from "@/fb";
import type { Layout } from "@/keyboard";
import type { FromApp, ToApp } from "@/shell/app-protocol";

/** A toplevel's window, as the client wants it. */
export type WindowState = {
  title: string;
  /** Its size and contents. */
  w: number;
  h: number;
  pixels: Uint32Array;
  /** The client draws its own decorations. */
  frameless: boolean;
  resizable: boolean;
  /** Which wl-configure that answers. */
  configured: number;
};

export type FromWayland =
  | {
      type: "wl-open";
      root: number;
      appId: string;
      icon: Image | null;
      /** It asked for all of the screen before it was opened. */
      fullscreen: boolean;
      window: WindowState;
    }
  | { type: "wl-state"; root: number; window: WindowState }
  | { type: "wl-icon"; root: number; icon: Image | null }
  | { type: "wl-closed"; root: number }
  | { type: "wl-app"; root: number; m: FromApp }
  /** The client wants something done to a window. Edges: 1 top, 2 bottom, 4 left, 8 right. */
  | {
      type: "wl-do";
      root: number;
      win: number;
      what:
        | "move"
        | "resize"
        | "minimize"
        | "maximize"
        | "unmaximize"
        | "fullscreen"
        | "unfullscreen"
        | "activate";
      edges: number;
    }
  /** The pointer over a window is one of cursor-shape-v1's shapes. */
  | { type: "wl-shape"; root: number; win: number; shape: number }
  | { type: "wl-bell" }
  /** (posix/service.ts's:) the server is gone, and with it all windows; `missing`: it was never there, why, if nothing else shows that. */
  | { type: "wl-reset"; missing?: string };

export type ToWayland =
  /** How big the desktop is, and what of it windows have. */
  | {
      type: "wl-desktop";
      w: number;
      h: number;
      areaW: number;
      areaH: number;
      /** Frames a second the display shows. */
      rate: number;
    }
  | { type: "wl-app"; root: number; m: ToApp }
  /** A window should be this big (0: as big as it wants). */
  | {
      type: "wl-configure";
      root: number;
      win: number;
      n: number;
      w: number;
      h: number;
      maximized: boolean;
      fullscreen: boolean;
    }
  /** A window has the focus, or lost it. */
  | { type: "wl-focus"; root: number; win: number; active: boolean }
  /** A window is hidden (it's minimized), or isn't any more. */
  | { type: "wl-show"; root: number; win: number; shown: boolean }
  /** Where a window's contents are on the desktop. */
  | { type: "wl-place"; root: number; win: number; x: number; y: number }
  /** The desktop closed a toplevel's window, whatever the client says. */
  | { type: "wl-gone"; root: number }
  /** Keys are typed with this layout from now on. */
  | { type: "wl-keymap"; layout: Layout };
