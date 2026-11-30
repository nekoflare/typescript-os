// The desktop: wallpaper and icons, the windows, the taskbar (start button,
// a button per window, the clock) and the start menu.
import { wallClock } from "jsos:intrinsics";
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Text, View, setSquareCorners } from "../react-fb";
import type { KeyEvent, PointerEvent } from "../react-fb";
import { MENU_APPS, SHOWN_APPS, app } from "./apps";
import { formatDate, formatTime } from "./clock";
import { log } from "./log";
import { PALETTES, ThemeContext, mix, rootTextStyle, themeState as stateOf, useClassic, useColors, useTheme } from "./theme";
import type { Theme } from "./theme";
import { EndDialog } from "./logon";
import type { End } from "./logon";
import { keepTheme, sessionTheme } from "./settings";
import { usePrograms } from "./programs";
import { currentUser, useSession } from "../session";
import { useHostname } from "../config";
import { PICTURES } from "../pictures";
import { AppIcon, Button } from "./ui";
import { KEYS } from "./art";
import { Screensaver } from "./screensaver";
import { useSystem } from "../store";
import { hasUserland } from "../posix/service";
import { lastInput } from "../input";
import { clearInterval, setInterval } from "../globals";
import type { IconName, Surface } from "../fb";
import { IMAGE_FILES, fitSurface, loadImage } from "../image";
import { Window, frameOf } from "./window";
import type { WM, WMAction, WMState } from "./wm";
import { attachWayland, desktopSize } from "./wayland";
import { WMContext, blockerOf, describe, isShown, rootOf, wmReducer } from "./wm";
import { systemSound } from "../aud/sounds";
import { askToClose, dismissPopup } from "./agent-app";
import { Tray, TrayFlyout } from "./tray";
import { patternSurface } from "./patterns";

/** Whether the focus is in top-level window `id` or a window it owns (its taskbar button looks pressed). */
function groupFocused(s: WMState, id: number): boolean {
  if (s.focus === null) return false;
  const r = rootOf(s.wins, s.focus);
  return r !== undefined && r.id === id && !r.minimized;
}

export const TASKBAR_H = 44;
const CLASSIC_TASKBAR_H = 30;
export const taskbarHeight = (classic: boolean): number => (classic ? CLASSIC_TASKBAR_H : TASKBAR_H);

// ---- Desktop icons ----

/** `thumb` (at most 32x32) is drawn in place of the icon: an image file's picture. */
type IconProps = { id: string; title: string; icon: IconName | Surface; thumb?: Surface; selected: boolean; onSelect: () => void; onOpen: () => void };

function DesktopIcon({ id, title, icon, thumb, selected, onSelect, onOpen }: IconProps) {
  const C = useColors();
  const { theme } = useTheme();
  const label = title.length > 12 && title.includes(" ") ? title.split(" ")[0] : title;
  const picture =
    thumb === undefined ? null : (
      <View style={{ width: 32, height: 32, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
        <View image={thumb} style={{ width: thumb.width, height: thumb.height }} />
      </View>
    );
  if (theme.look === "classic")
    return (
      <View
        testID={`icon-${id}`}
        style={{ width: 86, paddingY: 4, gap: 4, alignItems: "center" }}
        onMouseDown={(e) => {
          e.stopPropagation();
          onSelect();
        }}
        onDoubleClick={onOpen}
      >
        {picture ?? <AppIcon icon={icon} size={32} select={selected ? 0x000080 : undefined} />}
        <View style={{ paddingX: 2, backgroundColor: selected ? 0x000080 : undefined }}>
          <Text style={{ fontSize: 12, color: 0xffffff }}>{label}</Text>
        </View>
      </View>
    );
  return (
    <View
      testID={`icon-${id}`}
      style={{
        width: 88,
        paddingY: 8,
        gap: 6,
        alignItems: "center",
        borderRadius: 8,
        backgroundColor: selected ? mix(theme.accent, C.crust, 0.65) : undefined,
      }}
      onMouseDown={(e) => {
        e.stopPropagation();
        onSelect();
      }}
      onDoubleClick={onOpen}
    >
      {picture ?? <AppIcon icon={icon} size={32} />}
      <Text style={{ fontSize: 13, color: C.text }}>{label}</Text>
    </View>
  );
}

// ---- Taskbar ----

/** The clock, after the tray's icons (`children`): in one sunken box in the classic look, as Windows 9x's notification area. */
function Clock({ children }: { children?: ReactNode }) {
  const C = useColors();
  const h24 = useSystem((s) => s.clock24);
  const [now, setNow] = useState(wallClock());
  const classic = useClassic();
  useEffect(() => {
    const t = setInterval(() => setNow(wallClock()), 1000);
    return () => clearInterval(t);
  }, []);
  if (classic)
    return (
      <View style={{ height: 22, paddingLeft: 4, paddingRight: 10, flexDirection: "row", alignItems: "center", gap: 6, bevel: "status" }}>
        {children}
        <Text style={{ fontSize: 12 }}>{formatTime(now, false, h24)}</Text>
      </View>
    );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
      {children}
      <View style={{ alignItems: "end", paddingX: 10 }}>
        <Text style={{ fontWeight: "bold", fontSize: 14 }}>{formatTime(now, true, h24)}</Text>
        <Text style={{ fontSize: 11, color: C.subtext }}>{formatDate(now)}</Text>
      </View>
    </View>
  );
}

type TaskbarProps = { state: WMState; menuOpen: boolean; toggleMenu: () => void; wm: WM; tray: string | null; setTray: (id: string | null) => void };

// Window buttons shrink as windows open (to 48 px), so the clock stays on
// screen; their titles get cut short to fit.

function ClassicTaskbar({ state, menuOpen, toggleMenu, wm, tray, setTray }: TaskbarProps) {
  const C = useColors();
  return (
    <View style={{ height: CLASSIC_TASKBAR_H, backgroundColor: C.base, bevel: "thin" }}>
      <View style={{ flexGrow: 1, flexDirection: "row", alignItems: "center", gap: 4, paddingX: 2 }}>
        <View
          testID="start"
          style={{ height: 22, flexDirection: "row", alignItems: "center", gap: 4, paddingX: 5, backgroundColor: C.base, bevel: menuOpen ? "pressed" : "raised" }}
          onMouseDown={(e) => {
            e.stopPropagation();
            toggleMenu();
          }}
        >
          <View style={{ width: 16, height: 14, backgroundColor: 0xf0db4f, borderWidth: 1, borderColor: 0x000000, alignItems: "end", justifyContent: "end" }}>
            <Text style={{ fontSize: 8, fontWeight: "bold", color: 0x000000, fontFamily: "monospace" }}>js</Text>
          </View>
          <Text style={{ fontWeight: "bold", fontSize: 13 }}>Start</Text>
        </View>
        <View style={{ width: 2, height: 22, bevel: "status" }} />
        {state.wins.filter((w) => w.owner === null).map((w) => {
          const active = groupFocused(state, w.id);
          return (
            <View
              key={w.id}
              testID={`task-${w.app}`}
              style={{
                height: 22,
                width: 160,
                flexShrink: 1,
                minWidth: 48,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingX: 4,
                backgroundColor: active ? 0xe0e0e0 : C.base,
                bevel: active ? "pressed" : "raised",
              }}
              onClick={() => (active ? wm.minimize(w.id) : wm.focus(w.id))}
            >
              <AppIcon icon={w.icon ?? app(w.app).icon} size={16} />
              <Text numberOfLines={1} style={{ fontSize: 12, fontWeight: active ? "bold" : "normal", flexShrink: 1 }}>
                {w.title}
              </Text>
            </View>
          );
        })}
        <View style={{ flexGrow: 1 }} />
        <Clock>
          <Tray open={tray} setOpen={setTray} wm={wm} />
        </Clock>
      </View>
    </View>
  );
}

function Taskbar(props: TaskbarProps) {
  const C = useColors();
  const { theme } = useTheme();
  if (theme.look === "classic") return <ClassicTaskbar {...props} />;
  const { state, menuOpen, toggleMenu, wm, tray, setTray } = props;
  return (
    <View
      style={{
        height: TASKBAR_H,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingX: 6,
        backgroundColor: C.mantle,
        borderWidth: 0,
      }}
    >
      <Button
        testID="start"
        onClick={toggleMenu}
        stopPropagation
        color={menuOpen ? theme.accent : mix(theme.accent, C.mantle, 0.75)}
        hoverColor={mix(theme.accent, C.mantle, 0.4)}
        textColor={menuOpen ? C.crust : C.text}
        style={{ height: 34, paddingX: 14, borderRadius: 8 }}
      >
        <Text style={{ fontWeight: "bold" }}>◆ TypeScriptOS</Text>
      </Button>
      <View style={{ width: 4 }} />
      {state.wins.filter((w) => w.owner === null).map((w) => {
        const active = groupFocused(state, w.id);
        return (
          <Button
            key={w.id}
            testID={`task-${w.app}`}
            onClick={() => (active ? wm.minimize(w.id) : wm.focus(w.id))}
            color={active ? C.surface1 : C.surface0}
            textColor={w.minimized ? C.overlay1 : C.text}
            style={{ height: 34, flexDirection: "row", gap: 8, paddingX: 10, borderRadius: 8, width: 168, flexShrink: 1, minWidth: 48, justifyContent: "start" }}
          >
            <AppIcon icon={w.icon ?? app(w.app).icon} size={16} />
            <Text numberOfLines={1} style={{ fontSize: 14, flexShrink: 1 }}>
              {w.title}
            </Text>
          </Button>
        );
      })}
      <View style={{ flexGrow: 1 }} />
      <Clock>
        <Tray open={tray} setOpen={setTray} wm={wm} />
      </Clock>
    </View>
  );
}

// ---- Start menu ----

type MenuProps = { open: (id: string) => void; close: () => void; wm: WM };

/** A row of a classic menu: highlighted under the pointer, an arrow if it opens a submenu. */
function MenuItem({ testID, icon, label, submenu, onHover, onClick, size }: { testID: string; icon?: ReactNode; label: string; submenu?: boolean; onHover?: () => void; onClick?: () => void; size: number }) {
  const [hover, setHover] = useState(false);
  const { theme } = useTheme();
  const fg = hover ? 0xffffff : 0x000000;
  return (
    <View
      testID={testID}
      style={{ height: size, flexDirection: "row", alignItems: "center", gap: 8, paddingX: 4, backgroundColor: hover ? theme.accent : undefined }}
      onMouseEnter={() => {
        setHover(true);
        if (onHover) onHover();
      }}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
    >
      {icon}
      <View style={{ flexGrow: 1 }}>
        <Text style={{ fontSize: 13, color: fg }}>{label}</Text>
      </View>
      {submenu ? <Text style={{ fontSize: 10, color: fg }}>▶</Text> : null}
    </View>
  );
}

const Separator = () => (
  <View style={{ paddingY: 3 }}>
    <View style={{ height: 2, bevel: "status" }} />
  </View>
);

/** In columns of at most `rows`. */
function columns<T>(items: T[], rows: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += rows) out.push(items.slice(i, i + rows));
  return out;
}

/**
 * The classic start menu: a banner up the side, Programs (a submenu of every
 * app), a few shortcuts, Shut Down.
 */
function ClassicStartMenu({ open, close, wm }: MenuProps) {
  const C = useColors();
  const [programs, setPrograms] = useState(false);
  const { theme } = useTheme();
  const launch = (id: string) => () => {
    open(id);
    close();
  };
  const item = 36;
  const top: { id: string; label: string }[] = [
    { id: "terminal", label: "Run..." },
    { id: "settings", label: "Settings" },
    { id: "devices", label: "Devices" },
    { id: "about", label: "Help" },
  ];
  const user = useSession((s) => s.user);
  const menuH = 2 * 3 + item * (top.length + 3) + 8;
  // The menu stays put on the taskbar whatever opens beside it: were it
  // stretched to a taller submenu, it would ride up under the pointer, hover a
  // different item, close the submenu, drop back, and so on. The submenu
  // starts level with Programs, or ends level with the menu's foot when it is
  // taller, as far up as it has to go.
  const lists = columns(MENU_APPS(), Math.max(8, Math.floor((wm.state().area.h + 2 - 2 * 3) / 26)));
  const listH = lists[0].length * 26 + 2 * 3;
  return (
    <View
      testID="start-menu"
      style={{ position: "absolute", left: 2, bottom: CLASSIC_TASKBAR_H - 2, flexDirection: "row", alignItems: "end" }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <View style={{ width: 200, height: menuH, backgroundColor: C.base, bevel: "window", padding: 1, flexDirection: "row" }}>
        <View style={{ width: 24, backgroundGradient: [mix(theme.accent, 0xffffff, 0.15), 0x000000], alignItems: "center", justifyContent: "end", paddingY: 6, gap: 0 }}>
          {"TypeScriptOS".split("").map((ch, i) => (
            <Text key={i} style={{ color: 0xffffff, fontWeight: "bold", fontSize: 15 }}>
              {ch}
            </Text>
          ))}
        </View>
        <View style={{ flexGrow: 1 }}>
          <MenuItem testID="menu-programs" size={item} label="Programs" submenu icon={<AppIcon icon="programs" size={32} />} onHover={() => setPrograms(true)} onClick={() => setPrograms(true)} />
          {top.map((t) => (
            <MenuItem key={t.id} testID={`menu-${t.id}`} size={item} label={t.label} icon={<AppIcon icon={app(t.id).icon} size={32} />} onHover={() => setPrograms(false)} onClick={launch(t.id)} />
          ))}
          <Separator />
          <MenuItem testID="menu-logoff" size={item} label={`Log Off ${user?.name ?? ""}...`} icon={<AppIcon icon={KEYS} size={32} />} onHover={() => setPrograms(false)} onClick={() => wm.shutdown("logoff")} />
          <MenuItem testID="menu-shutdown" size={item} label="Shut Down..." icon={<AppIcon icon="shutdown" size={32} />} onHover={() => setPrograms(false)} onClick={() => wm.shutdown()} />
        </View>
      </View>
      {programs ? (
        <View
          testID="menu-programs-list"
          style={{ width: lists.length * 206 + 4, alignSelf: listH > menuH ? "end" : "start", backgroundColor: C.base, bevel: "window", padding: 1, flexDirection: "row" }}
        >
          {lists.map((apps, i) => (
            <View key={i} style={{ flexGrow: 1 }}>
              {apps.map((a) => (
                <MenuItem key={a.id} testID={`menu-${a.id}`} size={26} label={a.title} icon={<AppIcon icon={a.icon} size={16} />} onClick={launch(a.id)} />
              ))}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function StartMenu(props: MenuProps) {
  const C = useColors();
  const { theme } = useTheme();
  if (theme.look === "classic") return <ClassicStartMenu {...props} />;
  const { open, close, wm } = props;
  const user = useSession((s) => s.user);
  const host = useHostname((s) => s.name);
  // (An app takes 46 pixels with the gap; the header and Shut down about 120.)
  const lists = columns(MENU_APPS(), Math.max(6, Math.floor((wm.state().area.h - 120) / 46)));
  return (
    <View
      testID="start-menu"
      style={{
        position: "absolute",
        left: 6,
        bottom: TASKBAR_H + 6,
        width: 300 * lists.length,
        backgroundColor: C.base,
        borderWidth: 1,
        borderColor: C.surface1,
        borderRadius: 12,
        shadow: 16,
        padding: 8,
        gap: 2,
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <View style={{ flexDirection: "row", gap: 10, alignItems: "center", padding: 8 }}>
        <View style={{ width: 36, height: 36, borderRadius: 18, backgroundGradient: [theme.accent, C.mauve], alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: C.crust, fontWeight: "bold" }}>{user?.name[0]?.toUpperCase() ?? ""}</Text>
        </View>
        <View>
          <Text style={{ fontWeight: "bold" }}>{user?.name ?? ""}</Text>
          <Text style={{ fontSize: 12, color: C.subtext }}>{host}, React 19 desktop</Text>
        </View>
      </View>
      <View style={{ height: 1, backgroundColor: C.surface0 }} />
      <View style={{ flexDirection: "row", gap: 2 }}>
        {lists.map((apps, i) => (
          <View key={i} style={{ width: 282, gap: 2 }}>
            {apps.map((a) => (
              <Button
                key={a.id}
                testID={`menu-${a.id}`}
                onClick={() => {
                  open(a.id);
                  close();
                }}
                hoverColor={C.surface0}
                style={{ flexDirection: "row", justifyContent: "start", gap: 12, paddingY: 6, paddingX: 8 }}
              >
                <AppIcon icon={a.icon} size={32} />
                <View style={{ flexShrink: 1 }}>
                  <Text numberOfLines={1}>{a.title}</Text>
                  <Text numberOfLines={1} style={{ fontSize: 12, color: C.subtext }}>
                    {a.blurb}
                  </Text>
                </View>
              </Button>
            ))}
          </View>
        ))}
      </View>
      <View style={{ height: 1, backgroundColor: C.surface0 }} />
      <View style={{ flexDirection: "row" }}>
        <Button testID="menu-logoff" onClick={() => wm.shutdown("logoff")} hoverColor={C.surface0} style={{ flexGrow: 1, justifyContent: "start", paddingY: 8, paddingX: 8 }}>
          <Text>Log off</Text>
        </Button>
        <Button testID="menu-shutdown" onClick={() => wm.shutdown()} hoverColor={mix(C.red, C.base, 0.6)} style={{ flexGrow: 1, justifyContent: "start", paddingY: 8, paddingX: 8 }}>
          <Text style={{ color: C.red }}>Shut down</Text>
        </Button>
      </View>
    </View>
  );
}

// ---- The shell ----

export type ShellProps = {
  width: number;
  height: number;
  /** The session is to end, or all of it. */
  onEnd: (what: End) => void;
  /** Start the screen saver after this many milliseconds without input (never if undefined). */
  saverAfter?: number;
};

export function Shell({ width, height, onEnd, saverAfter }: ShellProps) {
  const [theme, setTheme] = useState<Theme>(sessionTheme);
  useEffect(() => keepTheme(theme), [theme]);
  /** The dialog that asks how to end is open, with that chosen. */
  const [ending, setEnding] = useState<End | null>(null);
  // (The menus have them.)
  usePrograms((s) => s.programs);
  // Shell provides the theme, so it reads its colors straight from the palette.
  const C = PALETTES[theme.look];
  const classic = theme.look === "classic";
  // Before the frame that paints the new look.
  useLayoutEffect(() => setSquareCorners(classic), [classic]);
  const [state, dispatch] = useReducer(wmReducer, { wins: [], focus: null, nextId: 1, area: { w: width, h: height }, flash: null });
  // A window that has the whole screen, while it's in front.
  const whole = state.wins.some((w) => w.fullscreen === true && state.focus !== null && rootOf(state.wins, state.focus)?.id === w.id && !w.minimized);
  const area = { w: width, h: height - (whole ? 0 : taskbarHeight(classic)) };
  // The taskbar's height changes with the look.
  useLayoutEffect(() => dispatch({ type: "area", w: area.w, h: area.h }), [area.w, area.h]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [tray, setTray] = useState<string | null>(null);
  // Windows 98's startup sound, once the desktop is up.
  useEffect(() => systemSound("startup"), []);
  const [selected, setSelected] = useState<string | null>(null);
  // The image files, as desktop icons showing their pictures.
  const thumbs = useMemo(
    () =>
      IMAGE_FILES.flatMap((name) => {
        const img = loadImage(name);
        return img === null ? [] : [{ name, thumb: fitSurface(img, 32, 32) }];
      }),
    [],
  );
  // The screen saver running: 3D Pipes, Blank Screen, or none.
  const [saver, setSaver] = useState<false | "pipes" | "blank">(false);
  const look = useRef(theme.look);
  look.current = theme.look;
  // Display Properties picks the one idling starts and when (never in the scripted session: saverAfter).
  const saverKind = useSystem((st) => st.saver);
  const saverMinutes = useSystem((st) => st.saverMinutes);
  const idleAfter = saverAfter === undefined || saverKind === "none" ? undefined : saverMinutes * 60000;
  useEffect(() => {
    if (idleAfter === undefined || saver !== false || saverKind === "none") return;
    const t = setInterval(() => {
      if (performance.now() - lastInput() >= idleAfter) {
        log("shell", "screen saver (idle)");
        setSaver(saverKind);
      }
    }, 1000);
    return () => clearInterval(t);
  }, [idleAfter, saver, saverKind]);
  // Its Preview button.
  const preview = useSystem((st) => st.saverPreview);
  useEffect(() => {
    if (preview.n !== 0 && preview.kind !== "none") setSaver(preview.kind);
  }, [preview]);
  // The desktop's pattern, tiled under the wallpaper's picture.
  const patternTile = useMemo(() => {
    const p = theme.wallpaper.pattern;
    return p === undefined ? null : patternSurface(p.bits, theme.wallpaper.colors[0]);
  }, [theme.wallpaper.pattern, theme.wallpaper.colors[0]]);

  const wm = useMemo((): WM => {
    let current = state;
    const send = (a: WMAction) => {
      const what = describe(a, current);
      if (what !== null) log("wm", what);
      dispatch(a);
    };
    const wmApi: WM & { sync(s: WMState): void } = {
      open: (id, arg) => {
        const a = app(id);
        if (a.start !== undefined) return a.start();
        if (currentUser() === null) return;
        send({ type: "open", app: id, title: a.title, w: a.size[0], h: a.size[1], single: a.single, arg });
      },
      openSized: (id, arg, title, w, h, lk) => send({ type: "open", app: id, title, ...frameOf(look.current, { kind: "normal", ...lk }, w, h), single: false, arg, look: lk }),
      close: (id) => send({ type: "close", id }),
      focus: (id) => send({ type: "focus", id }),
      move: (id, x, y) => send({ type: "move", id, x, y }),
      resize: (id, w, h) => send({ type: "resize", id, w, h }),
      fit: (id, w, h) => {
        const win = current.wins.find((x) => x.id === id);
        if (win !== undefined) send({ type: "resize", id, ...frameOf(look.current, win, w, h), exact: true });
      },
      minimize: (id) => send({ type: "minimize", id }),
      maximize: (id) => send({ type: "maximize", id }),
      setTitle: (id, title) => send({ type: "title", id, title }),
      setLook: (id, lk) => send({ type: "look", id, look: lk }),
      openOwned: (owner, kind, modal, key, title, x, y, w, h, lk) => send({ type: "open-owned", owner, kind, modal, key, title, x, y, w, h, look: lk }),
      blocked: (id) => {
        const b = blockerOf(current.wins, id);
        if (b === null) return;
        systemSound("ding");
        send({ type: "flash", id: b });
      },
      shutdown: (what = "shutdown") => {
        setMenuOpen(false);
        setEnding(what);
      },
      state: () => current,
      sync: (s) => {
        current = s;
      },
    };
    return wmApi;
  }, []);
  (wm as WM & { sync(s: WMState): void }).sync(state);
  // Wayland clients' windows are windows here.
  useEffect(() => attachWayland(wm), []);
  useEffect(() => desktopSize(width, height, area.w, area.h), [width, height, area.w, area.h]);

  const themeState = useMemo(() => stateOf(theme, setTheme), [theme]);

  // Popups (menus) go when the focus leaves the window they're in: the app is asked to close them.
  useEffect(() => {
    const focusRoot = state.focus === null ? undefined : rootOf(state.wins, state.focus);
    for (const w of state.wins) if (w.kind === "popup" && rootOf(state.wins, w.id) !== focusRoot) dismissPopup(state.wins, w);
  }, [state.focus]);
  // ...and on a press anywhere outside them (a press in a submenu keeps its menu: in any of an app's popups, its others stay).
  const pressed = (e: PointerEvent) => {
    const popups = state.wins.filter((w) => w.kind === "popup" && isShown(state.wins, w));
    const inside = popups.filter((w) => e.x >= w.x && e.y >= w.y && e.x < w.x + w.w && e.y < w.y + w.h).map((w) => rootOf(state.wins, w.id));
    for (const w of popups) if (!inside.includes(rootOf(state.wins, w.id))) dismissPopup(state.wins, w);
  };

  const onKeyDown = (e: KeyEvent) => {
    // Shortcuts that work wherever the focus is (windows stop the keys they use).
    if (e.key === "Escape" && menuOpen) setMenuOpen(false);
    else if (e.key === "Meta" || (e.ctrlKey && e.code === "Space")) setMenuOpen((o) => !o);
    else if (e.ctrlKey && e.altKey && e.code === "KeyT") wm.open("terminal");
    else if (e.ctrlKey && e.altKey && e.code === "KeyB" && hasUserland()) wm.open("bash");
    else if (e.ctrlKey && e.shiftKey && e.code === "Escape") wm.open("taskmgr");
    else if (e.altKey && e.code === "F4" && state.focus !== null) {
      const w = state.wins.find((x) => x.id === state.focus);
      if (w !== undefined && !askToClose(state.wins, w)) wm.close(w.id);
    }
  };

  return (
    <ThemeContext.Provider value={themeState}>
      <WMContext.Provider value={wm}>
        <View
          style={{ flexGrow: 1, ...rootTextStyle(theme.look, C) }}
          onMouseDown={() => {
            setMenuOpen(false);
            setSelected(null);
            setTray(null);
          }}
          onKeyDown={onKeyDown}
          onMouseDownCapture={pressed}
        >
          <View testID="desktop" style={{ flexGrow: 1, backgroundGradient: theme.wallpaper.colors }}>
            {patternTile !== null ? <View image={patternTile} imageTile style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }} /> : null}
            {theme.wallpaper.image !== undefined ? (
              theme.wallpaper.tile ? (
                <View image={theme.wallpaper.image} imageTile style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }} />
              ) : (
                <View
                  image={theme.wallpaper.image}
                  style={{
                    position: "absolute",
                    left: Math.floor((area.w - theme.wallpaper.image.width) / 2),
                    top: Math.floor((area.h - theme.wallpaper.image.height) / 2),
                    width: theme.wallpaper.image.width,
                    height: theme.wallpaper.image.height,
                  }}
                />
              )
            ) : null}
            {classic ? null : (
              <View style={{ position: "absolute", right: 36, bottom: 24, alignItems: "end" }}>
                <Text style={{ fontSize: 44, fontWeight: "bold", color: mix(theme.wallpaper.colors[1], 0xffffff, 0.14) }}>TypeScriptOS</Text>
                <Text style={{ color: mix(theme.wallpaper.colors[1], 0xffffff, 0.22) }}>TypeScript, all the way down</Text>
              </View>
            )}
            <View style={{ position: "absolute", left: classic ? 4 : 14, top: classic ? 6 : 14, bottom: classic ? 6 : 14, flexWrap: "wrap", gap: classic ? 10 : 6 }}>
              {SHOWN_APPS().filter((a) => a.id !== "bash-admin" && a.id !== "settings" && a.id !== "fonts" && a.id !== "imageview" && a.id !== "volume").map((a) => (
                <DesktopIcon
                  key={a.id}
                  id={a.id}
                  title={a.title}
                  icon={a.icon}
                  selected={selected === a.id}
                  onSelect={() => setSelected(a.id)}
                  onOpen={() => {
                    setSelected(null);
                    wm.open(a.id);
                  }}
                />
              ))}
              <DesktopIcon
                id="pipes"
                title="3D Pipes"
                icon="pipes"
                selected={selected === "pipes"}
                onSelect={() => setSelected("pipes")}
                onOpen={() => {
                  setSelected(null);
                  log("shell", "screen saver");
                  setSaver("pipes");
                }}
              />
              {thumbs.map(({ name, thumb }) => (
                <DesktopIcon
                  key={name}
                  id={`file-${name}`}
                  title={name}
                  icon="paint"
                  thumb={thumb}
                  selected={selected === `file-${name}`}
                  onSelect={() => setSelected(`file-${name}`)}
                  onOpen={() => {
                    setSelected(null);
                    wm.open("imageview", `${PICTURES}/${name}`);
                  }}
                />
              ))}
            </View>
            {/* Minimized windows stay mounted (hidden), so their apps keep their state. */}
            {state.wins.map((w) => (
              <Window
                key={w.id}
                win={w}
                active={state.focus === w.id}
                areaW={area.w}
                areaH={area.h}
                shown={isShown(state.wins, w)}
                blocked={blockerOf(state.wins, w.id) !== null}
                flash={state.flash !== null && state.flash.id === w.id ? state.flash.n : 0}
              />
            ))}
          </View>
          {whole ? null : <Taskbar state={state} menuOpen={menuOpen} toggleMenu={() => setMenuOpen((o) => !o)} wm={wm} tray={tray} setTray={setTray} />}
          <TrayFlyout open={tray} close={() => setTray(null)} bottom={taskbarHeight(classic)} />
          {menuOpen ? <StartMenu open={(id) => wm.open(id)} close={() => setMenuOpen(false)} wm={wm} /> : null}
          {ending !== null ? (
            <EndDialog
              key={ending}
              width={width}
              height={height}
              theme={theme}
              first={ending}
              onCancel={() => setEnding(null)}
              onDone={(what) => {
                setEnding(null);
                onEnd(what);
              }}
            />
          ) : null}
          {saver !== false ? <Screensaver width={width} height={height} blank={saver === "blank"} onExit={() => setSaver(false)} /> : null}
        </View>
      </WMContext.Provider>
    </ThemeContext.Provider>
  );
}
