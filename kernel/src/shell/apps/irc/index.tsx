// mIRC 5's main window: its menus (File, Tools, DCC, Commands, Window,
// Help), the toolbar with its tooltips, the switchbar (a button for each
// window, its name in a color while something's new there), and the MDI
// area its windows are in, cascaded or tiled; a maximized one's caption
// goes into the title ("mIRC32 - [#chan]") and its buttons into the menu
// bar. Right clicks open the popups the scripts give; the Options dialog
// shows on the first start, and Connect on startup connects.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { formatIp } from "@/net/addr";
import { allIfaces } from "@/net/stack";
import { Text, View } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import { systemSound } from "@/aud/sounds";
import type { AppProps } from "@/shell/app-list";
import { useWM } from "@/shell/wm";
import {
  BLACK,
  FACE,
  FONT,
  MenuBar,
  MenuPopup,
  Pixels,
  SHADOW,
  WHITE,
  accessKey,
} from "@/shell/apps/paint/widgets";
import type { Menu, MenuItem } from "@/shell/apps/paint/widgets";
import { TOOLBAR, WIN_ICONS } from "./art";
import type { ToolName } from "./art";
import { Irc, Win, modeString } from "./client";
import type { Ctx, PopupItem, Ui } from "./client";
import {
  AboutDialog,
  ChannelDialog,
  EditorDialog,
  FolderDialog,
  ListDialog,
  Notice,
  NotifyDialog,
  OptionsDialog,
  PromptDialog,
  UrlDialog,
} from "./dialogs";
import type { EditorTab, ListFilter } from "./dialogs";
import { CAPTION, CaptionButton, ChildFrame, MIN_W } from "./mdi";
import type { Place } from "./mdi";
import { isChannel } from "./protocol";
import { loadSettings } from "./settings";
import type { PopupKind, Settings } from "./settings";
import { CW, EditBox, LH, NickList, SIZE, TextView } from "./views";

const TITLE = "mIRC32";
const NICKLIST_W = 120;
/** The switchbar's colors for what's new: an event, a message, one that names you. */
const ACTIVITY = [BLACK, 0x800000, 0xff0000, 0x0000ff];

type Frame = Place & { min: boolean };

type Dialog =
  | { kind: "options" }
  | { kind: "about" }
  | { kind: "folder" }
  | { kind: "list" }
  | { kind: "editor"; tab: EditorTab }
  | { kind: "notify" }
  | { kind: "urls" }
  | { kind: "channel"; win: Win };

type Ask = { title: string; text: string; done: (v: string | null) => void };

/** Before the settings are read: a gray window. */
export function Mirc(props: AppProps) {
  const [irc, setIrc] = useState<Irc | null>(null);
  useEffect(() => {
    let live = true;
    let made: Irc | null = null;
    void loadSettings().then((s) => {
      if (!live) return;
      made = new Irc(s, NO_UI);
      setIrc(made);
    });
    return () => {
      live = false;
      if (made !== null && made.connected) made.quit(made.settings.quitMessage);
    };
  }, []);
  if (irc === null)
    return <View style={{ flexGrow: 1, backgroundColor: FACE }} />;
  return <Main {...props} irc={irc} />;
}

const NO_UI: Ui = {
  opened() {},
  closed() {},
  focus() {},
  prompt: async () => null,
  message() {},
  openUrl() {},
  beep() {},
  channelCentral() {},
  folder() {},
  urls() {},
  exit() {},
};

function titleOf(irc: Irc, w: Win): string {
  switch (w.kind) {
    case "status": {
      if (irc.state === "disconnected")
        return `Status: ${irc.me} (not connected)`;
      const modes = irc.usermodes === "" ? "" : ` [${irc.usermodes}]`;
      return `Status: ${irc.me}${modes} on ${irc.serverName} (${irc.port})`;
    }
    case "channel": {
      const modes = modeString(w);
      return `${w.name} [${w.members.size}]${modes === "" ? "" : ` [${modes}]`}${w.topic === "" ? "" : `: ${w.topic}`}`;
    }
    case "query":
      return w.address === "" ? w.name : `${w.name} (${w.address})`;
    case "list":
      return `Channels List (${w.entries.length})`;
  }
}

function localIp(irc: Irc): string {
  if (irc.localIp !== 0) return formatIp(irc.localIp);
  const i = allIfaces().find((x) => x.ip !== 0);
  return i === undefined ? "0.0.0.0" : formatIp(i.ip);
}

function Main({ id, irc }: AppProps & { irc: Irc }) {
  const wm = useWM();
  const [, bump] = useState(0);
  const redraw = () => bump((v) => v + 1);
  const frames = useRef(new Map<number, Frame>()).current;
  /** Back to front. */
  const order = useRef<number[]>([]).current;
  const [maximized, setMaximized] = useState(false);
  const [area, setArea] = useState({ w: 0, h: 0 });
  const areaRef = useRef(area);
  areaRef.current = area;
  const origin = useRef({ x: 0, y: 0 });
  const [menu, setMenu] = useState<string | null>(null);
  const [menuX, setMenuX] = useState<Record<string, number>>({});
  const [popup, setPopup] = useState<{
    menu: Menu;
    x: number;
    y: number;
  } | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [asks, setAsks] = useState<Ask[]>([]);
  const [notices, setNotices] = useState<string[]>([]);
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(
    null,
  );
  const [filter, setFilter] = useState<ListFilter>({
    match: "*",
    min: 0,
    max: 0,
  });
  const nickSel = useRef(new Map<number, Set<string>>()).current;
  const pagers = useRef(new Map<number, (pages: number) => void>()).current;

  // ---- placing windows

  const cascadeAt = (n: number): Place => {
    const a = areaRef.current;
    const w = Math.max(MIN_W, Math.round((a.w || 600) * 0.75));
    const h = Math.max(CAPTION + 60, Math.round((a.h || 360) * 0.7));
    const step = CAPTION + 4;
    const room = Math.max(
      1,
      Math.floor(Math.min((a.w || 600) - w, (a.h || 360) - h) / step) + 1,
    );
    const k = n % room;
    return { x: k * step, y: k * step, w, h };
  };
  const place = (w: Win) => {
    if (frames.has(w.id)) return;
    frames.set(w.id, { ...cascadeAt(frames.size), min: false });
    if (!order.includes(w.id)) order.unshift(w.id);
  };
  const raise = (w: Win) => {
    const i = order.indexOf(w.id);
    if (i >= 0) order.splice(i, 1);
    order.push(w.id);
  };
  const activate = (w: Win) => {
    const f = frames.get(w.id);
    if (f !== undefined && f.min) f.min = false;
    raise(w);
    irc.setActive(w);
    redraw();
  };
  /** The minimized windows' captions, along the area's bottom. */
  const iconPlace = (n: number): Place => {
    const a = areaRef.current;
    const per = Math.max(1, Math.floor(a.w / MIN_W));
    return {
      x: (n % per) * MIN_W,
      y: a.h - (CAPTION + 6) * (Math.floor(n / per) + 1),
      w: MIN_W,
      h: CAPTION + 6,
    };
  };
  const minimize = (w: Win) => {
    const f = frames.get(w.id);
    if (f === undefined) return;
    f.min = true;
    // The next window comes forward.
    const next = [...order]
      .reverse()
      .map((i) => irc.windows.find((x) => x.id === i))
      .find((x) => x !== undefined && x !== w && !frames.get(x.id)?.min);
    if (next !== undefined) activate(next);
    else redraw();
  };
  const cascade = () => {
    setMaximized(false);
    let n = 0;
    for (const i of order) {
      const f = frames.get(i);
      if (f === undefined || f.min) continue;
      Object.assign(f, cascadeAt(n++));
    }
    redraw();
  };
  const tile = () => {
    setMaximized(false);
    const shown = order.filter((i) => frames.get(i)?.min === false);
    const a = areaRef.current;
    const n = shown.length;
    if (n === 0) return;
    const cols = Math.ceil(Math.sqrt(n));
    const rows = Math.ceil(n / cols);
    shown.forEach((i, k) => {
      const f = frames.get(i)!;
      const c = k % cols;
      const r = Math.floor(k / cols);
      // The last row's windows share its width.
      const inRow = r === rows - 1 ? n - cols * (rows - 1) : cols;
      const w = Math.floor(a.w / inRow);
      const h = Math.floor(a.h / rows);
      Object.assign(f, { x: c * w, y: r * h, w, h });
    });
    redraw();
  };
  const arrange = () => {
    let n = 0;
    for (const w of irc.windows) {
      const f = frames.get(w.id);
      if (f !== undefined && f.min)
        Object.assign(f, iconPlace(n++), { min: true });
    }
    redraw();
  };
  const next = (back = false) => {
    const ws = irc.windows;
    if (ws.length < 2) return;
    const i = ws.indexOf(irc.active);
    activate(ws[(i + (back ? ws.length - 1 : 1)) % ws.length]);
  };

  // ---- what the client asks of the window

  const ui: Ui = {
    opened(w, focus) {
      place(w);
      if (focus) activate(w);
      else redraw();
    },
    closed(w) {
      frames.delete(w.id);
      const i = order.indexOf(w.id);
      if (i >= 0) order.splice(i, 1);
      nickSel.delete(w.id);
      pagers.delete(w.id);
      const top =
        order.length > 0
          ? irc.windows.find((x) => x.id === order[order.length - 1])
          : undefined;
      if (top !== undefined) activate(top);
      else redraw();
    },
    focus: (w) => activate(w),
    prompt: (title, text) =>
      new Promise((done) => setAsks((a) => [...a, { title, text, done }])),
    message: (text) => setNotices((n) => [...n, text]),
    openUrl: (url) =>
      wm.open("ie", /^www\./i.test(url) ? `http://${url}` : url),
    beep: () => systemSound("ding"),
    channelCentral: (w) => setDialog({ kind: "channel", win: w }),
    folder: () => setDialog({ kind: "folder" }),
    urls: () => setDialog({ kind: "urls" }),
    exit: () => wm.close(id),
  };
  const uiRef = useRef(ui);
  uiRef.current = ui;
  const [proxy] = useState((): Ui => {
    const p = {} as Ui;
    for (const k of Object.keys(NO_UI) as (keyof Ui)[])
      (p as Record<string, unknown>)[k] = (...a: unknown[]) =>
        (uiRef.current[k] as (...x: unknown[]) => unknown)(...a);
    return p;
  });

  useEffect(() => {
    irc.setUi(proxy);
    for (const w of irc.windows) place(w);
    activate(irc.active);
    const off = irc.onChange(redraw);
    const s = irc.settings;
    if (s.firstRun) setDialog({ kind: "options" });
    else if (s.connectOnStartup) void irc.connect();
    return () => {
      off();
      irc.setUi(NO_UI);
    };
  }, []);

  const active = irc.active;
  const maxed = maximized && !frames.get(active.id)?.min;
  useEffect(() => {
    wm.setTitle(id, maxed ? `${TITLE} - [${titleOf(irc, active)}]` : TITLE);
  });

  // ---- running scripts' popups

  const ctxOf = (w: Win, nicks?: string[]): Ctx => {
    if (w.kind === "query")
      return { win: w, nick: w.name, params: [w.name], chan: undefined };
    if (w.kind === "channel")
      return { win: w, chan: w.name, params: nicks ?? [] };
    return { win: w, params: [] };
  };
  const menuOf = (items: PopupItem[], ctx: Ctx): MenuItem[] =>
    items.map((it) => {
      if ("separator" in it) return { label: "", separator: true };
      if (it.cmd === null)
        return { label: it.label, submenu: menuOf(it.sub, ctx) };
      const cmd = it.cmd;
      return { label: it.label, onClick: () => irc.run(cmd, ctx) };
    });
  const openPopup = (kind: PopupKind, ctx: Ctx, sx: number, sy: number) => {
    const items = menuOf(irc.popup(kind), ctx);
    if (items.length === 0) return;
    setMenu(null);
    setPopup({
      menu: { name: `popup-${kind}`, items, testID: `mirc-popup-${kind}` },
      x: sx - origin.current.x,
      y: sy - origin.current.y,
    });
  };
  const windowMenu = (w: Win, sx: number, sy: number) => {
    const f = frames.get(w.id);
    const items: MenuItem[] = [
      {
        label: "&Restore",
        disabled: !(f?.min || (maxed && w === active)),
        onClick: () => (
          f !== undefined && (f.min = false),
          setMaximized(false),
          activate(w)
        ),
      },
      { label: "Mi&nimize", disabled: f?.min, onClick: () => minimize(w) },
      {
        label: "Ma&ximize",
        disabled: maxed && w === active,
        onClick: () => (setMaximized(true), activate(w)),
      },
      { label: "", separator: true },
      {
        label: "&Close",
        shortcut: "Ctrl+F4",
        disabled: w.kind === "status",
        onClick: () => irc.close(w),
      },
      { label: "", separator: true },
      { label: "Nex&t", shortcut: "Ctrl+F6", onClick: () => next() },
    ];
    setMenu(null);
    setPopup({
      menu: { name: "window", items },
      x: sx - origin.current.x,
      y: sy - origin.current.y,
    });
  };

  // ---- the menus

  const editor = (tab: EditorTab) => () => setDialog({ kind: "editor", tab });
  const dcc = (what: string) => () => irc.typed(irc.textWin(), `/dcc ${what}`);
  const MENUS: Menu[] = [
    {
      name: "&File",
      testID: "mirc-menu-file",
      items: [
        irc.connected
          ? {
              label: "&Disconnect",
              onClick: () => irc.quit(irc.settings.quitMessage),
            }
          : {
              label: "&Connect",
              onClick: () => void irc.connect(),
              testID: "mirc-file-connect",
            },
        { label: "", separator: true },
        {
          label: "&Options...",
          shortcut: "Alt+O",
          onClick: () => setDialog({ kind: "options" }),
          testID: "mirc-file-options",
        },
        { label: "", separator: true },
        { label: "E&xit", onClick: () => wm.close(id) },
      ],
    },
    {
      name: "&Tools",
      items: [
        { label: "&Aliases...", shortcut: "Alt+A", onClick: editor("Aliases") },
        { label: "&Popups...", shortcut: "Alt+P", onClick: editor("Popups") },
        { label: "&Remote...", shortcut: "Alt+R", onClick: editor("Remote") },
        { label: "&Users...", onClick: editor("Users") },
        { label: "&Variables...", onClick: editor("Variables") },
        { label: "", separator: true },
        {
          label: "&Notify List...",
          onClick: () => setDialog({ kind: "notify" }),
        },
        { label: "U&RL List...", onClick: () => setDialog({ kind: "urls" }) },
        { label: "Address &Book...", disabled: true },
        { label: "", separator: true },
        {
          label: "&Channels Folder...",
          onClick: () => setDialog({ kind: "folder" }),
        },
        {
          label: "&List Channels...",
          onClick: () => setDialog({ kind: "list" }),
        },
      ],
    },
    {
      name: "&DCC",
      items: [
        { label: "&Send...", onClick: dcc("send") },
        { label: "&Chat...", onClick: dcc("chat") },
        { label: "", separator: true },
        { label: "&Get Folder...", onClick: dcc("get") },
      ],
    },
    {
      name: "&Commands",
      items: menuOf(irc.popup("menubar"), ctxOf(irc.textWin())),
    },
    {
      name: "&Window",
      testID: "mirc-menu-window",
      items: [
        { label: "&Cascade", onClick: cascade },
        { label: "&Tile", onClick: tile },
        { label: "&Arrange Icons", onClick: arrange },
        { label: "", separator: true },
        ...irc.windows.map((w, i) => ({
          label: `${i < 9 ? `&${i + 1} ` : ""}${w.kind === "status" ? "Status" : w.name}`,
          checked: w === active,
          onClick: () => activate(w),
        })),
      ],
    },
    {
      name: "&Help",
      items: [
        {
          label: "&Contents",
          shortcut: "F1",
          onClick: () => irc.typed(irc.textWin(), "/help"),
        },
        { label: "", separator: true },
        {
          label: "&About mIRC...",
          onClick: () => setDialog({ kind: "about" }),
        },
      ],
    },
  ];
  const openMenu = MENUS.find((m) => m.name === menu);

  // ---- the toolbar

  type Tool = { name: ToolName; tip: string; run: () => void } | null;
  const TOOLS: Tool[] = [
    irc.connected
      ? {
          name: "disconnect",
          tip: "Disconnect",
          run: () => irc.quit(irc.settings.quitMessage),
        }
      : {
          name: "connect",
          tip: "Connect to IRC Server",
          run: () => void irc.connect(),
        },
    {
      name: "options",
      tip: "Options",
      run: () => setDialog({ kind: "options" }),
    },
    null,
    {
      name: "list",
      tip: "List Channels",
      run: () => setDialog({ kind: "list" }),
    },
    {
      name: "folder",
      tip: "Channels Folder",
      run: () => setDialog({ kind: "folder" }),
    },
    null,
    { name: "aliases", tip: "Aliases", run: editor("Aliases") },
    { name: "popups", tip: "Popups", run: editor("Popups") },
    { name: "remote", tip: "Remote", run: editor("Remote") },
    null,
    {
      name: "addresses",
      tip: "Address Book",
      run: () => ui.message("The address book isn't there yet."),
    },
    {
      name: "notify",
      tip: "Notify List",
      run: () => setDialog({ kind: "notify" }),
    },
    { name: "urls", tip: "URL List", run: () => setDialog({ kind: "urls" }) },
    null,
    { name: "send", tip: "DCC Send", run: dcc("send") },
    { name: "chat", tip: "DCC Chat", run: dcc("chat") },
    { name: "get", tip: "Received Files", run: dcc("get") },
    null,
    { name: "tile", tip: "Tile Windows", run: tile },
    { name: "cascade", tip: "Cascade Windows", run: cascade },
    null,
    { name: "help", tip: "Help", run: () => irc.typed(irc.textWin(), "/help") },
  ];
  const toolbar = (
    <View
      style={{
        height: 28,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 3,
      }}
    >
      {TOOLS.map((t, i) =>
        t === null ? (
          <View key={i} style={{ width: 8, height: 22, alignItems: "center" }}>
            <View
              style={{
                position: "absolute",
                left: 3,
                top: 1,
                width: 1,
                height: 20,
                backgroundColor: SHADOW,
              }}
            />
            <View
              style={{
                position: "absolute",
                left: 4,
                top: 1,
                width: 1,
                height: 20,
                backgroundColor: WHITE,
              }}
            />
          </View>
        ) : (
          <ToolButton
            key={t.name}
            name={t.name}
            testID={`mirc-tool-${t.name}`}
            onClick={() => {
              setTip(null);
              t.run();
            }}
            onHover={(r) =>
              setTip(
                r === null
                  ? null
                  : {
                      text: t.tip,
                      x: r.x - origin.current.x,
                      y: r.y + 24 - origin.current.y,
                    },
              )
            }
          />
        ),
      )}
    </View>
  );

  // ---- the switchbar

  const switchbar = (
    <View
      style={{
        minHeight: 24,
        flexShrink: 0,
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        paddingX: 2,
        paddingY: 1,
        gap: 2,
      }}
    >
      {irc.windows.map((w) => {
        const on = w === active && !frames.get(w.id)?.min;
        const label =
          w.kind === "status"
            ? irc.serverName !== "" && irc.connected
              ? irc.serverName
              : "Status"
            : w.kind === "list"
              ? "Channels List"
              : w.name;
        return (
          <View
            key={w.id}
            testID={`mirc-switch-${w.kind === "status" ? "status" : w.name}`}
            style={{
              height: 21,
              minWidth: 60,
              maxWidth: 140,
              paddingX: 4,
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              backgroundColor: FACE,
              bevel: on ? "pressed" : "window",
            }}
            onMouseDown={(e) => {
              if (e.button === 2) return windowMenu(w, e.x, e.y);
              if (e.button !== 0) return;
              if (on) minimize(w);
              else activate(w);
            }}
          >
            <Pixels img={WIN_ICONS[w.kind]} />
            <Text
              numberOfLines={1}
              style={{
                fontSize: FONT,
                color: ACTIVITY[w.activity],
                ...(on ? { fontWeight: "bold" as const } : {}),
              }}
            >
              {label}
            </Text>
          </View>
        );
      })}
    </View>
  );

  // ---- the windows

  const content = (w: Win): ReactNode => {
    const isActive = w === active;
    const say = (
      <EditBox
        key={`edit-${isActive}`}
        win={w}
        active={isActive && dialog === null && asks.length === 0}
        testID={isActive ? "mirc-edit" : undefined}
        nicks={() =>
          w.kind === "channel"
            ? [...w.members.values()].map((m) => m.nick)
            : w.kind === "query"
              ? [w.name, irc.me]
              : []
        }
        onEnter={(text, ctrl) => irc.typed(w, text, ctrl)}
        onPage={(p) => pagers.get(w.id)?.(p)}
        onKey={keys}
      />
    );
    if (w.kind === "list")
      return (
        <ChannelsList
          win={w}
          filter={filter}
          onJoin={(c) => irc.typed(irc.status, `/join ${c}`)}
        />
      );
    const text = (
      <TextView
        win={w}
        version={w.version}
        testID={isActive ? "mirc-text" : undefined}
        onScrollRef={(f) => void pagers.set(w.id, f)}
        onContext={(x, y) =>
          openPopup(
            w.kind === "channel"
              ? "channel"
              : w.kind === "query"
                ? "query"
                : "status",
            ctxOf(w),
            x,
            y,
          )
        }
        onDoubleWord={(word) => {
          if (/^((https?|ftp):\/\/|www\.)/i.test(word)) return ui.openUrl(word);
          if (isChannel(word, irc.chanTypes))
            return irc.typed(w, `/join ${word}`);
          if (w.kind === "channel")
            return setDialog({ kind: "channel", win: w });
          if (w.kind === "query") return irc.typed(w, `/whois ${w.name}`);
        }}
      />
    );
    if (w.kind !== "channel")
      return (
        <View style={{ flexGrow: 1, flexShrink: 1 }}>
          {text}
          {say}
        </View>
      );
    const sel = nickSel.get(w.id) ?? new Set<string>();
    return (
      <View style={{ flexGrow: 1, flexShrink: 1 }}>
        <View style={{ flexDirection: "row", flexGrow: 1, flexShrink: 1 }}>
          {text}
          <View style={{ width: 2, flexShrink: 0, backgroundColor: FACE }} />
          <NickList
            win={w}
            version={w.version}
            order={irc.prefixChars}
            selected={sel}
            width={NICKLIST_W}
            onSelect={(s) => (nickSel.set(w.id, s), redraw())}
            onOpen={(nick) => irc.typed(w, `/query ${nick}`)}
            onContext={(x, y) =>
              openPopup(
                "nicklist",
                ctxOf(w, [...(nickSel.get(w.id) ?? [])]),
                x,
                y,
              )
            }
          />
        </View>
        {say}
      </View>
    );
  };

  const shown = order
    .map((i) => irc.windows.find((w) => w.id === i))
    .filter((w): w is Win => w !== undefined);
  let icons = 0;
  const children = shown.map((w) => {
    const f = frames.get(w.id)!;
    const isActive = w === active;
    if (maxed && isActive)
      return (
        <View
          key={w.id}
          testID={`mirc-win-${w.kind === "status" ? "status" : w.name}`}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: area.w,
            height: area.h,
            backgroundColor: FACE,
          }}
        >
          {content(w)}
        </View>
      );
    const at = f.min ? iconPlace(icons++) : f;
    return (
      <ChildFrame
        key={w.id}
        testID={`mirc-win-${w.kind === "status" ? "status" : w.name}`}
        title={titleOf(irc, w)}
        icon={WIN_ICONS[w.kind]}
        active={isActive}
        place={at}
        minimized={f.min}
        onFocus={() => !isActive && activate(w)}
        onPlace={(p) => {
          if (f.min) return;
          frames.set(w.id, { ...f, ...p });
          redraw();
        }}
        onMinimize={() => minimize(w)}
        onMaximize={() => (setMaximized(true), activate(w))}
        onRestore={() => {
          f.min = false;
          activate(w);
        }}
        onClose={() => irc.close(w)}
        closeDisabled={w.kind === "status"}
        onIconMenu={(x, y) => windowMenu(w, x, y)}
      >
        {content(w)}
      </ChildFrame>
    );
  });

  // ---- keys

  function keys(e: KeyEvent) {
    const k = e.key;
    if (e.ctrlKey && (k === "F6" || k === "Tab")) {
      e.stopPropagation();
      return next(e.shiftKey);
    }
    if (e.ctrlKey && k === "F4") {
      e.stopPropagation();
      return irc.close(active);
    }
    if (k === "F1") {
      e.stopPropagation();
      return irc.typed(irc.textWin(), "/help");
    }
    if (e.altKey && k.length === 1) {
      const c = k.toLowerCase();
      const shortcut: Record<string, () => void> = {
        o: () => setDialog({ kind: "options" }),
        a: editor("Aliases"),
        p: editor("Popups"),
        r: editor("Remote"),
      };
      if (shortcut[c] !== undefined) {
        e.stopPropagation();
        return shortcut[c]();
      }
      const m = MENUS.find((x) => accessKey(x.name) === c);
      if (m !== undefined) {
        e.stopPropagation();
        setMenu(m.name);
      }
    }
  }

  // ---- dialogs

  const applySettings = (s: Settings) => {
    irc.settings = s;
    irc.save();
    redraw();
  };
  let dlg: ReactNode = null;
  if (dialog !== null)
    switch (dialog.kind) {
      case "options":
        dlg = (
          <OptionsDialog
            settings={irc.settings}
            connected={irc.connected}
            localIp={localIp(irc)}
            onCancel={() => {
              if (irc.settings.firstRun)
                applySettings({ ...irc.settings, firstRun: false });
              setDialog(null);
            }}
            onOk={(s, connect) => {
              const nickChanged = s.nick !== irc.settings.nick;
              applySettings({ ...s, firstRun: false });
              setDialog(null);
              if (connect) void irc.connect();
              else if (nickChanged && irc.registered)
                irc.send(`NICK ${s.nick}`);
              else if (!irc.registered) irc.me = s.nick;
            }}
          />
        );
        break;
      case "about":
        dlg = <AboutDialog onClose={() => setDialog(null)} />;
        break;
      case "folder":
        dlg = (
          <FolderDialog
            settings={irc.settings}
            onJoin={(c) => {
              setDialog(null);
              irc.typed(irc.textWin(), `/join ${c}`);
            }}
            onSave={(folder, onConnect) =>
              applySettings({
                ...irc.settings,
                folder,
                folderOnConnect: onConnect,
              })
            }
            onClose={() => setDialog(null)}
          />
        );
        break;
      case "list":
        dlg = (
          <ListDialog
            filter={filter}
            onList={(f) => {
              setFilter(f);
              setDialog(null);
              irc.typed(irc.textWin(), "/list");
            }}
            onClose={() => setDialog(null)}
          />
        );
        break;
      case "editor":
        dlg = (
          <EditorDialog
            settings={irc.settings}
            tab={dialog.tab}
            onOk={(s) => (applySettings(s), setDialog(null))}
            onCancel={() => setDialog(null)}
          />
        );
        break;
      case "notify":
        dlg = (
          <NotifyDialog
            settings={irc.settings}
            online={(nick) => irc.isOnline(nick)}
            onOk={(list, on) => {
              applySettings({ ...irc.settings, notifyList: list, notify: on });
              setDialog(null);
            }}
            onCancel={() => setDialog(null)}
          />
        );
        break;
      case "urls":
        dlg = (
          <UrlDialog
            settings={irc.settings}
            onOpen={(u) => ui.openUrl(u)}
            onChange={(urls, catching) =>
              applySettings({ ...irc.settings, urls, urlCatcher: catching })
            }
            onClose={() => setDialog(null)}
          />
        );
        break;
      case "channel": {
        const w = dialog.win;
        dlg = (
          <ChannelDialog
            win={w}
            onApply={(cmds) => {
              for (const c of cmds) irc.typed(w, c);
              setDialog(null);
            }}
            onClose={() => setDialog(null)}
          />
        );
        break;
      }
    }

  // ---- the window

  const at = (e: PointerEvent) => {
    origin.current = { x: e.x - e.localX, y: e.y - e.localY };
  };
  const maxButtons = maxed ? (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        paddingRight: 2,
        flexShrink: 0,
      }}
    >
      <CaptionButton glyph="min" onClick={() => minimize(active)} />
      <CaptionButton glyph="restore" onClick={() => setMaximized(false)} />
      <View style={{ width: 2 }} />
      <CaptionButton
        glyph="close"
        onClick={() => irc.close(active)}
        disabled={active.kind === "status"}
      />
    </View>
  ) : null;
  const rule = (
    <View style={{ height: 2, flexShrink: 0 }}>
      <View style={{ height: 1, backgroundColor: SHADOW }} />
      <View style={{ height: 1, backgroundColor: WHITE }} />
    </View>
  );
  return (
    <View
      testID={`mirc-${id}`}
      style={{
        flexGrow: 1,
        backgroundColor: FACE,
        color: BLACK,
        fontFamily: "pixel",
        fontSize: FONT,
      }}
      // Where the app is on the screen, which pointer events are in.
      onMouseEnter={at}
      onMouseMove={at}
      onMouseDownCapture={at}
      onKeyDown={keys}
    >
      <View
        style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}
      >
        {maxed ? (
          <View
            style={{ width: 18, height: 16, paddingLeft: 2 }}
            onMouseDown={(e) => (
              e.stopPropagation(),
              windowMenu(active, e.x - e.localX, e.y - e.localY + 17)
            )}
          >
            <Pixels img={WIN_ICONS[active.kind]} />
          </View>
        ) : null}
        <View style={{ flexGrow: 1 }}>
          <MenuBar
            menus={MENUS}
            open={menu}
            setOpen={(m) => (setPopup(null), setMenu(m))}
            onPlace={(name, x) =>
              setMenuX((m) => (m[name] === x ? m : { ...m, [name]: x }))
            }
          />
        </View>
        {maxButtons}
      </View>
      {rule}
      {toolbar}
      {rule}
      {switchbar}
      <View
        testID="mirc-area"
        style={{
          flexGrow: 1,
          flexShrink: 1,
          backgroundColor: SHADOW,
          bevel: "sunken",
          overflow: "hidden",
        }}
        onLayout={(r) =>
          (r.w !== area.w || r.h !== area.h) && setArea({ w: r.w, h: r.h })
        }
      >
        {children}
      </View>
      {tip !== null ? (
        <View
          style={{
            position: "absolute",
            left: tip.x,
            top: tip.y,
            paddingX: 3,
            paddingY: 1,
            backgroundColor: 0xffffe1,
            borderWidth: 1,
            borderColor: BLACK,
          }}
        >
          <Text style={{ fontSize: FONT, color: BLACK }}>{tip.text}</Text>
        </View>
      ) : null}
      {openMenu !== undefined ? (
        <MenuPopup
          menu={openMenu}
          x={(menuX[openMenu.name] ?? 0) + (maxed ? 18 : 0)}
          y={19}
          onClose={() => setMenu(null)}
          onHelp={() => {}}
        />
      ) : null}
      {popup !== null ? (
        <MenuPopup
          menu={popup.menu}
          x={popup.x}
          y={popup.y}
          onClose={() => setPopup(null)}
          onHelp={() => {}}
        />
      ) : null}
      {dlg}
      {notices.length > 0 ? (
        <Notice
          title="mIRC"
          text={notices[0]}
          onClose={() => setNotices((n) => n.slice(1))}
        />
      ) : null}
      {asks.length > 0 ? (
        <PromptDialog
          key={asks.length}
          title={asks[0].title}
          text={asks[0].text}
          onDone={(v) => {
            asks[0].done(v);
            setAsks((a) => a.slice(1));
          }}
        />
      ) : null}
    </View>
  );
}

/** A flat toolbar button: raised under the pointer, sunk while pressed. */
function ToolButton({
  name,
  onClick,
  onHover,
  testID,
}: {
  name: ToolName;
  onClick: () => void;
  /** Where it is on the screen, or null as the pointer leaves. */ onHover: (
    r: { x: number; y: number } | null,
  ) => void;
  testID?: string;
}) {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const pressed = hover && down;
  return (
    <View
      testID={testID}
      style={{
        width: 24,
        height: 22,
        alignItems: "center",
        justifyContent: "center",
        ...(pressed
          ? { bevel: "status" as const }
          : hover
            ? { bevel: "raised" as const }
            : {}),
      }}
      onMouseEnter={(e) => {
        setHover(true);
        onHover({ x: e.x - e.localX, y: e.y - e.localY });
      }}
      onMouseLeave={() => {
        setHover(false);
        setDown(false);
        onHover(null);
      }}
      onMouseDown={(e: PointerEvent) => {
        e.stopPropagation();
        if (e.button === 0) setDown(true);
      }}
      onMouseUp={() => {
        if (pressed) onClick();
        setDown(false);
      }}
    >
      <View style={pressed ? { marginLeft: 1, marginTop: 1 } : undefined}>
        <Pixels img={TOOLBAR[name]} />
      </View>
    </View>
  );
}

/** The channels list window: channel, users and topic, as /list gave them (the filter List Channels set). */
function ChannelsList({
  win,
  filter,
  onJoin,
}: {
  win: Win;
  filter: ListFilter;
  onJoin: (chan: string) => void;
}) {
  const [sel, setSel] = useState(-1);
  const [top, setTop] = useState(0);
  const [h, setH] = useState(0);
  const pat =
    filter.match.trim() === "" || filter.match === "*"
      ? null
      : filter.match
          .toLowerCase()
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, ".*")
          .replace(/\?/g, ".");
  const re =
    pat === null
      ? null
      : new RegExp(
          pat.includes("*") || pat.includes(".") ? `^${pat}$` : pat,
          "i",
        );
  const rows = win.entries.filter(
    (e) =>
      (re === null || re.test(e.name) || re.test(e.topic)) &&
      e.users >= filter.min &&
      (filter.max <= 0 || e.users <= filter.max),
  );
  const visible = Math.max(1, Math.floor((h - LH) / LH));
  const t = Math.max(0, Math.min(top, rows.length - visible));
  const nameW = 18 * CW;
  const usersW = 6 * CW;
  const cell = (s: string, w: number, color: number) => (
    <View style={{ width: w, flexShrink: 0 }}>
      <Text
        numberOfLines={1}
        style={{ fontFamily: "pixel-mono", fontSize: SIZE, color }}
      >
        {s}
      </Text>
    </View>
  );
  return (
    <View
      testID="mirc-channels"
      style={{ flexGrow: 1, flexShrink: 1, backgroundColor: WHITE }}
      onLayout={(r) => r.h !== h && setH(r.h)}
      onWheel={(e) => setTop(Math.max(0, t + (e.deltaY > 0 ? 3 : -3)))}
    >
      <View
        style={{
          height: LH,
          flexDirection: "row",
          paddingLeft: 3,
          backgroundColor: FACE,
        }}
      >
        {cell("Channel", nameW, BLACK)}
        {cell("Users", usersW, BLACK)}
        {cell("Topic", 400, BLACK)}
      </View>
      {rows.slice(t, t + visible).map((e, i) => {
        const on = t + i === sel;
        const fg = on ? WHITE : BLACK;
        return (
          <View
            key={e.name}
            style={{
              height: LH,
              flexDirection: "row",
              paddingLeft: 3,
              backgroundColor: on ? 0x000080 : WHITE,
            }}
            onMouseDown={() => setSel(t + i)}
            onDoubleClick={() => onJoin(e.name)}
          >
            {cell(e.name, nameW, fg)}
            {cell(String(e.users), usersW, fg)}
            <View style={{ flexGrow: 1, flexShrink: 1 }}>
              <Text
                numberOfLines={1}
                style={{ fontFamily: "pixel-mono", fontSize: SIZE, color: fg }}
              >
                {e.topic}
              </Text>
            </View>
          </View>
        );
      })}
    </View>
  );
}
