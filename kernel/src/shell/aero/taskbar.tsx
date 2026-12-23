// The aero look's taskbar, Windows 7's: glass along the screen's foot, the
// start orb, a button for each app with its icon alone (pinned ones first,
// framed in glass while they have windows, lit under the pointer in their
// icon's own color), previews of an app's windows over its button, the
// notification area with a clock of two lines, and Show Desktop at the end,
// over which the windows turn to glass (Aero Peek).
import { wallClock } from "jsos:intrinsics";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import type { IconName, Surface } from "@/fb";
import {
  clearInterval,
  clearTimeout,
  setInterval,
  setTimeout,
} from "@/globals";
import { useSystem } from "@/store";
import { askToClose } from "../agent-app";
import { app } from "../app-list";
import type { MenuItem } from "../apps/paint/widgets";
import { civil, formatDate, formatTime } from "../clock";
import { useTheme } from "../theme";
import { AppIcon } from "../ui";
import { rootOf } from "../wm";
import type { WM, WMState, Win } from "../wm";
import {
  SHOW_DESKTOP,
  SHOW_DESKTOP_W,
  TASK,
  TASKBAR_H,
  TASKBAR_TOP,
  TASKS_LEFT,
  TASK_EDGE,
  HAZE,
  HOT,
  TASK_GAP,
  TASK_W,
  glassOf,
} from "./glass";
import { iconColor } from "./icon-color";
import { AeroTip } from "./menu";
import { Previews, previewsWidth } from "./previews";
import { useSwitching } from "./switcher";
import { CloseGlyph } from "./titlebar";
import { AeroFlyout } from "./tray";
import { groupsOf, peek, toggleDesktop } from "./windows";
import type { Group } from "./windows";

/** The apps that have a button whether or not they have windows. */
const PINNED = ["ie", "files", "video"];
/** How long the pointer rests on a button until its previews (or its name) show, and how long they stay without it (ms). */
const HOVER_MS = 400;
const LEAVE_MS = 250;
/** How long it rests on Show Desktop until the windows turn to glass. */
const PEEK_MS = 500;

/** The window at the front of a group, and whether one of it has the focus. */
const front = (s: WMState, g: Group): Win | undefined =>
  s.wins.filter((w) => g.wins.includes(w)).pop();
const hasFocus = (s: WMState, g: Group): boolean => {
  const r = s.focus === null ? undefined : rootOf(s.wins, s.focus);
  return r !== undefined && !r.minimized && g.wins.some((w) => w.id === r.id);
};
const iconOf = (g: Group): IconName | Surface =>
  g.wins[0]?.icon ?? app(g.app).icon;

function TaskButton({
  group,
  state,
  onClick,
  onContext,
  onHover,
}: {
  group: Group;
  state: WMState;
  onClick: () => void;
  onContext: () => void;
  onHover: (on: boolean) => void;
}) {
  /** Where the pointer is over it, across. */
  const [at, setAt] = useState<number | null>(null);
  const [down, setDown] = useState(false);
  const icon = iconOf(group);
  const running = group.wins.length > 0;
  const active = running && hasFocus(state, group);
  const many = group.wins.length > 1;
  const look = TASK[active || down ? "active" : "running"];
  const framed = running || at !== null;
  const h = TASKBAR_H;
  return (
    <View
      testID={`task-${group.app}`}
      style={{ width: TASK_W, height: TASKBAR_H }}
      onMouseEnter={(e) => {
        setAt(e.localX);
        onHover(true);
      }}
      onMouseMove={(e) => {
        if (at !== null) setAt(e.localX);
      }}
      onMouseLeave={() => {
        setAt(null);
        setDown(false);
        onHover(false);
      }}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button === 0) setDown(true);
        if (e.button === 2) onContext();
      }}
      onMouseUp={() => setDown(false)}
      onClick={onClick}
    >
      {/* An app's other windows, behind the first one's right edge. */}
      {many
        ? [0, 1].slice(0, Math.min(2, group.wins.length - 1)).map((i) => (
            <View
              key={i}
              style={{
                position: "absolute",
                right: 3 * (1 - i),
                top: 0,
                width: 8,
                height: h,
                borderWidth: 1,
                borderColor: 0x000000,
                borderAlpha: 90,
                borderRadius: [0, 3, 3, 0],
                innerBorder: { color: 0xffffff, alpha: active ? 130 : 80 },
                gradient: [
                  { at: 0, color: 0xffffff, alpha: active ? 110 : 55 },
                  { at: 0.6, color: 0xffffff, alpha: 15 },
                  { at: 1, color: 0xffffff, alpha: 15 },
                ],
              }}
            />
          ))
        : null}
      {framed ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: many
              ? TASK_W - 3 * Math.min(2, group.wins.length - 1)
              : TASK_W,
            height: h,
            borderWidth: 1,
            borderColor: 0x000000,
            borderAlpha: TASK_EDGE[active || down ? "active" : "running"],
            borderRadius: 3,
            innerBorder: { color: 0xffffff, alpha: look.inner },
            gradient: running || down ? look.gradient : TASK.running.gradient,
            glow:
              at === null
                ? undefined
                : {
                    color: iconColor(icon),
                    alpha: 230,
                    radius: 34,
                    x: at,
                    y: h - 2,
                  },
          }}
        />
      ) : null}
      {active && !down ? (
        // (The shine comes from the top left.)
        <View
          style={{
            position: "absolute",
            left: 2,
            top: 2,
            width: TASK_W - (many ? 10 : 4),
            height: h - 4,
            glow: { color: 0xffffff, alpha: 190, radius: 26, x: 8, y: 0 },
          }}
        />
      ) : null}
      <View
        style={{
          position: "absolute",
          left: ((many ? TASK_W - 6 : TASK_W) - 32) / 2 + (down ? 1 : 0),
          top: 4 + (down ? 1 : 0),
        }}
      >
        <AppIcon icon={icon} size={32} />
      </View>
    </View>
  );
}

/** The clock: the time over the date, white. */
function AeroClock({
  onHover,
}: {
  /** The pointer is over it since a while, or not any more. */
  onHover: (on: boolean) => void;
}): ReactNode {
  const h24 = useSystem((s) => s.clock24);
  const [now, setNow] = useState(wallClock());
  const [hover, setHover] = useState(false);
  useEffect(() => {
    const t = setInterval(() => setNow(wallClock()), 1000);
    return () => clearInterval(t);
  }, []);
  const c = civil(now);
  const line = { fontSize: 12, color: 0xffffff } as const;
  return (
    <View
      testID="tray-clock"
      style={{
        height: TASKBAR_H - 2,
        minWidth: 70,
        marginLeft: 3,
        paddingHorizontal: 4,
        paddingTop: 1,
        alignItems: "center",
        justifyContent: "center",
      }}
      onMouseEnter={() => {
        setHover(true);
        onHover(true);
      }}
      onMouseLeave={() => {
        setHover(false);
        onHover(false);
      }}
    >
      {hover ? <TrayHot /> : null}
      <Text style={line}>{formatTime(now, false, h24)}</Text>
      <Text style={{ ...line, marginTop: 1 }}>
        {`${c.month}/${c.day}/${c.year}`}
      </Text>
    </View>
  );
}
/** What's in the notification area has this in it under the pointer: a line at each side, which fade at their ends, and light at its foot. */
export function TrayHot(): ReactNode {
  const line = (color: number, alpha: number) => ({
    width: 1,
    gradient: [
      { at: 0, color, alpha: 0 },
      { at: 0.4, color, alpha },
      { at: 0.65, color, alpha },
      { at: 1, color, alpha: 0 },
    ],
  });
  const dark = <View style={line(0x000000, 72)} />;
  const light = <View style={line(0xffffff, 80)} />;
  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        top: 0,
        bottom: 0,
        alignItems: "center",
        justifyContent: "flex-end",
      }}
    >
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 4,
          bottom: 4,
          flexDirection: "row",
        }}
      >
        {dark}
        {light}
      </View>
      <View
        style={{
          position: "absolute",
          right: 0,
          top: 4,
          bottom: 4,
          flexDirection: "row",
        }}
      >
        {light}
        {dark}
      </View>
      <View
        style={{
          width: 20,
          height: 20,
          glow: { color: 0xcfe6ff, alpha: 235, radius: 10 },
        }}
      />
    </View>
  );
}

/** The dark behind the orb, or behind the notification area, which is `width` wide: glass has it there, so that what's on it is clear. */
function Haze({
  right,
  width,
}: {
  right?: boolean;
  width?: number;
}): ReactNode {
  const most = right ? HAZE.tray : HAZE.orb;
  const whole = right ? (width ?? 0) + 2 : HAZE.orbW;
  const step = 3;
  const n = HAZE.fade / step;
  const strips = Array.from({ length: n }, (_, i) => {
    const t = (i + 0.5) / n;
    return Math.round(most * (1 - t * t * (3 - 2 * t)));
  });
  const strip = (alpha: number, w: number, key: number) => (
    <View
      key={key}
      style={{ width: w, backgroundColor: 0x000000, backgroundAlpha: alpha }}
    />
  );
  return (
    <View
      style={{
        position: "absolute",
        ...(right ? { right: 0 } : { left: 0 }),
        top: 2,
        height: TASKBAR_H - 2,
        flexDirection: right ? "row-reverse" : "row",
      }}
    >
      {strip(most, whole, -1)}
      {strips.map((alpha, i) => strip(alpha, step, i))}
    </View>
  );
}

/** What the pointer is over, if it's the clock and no button. */
const CLOCK = " clock";

function ShowDesktop({ wm }: { wm: WM }) {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      peek(null);
    },
    [],
  );
  const look =
    SHOW_DESKTOP[down && hover ? "pressed" : hover ? "hover" : "rest"];
  return (
    <View
      testID="show-desktop"
      style={{
        width: SHOW_DESKTOP_W,
        height: TASKBAR_H,
        borderWidth: 1,
        borderColor: 0x000000,
        borderAlpha: 128,
        innerBorder: { color: 0xffffff, alpha: look.light },
        gradient: look.gradient,
      }}
      onMouseEnter={() => {
        setHover(true);
        timer.current = setTimeout(() => peek("desktop"), PEEK_MS);
      }}
      onMouseLeave={() => {
        setHover(false);
        setDown(false);
        clearTimeout(timer.current);
        peek(null);
      }}
      onMouseDown={(e) => {
        if (e.button === 0) setDown(true);
      }}
      onMouseUp={() => setDown(false)}
      onClick={() => {
        clearTimeout(timer.current);
        toggleDesktop(wm);
      }}
    />
  );
}

/** Closes a top-level window, as its close button would. */
function closeWindow(wm: WM, w: Win): void {
  if (!askToClose(wm.state().wins, w)) wm.close(w.id);
}

export function AeroTaskbar({
  state,
  wm,
  width,
  children,
}: {
  state: WMState;
  wm: WM;
  width: number;
  /** The notification area's icons. */
  children: ReactNode;
}) {
  const { theme } = useTheme();
  const groups = groupsOf(state, PINNED);
  /** The button whose previews show (or, without windows, its name), or whose menu does. */
  const [over, setOver] = useState<string | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  /** How wide the notification area is. */
  const [trayW, setTrayW] = useState(0);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  // (Nothing hangs over the taskbar while Alt+Tab is on.)
  const switching = useSwitching((s) => s.now !== null);
  useEffect(() => {
    if (switching) setOver(null);
  }, [switching]);
  const later = (key: string | null, ms: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOver(key), ms);
  };
  // The buttons share the room there is.
  const room = width - TASKS_LEFT - 260;
  const pitch = Math.min(
    TASK_W + TASK_GAP,
    Math.max(30, Math.floor(room / Math.max(1, groups.length))),
  );
  const middle = (key: string) =>
    TASKS_LEFT + groups.findIndex((g) => g.key === key) * pitch + TASK_W / 2;
  const click = (g: Group) => {
    setMenu(null);
    clearTimeout(timer.current);
    const w = front(state, g);
    if (w === undefined) {
      setOver(null);
      wm.open(g.app);
    } else if (g.wins.length > 1) setOver(over === g.key ? null : g.key);
    else {
      setOver(null);
      if (hasFocus(state, g)) wm.minimize(w.id);
      else wm.focus(w.id);
    }
  };
  const shown = groups.find((g) => g.key === over);
  const asked = groups.find((g) => g.key === menu);
  const items: MenuItem[] =
    asked === undefined
      ? []
      : [
          {
            label:
              app(asked.app).wayland === true
                ? asked.wins[0].title
                : app(asked.app).title,
            testID: "task-menu-open",
            onClick: () => {
              if (app(asked.app).wayland !== true) wm.open(asked.app);
              else wm.focus(asked.wins[0].id);
            },
          },
          ...(asked.wins.length === 0
            ? []
            : [
                {
                  label:
                    asked.wins.length > 1
                      ? "Close all windows"
                      : "Close window",
                  testID: "task-menu-close",
                  onClick: () => asked.wins.forEach((w) => closeWindow(wm, w)),
                },
              ]),
        ];
  const clamp = (left: number, w: number) =>
    Math.max(2, Math.min(left, width - w - 2));
  return (
    <>
      {menu !== null ? (
        // (A press anywhere else closes it.)
        <View
          style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }}
          onMouseDown={() => setMenu(null)}
        />
      ) : null}
      <View
        testID="taskbar"
        layer
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: TASKBAR_H,
          glass: glassOf(theme),
          fontFamily: "segoe",
        }}
      >
        <View
          style={{
            height: 1,
            backgroundColor: 0x000000,
            backgroundAlpha: TASKBAR_TOP.dark,
          }}
        />
        <View
          style={{
            height: 1,
            backgroundColor: 0xffffff,
            backgroundAlpha: TASKBAR_TOP.light,
          }}
        />
        <Haze />
        <Haze right width={trayW} />
        {groups.map((g, i) => (
          <View
            key={g.key}
            style={{
              position: "absolute",
              left: TASKS_LEFT + i * pitch,
              top: 0,
            }}
          >
            <TaskButton
              group={g}
              state={state}
              onClick={() => click(g)}
              onContext={() => {
                clearTimeout(timer.current);
                setOver(null);
                setMenu(g.key);
              }}
              onHover={(on) => {
                if (menu !== null) return;
                // (From one to the next they change at once.)
                if (on) later(g.key, over === null ? HOVER_MS : 30);
                else later(null, LEAVE_MS);
              }}
            />
          </View>
        ))}
        <View
          style={{
            position: "absolute",
            right: 0,
            top: 0,
            height: TASKBAR_H,
            flexDirection: "row",
            alignItems: "center",
          }}
          onLayout={(r) => setTrayW(r.w)}
        >
          {children}
          <AeroClock
            onHover={(on) => later(on ? CLOCK : null, on ? HOVER_MS : LEAVE_MS)}
          />
          <ShowDesktop wm={wm} />
        </View>
      </View>
      {shown !== undefined && shown.wins.length > 0 ? (
        <Previews
          key={shown.key}
          wins={shown.wins}
          icon={iconOf(shown)}
          left={clamp(
            middle(shown.key) - previewsWidth(shown.wins.length, width) / 2,
            previewsWidth(shown.wins.length, width),
          )}
          screenW={width}
          onEnter={() => clearTimeout(timer.current)}
          onLeave={() => later(null, LEAVE_MS)}
          onPick={(w) => {
            setOver(null);
            wm.focus(w.id);
          }}
          onClose={(w) => closeWindow(wm, w)}
        />
      ) : null}
      {shown !== undefined && shown.wins.length === 0 ? (
        <Tip x={middle(shown.key)} text={app(shown.app).title} />
      ) : null}
      {over === CLOCK ? (
        <Tip x={width - 60} text={formatDate(wallClock())} />
      ) : null}
      {asked !== undefined ? (
        <JumpList
          left={clamp(middle(asked.key) - JUMP_W / 2, JUMP_W)}
          icon={iconOf(asked)}
          items={items}
          onPick={(it) => {
            setMenu(null);
            it.onClick?.();
          }}
        />
      ) : null}
    </>
  );
}

/** A button's menu (Windows 7's Jump List), over it, in a frame of glass as wide as JUMP_W: the app, which opens another window, and what closes those there are. */
function JumpList({
  left,
  icon,
  items,
  onPick,
}: {
  left: number;
  icon: IconName | Surface;
  items: MenuItem[];
  onPick: (it: MenuItem) => void;
}): ReactNode {
  return (
    <AeroFlyout testID="task-menu" bottom={TASKBAR_H} left={left}>
      <View
        style={{
          width: JUMP_W - 16,
          paddingVertical: 9,
          paddingHorizontal: 4,
          gradient: [
            { at: 0, color: 0xf6f9fd, alpha: 255 },
            { at: 0.3, color: 0xf1f4fc, alpha: 255 },
            { at: 1, color: 0xf0f3fb, alpha: 255 },
          ],
          color: 0x000000,
          fontFamily: "segoe",
          fontSize: 12,
        }}
      >
        {items.map((it, i) => (
          <JumpRow key={it.testID} item={it} onPick={() => onPick(it)}>
            {i === 0 ? <AppIcon icon={icon} size={16} /> : <CloseGlyph />}
          </JumpRow>
        ))}
      </View>
    </AeroFlyout>
  );
}
const JUMP_W = 263;

function JumpRow({
  item,
  onPick,
  children,
}: {
  item: MenuItem;
  onPick: () => void;
  children: ReactNode;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={item.testID}
      style={{
        height: 22,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 4,
        gap: 6,
        borderWidth: 1,
        borderColor: HOT.edge,
        borderAlpha: hover ? 255 : 0,
        borderRadius: 3,
        innerBorder: hover ? HOT.light : undefined,
        gradient: hover ? HOT.gradient : undefined,
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onPick}
    >
      <View style={{ width: 16, alignItems: "center" }}>{children}</View>
      <Text numberOfLines={1}>{item.label}</Text>
    </View>
  );
}

/** The name of what's at `x` on the taskbar, over it. */
function Tip({ x, text }: { x: number; text: string }): ReactNode {
  const [w, setW] = useState(0);
  return (
    <View
      style={{
        position: "absolute",
        left: Math.max(2, Math.round(x - w / 2)),
        bottom: TASKBAR_H + 6,
      }}
      onLayout={(r) => setW(r.w)}
    >
      <AeroTip text={text} />
    </View>
  );
}
