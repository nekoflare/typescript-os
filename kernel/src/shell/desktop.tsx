// The desktop: wallpaper and icons, the windows, the taskbar (start button,
// a button per window, the clock) and the start menu.
import { wallClock } from "jsos:intrinsics";
import { memo, useEffect, useMemo, useReducer, useState } from "react";
import type { ReactNode } from "react";
import { font, textWidth } from "../fb";
import { Text, View, setSquareCorners } from "../react-fb";
import type { KeyEvent } from "../react-fb";
import { APPS, app } from "./apps";
import { formatDate, formatTime } from "./clock";
import { log } from "./log";
import { C, DEFAULT_THEME, ThemeContext, applyLook, mix, useClassic, useTheme } from "./theme";
import type { Theme } from "./theme";
import { AppIcon, Button } from "./ui";
import { Window, contentSize } from "./window";
import type { WM, WMAction, WMState } from "./wm";
import { WMContext, describe, wmReducer } from "./wm";

export const TASKBAR_H = 44;
const CLASSIC_TASKBAR_H = 30;
export const taskbarHeight = (classic: boolean): number => (classic ? CLASSIC_TASKBAR_H : TASKBAR_H);

// ---- Desktop icons ----

function DesktopIcon({ id, selected, onSelect, onOpen }: { id: string; selected: boolean; onSelect: () => void; onOpen: () => void }) {
  const a = app(id);
  const { theme } = useTheme();
  const label = a.title.length > 12 ? a.title.split(" ")[0] : a.title;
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
        <AppIcon icon={a.icon} size={34} />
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
      <AppIcon icon={a.icon} size={44} />
      <Text style={{ fontSize: 13, color: C.text }}>{label}</Text>
    </View>
  );
}

// ---- Taskbar ----

function Clock() {
  const [now, setNow] = useState(wallClock());
  const classic = useClassic();
  useEffect(() => {
    const t = setInterval(() => setNow(wallClock()), 1000);
    return () => clearInterval(t);
  }, []);
  if (classic)
    return (
      <View style={{ height: 22, paddingX: 10, justifyContent: "center", bevel: "status" }}>
        <Text style={{ fontSize: 12 }}>{formatTime(now, false)}</Text>
      </View>
    );
  return (
    <View style={{ alignItems: "end", paddingX: 10 }}>
      <Text style={{ fontWeight: "bold", fontSize: 14 }}>{formatTime(now, true)}</Text>
      <Text style={{ fontSize: 11, color: C.subtext }}>{formatDate(now)}</Text>
    </View>
  );
}

type TaskbarProps = { width: number; state: WMState; menuOpen: boolean; toggleMenu: () => void; wm: WM };

/**
 * How wide each window's taskbar button is: buttons get narrower as windows
 * open, so the clock stays on screen (boxes in a row don't shrink by
 * themselves yet). `reserved` is what the start button, the clock and the
 * gaps take.
 */
function taskButtonWidth(width: number, count: number, widest: number, reserved: number, gap: number): number {
  return Math.max(48, Math.min(widest, Math.floor((width - reserved) / Math.max(1, count)) - gap));
}

/** `s`, cut short with an ellipsis if it is wider than `room` pixels in this font. */
function ellipsize(s: string, room: number, size: number, bold: boolean): string {
  const f = font("sans-serif", bold, false);
  if (textWidth(s, size, f) <= room) return s;
  let n = s.length - 1;
  while (n > 0 && textWidth(s.slice(0, n) + "…", size, f) > room) n--;
  return s.slice(0, n) + "…";
}

function ClassicTaskbar({ width, state, menuOpen, toggleMenu, wm }: TaskbarProps) {
  const each = taskButtonWidth(width, state.wins.length, 160, 170, 4);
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
        {state.wins.map((w) => {
          const active = state.focus === w.id && !w.minimized;
          return (
            <View
              key={w.id}
              testID={`task-${w.app}`}
              style={{
                height: 22,
                width: each,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingX: 4,
                backgroundColor: active ? 0xe0e0e0 : C.base,
                bevel: active ? "pressed" : "raised",
              }}
              onClick={() => (active ? wm.minimize(w.id) : wm.focus(w.id))}
            >
              <AppIcon icon={app(w.app).icon} size={14} />
              <Text style={{ fontSize: 12, fontWeight: active ? "bold" : "normal" }}>{ellipsize(w.title, each - 30, 12, active)}</Text>
            </View>
          );
        })}
        <View style={{ flexGrow: 1 }} />
        <Clock />
      </View>
    </View>
  );
}

function Taskbar(props: TaskbarProps) {
  const { theme } = useTheme();
  if (theme.look === "classic") return <ClassicTaskbar {...props} />;
  const { width, state, menuOpen, toggleMenu, wm } = props;
  const each = taskButtonWidth(width, state.wins.length, 168, 250, 6);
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
        <Text style={{ fontWeight: "bold" }}>◆ jsOS</Text>
      </Button>
      <View style={{ width: 4 }} />
      {state.wins.map((w) => {
        const active = state.focus === w.id && !w.minimized;
        return (
          <Button
            key={w.id}
            testID={`task-${w.app}`}
            onClick={() => (active ? wm.minimize(w.id) : wm.focus(w.id))}
            color={active ? C.surface1 : C.surface0}
            textColor={w.minimized ? C.overlay1 : C.text}
            style={{ height: 34, flexDirection: "row", gap: 8, paddingX: 10, borderRadius: 8, width: each, justifyContent: "start" }}
          >
            <AppIcon icon={app(w.app).icon} size={20} />
            <Text style={{ fontSize: 14 }}>{ellipsize(w.title, each - 38, 14, false)}</Text>
          </Button>
        );
      })}
      <View style={{ flexGrow: 1 }} />
      <Clock />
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

/**
 * The classic start menu: a banner up the side, Programs (a submenu of every
 * app), a few shortcuts, Shut Down.
 */
function ClassicStartMenu({ open, close, wm }: MenuProps) {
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
  const menuH = 2 * 3 + item * (top.length + 2) + 8;
  return (
    <View
      testID="start-menu"
      style={{ position: "absolute", left: 2, bottom: CLASSIC_TASKBAR_H - 2, flexDirection: "row" }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <View style={{ width: 200, height: menuH, backgroundColor: C.base, bevel: "window", padding: 1, flexDirection: "row" }}>
        <View style={{ width: 24, backgroundGradient: [mix(theme.accent, 0xffffff, 0.15), 0x000000], alignItems: "center", justifyContent: "end", paddingY: 6, gap: 0 }}>
          {"jsOS".split("").map((ch, i) => (
            <Text key={i} style={{ color: 0xffffff, fontWeight: "bold", fontSize: 15 }}>
              {ch}
            </Text>
          ))}
        </View>
        <View style={{ flexGrow: 1 }}>
          <MenuItem testID="menu-programs" size={item} label="Programs" submenu icon={<AppIcon icon={{ glyph: "▤", color: C.teal }} size={24} />} onHover={() => setPrograms(true)} onClick={() => setPrograms(true)} />
          {top.map((t) => (
            <MenuItem key={t.id} testID={`menu-${t.id}`} size={item} label={t.label} icon={<AppIcon icon={app(t.id).icon} size={24} />} onHover={() => setPrograms(false)} onClick={launch(t.id)} />
          ))}
          <Separator />
          <MenuItem testID="menu-shutdown" size={item} label="Shut Down..." icon={<AppIcon icon={{ glyph: "☾", color: C.maroon }} size={24} />} onHover={() => setPrograms(false)} onClick={() => wm.shutdown()} />
        </View>
      </View>
      {programs ? (
        <View testID="menu-programs-list" style={{ width: 210, backgroundColor: C.base, bevel: "window", padding: 1 }}>
          {APPS.map((a) => (
            <MenuItem key={a.id} testID={`menu-${a.id}`} size={26} label={a.title} icon={<AppIcon icon={a.icon} size={18} />} onClick={launch(a.id)} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function StartMenu(props: MenuProps) {
  const { theme } = useTheme();
  if (theme.look === "classic") return <ClassicStartMenu {...props} />;
  const { open, close, wm } = props;
  return (
    <View
      testID="start-menu"
      style={{
        position: "absolute",
        left: 6,
        bottom: TASKBAR_H + 6,
        width: 300,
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
          <Text style={{ color: C.crust, fontWeight: "bold" }}>R</Text>
        </View>
        <View>
          <Text style={{ fontWeight: "bold" }}>root</Text>
          <Text style={{ fontSize: 12, color: C.subtext }}>jsos, React 19 desktop</Text>
        </View>
      </View>
      <View style={{ height: 1, backgroundColor: C.surface0 }} />
      {APPS.map((a) => (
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
          <AppIcon icon={a.icon} size={30} />
          <View>
            <Text>{a.title}</Text>
            <Text style={{ fontSize: 12, color: C.subtext }}>{a.blurb}</Text>
          </View>
        </Button>
      ))}
      <View style={{ height: 1, backgroundColor: C.surface0 }} />
      <Button testID="menu-shutdown" onClick={() => wm.shutdown()} hoverColor={mix(C.red, C.base, 0.6)} style={{ flexDirection: "row", justifyContent: "start", gap: 12, paddingY: 8, paddingX: 8 }}>
        <Text style={{ color: C.red }}>Shut down</Text>
      </Button>
    </View>
  );
}

// ---- The windows ----

/** An app's content, which only re-renders when its window's size does. */
// `look` is there to re-render it when the look changes (its colors come from C).
const AppContent = memo(function AppContent({ id, appId, width, height }: { id: number; appId: string; width: number; height: number; look: string }) {
  const Component = app(appId).component;
  return <Component id={id} width={width} height={height} />;
});

// ---- The shell ----

export type ShellProps = { width: number; height: number; onShutdown: () => void };

export function Shell({ width, height, onShutdown }: ShellProps) {
  const [theme, setTheme] = useState<Theme>(DEFAULT_THEME);
  applyLook(theme.look); // before anything below reads C
  setSquareCorners(theme.look === "classic");
  const classic = theme.look === "classic";
  const area = { w: width, h: height - taskbarHeight(classic) };
  const [state, dispatch] = useReducer(wmReducer, { wins: [], focus: null, nextId: 1, area });
  const [menuOpen, setMenuOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  const wm = useMemo((): WM => {
    let current = state;
    const send = (a: WMAction) => {
      const what = describe(a, current);
      if (what !== null) log("wm", what);
      dispatch(a);
    };
    const wmApi: WM & { sync(s: WMState): void } = {
      open: (id) => {
        const a = app(id);
        send({ type: "open", app: id, title: a.title, w: a.size[0], h: a.size[1], single: a.single });
      },
      close: (id) => send({ type: "close", id }),
      focus: (id) => send({ type: "focus", id }),
      move: (id, x, y) => send({ type: "move", id, x, y }),
      resize: (id, w, h) => send({ type: "resize", id, w, h }),
      minimize: (id) => send({ type: "minimize", id }),
      maximize: (id) => send({ type: "maximize", id }),
      setTitle: (id, title) => send({ type: "title", id, title }),
      shutdown: onShutdown,
      sync: (s) => {
        current = s;
      },
    };
    return wmApi;
  }, []);
  (wm as WM & { sync(s: WMState): void }).sync(state);

  const themeState = useMemo(() => ({ theme, setTheme }), [theme]);

  const onKeyDown = (e: KeyEvent) => {
    // Shortcuts that work wherever the focus is (windows stop the keys they use).
    if (e.key === "Escape" && menuOpen) setMenuOpen(false);
    else if (e.key === "Meta" || (e.ctrlKey && e.code === "Space")) setMenuOpen((o) => !o);
    else if (e.ctrlKey && e.altKey && e.code === "KeyT") wm.open("terminal");
    else if (e.altKey && e.code === "F4" && state.focus !== null) wm.close(state.focus);
  };

  return (
    <ThemeContext.Provider value={themeState}>
      <WMContext.Provider value={wm}>
        <View
          style={{ flexGrow: 1, color: C.text }}
          onMouseDown={() => {
            setMenuOpen(false);
            setSelected(null);
          }}
          onKeyDown={onKeyDown}
        >
          <View testID="desktop" style={{ flexGrow: 1, backgroundGradient: theme.wallpaper.colors }}>
            {classic ? null : (
              <View style={{ position: "absolute", right: 36, bottom: 24, alignItems: "end" }}>
                <Text style={{ fontSize: 44, fontWeight: "bold", color: mix(theme.wallpaper.colors[1], 0xffffff, 0.14) }}>jsOS</Text>
                <Text style={{ color: mix(theme.wallpaper.colors[1], 0xffffff, 0.22) }}>TypeScript, all the way down</Text>
              </View>
            )}
            <View style={{ position: "absolute", left: classic ? 4 : 14, top: classic ? 6 : 14, gap: classic ? 10 : 6 }}>
              {APPS.filter((a) => a.id !== "settings" && a.id !== "fonts").map((a) => (
                <DesktopIcon
                  key={a.id}
                  id={a.id}
                  selected={selected === a.id}
                  onSelect={() => setSelected(a.id)}
                  onOpen={() => {
                    setSelected(null);
                    wm.open(a.id);
                  }}
                />
              ))}
            </View>
            {state.wins
              .filter((w) => !w.minimized)
              .map((w) => {
                const a = app(w.app);
                const max = w.maximized;
                const inner = contentSize(classic, max ? area.w : w.w, max ? area.h : w.h);
                return (
                  <Window key={w.id} win={w} active={state.focus === w.id} area={area} icon={a.icon} look={theme.look}>
                    <AppContent id={w.id} appId={w.app} width={inner.w} height={inner.h} look={theme.look} />
                  </Window>
                );
              })}
          </View>
          <Taskbar width={width} state={state} menuOpen={menuOpen} toggleMenu={() => setMenuOpen((o) => !o)} wm={wm} />
          {menuOpen ? <StartMenu open={(id) => wm.open(id)} close={() => setMenuOpen(false)} wm={wm} /> : null}
        </View>
      </WMContext.Provider>
    </ThemeContext.Provider>
  );
}
