// The desktop: wallpaper and icons, the windows, the taskbar (start button,
// a button per window, the clock) and the start menu.
import { wallClock } from "jsos:intrinsics";
import { memo, useEffect, useMemo, useReducer, useState } from "react";
import { Text, View } from "../react-fb";
import type { KeyEvent } from "../react-fb";
import { APPS, app } from "./apps";
import { formatDate, formatTime } from "./clock";
import { log } from "./log";
import { C, DEFAULT_THEME, ThemeContext, mix, useTheme } from "./theme";
import type { Theme } from "./theme";
import { AppIcon, Button } from "./ui";
import { Window, TITLE_H } from "./window";
import type { WM, WMAction, WMState } from "./wm";
import { WMContext, describe, wmReducer } from "./wm";

export const TASKBAR_H = 44;

// ---- Desktop icons ----

function DesktopIcon({ id, selected, onSelect, onOpen }: { id: string; selected: boolean; onSelect: () => void; onOpen: () => void }) {
  const a = app(id);
  const { theme } = useTheme();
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
      <Text style={{ fontSize: 13, color: C.text }}>{a.title.length > 12 ? a.title.split(" ")[0] : a.title}</Text>
    </View>
  );
}

// ---- Taskbar ----

function Clock() {
  const [now, setNow] = useState(wallClock());
  useEffect(() => {
    const t = setInterval(() => setNow(wallClock()), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <View style={{ alignItems: "end", paddingX: 10 }}>
      <Text style={{ fontWeight: "bold", fontSize: 14 }}>{formatTime(now, true)}</Text>
      <Text style={{ fontSize: 11, color: C.subtext }}>{formatDate(now)}</Text>
    </View>
  );
}

type TaskbarProps = { state: WMState; menuOpen: boolean; toggleMenu: () => void; wm: WM };

function Taskbar({ state, menuOpen, toggleMenu, wm }: TaskbarProps) {
  const { theme } = useTheme();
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
            style={{ height: 34, flexDirection: "row", gap: 8, paddingX: 10, borderRadius: 8, width: 168, justifyContent: "start" }}
          >
            <AppIcon icon={app(w.app).icon} size={20} />
            <Text style={{ fontSize: 14 }}>{w.title.length > 16 ? w.title.slice(0, 15) + "…" : w.title}</Text>
          </Button>
        );
      })}
      <View style={{ flexGrow: 1 }} />
      <Clock />
    </View>
  );
}

// ---- Start menu ----

function StartMenu({ open, close, wm }: { open: (id: string) => void; close: () => void; wm: WM }) {
  const { theme } = useTheme();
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
const AppContent = memo(function AppContent({ id, appId, width, height }: { id: number; appId: string; width: number; height: number }) {
  const Component = app(appId).component;
  return <Component id={id} width={width} height={height} />;
});

// ---- The shell ----

export type ShellProps = { width: number; height: number; onShutdown: () => void };

export function Shell({ width, height, onShutdown }: ShellProps) {
  const [theme, setTheme] = useState<Theme>(DEFAULT_THEME);
  const area = { w: width, h: height - TASKBAR_H };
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
          style={{ flexGrow: 1 }}
          onMouseDown={() => {
            setMenuOpen(false);
            setSelected(null);
          }}
          onKeyDown={onKeyDown}
        >
          <View testID="desktop" style={{ flexGrow: 1, backgroundGradient: theme.wallpaper.colors }}>
            <View style={{ position: "absolute", right: 36, bottom: 24, alignItems: "end" }}>
              <Text style={{ fontSize: 44, fontWeight: "bold", color: mix(theme.wallpaper.colors[1], 0xffffff, 0.14) }}>jsOS</Text>
              <Text style={{ color: mix(theme.wallpaper.colors[1], 0xffffff, 0.22) }}>TypeScript, all the way down</Text>
            </View>
            <View style={{ position: "absolute", left: 14, top: 14, gap: 6 }}>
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
                const cw = (max ? area.w : w.w) - 10;
                const ch = (max ? area.h : w.h) - TITLE_H - 6;
                return (
                  <Window key={w.id} win={w} active={state.focus === w.id} area={area} icon={a.icon}>
                    <AppContent id={w.id} appId={w.app} width={cw} height={ch} />
                  </Window>
                );
              })}
          </View>
          <Taskbar state={state} menuOpen={menuOpen} toggleMenu={() => setMenuOpen((o) => !o)} wm={wm} />
          {menuOpen ? <StartMenu open={(id) => wm.open(id)} close={() => setMenuOpen(false)} wm={wm} /> : null}
        </View>
      </WMContext.Provider>
    </ThemeContext.Provider>
  );
}
