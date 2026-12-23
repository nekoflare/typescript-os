// The desktop's side of an app running in an agent of its own
// (app-agent.ts): the box in each of the app's windows that shows the
// pixels the app draws for it (shared memory, repainted where its frames
// say), forwarding the pointer and keys to it. The main window's box starts
// the agent and ends it; the windows the app opens itself (dialogs, menus:
// owned-window.tsx) become window manager windows owned by the window they
// were opened from, and the user's asking to close one, or a press outside
// a menu, goes back to the app. It also carries out the app's window
// manager calls, and the script finds the app's testIDs through it (react-fb
// addRemoteTestIds). An app in the desktop's own agent opens windows the
// same way (LocalApp), its messages calls.
import { useEffect, useRef, useState } from "react";
import { agentAlive } from "jsos:intrinsics";
import type { ReactNode } from "react";
import {
  Worker,
  clearInterval,
  performance,
  queueMicrotask,
  setInterval,
} from "@/globals";
import { attach, detach, filesAgent } from "@/fs/client";
import { credentials, currentUser, rootUser } from "@/session";
import type { Cursor, Surface } from "@/fb";
import { useDisplay } from "@/display";
import { frameRate } from "@/framerate";
import { FrontBuffer, frontOf, newBuffers } from "./flip";
import type { Flip } from "./flip";
import { View, addRemoteTestIds, findByTestId, redraw } from "@/react-fb";
import type { KeyEvent, PointerEvent, RemoteTestId } from "@/react-fb";
import { app } from "./app-list";
import { showError } from "./apps/message";
import type { FromApp, ToApp } from "./app-protocol";
import { useTheme } from "./theme";
import type { Look } from "./theme";
import { DragContext, frameOf } from "./window";
import { systemSound } from "@/aud/sounds";
import { placeOf, rootOf, useWM } from "./wm";
import type { Win, WinKind, WinLook, WM, WMState } from "./wm";
import { WindowHost, WindowHostContext } from "./owned-window";
import { createContext, useContext } from "react";
import { waylandRoot } from "./wayland";
import { endAudioSession, newAudioSession, otherSession } from "@/aud/mixer";
import { AppStreams } from "@/aud/remote";
import type { AudioSession } from "@/aud/mixer";

/**
 * The audio session the shell made for the app (one per window it starts,
 * named from the shell's own list of apps: what Volume Control shows it as
 * is the system's word, not the app's). Streams it opens go in it.
 */
const AudioSessionContext = createContext<AudioSession>(otherSession);

export function useAudioSession(): AudioSession {
  return useContext(AudioSessionContext);
}

type Props = {
  id: number;
  appId: string;
  arg?: string;
  width: number;
  height: number;
  active: boolean;
};

/** An app that hasn't answered a ping for this long is "Not Responding". */
const HANG_MS = 5000;
const notResponding = new Set<number>();

/** Whether the app in window `id` is in an agent that stopped answering (Task Manager's status). */
export function isNotResponding(id: number): boolean {
  return notResponding.has(id);
}

/** What the user does to a window, for whoever decides what's in it (a Wayland client). */
export type Desk = {
  /** The window's content should be this big; tells how many times it was said. */
  configure(
    key: number,
    w: number,
    h: number,
    maximized: boolean,
    fullscreen: boolean,
  ): number;
  focus(key: number, active: boolean): void;
  /** It's minimized, or not any more. */
  show(key: number, shown: boolean): void;
  /** Where its content is on the desktop. */
  place(key: number, x: number, y: number): void;
};
/** Edges: 1 top, 2 bottom, 4 left, 8 right. */
type Grab = { what: "move" | "resize"; edges: number };

/** An app's agent, by the id of its main window: its windows by the app's numbers for them (0: the main window). */
type Agent = {
  send(m: ToApp): void;
  /** The pixels of the windows it opened. */
  surfaces: Map<number, Surface>;
  cursors: Map<number, Cursor | undefined>;
  /** Where each window's testIDs are (from its last frame). */
  ids: Map<number, Record<string, RemoteTestId>>;
  /** The boxes showing the windows it opened, and how to re-render them (new pixels, a new cursor). */
  boxes: Map<number, unknown>;
  changed: Map<number, () => void>;
  /** Its windows' sizes are its to decide. */
  desk: Desk | null;
  /** What each was told of its size last (which time that was, and its state), and which its app has answered. */
  configured: Map<number, { n: number; state: string }>;
  answered: Map<number, number>;
  /** What the pointer does to each (its app said so) while a button is held. */
  grabs: Map<number, Grab>;
};
const agents = new Map<number, Agent>();

/** The window manager's window for the app's window `key`, in the app whose main window is `main`. */
function windowOf(s: WMState, main: number, key: number): Win | undefined {
  if (key === 0) return s.wins.find((w) => w.id === main);
  return s.wins.find(
    (w) =>
      w.owner !== null && w.key === key && rootOf(s.wins, w.id)?.id === main,
  );
}

/** The agent showing window `win` (null: it isn't an app's in an agent, or it's an agent's main window). */
function agentOf(wins: Win[], win: Win): Agent | null {
  if (win.owner === null)
    return app(win.app).wayland === true ? (agents.get(win.id) ?? null) : null;
  const root = rootOf(wins, win.id);
  return root === undefined ? null : (agents.get(root.id) ?? null);
}

/** The user asks to close window `win`: true if its app (in an agent, or a Wayland client) was asked to, false if the window manager closes it. */
export function askToClose(wins: Win[], win: Win): boolean {
  const a = agentOf(wins, win);
  if (a === null) return false;
  a.send({ type: "close", win: win.key });
  return true;
}

/** A press outside popup `win`, or its owner lost the focus: its app closes it. */
export function dismissPopup(wins: Win[], win: Win): void {
  agentOf(wins, win)?.send({ type: "dismiss", win: win.key });
}

/** A main window's buffers, and what's composited of them. */
type Buffers = { shared: Uint32Array; surface: FrontBuffer };
function buffersOf(width: number, height: number): Buffers {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const shared = newBuffers(w, h);
  return { shared, surface: new FrontBuffer(shared, w, h) };
}

/** Has that frame composited from now on, and says so. */
function show(
  s: Surface | undefined,
  m: Flip & { win: number },
  send: (m: ToApp) => void,
): void {
  if (s instanceof FrontBuffer && s.flip(m))
    send({ type: "shown", win: m.win, of: m.of, buffer: m.buffer });
}

/** Input over the box showing window `key` goes to the app. */
function inputTo(send: (m: ToApp) => void, key: number) {
  const pointer = (wheel: number) => (e: PointerEvent) =>
    send({
      type: "pointer",
      win: key,
      x: e.localX,
      y: e.localY,
      buttons: e.buttons,
      wheel,
    });
  const keys = (down: boolean) => (e: KeyEvent) =>
    send({
      type: "key",
      win: key,
      down,
      info: {
        code: e.code,
        key: e.key,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        metaKey: e.metaKey,
        altGraph: e.altGraph,
        ...(e.extra ? { extra: true } : {}),
        capsLock: e.capsLock,
        numLock: e.numLock,
        repeat: e.repeat,
      },
    });
  return {
    onMouseMove: pointer(0),
    onMouseDown: pointer(0),
    onMouseUp: pointer(0),
    onWheel: (e: PointerEvent) => pointer(e.deltaY / 40)(e),
    onMouseLeave: (e: PointerEvent) => {
      if (e.buttons === 0)
        send({
          type: "pointer",
          win: key,
          x: -1e6,
          y: -1e6,
          buttons: 0,
          wheel: 0,
        });
    },
    onKeyDown: keys(true),
    onKeyUp: keys(false),
  };
}

/**
 * Where the app's new window goes and how big it is, with its decorations:
 * content w x h at (x, y) from the top left of its owner's content, or
 * centered over it.
 */
function placement(
  m: {
    kind: WinKind;
    frameless?: boolean;
    x?: number;
    y?: number;
    w: number;
    h: number;
  },
  owner: Win,
  look: Look,
): { x: number; y: number; w: number; h: number } {
  const frame = frameOf(look, m, m.w, m.h);
  // The content's offset in the frame: the same border all round but the top (its title bar).
  const side = Math.floor((frame.w - m.w) / 2);
  const top = frame.h - m.h - side;
  const at = findByTestId(`agent-${owner.id}`) ??
    findByTestId(`content-${owner.id}`) ?? {
      x: owner.x,
      y: owner.y,
      w: owner.w,
      h: owner.h,
    };
  if (m.x === undefined || m.y === undefined)
    return {
      x: at.x + Math.floor((at.w - frame.w) / 2),
      y: at.y + Math.floor((at.h - frame.h) / 2),
      ...frame,
    };
  return { x: at.x + m.x - side, y: at.y + m.y - top, ...frame };
}

function lookOf(m: { frameless?: boolean; resizable?: boolean }): WinLook {
  return {
    ...(m.frameless === undefined ? {} : { frameless: m.frameless }),
    ...(m.resizable === undefined ? {} : { resizable: m.resizable }),
  };
}

/**
 * Carries out what the app whose main window is `id` says about the windows
 * it opens (opening, frames, cursors, closing), and its sounds; finds its
 * testIDs for the script. receive() says whether a message was one of
 * those (a main window's frame and cursor are its box's, after its testIDs
 * are noted).
 */
function appWindows(
  id: number,
  wm: WM,
  look: () => Look,
  send: (m: ToApp) => void,
  desk: Desk | null = null,
): { agent: Agent; receive(m: FromApp): boolean; stop(): void } {
  const agent: Agent = {
    send,
    surfaces: new Map(),
    cursors: new Map(),
    ids: new Map(),
    boxes: new Map(),
    changed: new Map(),
    desk,
    configured: new Map(),
    answered: new Map(),
    grabs: new Map(),
  };
  agents.set(id, agent);
  const stopIds = addRemoteTestIds((tid) => {
    for (const [key, ids] of agent.ids) {
      const r = ids[tid];
      if (r === undefined) continue;
      const win = windowOf(wm.state(), id, key);
      const at = win === undefined ? null : findByTestId(`agent-${win.id}`);
      if (at === null) continue;
      return {
        rect: {
          x: at.x + r.rect.x,
          y: at.y + r.rect.y,
          w: r.rect.w,
          h: r.rect.h,
        },
        text: r.text,
      };
    }
    return null;
  });
  const receive = (m: FromApp): boolean => {
    if (m.type === "frame") {
      agent.ids.set(m.win, m.ids);
      if (m.win === 0 && desk === null) return false;
      show(agent.surfaces.get(m.win), m, agent.send);
      const b = agent.boxes.get(m.win);
      if (b !== undefined && b !== null)
        redraw(b, m.x0, m.y0, m.x1 - m.x0, m.y1 - m.y0);
    } else if (m.type === "cursor") {
      if (m.win === 0 && desk === null) return false;
      agent.cursors.set(m.win, m.cursor);
      agent.changed.get(m.win)?.();
    } else if (m.type === "open") {
      const owner = windowOf(wm.state(), id, m.owner);
      if (owner === undefined) return true;
      agent.surfaces.set(
        m.win,
        frontOf(agent.surfaces.get(m.win), m.pixels, m.w, m.h),
      );
      const at = placement(m, owner, look());
      wm.openOwned(
        owner.id,
        m.kind,
        m.modal,
        m.win,
        m.title,
        at.x,
        at.y,
        at.w,
        at.h,
        lookOf(m),
      );
    } else if (m.type === "update") {
      agent.surfaces.set(
        m.win,
        frontOf(agent.surfaces.get(m.win), m.pixels, m.w, m.h),
      );
      const win = windowOf(wm.state(), id, m.win);
      if (win === undefined) return true;
      if (win.title !== m.title) wm.setTitle(win.id, m.title);
      const l = lookOf(m);
      if (
        (l.frameless ?? win.frameless) !== win.frameless ||
        (l.resizable ?? win.resizable) !== win.resizable
      )
        wm.setLook(win.id, l);
      // Its size is one it was told, unless it was told another since.
      const answers = m.configured ?? Infinity;
      agent.answered.set(m.win, answers);
      if (
        !win.maximized &&
        win.tiled === null &&
        win.fullscreen !== true &&
        answers >= (agent.configured.get(m.win)?.n ?? 0)
      )
        wm.fit(win.id, m.w, m.h);
      if (m.x !== undefined && m.y !== undefined) {
        const owner = wm.state().wins.find((w) => w.id === win.owner);
        if (owner !== undefined) {
          const at = placement({ ...m, kind: win.kind }, owner, look());
          wm.move(win.id, at.x, at.y);
        }
      }
      agent.changed.get(m.win)?.();
    } else if (m.type === "closed") {
      agent.surfaces.delete(m.win);
      agent.cursors.delete(m.win);
      agent.ids.delete(m.win);
      agent.configured.delete(m.win);
      agent.answered.delete(m.win);
      agent.grabs.delete(m.win);
      const win = windowOf(wm.state(), id, m.win);
      if (win !== undefined) wm.close(win.id);
    } else if (m.type === "sound") systemSound(m.name);
    else return false;
    return true;
  };
  return {
    agent,
    receive,
    stop: () => {
      stopIds();
      agents.delete(id);
    },
  };
}

/** An app in the desktop's own agent: the windows it opens (OwnedWindow) go to the window manager as an agent's would. */
export function LocalApp({
  id,
  appId,
  children,
}: {
  id: number;
  appId: string;
  children?: ReactNode;
}) {
  const wm = useWM();
  const [audio] = useState(() => newAudioSession(app(appId).title));
  useEffect(() => () => endAudioSession(audio), []);
  const { theme } = useTheme();
  const look = useRef(theme.look);
  look.current = theme.look;
  const [host] = useState(() => new WindowHost());
  useEffect(() => {
    const w = appWindows(
      id,
      wm,
      () => look.current,
      (m) => void host.deliver(m),
    );
    // As messages: later, not in the middle of a render or a frame.
    let live = true;
    host.connect((m) => queueMicrotask(() => live && w.receive(m)));
    return () => {
      live = false;
      w.stop();
    };
  }, []);
  return (
    <WindowHostContext.Provider value={host}>
      <AudioSessionContext.Provider value={audio}>
        {children}
      </AudioSessionContext.Provider>
    </WindowHostContext.Provider>
  );
}

export function AgentApp({ id, appId, arg, width, height, active }: Props) {
  const { theme, setTheme } = useTheme();
  const wm = useWM();
  const box = useRef<unknown>(null);
  const worker = useRef<Worker | null>(null);
  const [{ shared, surface }, setBuffers] = useState(() =>
    buffersOf(width, height),
  );
  const front = useRef(surface);
  front.current = surface;
  const [cursor, setCursor] = useState<Cursor | undefined>(undefined);
  const look = useRef(theme.look);
  look.current = theme.look;
  const testID = `agent-${id}`;
  const rate = useDisplay((d) => d.mode.rate);
  const send = (m: ToApp): void => worker.current?.postMessage(m);

  useEffect(() => {
    // No memory for its agent (past what the system keeps for itself): it doesn't start.
    let w: Worker;
    try {
      w = new Worker(new URL("./app-agent.ts", import.meta.url), {
        name: `app ${appId}`,
        app: true,
      });
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      showError(
        wm,
        app(appId).title,
        `There isn't enough memory to start ${app(appId).title}.\nClose some programs and try again.`,
      );
      wm.close(id);
      return;
    }
    const user = currentUser() ?? rootUser();
    attach(w.agent, credentials(user));
    worker.current = w;
    const windows = appWindows(id, wm, () => look.current, send);
    // What it plays is in a session of its own, by the desktop's name for it.
    const session = newAudioSession(app(appId).title);
    const streams = new AppStreams(session, (m) => send({ type: "audio", m }));
    // Pings, a second apart: one unanswered for HANG_MS means the app's
    // agent is stuck (its event loop doesn't run); the title says so until
    // it answers again. End Task (closing the window) ends the agent.
    let title = app(appId).title;
    let outstanding = -1;
    let sentAt = 0;
    let pings = 0;
    const hung = (on: boolean): void => {
      if (on === notResponding.has(id)) return;
      if (on) notResponding.add(id);
      else notResponding.delete(id);
      wm.setTitle(id, on ? `${title} (Not Responding)` : title);
    };
    const pinger = setInterval(() => {
      const now = performance.now();
      if (outstanding >= 0) {
        if (now - sentAt >= HANG_MS) hung(true);
        return;
      }
      outstanding = ++pings;
      sentAt = now;
      send({ type: "wm-state", state: wm.state() });
      send({ type: "ping", n: outstanding });
    }, 1000);
    // An agent that ran out of memory has ended (agent.c), and its windows go.
    w.onerror = (e) => {
      if (agentAlive(w.agent)) return;
      e.preventDefault();
      showError(
        wm,
        app(appId).title,
        `${app(appId).title} ran out of memory and was closed.`,
      );
      wm.close(id);
    };
    w.onmessage = (e: MessageEvent<FromApp>) => {
      const m = e.data;
      if (m.type === "pong") {
        if (m.n === outstanding) outstanding = -1;
        hung(false);
      } else if (m.type === "wm" && m.call === "setTitle") {
        title = String(m.args[1]);
        wm.setTitle(
          id,
          notResponding.has(id) ? `${title} (Not Responding)` : title,
        );
      } else if (m.type === "set-theme") {
        setTheme(m.theme);
      } else if (m.type === "audio") streams.receive(m.m);
      else if (windows.receive(m)) {
        // One of its windows'.
      } else if (m.type === "frame") {
        show(front.current, m, send);
        if (box.current !== null)
          redraw(box.current, m.x0, m.y0, m.x1 - m.x0, m.y1 - m.y0);
      } else if (m.type === "cursor") {
        setCursor(m.cursor);
      } else if (m.type === "wm")
        (wm[m.call] as (...args: unknown[]) => void)(...m.args);
    };
    send({ type: "wm-state", state: wm.state() });
    send({
      type: "init",
      app: appId,
      id,
      arg: arg ?? app(appId).told?.(),
      width: surface.width,
      height: surface.height,
      pixels: shared,
      look: theme.look,
      accent: theme.accent,
      rate: frameRate(),
      files: filesAgent(),
      user,
    });
    return () => {
      clearInterval(pinger);
      notResponding.delete(id);
      windows.stop();
      streams.stop();
      endAudioSession(session);
      w.terminate();
      detach(w.agent);
      worker.current = null;
    };
  }, []);

  useEffect(() => {
    if (
      surface.width === Math.max(1, width) &&
      surface.height === Math.max(1, height)
    )
      return;
    const b = buffersOf(width, height);
    setBuffers(b);
    send({
      type: "resize",
      width: b.surface.width,
      height: b.surface.height,
      pixels: b.shared,
    });
  }, [width, height]);

  useEffect(
    () => send({ type: "theme", look: theme.look, accent: theme.accent }),
    [theme.look, theme.accent],
  );
  useEffect(() => send({ type: "rate", rate: frameRate() }), [rate]);
  useEffect(
    () => send({ type: "wm-state", state: wm.state() }),
    [active, width, height],
  );

  return (
    <View
      ref={box}
      testID={testID}
      style={{ width, height }}
      image={surface}
      cursor={cursor}
      {...inputTo(send, 0)}
    />
  );
}

/** A Wayland client's toplevel (its number is `arg`): while it's there, what the client says about it and the windows it owns is done. */
export function WaylandApp({
  id,
  arg,
  children,
}: {
  id: number;
  arg: string;
  children?: ReactNode;
}) {
  const wm = useWM();
  const { theme } = useTheme();
  const look = useRef(theme.look);
  look.current = theme.look;
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const client = waylandRoot(Number(arg), id, wm);
    const w = appWindows(id, wm, () => look.current, client.send, client.desk);
    client.connect({
      ...w,
      grab: (key, g) => void w.agent.grabs.set(key, g),
      surface: (key, s) => {
        w.agent.surfaces.set(key, s);
        w.agent.changed.get(key)?.();
      },
    });
    setReady(true);
    return () => {
      client.gone();
      w.stop();
    };
  }, []);
  return ready ? children : null;
}

/** The content of a window an app in an agent opened (a dialog, a menu), or a Wayland client did: the pixels it draws for it. */
export function AgentWindow({
  win,
  width,
  height,
  active,
  shown,
}: {
  win: Win;
  width: number;
  height: number;
  active: boolean;
  shown: boolean;
}) {
  const wm = useWM();
  const { theme } = useTheme();
  const box = useRef<unknown>(null);
  const [, rerender] = useState(0);
  const agent = agentOf(wm.state().wins, win);
  const key = win.key;
  useEffect(() => {
    if (agent === null) return;
    agent.boxes.set(key, box.current);
    agent.changed.set(key, () => rerender((n) => n + 1));
    // Frames it missed before it was here (an app in the desktop's agent draws its window at once).
    if (box.current !== null) redraw(box.current);
    return () => {
      agent.boxes.delete(key);
      agent.changed.delete(key);
    };
  }, [agent]);
  const desk = agent?.desk ?? null;
  const popup = win.kind === "popup";
  useEffect(() => {
    if (desk === null || agent === null || popup) return;
    const s = agent.surfaces.get(key);
    const told = agent.configured.get(key) ?? { n: 0, state: "false false" };
    const state = `${win.maximized} ${win.fullscreen === true}`;
    // As big as what's in it, and that answers what was said last: there's nothing to say.
    if (
      s !== undefined &&
      s.width === width &&
      s.height === height &&
      told.state === state &&
      (agent.answered.get(key) ?? 0) >= told.n
    )
      return;
    agent.configured.set(key, {
      n: desk.configure(
        key,
        width,
        height,
        win.maximized,
        win.fullscreen === true,
      ),
      state,
    });
  }, [desk, width, height, win.maximized, win.fullscreen, win.tiled]);
  useEffect(() => {
    if (desk !== null && !popup) desk.focus(key, active);
  }, [desk, active]);
  useEffect(() => {
    if (desk !== null) desk.show(key, shown);
  }, [desk, shown]);
  useEffect(() => {
    const at = findByTestId(`agent-${win.id}`);
    if (desk !== null && at !== null) desk.place(key, at.x, at.y);
  }, [
    desk,
    win.x,
    win.y,
    win.w,
    win.h,
    win.maximized,
    win.tiled,
    win.fullscreen,
    theme.look,
  ]);

  // The pointer moves or resizes the window while its app says so and a button is held.
  const drag = useContext(DragContext);
  const press = useRef({ x: 0, y: 0, wx: 0, wy: 0, w: 0, h: 0, moving: false });
  const grab = (e: PointerEvent): boolean => {
    const g = agent?.grabs.get(key);
    if (agent === null || g === undefined) return false;
    const p = press.current;
    if (e.buttons === 0) {
      agent.grabs.delete(key);
      if (p.moving) drag?.stop();
      p.moving = false;
      return false;
    }
    const dx = e.x - p.x;
    const dy = e.y - p.y;
    if (g.what === "move") {
      if (!p.moving) drag?.begin("move", p.x, p.y);
      p.moving = true;
      drag?.follow(e);
    } else if (!win.maximized) {
      if (win.tiled !== null)
        wm.arrange(win.id, null, { x: p.wx, y: p.wy, w: p.w, h: p.h });
      const w = Math.max(80, p.w + (g.edges & 8 ? dx : g.edges & 4 ? -dx : 0));
      const h = Math.max(40, p.h + (g.edges & 2 ? dy : g.edges & 1 ? -dy : 0));
      wm.resize(win.id, w, h);
      if (g.edges & 5)
        wm.move(
          win.id,
          g.edges & 4 ? p.wx + p.w - w : p.wx,
          g.edges & 1 ? p.wy + p.h - h : p.wy,
        );
    }
    return true;
  };
  if (agent === null) return null;
  const input = inputTo(agent.send, key);
  const surface = agent.surfaces.get(key);
  return (
    <View
      ref={box}
      testID={`agent-${win.id}`}
      style={{ width, height }}
      image={surface}
      cursor={agent.cursors.get(key)}
      // (Its window may have been focused before there was anything here to take its keys.)
      autoFocus={active && !popup}
      {...input}
      onMouseDown={(e: PointerEvent) => {
        if (e.button === 0) {
          // (What's left of another press's is over.)
          agent.grabs.delete(key);
          const { area } = wm.state();
          const place = placeOf(win, area.w, area.h);
          press.current = {
            x: e.x,
            y: e.y,
            wx: place.x,
            wy: place.y,
            w: place.w,
            h: place.h,
            moving: false,
          };
        }
        input.onMouseDown(e);
      }}
      onMouseMove={(e: PointerEvent) => {
        if (!grab(e)) input.onMouseMove(e);
      }}
      onMouseUp={(e: PointerEvent) => {
        grab(e);
        input.onMouseUp(e);
      }}
    />
  );
}
