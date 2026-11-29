// The desktop's side of an app running in an agent of its own
// (app-agent.ts): a box in the app's window that shows the surface the app
// draws into (shared memory, repainted where its frames say), forwards the
// pointer and keys to it, and carries out its window manager calls. The
// script finds the app's testIDs through it (react-fb addRemoteTestIds).
import { useEffect, useRef, useState } from "react";
import { clearInterval, performance, setInterval } from "../globals";
import type { Cursor, Surface } from "../fb";
import { View, addRemoteTestIds, findByTestId, redraw } from "../react-fb";
import type { KeyEvent, PointerEvent, RemoteTestId } from "../react-fb";
import { app } from "./apps";
import type { FromApp, ToApp } from "./app-protocol";
import { useTheme } from "./theme";
import { useWM } from "./wm";

type Props = { id: number; appId: string; arg?: string; width: number; height: number; active: boolean };

/** An app that hasn't answered a ping for this long is "Not Responding". */
const HANG_MS = 5000;
const notResponding = new Set<number>();

/** Whether the app in window `id` is in an agent that stopped answering (Task Manager's status). */
export function isNotResponding(id: number): boolean {
  return notResponding.has(id);
}

function surfaceOf(width: number, height: number): Surface {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  return { pixels: new Uint32Array(new SharedArrayBuffer(w * h * 4)), width: w, height: h };
}

export function AgentApp({ id, appId, arg, width, height, active }: Props) {
  const { theme, setTheme } = useTheme();
  const wm = useWM();
  const box = useRef<unknown>(null);
  const worker = useRef<Worker | null>(null);
  const [surface, setSurface] = useState(() => surfaceOf(width, height));
  const [cursor, setCursor] = useState<Cursor | undefined>(undefined);
  const testID = `agent-${id}`;
  const send = (m: ToApp): void => worker.current?.postMessage(m);

  useEffect(() => {
    const w = new Worker(new URL("./app-agent.ts", import.meta.url), { name: `app ${appId}` });
    worker.current = w;
    let ids: Record<string, RemoteTestId> = {};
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
      } else if (m.type === "frame") {
        ids = m.ids;
        if (box.current !== null) redraw(box.current, m.x0, m.y0, m.x1 - m.x0, m.y1 - m.y0);
      } else if (m.type === "cursor") setCursor(m.cursor);
      else if (m.type === "wm") (wm[m.call] as (...args: unknown[]) => void)(...m.args);
    };
    const stop = addRemoteTestIds((tid) => {
      const r = ids[tid];
      const at = r === undefined ? null : findByTestId(testID);
      if (r === undefined || at === null) return null;
      return { rect: { x: at.x + r.rect.x, y: at.y + r.rect.y, w: r.rect.w, h: r.rect.h }, text: r.text };
    });
    send({ type: "wm-state", state: wm.state() });
    send({ type: "init", app: appId, id, arg, width: surface.width, height: surface.height, pixels: surface.pixels, look: theme.look, accent: theme.accent });
    return () => {
      clearInterval(pinger);
      notResponding.delete(id);
      stop();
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

  const pointer = (wheel: number) => (e: PointerEvent) => send({ type: "pointer", x: e.localX, y: e.localY, buttons: e.buttons, wheel });
  const key = (down: boolean) => (e: KeyEvent) =>
    send({ type: "key", down, info: { code: e.code, key: e.key, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey, repeat: e.repeat } });
  return (
    <View
      ref={box}
      testID={testID}
      style={{ width, height }}
      image={surface}
      cursor={cursor}
      onMouseMove={pointer(0)}
      onMouseDown={pointer(0)}
      onMouseUp={pointer(0)}
      onWheel={(e) => pointer(e.deltaY / 40)(e)}
      onMouseLeave={(e) => {
        if (e.buttons === 0) send({ type: "pointer", x: -1e6, y: -1e6, buttons: 0, wheel: 0 });
      }}
      onKeyDown={key(true)}
      onKeyUp={key(false)}
    />
  );
}
