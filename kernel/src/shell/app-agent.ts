// An app in an agent of its own (apps.tsx's `agent` flag; the desktop's side
// is agent-app.tsx): its React tree, layout, state and timers are this
// agent's, rendered offscreen (on an fb newScreen) into memory the desktop
// shares and composites into the app's window, so an app that computes for
// seconds, or hangs, doesn't stop the desktop, and End Task ends it whole.
// It gets its windows' input and the theme as messages (app-protocol.ts),
// and its window manager calls go back the same way; the windows it opens
// itself (dialogs, menus) are owned-window.tsx's.
import { createElement, useState } from "react";
import type { ReactNode } from "react";
import { print } from "jsos:intrinsics";
import { newScreen } from "@/fb";
import { View, render } from "@/react-fb";
import type { Root as FbRoot } from "@/react-fb";
import { app } from "./apps";
import type { FromApp, ToApp } from "./app-protocol";
import { ThemeContext, rootTextStyle, themeFor, themeState } from "./theme";
import type { Look } from "./theme";
import { WMContext } from "./wm";
import { relaySounds } from "@/aud/sounds";
import { connect } from "@/fs/client";
import { adopt } from "@/session";
import { WindowHost, WindowHostContext } from "./owned-window";
import type { WM, WMState } from "./wm";

const send = (m: FromApp): void => postMessage(m);
/** The windows the app opens itself (owned-window.tsx). */
const host = new WindowHost(send);
relaySounds((name) => send({ type: "sound", name }));

let width = 0;
let height = 0;
let root: FbRoot | null = null;

const wmCall =
  (call: Extract<FromApp, { type: "wm" }>["call"]) =>
  (...args: unknown[]): void =>
    send({ type: "wm", call, args });
let wmState: WMState | null = null;
const wm: WM = {
  open: wmCall("open"),
  close: wmCall("close"),
  focus: wmCall("focus"),
  move: wmCall("move"),
  resize: wmCall("resize"),
  fit: wmCall("fit"),
  minimize: wmCall("minimize"),
  maximize: wmCall("maximize"),
  setTitle: wmCall("setTitle"),
  placeIcon: wmCall("placeIcon"),
  // Its own windows open with owned-window.tsx's OwnedWindow.
  openOwned: () => print("app agent: open owned windows with OwnedWindow"),
  // (Wayland clients' windows.)
  openSized: () => {},
  setLook: () => {},
  arrange: () => {},
  blocked: () => {},
  shutdown: () => {},
  state: (): WMState =>
    wmState ?? {
      wins: [],
      focus: null,
      nextId: 0,
      area: { w: width, h: height },
      flash: null,
    },
};

type Shown = {
  app: string;
  id: number;
  arg?: string;
  width: number;
  height: number;
  look: Look;
  accent: number;
};
let update: ((v: Shown) => void) | null = null;
let current: Shown | null = null;

function Root({ initial }: { initial: Shown }): ReactNode {
  const [v, setV] = useState(initial);
  update = setV;
  const theme = { ...themeFor(v.look), accent: v.accent };
  const state = themeState(theme, (t) => send({ type: "set-theme", theme: t }));
  const Component = app(v.app).component;
  return createElement(
    ThemeContext.Provider,
    { value: state },
    createElement(
      WMContext.Provider,
      { value: wm },
      createElement(
        WindowHostContext.Provider,
        { value: host },
        createElement(
          View,
          {
            style: {
              width: v.width,
              height: v.height,
              backgroundColor: state.colors.base,
              ...rootTextStyle(v.look, state.colors),
            },
          },
          createElement(Component, {
            id: v.id,
            arg: v.arg,
            width: v.width,
            height: v.height,
          }),
        ),
      ),
    ),
  );
}

onmessage = (e: MessageEvent<ToApp>) => {
  const m = e.data;
  switch (m.type) {
    case "init": {
      connect(m.files);
      adopt(m.user);
      width = m.width;
      height = m.height;
      const screen = newScreen(
        { pixels: m.pixels, width: m.width, height: m.height },
        {
          present: (x0, y0, x1, y1) =>
            send({
              type: "frame",
              win: 0,
              x0,
              y0,
              x1,
              y1,
              ids: root?.testIds() ?? {},
            }),
          cursor: (cursor) => send({ type: "cursor", win: 0, cursor }),
        },
      );
      current = {
        app: m.app,
        id: m.id,
        arg: m.arg,
        width: m.width,
        height: m.height,
        look: m.look,
        accent: m.accent,
      };
      root = render(createElement(Root, { initial: current }), { screen });
      break;
    }
    case "resize":
      if (current === null || root === null) break;
      width = m.width;
      height = m.height;
      root.resize({ pixels: m.pixels, width: m.width, height: m.height });
      current = { ...current, width: m.width, height: m.height };
      update?.(current);
      break;
    case "theme":
      if (current === null) break;
      current = { ...current, look: m.look, accent: m.accent };
      update?.(current);
      break;
    case "pointer":
      if (!host.deliver(m)) root?.pointer(m.x, m.y, m.buttons, m.wheel);
      break;
    case "key":
      if (!host.deliver(m)) root?.key(m.down, m.info);
      break;
    case "close":
    case "dismiss":
      host.deliver(m);
      break;
    case "wm-state":
      wmState = m.state;
      break;
    case "ping":
      send({ type: "pong", n: m.n });
      break;
  }
};
