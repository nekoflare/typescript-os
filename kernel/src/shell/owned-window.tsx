// A window an app opens itself, owned by the window it's opened from: a
// dialog or a popup (a menu). The app draws what is in it, in the same React
// tree as the rest of it (a react-fb screen portal: its state and context
// carry over), into pixels the desktop composites in a window manager
// window; the window manager draws its decorations (a dialog's title bar
// and frame) and decides where it goes, what is on top, and what a modal
// dialog blocks. For apps in agents of their own (app-agent.ts).
//
//   {open ? <OwnedWindow title="About" width={300} height={120} onClose={() => setOpen(false)}>...</OwnedWindow> : null}
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { print } from "jsos:intrinsics";
import { newScreen } from "../fb";
import type { Surface } from "../fb";
import { View, screenPortal } from "../react-fb";
import type { KeyInfo, ScreenPortal } from "../react-fb";
import type { FromApp } from "./app-protocol";
import { rootTextStyle, useColors, useTheme } from "./theme";
import type { WinKind } from "./wm";

type Open = { key: number; root: ScreenPortal; surface: Surface; onClose?: () => void; onDismiss?: () => void };

/** The app's own windows by its number for them (the main window, 0, isn't here). */
const windows = new Map<number, Open>();
let send: ((m: FromApp) => void) | null = null;
let nextKey = 1;

/** The window the windows opened inside it are owned by (0: the main window). */
const OwnerContext = createContext(0);

/** The agent's way to the desktop (app-agent.ts). */
export function hostWindows(to: (m: FromApp) => void): void {
  send = to;
}

/** The pointer over window `win`'s content. */
export function windowPointer(win: number, x: number, y: number, buttons: number, wheel: number): void {
  windows.get(win)?.root.pointer(x, y, buttons, wheel);
}

/** A key for window `win`. */
export function windowKey(win: number, down: boolean, info: KeyInfo): void {
  windows.get(win)?.root.key(down, info);
}

/** The user asked to close window `win`. */
export function windowClose(win: number): void {
  windows.get(win)?.onClose?.();
}

/** A press outside popup `win`, or its owner lost the focus. */
export function windowDismiss(win: number): void {
  const w = windows.get(win);
  (w?.onDismiss ?? w?.onClose)?.();
}

function sharedSurface(width: number, height: number): Surface {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  return { pixels: new Uint32Array(new SharedArrayBuffer(w * h * 4)), width: w, height: h };
}

type Props = {
  /** "dialog" (the default: a title bar, modal unless `modal` is false) or "popup" (no decorations: a menu). */
  kind?: WinKind;
  modal?: boolean;
  title?: string;
  /** Where its content goes, from the top left of the content of the window it's opened from; centered over that window if not given. */
  x?: number;
  y?: number;
  /** Its content's size. */
  width: number;
  height: number;
  /** The user asked to close it (its close button, Alt+F4): close it, or don't. */
  onClose?: () => void;
  /** A press outside a popup, or its owner lost the focus (onClose if not given). */
  onDismiss?: () => void;
  testID?: string;
  children?: ReactNode;
};

export function OwnedWindow({ kind = "dialog", modal, title = "", x, y, width, height, onClose, onDismiss, testID, children }: Props) {
  const owner = useContext(OwnerContext);
  const { theme } = useTheme();
  const C = useColors();
  const [win] = useState((): Open => {
    if (send === null) print("OwnedWindow outside an app's agent: nothing shows it");
    const key = nextKey++;
    const surface = sharedSurface(width, height);
    let root: ScreenPortal | null = null;
    const screen = newScreen(surface, {
      present: (x0, y0, x1, y1) => send?.({ type: "frame", win: key, x0, y0, x1, y1, ids: root?.testIds() ?? {} }),
      cursor: (cursor) => send?.({ type: "cursor", win: key, cursor }),
    });
    root = screenPortal(screen, { background: C.base });
    const w: Open = { key, root, surface, onClose, onDismiss };
    windows.set(key, w);
    send?.({ type: "open", win: key, owner, kind, modal: kind === "dialog" && modal !== false, title, x, y, w: surface.width, h: surface.height, pixels: surface.pixels });
    return w;
  });
  win.onClose = onClose;
  win.onDismiss = onDismiss;
  useEffect(
    () => () => {
      windows.delete(win.key);
      win.root.unmount();
      send?.({ type: "closed", win: win.key });
    },
    [],
  );
  const opened = useRef(false);
  useEffect(() => {
    if (!opened.current) {
      opened.current = true;
      return;
    }
    let s = win.surface;
    if (s.width !== Math.max(1, Math.round(width)) || s.height !== Math.max(1, Math.round(height))) {
      s = sharedSurface(width, height);
      win.surface = s;
      win.root.resize(s);
    }
    send?.({ type: "update", win: win.key, title, w: s.width, h: s.height, pixels: s.pixels });
  }, [title, width, height]);
  return win.root.portal(
    <OwnerContext.Provider value={win.key}>
      <View testID={testID} style={{ width, height, backgroundColor: C.base, ...rootTextStyle(theme.look, C) }}>
        {children}
      </View>
    </OwnerContext.Provider>,
  );
}
