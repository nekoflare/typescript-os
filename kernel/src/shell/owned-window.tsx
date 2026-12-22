// A window an app opens itself, owned by the window it's opened from: a
// dialog or a popup (a menu). The app draws what is in it, in the same React
// tree as the rest of it (a react-fb screen portal: its state and context
// carry over), into pixels the desktop composites in a window manager
// window; the window manager draws its decorations (a dialog's title bar
// and frame) and decides where it goes, what is on top, and what a modal
// dialog blocks. Every app has a WindowHost in context: in an agent of its
// own, its agent's (app-agent.ts: the protocol's messages); in the
// desktop's, one agent-app.tsx's LocalApp gives it (the same messages,
// as calls).
//
//   {open ? <OwnedWindow title="About" width={300} height={120} onClose={() => setOpen(false)}>...</OwnedWindow> : null}
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { print } from "jsos:intrinsics";
import { newScreen } from "@/fb";
import { BackBuffer, newBuffers } from "./flip";
import type { Flip } from "./flip";
import { View, screenPortal } from "@/react-fb";
import type { ScreenPortal } from "@/react-fb";
import type { FromApp, ToApp } from "./app-protocol";
import { rootTextStyle, useColors, useTheme } from "./theme";
import type { WinKind } from "./wm";

type Open = {
  key: number;
  root: ScreenPortal;
  surface: BackBuffer;
  /** Tells the desktop of a frame. */
  show(f: Flip | null): void;
  /** The desktop has heard of it (one sized to its content waits for its first layout). */
  opened: boolean;
  onClose?: () => void;
  onDismiss?: () => void;
};

/** An app's way to the desktop for the windows it opens, and theirs back. */
export class WindowHost {
  /** The app's own windows by its number for them (the main window, 0, isn't here). */
  readonly windows = new Map<number, Open>();
  nextKey = 1;
  private out: ((m: FromApp) => void) | null;
  /** What was said before there was anyone to say it to. */
  private queued: FromApp[] = [];

  constructor(out: ((m: FromApp) => void) | null = null) {
    this.out = out;
  }

  /** From now on, messages go to `out` (and those said so far). */
  connect(out: (m: FromApp) => void): void {
    this.out = out;
    const q = this.queued;
    this.queued = [];
    for (const m of q) out(m);
  }

  send(m: FromApp): void {
    if (this.out !== null) this.out(m);
    else this.queued.push(m);
  }

  /** What the desktop says to one of the windows (its input, a close request, a dismissal); false if it isn't for one. */
  deliver(m: ToApp): boolean {
    if (
      m.type !== "pointer" &&
      m.type !== "key" &&
      m.type !== "shown" &&
      m.type !== "close" &&
      m.type !== "dismiss"
    )
      return false;
    const w = this.windows.get(m.win);
    if (w === undefined) return m.win !== 0;
    if (m.type === "pointer") w.root.pointer(m.x, m.y, m.buttons, m.wheel);
    else if (m.type === "key") w.root.key(m.down, m.info);
    else if (m.type === "shown") w.show(w.surface.shown(m.of, m.buffer));
    else if (m.type === "close") w.onClose?.();
    else (w.onDismiss ?? w.onClose)?.();
    return true;
  }
}

export const WindowHostContext = createContext<WindowHost | null>(null);

/** Where an OwnedWindow outside any app goes: nowhere. */
const nowhere = new WindowHost(() => {});

/** The window the windows opened inside it are owned by (0: the main window). */
const OwnerContext = createContext(0);

function sharedSurface(width: number, height: number): BackBuffer {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  return new BackBuffer(newBuffers(w, h), w, h);
}

type Props = {
  /** "dialog" (the default: a title bar, modal unless `modal` is false) or "popup" (no decorations: a menu). */
  kind?: WinKind;
  modal?: boolean;
  title?: string;
  /** Where its content goes, from the top left of the content of the window it's opened from; centered over that window if not given. Only where it opens: give it another key to open it elsewhere. */
  x?: number;
  y?: number;
  /** Its content's size; without them, its content's own (it opens once that is known: a menu). */
  width?: number;
  height?: number;
  /** The user asked to close it (its close button, Alt+F4): close it, or don't. */
  onClose?: () => void;
  /** A press outside a popup, or its owner lost the focus (onClose if not given). */
  onDismiss?: () => void;
  testID?: string;
  children?: ReactNode;
};

export function OwnedWindow({
  kind = "dialog",
  modal,
  title = "",
  x,
  y,
  width,
  height,
  onClose,
  onDismiss,
  testID,
  children,
}: Props) {
  const owner = useContext(OwnerContext);
  const host = useContext(WindowHostContext) ?? nowhere;
  const { theme } = useTheme();
  const C = useColors();
  const fits = width === undefined || height === undefined;
  const latest = useRef({ title, kind, modal, x, y });
  latest.current = { title, kind, modal, x, y };
  const [win] = useState((): Open => {
    if (host === nowhere) print("OwnedWindow outside an app: nothing shows it");
    const key = host.nextKey++;
    const surface = sharedSurface(width ?? 1, height ?? 1);
    let root: ScreenPortal | null = null;
    const screen = newScreen(surface, {
      present: (x0, y0, x1, y1) => w.show(w.surface.publish(x0, y0, x1, y1)),
      cursor: (cursor) => host.send({ type: "cursor", win: key, cursor }),
    });
    const w: Open = {
      key,
      root: null as unknown as ScreenPortal,
      surface,
      show: (f) => {
        if (f !== null)
          host.send({
            type: "frame",
            win: key,
            ...f,
            ids: root?.testIds() ?? {},
          });
      },
      opened: false,
      onClose,
      onDismiss,
    };
    const open = () => {
      const l = latest.current;
      w.opened = true;
      host.send({
        type: "open",
        win: key,
        owner,
        kind: l.kind,
        modal: l.kind === "dialog" && l.modal !== false,
        title: l.title,
        x: l.x,
        y: l.y,
        w: w.surface.width,
        h: w.surface.height,
        pixels: w.surface.shared,
      });
    };
    // Sized to its content: a surface that size once it's laid out, then the window.
    const fit = (fw: number, fh: number) => {
      if (!host.windows.has(key)) return;
      const s = sharedSurface(fw, fh);
      w.surface = s;
      w.root.resize(s);
      if (!w.opened) open();
      else
        host.send({
          type: "update",
          win: key,
          title: latest.current.title,
          w: s.width,
          h: s.height,
          pixels: s.shared,
        });
    };
    root = screenPortal(
      screen,
      fits ? { background: C.base, fit } : { background: C.base },
    );
    w.root = root;
    host.windows.set(key, w);
    if (!fits) open();
    return w;
  });
  win.onClose = onClose;
  win.onDismiss = onDismiss;
  useEffect(
    () => () => {
      host.windows.delete(win.key);
      win.root.unmount();
      if (win.opened) host.send({ type: "closed", win: win.key });
    },
    [],
  );
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (!win.opened) return;
    let s = win.surface;
    if (
      !fits &&
      (s.width !== Math.max(1, Math.round(width)) ||
        s.height !== Math.max(1, Math.round(height)))
    ) {
      s = sharedSurface(width, height);
      win.surface = s;
      win.root.resize(s);
    }
    host.send({
      type: "update",
      win: win.key,
      title,
      w: s.width,
      h: s.height,
      pixels: s.shared,
    });
  }, [title, width, height]);
  return win.root.portal(
    <OwnerContext.Provider value={win.key}>
      <View
        testID={testID}
        style={{
          ...(fits ? {} : { width, height }),
          backgroundColor: C.base,
          ...rootTextStyle(theme.look, C),
        }}
      >
        {children}
      </View>
    </OwnerContext.Provider>,
  );
}
