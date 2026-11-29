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
import type { ReactNode } from "react";
import { clearInterval, performance, queueMicrotask, setInterval } from "../globals";
import type { Cursor, Surface } from "../fb";
import { View, addRemoteTestIds, findByTestId, redraw } from "../react-fb";
import type { KeyEvent, PointerEvent, RemoteTestId } from "../react-fb";
import { app } from "./apps";
import type { FromApp, ToApp } from "./app-protocol";
import { useTheme } from "./theme";
import type { Look } from "./theme";
import { frameSize } from "./window";
import { systemSound } from "../aud/sounds";
import { rootOf, useWM } from "./wm";
import type { Win, WM, WMState } from "./wm";
import { WindowHost, WindowHostContext } from "./owned-window";
import { createContext, useContext } from "react";
import { endAudioSession, newAudioSession, otherSession } from "../aud/mixer";
import type { AudioSession } from "../aud/mixer";

/**
 * The audio session the shell made for the app (one per window it starts,
 * named from the shell's own list of apps: what Volume Control shows it as
 * is the system's word, not the app's). Streams it opens go in it.
 */
const AudioSessionContext = createContext<AudioSession>(otherSession);

export function useAudioSession(): AudioSession {
  return useContext(AudioSessionContext);
}

type Props = { id: number; appId: string; arg?: string; width: number; height: number; active: boolean };

/** An app that hasn't answered a ping for this long is "Not Responding". */
const HANG_MS = 5000;
const notResponding = new Set<number>();

/** Whether the app in window `id` is in an agent that stopped answering (Task Manager's status). */
export function isNotResponding(id: number): boolean {
  return notResponding.has(id);
}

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
};
const agents = new Map<number, Agent>();

/** The window manager's window for the app's window `key`, in the app whose main window is `main`. */
function windowOf(s: WMState, main: number, key: number): Win | undefined {
  if (key === 0) return s.wins.find((w) => w.id === main);
  return s.wins.find((w) => w.owner !== null && w.key === key && rootOf(s.wins, w.id)?.id === main);
}

/** The agent showing owned window `win` (null: it isn't an app's in an agent). */
function agentOf(wins: Win[], win: Win): Agent | null {
  if (win.owner === null) return null;
  const root = rootOf(wins, win.id);
  return root === undefined ? null : agents.get(root.id) ?? null;
}

/** The user asks to close window `win`: true if its app (in an agent) was asked to, false if the window manager closes it. */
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

function surfaceOf(width: number, height: number): Surface {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  return { pixels: new Uint32Array(new SharedArrayBuffer(w * h * 4)), width: w, height: h };
}

/** Input over the box showing window `key` goes to the app. */
function inputTo(send: (m: ToApp) => void, key: number) {
  const pointer = (wheel: number) => (e: PointerEvent) => send({ type: "pointer", win: key, x: e.localX, y: e.localY, buttons: e.buttons, wheel });
  const keys = (down: boolean) => (e: KeyEvent) =>
    send({ type: "key", win: key, down, info: { code: e.code, key: e.key, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey, repeat: e.repeat } });
  return {
    onMouseMove: pointer(0),
    onMouseDown: pointer(0),
    onMouseUp: pointer(0),
    onWheel: (e: PointerEvent) => pointer(e.deltaY / 40)(e),
    onMouseLeave: (e: PointerEvent) => {
      if (e.buttons === 0) send({ type: "pointer", win: key, x: -1e6, y: -1e6, buttons: 0, wheel: 0 });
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
function placement(m: Extract<FromApp, { type: "open" }>, owner: Win, look: Look): { x: number; y: number; w: number; h: number } {
  const frame = m.kind === "popup" ? { w: m.w, h: m.h } : frameSize(look, m.w, m.h);
  // The content's offset in the frame: the same border all round but the top (its title bar).
  const side = Math.floor((frame.w - m.w) / 2);
  const top = frame.h - m.h - side;
  const at = findByTestId(`agent-${owner.id}`) ?? { x: owner.x, y: owner.y, w: owner.w, h: owner.h };
  if (m.x === undefined || m.y === undefined)
    return { x: at.x + Math.floor((at.w - frame.w) / 2), y: at.y + Math.floor((at.h - frame.h) / 2), ...frame };
  return { x: at.x + m.x - side, y: at.y + m.y - top, ...frame };
}

/**
 * Carries out what the app whose main window is `id` says about the windows
 * it opens (opening, frames, cursors, closing), and its sounds; finds its
 * testIDs for the script. receive() says whether a message was one of
 * those (a main window's frame and cursor are its box's, after its testIDs
 * are noted).
 */
function appWindows(id: number, wm: WM, look: () => Look, send: (m: ToApp) => void): { agent: Agent; receive(m: FromApp): boolean; stop(): void } {
  const agent: Agent = { send, surfaces: new Map(), cursors: new Map(), ids: new Map(), boxes: new Map(), changed: new Map() };
  agents.set(id, agent);
  const stopIds = addRemoteTestIds((tid) => {
    for (const [key, ids] of agent.ids) {
      const r = ids[tid];
      if (r === undefined) continue;
      const win = windowOf(wm.state(), id, key);
      const at = win === undefined ? null : findByTestId(`agent-${win.id}`);
      if (at === null) continue;
      return { rect: { x: at.x + r.rect.x, y: at.y + r.rect.y, w: r.rect.w, h: r.rect.h }, text: r.text };
    }
    return null;
  });
  const receive = (m: FromApp): boolean => {
    if (m.type === "frame") {
      agent.ids.set(m.win, m.ids);
      if (m.win === 0) return false;
      const b = agent.boxes.get(m.win);
      if (b !== undefined && b !== null) redraw(b, m.x0, m.y0, m.x1 - m.x0, m.y1 - m.y0);
    } else if (m.type === "cursor") {
      if (m.win === 0) return false;
      agent.cursors.set(m.win, m.cursor);
      agent.changed.get(m.win)?.();
    } else if (m.type === "open") {
      const owner = windowOf(wm.state(), id, m.owner);
      if (owner === undefined) return true;
      agent.surfaces.set(m.win, { pixels: m.pixels, width: m.w, height: m.h });
      const at = placement(m, owner, look());
      wm.openOwned(owner.id, m.kind, m.modal, m.win, m.title, at.x, at.y, at.w, at.h);
    } else if (m.type === "update") {
      agent.surfaces.set(m.win, { pixels: m.pixels, width: m.w, height: m.h });
      const win = windowOf(wm.state(), id, m.win);
      if (win === undefined) return true;
      if (win.title !== m.title) wm.setTitle(win.id, m.title);
      wm.fit(win.id, m.w, m.h);
      agent.changed.get(m.win)?.();
    } else if (m.type === "closed") {
      agent.surfaces.delete(m.win);
      agent.cursors.delete(m.win);
      agent.ids.delete(m.win);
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
export function LocalApp({ id, appId, children }: { id: number; appId: string; children?: ReactNode }) {
  const wm = useWM();
  const [audio] = useState(() => newAudioSession(app(appId).title));
  useEffect(() => () => endAudioSession(audio), []);
  const { theme } = useTheme();
  const look = useRef(theme.look);
  look.current = theme.look;
  const [host] = useState(() => new WindowHost());
  useEffect(() => {
    const w = appWindows(id, wm, () => look.current, (m) => void host.deliver(m));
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
      <AudioSessionContext.Provider value={audio}>{children}</AudioSessionContext.Provider>
    </WindowHostContext.Provider>
  );
}

export function AgentApp({ id, appId, arg, width, height, active }: Props) {
  const { theme, setTheme } = useTheme();
  const wm = useWM();
  const box = useRef<unknown>(null);
  const worker = useRef<Worker | null>(null);
  const [surface, setSurface] = useState(() => surfaceOf(width, height));
  const [cursor, setCursor] = useState<Cursor | undefined>(undefined);
  const look = useRef(theme.look);
  look.current = theme.look;
  const testID = `agent-${id}`;
  const send = (m: ToApp): void => worker.current?.postMessage(m);

  useEffect(() => {
    const w = new Worker(new URL("./app-agent.ts", import.meta.url), { name: `app ${appId}` });
    worker.current = w;
    const windows = appWindows(id, wm, () => look.current, send);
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
    w.onmessage = (e: MessageEvent<FromApp>) => {
      const m = e.data;
      if (m.type === "pong") {
        if (m.n === outstanding) outstanding = -1;
        hung(false);
      } else if (m.type === "wm" && m.call === "setTitle") {
        title = String(m.args[1]);
        wm.setTitle(id, notResponding.has(id) ? `${title} (Not Responding)` : title);
      } else if (m.type === "set-theme") {
        setTheme(m.theme);
      } else if (windows.receive(m)) {
        // One of its windows'.
      } else if (m.type === "frame") {
        if (box.current !== null) redraw(box.current, m.x0, m.y0, m.x1 - m.x0, m.y1 - m.y0);
      } else if (m.type === "cursor") {
        setCursor(m.cursor);
      } else if (m.type === "wm") (wm[m.call] as (...args: unknown[]) => void)(...m.args);
    };
    send({ type: "wm-state", state: wm.state() });
    send({ type: "init", app: appId, id, arg, width: surface.width, height: surface.height, pixels: surface.pixels, look: theme.look, accent: theme.accent });
    return () => {
      clearInterval(pinger);
      notResponding.delete(id);
      windows.stop();
      w.terminate();
      worker.current = null;
    };
  }, []);

  useEffect(() => {
    if (surface.width === Math.max(1, width) && surface.height === Math.max(1, height)) return;
    const s = surfaceOf(width, height);
    setSurface(s);
    send({ type: "resize", width: s.width, height: s.height, pixels: s.pixels });
  }, [width, height]);

  useEffect(() => send({ type: "theme", look: theme.look, accent: theme.accent }), [theme.look, theme.accent]);
  useEffect(() => send({ type: "wm-state", state: wm.state() }), [active, width, height]);

  return <View ref={box} testID={testID} style={{ width, height }} image={surface} cursor={cursor} {...inputTo(send, 0)} />;
}

/** The content of a window an app in an agent opened (a dialog, a menu): the pixels it draws for it. */
export function AgentWindow({ win, width, height }: { win: Win; width: number; height: number }) {
  const wm = useWM();
  const box = useRef<unknown>(null);
  const [, rerender] = useState(0);
  const agent = agentOf(wm.state().wins, win);
  useEffect(() => {
    if (agent === null) return;
    agent.boxes.set(win.key, box.current);
    agent.changed.set(win.key, () => rerender((n) => n + 1));
    // Frames it missed before it was here (an app in the desktop's agent draws its window at once).
    if (box.current !== null) redraw(box.current);
    return () => {
      agent.boxes.delete(win.key);
      agent.changed.delete(win.key);
    };
  }, [agent]);
  if (agent === null) return null;
  return (
    <View
      ref={box}
      testID={`agent-${win.id}`}
      style={{ width, height }}
      image={agent.surfaces.get(win.key)}
      cursor={agent.cursors.get(win.key)}
      {...inputTo(agent.send, win.key)}
    />
  );
}
