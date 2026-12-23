// The desktop: wallpaper and icons, the windows, the taskbar (start button,
// a button per window, the clock) and the start menu. Only windows have the
// keyboard: a press on anything else leaves it with the one that has it.
import { wallClock } from "jsos:intrinsics";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import { Text, View, findByTestId, nudge, setSquareCorners } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import { closing } from "./aero/animate";
import { WallpaperArt } from "./aero/controls";
import {
  GLASS_HOT,
  GLASS_SELECTED,
  TASKBAR_H as AERO_TASKBAR_H,
} from "./aero/glass";
import {
  AeroMenu,
  FadeIn,
  MENU_W as AERO_MENU_W,
  aeroItemTop,
  aeroMenuHeight,
} from "./aero/menu";
import { DesktopLabel } from "./aero/label";
import { StartOrb } from "./aero/orb";
import { Ghosts, PeekPanes, SnapPane } from "./aero/overlays";
import { AeroStartMenu, startKey } from "./aero/startmenu";
import {
  Switcher,
  startSwitching,
  stepSwitching,
  stopSwitching,
  useSwitching,
} from "./aero/switcher";
import { AeroTaskbar } from "./aero/taskbar";
import { keepPicture, toggleDesktop } from "./aero/windows";
import "./apps";
import { MENU_APPS, SHOWN_APPS, app, switchApp, titleIn } from "./app-list";
import { formatDate, formatTime } from "./clock";
import { log } from "./log";
import {
  PALETTES,
  ThemeContext,
  mix,
  rootTextStyle,
  themeState as stateOf,
  useClassic,
  useColors,
  useTheme,
} from "./theme";
import type { Look, Theme } from "./theme";
import { EndDialog } from "./logon";
import type { End } from "./logon";
import {
  keepTheme,
  loadSettings,
  saveSettings,
  sessionTheme,
  switchLook,
  themeShown,
} from "./settings";
import { usePrograms } from "./programs";
import { currentUser, useSession } from "@/session";
import { useHostname } from "@/config";
import { AppIcon, Button } from "./ui";
import { Dropdown, MENU_TEXT, itemTop } from "./apps/paint/widgets";
import type { MenuItem as DropItem } from "./apps/paint/widgets";
import { DISC, DISK, KEYS, RECYCLE_EMPTY, RECYCLE_FULL, mounted } from "./art";
import type { Art } from "./art";
import { Screensaver } from "./screensaver";
import { useSystem } from "@/store";
import type { SaverKind } from "@/store";
import { compositeFor } from "@/compositor/use";
import { hasUserland } from "@/fs/service";
import { lastInput } from "@/input";
import { clearInterval, setInterval } from "@/globals";
import type { IconName, Surface } from "@/fb";
import { useDisplay } from "@/display";
import { frameRate } from "@/framerate";
import { Window, canArrange, frameOf } from "./window";
import { arrowed, useSnap } from "./snap";
import type { WM, WMAction, WMState } from "./wm";
import { attachWayland, desktopSize } from "./wayland";
import {
  WMContext,
  blockerOf,
  describe,
  isShown,
  rootOf,
  wmReducer,
} from "./wm";
import { systemSound } from "@/aud/sounds";
import { defaultMixer } from "@/aud/mixer";
import { askToClose, dismissPopup } from "./agent-app";
import { Tray, TrayFlyout } from "./tray";
import { nextKeyboard } from "./layouts";
import { patternSurface } from "./patterns";
import { useDesktopFolder } from "./desktop-folder";
import type { DeskFile } from "./desktop-folder";
import { artOf, kindOf, looksLikeText } from "./filetypes";
import { sessionFiles } from "@/session";
import { mountDrive, unmountDrive, useDrives } from "@/drives";
import type { Device } from "@/fs/protocol";
import { runArg } from "./apps/bash";
import { askQuestion, showError } from "./apps/message";
import { showProblems } from "./problems";
import { binFiles, binnable, emptyBin, recycle, useBinFull } from "./recycle";
import { fileClipboard } from "./file-clipboard";
import { basename, dirname, join } from "@/fs/client";
import { openShortcut } from "./internet-shortcut";

/** Whether the focus is in top-level window `id` or a window it owns (its taskbar button looks pressed). */
function groupFocused(s: WMState, id: number): boolean {
  if (s.focus === null) return false;
  const r = rootOf(s.wins, s.focus);
  return r !== undefined && r.id === id && !r.minimized;
}

export const TASKBAR_H = 44;
const CLASSIC_TASKBAR_H = 30;
export const taskbarHeight = (look: Look): number =>
  look === "classic"
    ? CLASSIC_TASKBAR_H
    : look === "aero"
      ? AERO_TASKBAR_H
      : TASKBAR_H;

// ---- Desktop icons ----

// Icons sit on a grid of cells, filled down then across. Dragging drops the
// selected icons the same number of cells on (icons in their way take the
// cells they left); where each is is kept (settings.ts), by cell, so it stays
// put across boots and either look. An icon without a cell (new, or off a
// smaller screen) takes the first free one.

/** The aero look's icons: how wide a label may be, and how high an icon is with two lines under it. */
const ICON_W = 88;
const ICON_H = 91;

/**
 * The grid: its top left and a cell's size, on a desktop that big. Windows 7
 * has as many columns and rows as cells of 75 x 95 would make, and has them
 * share all the room there is. Ours are 84 wide at least: names here are
 * longer than those Windows has there, and would touch each other's.
 */
const gridOf = (look: Look, area: { w: number; h: number }) => {
  if (look === "classic") return { x0: 4, y0: 6, w: 96, h: 70 };
  if (look !== "aero") return { x0: 14, y0: 14, w: 94, h: 78 };
  const share = (all: number, least: number): number =>
    Math.floor(all / Math.max(1, Math.floor(all / least)));
  return { x0: 0, y0: 0, w: share(area.w, 84), h: share(area.h, 95) };
};
type Cell = { c: number; r: number };
type Layout = Record<string, Cell>;
type Rect = { x: number; y: number; w: number; h: number };

/** Each of `ids` in a cell of a `cols` x `rows` grid: its own from `saved` if that's on the grid and free, else the first free one. */
function arrange(
  ids: string[],
  saved: Layout,
  cols: number,
  rows: number,
): Layout {
  const out: Layout = {};
  const taken = new Set<string>();
  const key = (p: Cell) => `${p.c},${p.r}`;
  for (const id of ids) {
    const p = saved[id];
    if (p === undefined || p.c >= cols || p.r >= rows || taken.has(key(p)))
      continue;
    out[id] = p;
    taken.add(key(p));
  }
  let next = 0;
  for (const id of ids) {
    if (out[id] !== undefined) continue;
    // A full grid stacks the rest in its last cell.
    while (
      next < cols * rows - 1 &&
      taken.has(key({ c: Math.floor(next / rows), r: next % rows }))
    )
      next++;
    const p = { c: Math.floor(next / rows), r: next % rows };
    out[id] = p;
    taken.add(key(p));
  }
  return out;
}

/** Whether Auto Arrange was left on, as saved. */
const readAuto = (v: unknown): boolean =>
  typeof v === "object" &&
  v !== null &&
  (v as { auto?: unknown }).auto === true;

/** A layout as saved: only well-formed cells. */
function readLayout(v: unknown): Layout {
  const out: Layout = {};
  if (
    typeof v !== "object" ||
    v === null ||
    typeof (v as { icons?: unknown }).icons !== "object"
  )
    return out;
  for (const [id, p] of Object.entries(
    (v as { icons: Record<string, unknown> }).icons,
  )) {
    const { c, r } = (p ?? {}) as Partial<Cell>;
    if (
      typeof c === "number" &&
      typeof r === "number" &&
      Number.isInteger(c) &&
      Number.isInteger(r) &&
      c >= 0 &&
      r >= 0
    )
      out[id] = { c, r };
  }
  return out;
}

/** A dotted rectangle round the whole of the box it's in, as Windows' DrawFocusRect draws it (every other pixel inverted). */
function DottedFrame() {
  const edge = (st: {
    left?: number;
    right?: number;
    top?: number;
    bottom?: number;
    width?: number;
    height?: number;
  }) => <View style={{ position: "absolute", ...st, invertDots: true }} />;
  return (
    <>
      {edge({ left: 0, top: 0, right: 0, height: 1 })}
      {edge({ left: 0, bottom: 0, right: 0, height: 1 })}
      {edge({ left: 0, top: 1, bottom: 1, width: 1 })}
      {edge({ right: 0, top: 1, bottom: 1, width: 1 })}
    </>
  );
}

/** What an icon tells the desktop: a press on it (with the keys held), a drag of it (and the other selected icons) under way or done, a double-click. */
type IconEvents = {
  press: (id: string, e: PointerEvent) => void;
  /** A press that didn't become a drag, released. */
  release: (id: string, e: PointerEvent) => void;
  dragging: (id: string, dx: number, dy: number) => void;
  drop: (id: string, dx: number, dy: number) => void;
  open: (id: string) => void;
  /** A right click on it. */
  context: (id: string, x: number, y: number) => void;
  /** Where each icon's box is drawn, for nudging it along with a drag. */
  boxes: Map<string, unknown>;
};

/** `thumb` (at most 32x32, or 48x48 in the aero look) is drawn in place of the icon: an image file's picture. `focused`: the dotted rectangle round its label. */
type IconProps = {
  id: string;
  title: string;
  icon: IconName | Surface;
  thumb?: Surface;
  /** How wide its place on the grid is. */
  cellW: number;
  x: number;
  y: number;
  selected: boolean;
  focused: boolean;
  on: IconEvents;
};

function DesktopIcon({
  id,
  title,
  icon,
  thumb,
  cellW,
  x,
  y,
  selected,
  focused,
  on,
}: IconProps) {
  const C = useColors();
  const { theme } = useTheme();
  // A press on it: where it was, whether it has moved (past Windows' drag threshold, SM_CXDRAG: 2 pixels; less is a click).
  const drag = useRef<{
    mx: number;
    my: number;
    dx: number;
    dy: number;
    moved: boolean;
  } | null>(null);
  const dragged = useRef(false);
  const handlers = {
    onMouseDown: (e: PointerEvent) => {
      e.stopPropagation();
      dragged.current = false;
      on.press(id, e);
      if (e.button === 2) on.context(id, e.x, e.y);
      if (e.button === 0)
        drag.current = { mx: e.x, my: e.y, dx: 0, dy: 0, moved: false };
    },
    onMouseMove: (e: PointerEvent) => {
      const d = drag.current;
      if (d === null || !(e.buttons & 1)) return;
      d.dx = e.x - d.mx;
      d.dy = e.y - d.my;
      if (!d.moved && Math.abs(d.dx) <= 2 && Math.abs(d.dy) <= 2) return;
      d.moved = true;
      on.dragging(id, d.dx, d.dy);
    },
    onMouseUp: (e: PointerEvent) => {
      const d = drag.current;
      drag.current = null;
      if (d === null) return;
      if (!d.moved) return on.release(id, e);
      dragged.current = true;
      on.dragging(id, 0, 0);
      on.drop(id, d.dx, d.dy);
    },
    // Not the end of a drag.
    onDoubleClick: () => {
      if (!dragged.current) on.open(id);
    },
  };
  const ref = (b: unknown) => {
    if (b === null) on.boxes.delete(id);
    else on.boxes.set(id, b);
  };
  /** Under the pointer, which only the aero look shows. */
  const [hover, setHover] = useState(false);
  const label =
    title.length > 12 && title.includes(" ") && id !== "switch-look"
      ? title.split(" ")[0]
      : title;
  const picture =
    thumb === undefined ? null : (
      <View
        testID={`icon-${id}-image`}
        style={{
          width: theme.look === "aero" ? 48 : 32,
          height: theme.look === "aero" ? 48 : 32,
          flexShrink: 0,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View
          image={thumb}
          style={{ width: thumb.width, height: thumb.height }}
        />
      </View>
    );
  if (theme.look === "aero") {
    // Windows 7's: a big icon, a white label with a shadow, in light glass when it's selected.
    const lit = selected ? GLASS_SELECTED : hover ? GLASS_HOT : null;
    return (
      <View
        testID={`icon-${id}`}
        ref={ref}
        style={{
          position: "absolute",
          // (A long word's label is wider than its place.)
          left: x + ((cellW - ICON_W) >> 1),
          top: y + 1,
          width: ICON_W,
          paddingTop: 6,
          paddingBottom: 2,
          alignItems: "center",
        }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        {...handlers}
      >
        <View
          style={{
            // (In the flow, with no room of its own, so that it's under the rest.)
            width: cellW - 2,
            height: ICON_H,
            marginTop: -6,
            marginBottom: 6 - ICON_H,
            flexShrink: 0,
            borderWidth: 1,
            borderColor: lit?.edge.color ?? 0,
            borderAlpha: lit === null ? 0 : focused ? 230 : lit.edge.alpha,
            borderRadius: 3,
            innerBorder: lit?.light,
            gradient: lit?.gradient.map((s) => ({
              ...s,
              // (On both, it's lighter.)
              alpha: selected ? (hover ? 130 : 90) : 60,
            })),
          }}
        />
        <View
          testID={`icon-${id}-image`}
          style={{
            width: 48,
            height: 48,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {picture ?? <AppIcon icon={icon} size={48} />}
        </View>
        <View testID={`icon-${id}-label`}>
          <DesktopLabel title={title} width={ICON_W} />
        </View>
      </View>
    );
  }
  if (theme.look === "classic")
    return (
      <View
        testID={`icon-${id}`}
        ref={ref}
        style={{
          position: "absolute",
          left: x,
          top: y,
          width: 86,
          paddingY: 4,
          gap: 4,
          alignItems: "center",
        }}
        {...handlers}
      >
        {picture ?? (
          <View testID={`icon-${id}-image`}>
            <AppIcon
              icon={icon}
              size={32}
              select={selected ? 0x000080 : undefined}
            />
          </View>
        )}
        <View
          testID={`icon-${id}-label`}
          style={{
            paddingX: 2,
            paddingY: 1,
            backgroundColor: selected ? 0x000080 : undefined,
          }}
        >
          <Text style={{ fontSize: 12, color: 0xffffff }}>{label}</Text>
          {focused ? <DottedFrame /> : null}
        </View>
      </View>
    );
  return (
    <View
      testID={`icon-${id}`}
      ref={ref}
      style={{
        position: "absolute",
        left: x,
        top: y,
        width: 88,
        paddingY: 8,
        gap: 6,
        alignItems: "center",
        borderRadius: 8,
        backgroundColor: selected
          ? mix(theme.accent, C.crust, 0.65)
          : undefined,
      }}
      {...handlers}
    >
      {picture ?? (
        <View testID={`icon-${id}-image`}>
          <AppIcon icon={icon} size={32} />
        </View>
      )}
      <View testID={`icon-${id}-label`}>
        <Text style={{ fontSize: 13, color: C.text }}>{label}</Text>
      </View>
    </View>
  );
}

/** Whether rectangles `a` and `b` overlap. */
const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * The desktop under its icons: a press there starts a rubber band (a dotted
 * rectangle from where it was pressed to the pointer) selecting the icons
 * whose picture or label it touches; with Ctrl, those it touches are
 * toggled in what was selected before. A press without Ctrl deselects all
 * first. The rectangle is its own state, so the desktop renders only when
 * the selection changes. The icons (`children`) go between the two, so the
 * rectangle is drawn over them.
 */
function RubberBand({
  ids,
  selected,
  setSelected,
  onContext,
  children,
}: {
  ids: string[];
  selected: Set<string>;
  setSelected: (s: Set<string>) => void;
  onContext: (x: number, y: number) => void;
  children: ReactNode;
}) {
  const [band, setBand] = useState<{
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  } | null>(null);
  const start = useRef<{ before: Set<string>; ctrl: boolean; shown: string }>({
    before: new Set(),
    ctrl: false,
    shown: "",
  });
  const surface = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const rectOf = (b: {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  }): Rect => ({
    x: Math.min(b.x0, b.x1),
    y: Math.min(b.y0, b.y1),
    w: Math.abs(b.x1 - b.x0) + 1,
    h: Math.abs(b.y1 - b.y0) + 1,
  });
  const pick = (r: Rect) => {
    const { before, ctrl } = start.current;
    const next = new Set(ctrl ? before : []);
    for (const id of ids) {
      if (
        ![
          findByTestId(`icon-${id}-image`),
          findByTestId(`icon-${id}-label`),
        ].some((b) => b !== null && overlaps(r, b))
      )
        continue;
      if (ctrl && before.has(id)) next.delete(id);
      else next.add(id);
    }
    const key = [...next].sort().join("\n");
    if (key === start.current.shown) return;
    start.current.shown = key;
    setSelected(next);
  };
  const r = band === null ? null : rectOf(band);
  const { theme } = useTheme();
  const aero = theme.look === "aero";
  return (
    <>
      <View
        testID="desktop-surface"
        style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }}
        onMouseDown={(e) => {
          // The right button opens the desktop's menu (and keeps the root from closing it again).
          if (e.button === 2) {
            e.stopPropagation();
            onContext(e.x, e.y);
            return;
          }
          if (e.button !== 0) return;
          surface.current = { x: e.rect.x, y: e.rect.y };
          start.current = {
            before: new Set(selected),
            ctrl: e.ctrlKey,
            shown: [...selected].sort().join("\n"),
          };
          if (!e.ctrlKey && selected.size !== 0) {
            start.current.shown = "";
            setSelected(new Set());
          }
          setBand({ x0: e.x, y0: e.y, x1: e.x, y1: e.y });
        }}
        onMouseMove={(e) => {
          if (band === null || !(e.buttons & 1)) return;
          const b = { ...band, x1: e.x, y1: e.y };
          setBand(b);
          pick(rectOf(b));
        }}
        onMouseUp={() => setBand(null)}
      />
      {children}
      {r !== null ? (
        <View
          testID="desktop-band"
          style={{
            position: "absolute",
            left: r.x - surface.current.x,
            top: r.y - surface.current.y,
            width: r.w,
            height: r.h,
            ...(aero
              ? {
                  borderWidth: 1,
                  borderColor: 0x3399ff,
                  backgroundColor: 0x3399ff,
                  backgroundAlpha: 85,
                }
              : {}),
          }}
        >
          {aero ? null : <DottedFrame />}
        </View>
      ) : null}
    </>
  );
}

/** Where the window that's being dragged goes if it's let go now. */
function SnapPreview() {
  const at = useSnap((s) => s.at);
  const { theme } = useTheme();
  if (at === null) return null;
  if (theme.look === "aero")
    return <SnapPane key={`${at.x},${at.y},${at.w}`} at={at} />;
  const box = {
    position: "absolute",
    left: at.x,
    top: at.y,
    width: at.w,
    height: at.h,
  } as const;
  if (theme.look !== "classic")
    return (
      <View
        testID="snap-preview"
        style={{
          ...box,
          backgroundColor: theme.accent,
          backgroundAlpha: 70,
          borderWidth: 2,
          borderColor: theme.accent,
        }}
      />
    );
  // (As Windows 95 shows a window that's moved by its outline.)
  return (
    <View testID="snap-preview" style={box}>
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          right: 0,
          height: 4,
          invertDots: true,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: 0,
          bottom: 0,
          right: 0,
          height: 4,
          invertDots: true,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 4,
          bottom: 4,
          width: 4,
          invertDots: true,
        }}
      />
      <View
        style={{
          position: "absolute",
          right: 0,
          top: 4,
          bottom: 4,
          width: 4,
          invertDots: true,
        }}
      />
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
      <View
        style={{
          height: 22,
          paddingLeft: 4,
          paddingRight: 10,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          bevel: "status",
        }}
      >
        {children}
        <Text style={{ fontSize: 12 }}>{formatTime(now, false, h24)}</Text>
      </View>
    );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
      {children}
      <View style={{ alignItems: "end", paddingX: 10 }}>
        <Text style={{ fontWeight: "bold", fontSize: 14 }}>
          {formatTime(now, true, h24)}
        </Text>
        <Text style={{ fontSize: 11, color: C.subtext }}>
          {formatDate(now)}
        </Text>
      </View>
    </View>
  );
}

type TaskbarProps = {
  state: WMState;
  menuOpen: boolean;
  toggleMenu: () => void;
  wm: WM;
  tray: string | null;
  setTray: (id: string | null) => void;
};

// Window buttons shrink as windows open (to 48 px), so the clock stays on
// screen; their titles get cut short to fit.

function ClassicTaskbar({
  state,
  menuOpen,
  toggleMenu,
  wm,
  tray,
  setTray,
}: TaskbarProps) {
  const C = useColors();
  return (
    <View
      style={{
        height: CLASSIC_TASKBAR_H,
        backgroundColor: C.base,
        bevel: "thin",
      }}
    >
      <View
        style={{
          flexGrow: 1,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingX: 2,
        }}
      >
        <View
          testID="start"
          style={{
            height: 22,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingX: 5,
            backgroundColor: C.base,
            bevel: menuOpen ? "pressed" : "raised",
          }}
          onMouseDown={(e) => {
            e.stopPropagation();
            toggleMenu();
          }}
        >
          <View
            style={{
              width: 16,
              height: 14,
              backgroundColor: 0xf0db4f,
              borderWidth: 1,
              borderColor: 0x000000,
              alignItems: "end",
              justifyContent: "end",
            }}
          >
            <Text
              style={{
                fontSize: 8,
                fontWeight: "bold",
                color: 0x000000,
                fontFamily: "monospace",
              }}
            >
              js
            </Text>
          </View>
          <Text style={{ fontWeight: "bold", fontSize: 13 }}>Start</Text>
        </View>
        <View style={{ width: 2, height: 22, bevel: "status" }} />
        {state.wins
          .filter((w) => w.owner === null)
          .map((w) => {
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
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 12,
                    fontWeight: active ? "bold" : "normal",
                    flexShrink: 1,
                  }}
                >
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
      {state.wins
        .filter((w) => w.owner === null)
        .map((w) => {
          const active = groupFocused(state, w.id);
          return (
            <Button
              key={w.id}
              testID={`task-${w.app}`}
              onClick={() => (active ? wm.minimize(w.id) : wm.focus(w.id))}
              color={active ? C.surface1 : C.surface0}
              textColor={w.minimized ? C.overlay1 : C.text}
              style={{
                height: 34,
                flexDirection: "row",
                gap: 8,
                paddingX: 10,
                borderRadius: 8,
                width: 168,
                flexShrink: 1,
                minWidth: 48,
                justifyContent: "start",
              }}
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
function MenuItem({
  testID,
  icon,
  label,
  submenu,
  onHover,
  onClick,
  size,
}: {
  testID: string;
  icon?: ReactNode;
  label: string;
  submenu?: boolean;
  onHover?: () => void;
  onClick?: () => void;
  size: number;
}) {
  const [hover, setHover] = useState(false);
  const { theme } = useTheme();
  const fg = hover ? 0xffffff : 0x000000;
  return (
    <View
      testID={testID}
      style={{
        height: size,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingX: 4,
        backgroundColor: hover ? theme.accent : undefined,
      }}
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
  for (let i = 0; i < items.length; i += rows)
    out.push(items.slice(i, i + rows));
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
  const lists = columns(
    MENU_APPS(),
    Math.max(8, Math.floor((wm.state().area.h + 2 - 2 * 3) / 26)),
  );
  const listH = lists[0].length * 26 + 2 * 3;
  return (
    <View
      testID="start-menu"
      style={{
        position: "absolute",
        left: 2,
        bottom: CLASSIC_TASKBAR_H - 2,
        flexDirection: "row",
        alignItems: "end",
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <View
        style={{
          width: 200,
          height: menuH,
          backgroundColor: C.base,
          bevel: "window",
          padding: 1,
          flexDirection: "row",
        }}
      >
        <View
          style={{
            width: 24,
            backgroundGradient: [mix(theme.accent, 0xffffff, 0.15), 0x000000],
            alignItems: "center",
            justifyContent: "end",
            paddingY: 6,
            gap: 0,
          }}
        >
          {"TypeScriptOS".split("").map((ch, i) => (
            <Text
              key={i}
              style={{ color: 0xffffff, fontWeight: "bold", fontSize: 15 }}
            >
              {ch}
            </Text>
          ))}
        </View>
        <View style={{ flexGrow: 1 }}>
          <MenuItem
            testID="menu-programs"
            size={item}
            label="Programs"
            submenu
            icon={<AppIcon icon="programs" size={32} />}
            onHover={() => setPrograms(true)}
            onClick={() => setPrograms(true)}
          />
          {top.map((t) => (
            <MenuItem
              key={t.id}
              testID={`menu-${t.id}`}
              size={item}
              label={t.label}
              icon={<AppIcon icon={app(t.id).icon} size={32} />}
              onHover={() => setPrograms(false)}
              onClick={launch(t.id)}
            />
          ))}
          <Separator />
          <MenuItem
            testID="menu-logoff"
            size={item}
            label={`Log Off ${user?.name ?? ""}...`}
            icon={<AppIcon icon={KEYS} size={32} />}
            onHover={() => setPrograms(false)}
            onClick={() => wm.shutdown("logoff")}
          />
          <MenuItem
            testID="menu-shutdown"
            size={item}
            label="Shut Down..."
            icon={<AppIcon icon="shutdown" size={32} />}
            onHover={() => setPrograms(false)}
            onClick={() => wm.shutdown()}
          />
        </View>
      </View>
      {programs ? (
        <View
          testID="menu-programs-list"
          style={{
            width: lists.length * 206 + 4,
            alignSelf: listH > menuH ? "end" : "start",
            backgroundColor: C.base,
            bevel: "window",
            padding: 1,
            flexDirection: "row",
          }}
        >
          {lists.map((apps, i) => (
            <View key={i} style={{ flexGrow: 1 }}>
              {apps.map((a) => (
                <MenuItem
                  key={a.id}
                  testID={`menu-${a.id}`}
                  size={26}
                  label={a.title}
                  icon={<AppIcon icon={a.icon} size={16} />}
                  onClick={launch(a.id)}
                />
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
  const lists = columns(
    MENU_APPS(),
    Math.max(6, Math.floor((wm.state().area.h - 120) / 46)),
  );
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
      <View
        style={{
          flexDirection: "row",
          gap: 10,
          alignItems: "center",
          padding: 8,
        }}
      >
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 18,
            backgroundGradient: [theme.accent, C.mauve],
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ color: C.crust, fontWeight: "bold" }}>
            {user?.name[0]?.toUpperCase() ?? ""}
          </Text>
        </View>
        <View>
          <Text style={{ fontWeight: "bold" }}>{user?.name ?? ""}</Text>
          <Text style={{ fontSize: 12, color: C.subtext }}>
            {host}, React 19 desktop
          </Text>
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
                style={{
                  flexDirection: "row",
                  justifyContent: "start",
                  gap: 12,
                  paddingY: 6,
                  paddingX: 8,
                }}
              >
                <AppIcon icon={a.icon} size={32} />
                <View style={{ flexShrink: 1 }}>
                  <Text numberOfLines={1}>{a.title}</Text>
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: 12, color: C.subtext }}
                  >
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
        <Button
          testID="menu-logoff"
          onClick={() => wm.shutdown("logoff")}
          hoverColor={C.surface0}
          style={{
            flexGrow: 1,
            justifyContent: "start",
            paddingY: 8,
            paddingX: 8,
          }}
        >
          <Text>Log off</Text>
        </Button>
        <Button
          testID="menu-shutdown"
          onClick={() => wm.shutdown()}
          hoverColor={mix(C.red, C.base, 0.6)}
          style={{
            flexGrow: 1,
            justifyContent: "start",
            paddingY: 8,
            paddingX: 8,
          }}
        >
          <Text style={{ color: C.red }}>Shut down</Text>
        </Button>
      </View>
    </View>
  );
}

/** A Desktop folder file double-clicked: opened with what the Files app would. */
function openDeskFile(wm: WM, { name, path, entry }: DeskFile): void {
  log("shell", `opens ${path}`);
  const run = () => {
    if (hasUserland())
      wm.open(
        "bash",
        runArg({
          argv: [path, path],
          cwd: path.slice(0, path.lastIndexOf("/")),
        }),
      );
  };
  switch (kindOf(entry)) {
    case "folder":
      return wm.open("files", path);
    case "picture":
      return wm.open("imageview", path);
    case "video":
      return wm.open("video", path);
    case "text":
      return wm.open("notes", path);
    case "shortcut":
      return openShortcut(wm, path, (why) => showError(wm, name, why));
    case "program":
      return run();
    case "file":
      void sessionFiles()
        .readFile(path, 4096)
        .then((b) => {
          if (looksLikeText(b)) wm.open("notes", path);
          else log("shell", `no program for ${name}`);
        })
        .catch(() => {});
      return;
    default:
      return wm.open("files", path.slice(0, path.lastIndexOf("/")));
  }
}

/** A drive's icon double-clicked: it's mounted, if it isn't, and shown. */
async function openDrive(wm: WM, d: Device): Promise<void> {
  try {
    const place = await mountDrive(d);
    log("shell", `opens ${place}`);
    wm.open("files", place);
  } catch (e) {
    showError(
      wm,
      driveTitle(d),
      `${driveTitle(d)} can't be opened.\n${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
async function closeDrive(wm: WM, d: Device): Promise<void> {
  try {
    await unmountDrive(d);
    log("shell", `${d.name} unmounted`);
  } catch (e) {
    showError(
      wm,
      driveTitle(d),
      `${driveTitle(d)} can't be unmounted.\n${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
const driveTitle = (d: Device): string => d.label || d.name;
const driveArt = (d: Device): Art => {
  const art = d.name.startsWith("sr") ? DISC : DISK;
  return d.mounted === null ? art : mounted(art);
};

/** The aero look's menu at (x, y), with the submenu that's open beside it. */
function AeroContextMenu({
  testID,
  items,
  x,
  y,
  screenW,
  sub,
  setSub,
  onPick,
}: {
  testID: string;
  items: DropItem[];
  x: number;
  y: number;
  screenW: number;
  sub: number;
  setSub: (i: number) => void;
  onPick: (it: DropItem) => void;
}) {
  const more = sub >= 0 ? items[sub]?.submenu : undefined;
  const right = x + 2 * AERO_MENU_W - 4 <= screenW;
  return (
    <>
      <FadeIn testID={testID} left={x} top={y}>
        <AeroMenu items={items} onPick={onPick} sub={sub} setSub={setSub} />
      </FadeIn>
      {more !== undefined ? (
        <FadeIn
          key={sub}
          testID="desk-submenu"
          left={right ? x + AERO_MENU_W - 4 : x - AERO_MENU_W + 4}
          top={y + aeroItemTop(items, sub) - 3}
        >
          <AeroMenu items={more} onPick={onPick} />
        </FadeIn>
      ) : null}
    </>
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
  useEffect(() => themeShown(setTheme), []);
  useEffect(() => compositeFor(theme.look), [theme.look]);
  /** The dialog that asks how to end is open, with that chosen. */
  const [ending, setEnding] = useState<End | null>(null);
  // (The menus have them.)
  usePrograms((s) => s.programs);
  // Shell provides the theme, so it reads its colors straight from the palette.
  const C = PALETTES[theme.look];
  const classic = theme.look === "classic";
  const aero = theme.look === "aero";
  // Before the frame that paints the new look.
  useLayoutEffect(() => setSquareCorners(classic), [classic]);
  const [state, dispatch] = useReducer(wmReducer, {
    wins: [],
    focus: null,
    nextId: 1,
    area: { w: width, h: height },
    flash: null,
  });
  // A window that has the whole screen, while it's in front.
  const whole = state.wins.some(
    (w) =>
      w.fullscreen === true &&
      state.focus !== null &&
      rootOf(state.wins, state.focus)?.id === w.id &&
      !w.minimized,
  );
  const area = {
    w: width,
    h: height - (whole ? 0 : taskbarHeight(theme.look)),
  };
  // The taskbar's height changes with the look.
  useLayoutEffect(
    () => dispatch({ type: "area", w: area.w, h: area.h }),
    [area.w, area.h],
  );
  const [menuOpen, setMenuOpen] = useState(false);
  /** The desktop's right-click menu: where it is, and the item whose submenu is open. */
  const [deskMenu, setDeskMenu] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [deskSub, setDeskSub] = useState(-1);
  /** A drive's: whose, and where. */
  /** An icon's right-click menu: whose, and where. */
  const [iconMenu, setIconMenu] = useState<{
    id: string;
    x: number;
    y: number;
  } | null>(null);
  const binFull = useBinFull();
  const [deskW, setDeskW] = useState(0);
  const [tray, setTray] = useState<string | null>(null);
  // Windows 98's startup sound, once the desktop is up.
  useEffect(() => systemSound("startup"), []);
  // Parts of the system that couldn't be loaded, each once.
  useEffect(
    () => showProblems((p) => showError(wm, "System32", p.join("\n"))),
    [],
  );
  // The selected icons; the one with the focus (the last pressed: its label's dotted rectangle), and where a Shift+click's range starts.
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [focusIcon, setFocusIcon] = useState<string | null>(null);
  const anchor = useRef<string | null>(null);
  const iconBoxes = useRef(new Map<string, unknown>()).current;
  // What's in the Desktop folder (~/Desktop), as icons; pictures show themselves.
  const deskFiles = useDesktopFolder(theme.look === "aero");
  const drives = useDrives((s) => s.drives);
  // Where the desktop's icons are, as saved (once read).
  const [savedIcons, setSavedIcons] = useState<Layout | null>(null);
  /** Auto Arrange: the icons always packed from the top left, in the order they are in. */
  const [auto, setAuto] = useState(false);
  useEffect(() => {
    void loadSettings("desktop").then((v) => {
      setSavedIcons(readLayout(v));
      setAuto(readAuto(v));
    });
  }, []);
  // The screen saver running: 3D Pipes (or the ray traced one), Blank Screen, or none.
  const [saver, setSaver] = useState<false | Exclude<SaverKind, "none">>(false);
  const look = useRef(theme.look);
  look.current = theme.look;
  // Windows called as their app is are called as it is in the new look.
  const lookBefore = useRef(theme.look);
  useLayoutEffect(() => {
    const before = lookBefore.current;
    lookBefore.current = theme.look;
    for (const w of state.wins) {
      const title = titleIn(theme.look, w.app);
      if (
        w.owner === null &&
        title !== undefined &&
        title !== w.title &&
        w.title === titleIn(before, w.app)
      )
        dispatch({ type: "title", id: w.id, title });
    }
  }, [theme.look]);
  // Display Properties picks the one idling starts and when (never in the scripted session: saverAfter).
  const saverKind = useSystem((st) => st.saver);
  const saverMinutes = useSystem((st) => st.saverMinutes);
  const idleAfter =
    saverAfter === undefined || saverKind === "none"
      ? undefined
      : saverMinutes * 60000;
  useEffect(() => {
    if (idleAfter === undefined || saver !== false || saverKind === "none")
      return;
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
    return p === undefined
      ? null
      : patternSurface(p.bits, theme.wallpaper.colors[0]);
  }, [theme.wallpaper.pattern, theme.wallpaper.colors[0]]);

  /** WM.placeIcon, as this render's grid has it. */
  const placeIconRef = useRef<(name: string, x: number, y: number) => void>(
    () => {},
  );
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
        const [w, h] = (look.current === "aero" && a.aeroSize) || a.size;
        send({
          type: "open",
          app: id,
          title: a.title,
          w,
          h,
          single: a.single,
          arg,
        });
      },
      openSized: (id, arg, title, w, h, lk) =>
        send({
          type: "open",
          app: id,
          title,
          ...frameOf(look.current, { kind: "normal", ...lk }, w, h),
          single: false,
          arg,
          look: lk,
        }),
      close: (id) => {
        if (look.current === "aero") closing(id);
        send({ type: "close", id });
      },
      focus: (id) => send({ type: "focus", id }),
      move: (id, x, y) => send({ type: "move", id, x, y }),
      resize: (id, w, h) => send({ type: "resize", id, w, h }),
      fit: (id, w, h) => {
        const win = current.wins.find((x) => x.id === id);
        if (win !== undefined)
          send({
            type: "resize",
            id,
            ...frameOf(look.current, win, w, h),
            exact: true,
          });
      },
      minimize: (id) => {
        const w = rootOf(current.wins, id);
        if (look.current === "aero" && w !== undefined && !w.minimized)
          keepPicture(w);
        send({ type: "minimize", id });
      },
      maximize: (id) => send({ type: "maximize", id }),
      arrange: (id, to, at) => send({ type: "arrange", id, to, at }),
      setTitle: (id, title) => send({ type: "title", id, title }),
      setLook: (id, lk) => send({ type: "look", id, look: lk }),
      openOwned: (owner, kind, modal, key, title, x, y, w, h, lk) =>
        send({
          type: "open-owned",
          owner,
          kind,
          modal,
          key,
          title,
          x,
          y,
          w,
          h,
          look: lk,
        }),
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
      placeIcon: (name, x, y) => placeIconRef.current(name, x, y),
      sync: (s) => {
        current = s;
      },
    };
    return wmApi;
  }, []);
  (wm as WM & { sync(s: WMState): void }).sync(state);
  // Wayland clients' windows are windows here.
  const rate = useDisplay((d) => d.mode.rate);
  useEffect(() => attachWayland(wm), []);
  useEffect(
    () => desktopSize(width, height, area.w, area.h, frameRate()),
    [width, height, area.w, area.h, rate],
  );

  const themeState = useMemo(() => stateOf(theme, setTheme), [theme]);

  // The desktop's icons: apps, 3D Pipes, what's on the disks, files; laid out on this screen's grid.
  type DeskIcon = {
    id: string;
    title: string;
    icon: IconName | Surface;
    thumb?: Surface;
    open: () => void;
  };
  const icons: DeskIcon[] = [
    ...SHOWN_APPS(theme.look)
      .filter(
        (a) =>
          a.id !== "bash-admin" &&
          a.id !== "settings" &&
          a.id !== "fonts" &&
          a.id !== "imageview" &&
          a.id !== "volume",
      )
      .map((a) => ({
        id: a.id,
        title: a.title,
        icon: a.icon,
        open: () => wm.open(a.id),
      })),
    {
      id: "recycle",
      title: "Recycle Bin",
      icon: binFull ? RECYCLE_FULL : RECYCLE_EMPTY,
      open: () => openBin(),
    },
    {
      id: "pipes",
      title: "3D Pipes",
      icon: "pipes",
      open: () => {
        log("shell", "screen saver");
        setSaver("pipes");
      },
    },
    {
      id: "pipes-rt",
      title: "3D Pipes (RT)",
      icon: "pipes",
      open: () => {
        log("shell", "screen saver");
        setSaver("pipes-rt");
      },
    },
    ...drives.map((d) => ({
      id: `drive-${d.name}`,
      title: driveTitle(d),
      icon: driveArt(d),
      open: () => void openDrive(wm, d),
    })),
    ...deskFiles.map((f) => ({
      id: `file-${f.name}`,
      title: f.name,
      icon: artOf(f.entry),
      thumb: f.thumb,
      open: () => openDeskFile(wm, f),
    })),
    // (Last, so that it's in the way of none that were there.)
    { ...switchApp(theme.look), open: switchLook },
  ];
  const ids = icons.map((i) => i.id);
  const grid = gridOf(theme.look, area);
  const cols = Math.max(1, Math.floor((area.w - grid.x0) / grid.w));
  const rows = Math.max(1, Math.floor((area.h - grid.y0) / grid.h));
  const byPlace = (l: Layout) =>
    [...ids].sort((a, b) => l[a].c - l[b].c || l[a].r - l[b].r);
  const placedNow = arrange(ids, savedIcons ?? {}, cols, rows);
  // Auto Arrange packs them, keeping their order.
  const layout = auto ? arrange(byPlace(placedNow), {}, cols, rows) : placedNow;
  const persist = (icons: Layout, autoOn: boolean) => {
    setSavedIcons(icons);
    setAuto(autoOn);
    void saveSettings("desktop", { icons, auto: autoOn }).then((ok) => {
      if (!ok) log("shell", "the desktop's icons couldn't be saved");
    });
  };
  /** Arrange Icons: the icons in `order`, down then across from the top left. */
  const arrangeBy = (name: string, order: string[]) => {
    log("shell", `icons arranged by ${name}`);
    persist(arrange(order, {}, cols, rows), false);
  };
  const titleOf = (id: string) => icons.find((i) => i.id === id)?.title ?? id;
  const byTitle = (a: string, b: string) => {
    const [x, y] = [titleOf(a).toLowerCase(), titleOf(b).toLowerCase()];
    return x < y ? -1 : x > y ? 1 : 0;
  };
  const typeRank = (id: string) =>
    id.startsWith("file-")
      ? 3
      : id.startsWith("drive-")
        ? 2
        : id === "pipes" || id === "pipes-rt"
          ? 1
          : 0;

  // ---- The Recycle Bin, and what's done with the Desktop folder's files

  const openBin = () => {
    const dir = binFiles();
    if (dir !== null) wm.open("files", dir);
  };
  const fileOf = (id: string): DeskFile | undefined =>
    id.startsWith("file-")
      ? deskFiles.find((f) => `file-${f.name}` === id)
      : undefined;
  /** The files of these icons (the others aren't files). */
  const filesOf = (ids: string[]): DeskFile[] =>
    ids.flatMap((k) => fileOf(k) ?? []);
  /** The icons a menu or a drop is about: the selected ones, if `id` is one of them; else it alone. */
  const meant = (id: string): string[] =>
    selected.has(id) ? ids.filter((k) => selected.has(k)) : [id];
  const fail = (title: string) => (e: unknown) =>
    showError(wm, title, e instanceof Error ? e.message : String(e));
  /** Deletes these files: to the Recycle Bin, as Windows 95 asks, where they can go there; else for good, if that's what's wanted. */
  const deleteFiles = async (list: DeskFile[]): Promise<void> => {
    if (list.length === 0) return;
    const many = list.length > 1;
    const title = many ? "Confirm Multiple File Delete" : "Confirm File Delete";
    const what = many ? `these ${list.length} items` : `'${list[0].name}'`;
    try {
      if (
        (await Promise.all(list.map((f) => binnable(f.path)))).every((b) => b)
      ) {
        if (
          (await askQuestion(
            wm,
            title,
            `Are you sure you want to send ${what} to the Recycle Bin?`,
            ["&Yes", "&No"],
          )) !== "&Yes"
        )
          return;
        for (const f of list) await recycle(f.path);
        log(
          "shell",
          `sent ${list.map((f) => f.path).join(", ")} to the Recycle Bin`,
        );
      } else {
        if (
          (await askQuestion(
            wm,
            title,
            `Are you sure you want to delete ${what}?\nWhat is deleted can't be brought back.`,
            ["&Yes", "&No"],
            "warning",
          )) !== "&Yes"
        )
          return;
        for (const f of list) await sessionFiles().remove(f.path);
        log("shell", `deleted ${list.map((f) => f.path).join(", ")}`);
      }
    } catch (e) {
      fail(title)(e);
    }
  };
  const emptyTheBin = async (): Promise<void> => {
    if (
      (await askQuestion(
        wm,
        "Confirm Multiple File Delete",
        "Are you sure you want to delete everything in the Recycle Bin?",
        ["&Yes", "&No"],
      )) !== "&Yes"
    )
      return;
    emptyBin().then(
      () => log("shell", "emptied the Recycle Bin"),
      fail("Recycle Bin"),
    );
  };
  /** Paste: what was cut or copied, moved or copied into the Desktop folder (beside what's there, under another name, if it's taken). */
  const pasteFiles = async (): Promise<void> => {
    const clip = fileClipboard.current;
    const user = currentUser();
    if (clip === null || user === null) return;
    const to = join(user.home, "Desktop");
    if (clip.cut) fileClipboard.current = null;
    const files = sessionFiles();
    try {
      for (const p of clip.paths) {
        if (clip.cut && dirname(p) === to) continue;
        const target = await files.freeName(to, basename(p));
        if (clip.cut) await files.move(p, target);
        else await files.copy(p, target);
      }
      log(
        "shell",
        `${clip.cut ? "moved" : "copied"} ${clip.paths.join(", ")} to ${to}`,
      );
    } catch (e) {
      fail("Paste")(e);
    }
  };
  placeIconRef.current = (name, x, y) => {
    if (auto) return;
    const c = Math.floor((x - grid.x0) / grid.w);
    const r = Math.floor((y - grid.y0) / grid.h);
    if (c < 0 || r < 0 || c >= cols || r >= rows) return;
    const id = `file-${name}`;
    if (ids.some((k) => k !== id && layout[k].c === c && layout[k].r === r))
      return;
    persist({ ...savedIcons, ...layout, [id]: { c, r } }, auto);
  };
  /**
   * The selected icons dropped (`id` the one dragged, by `dx`, `dy`): each
   * moves by the same number of cells, as near the drop as keeps them all on
   * the screen; icons that were in their way take the cells they left (or
   * the first free ones). Then where they all are is saved.
   */
  const dropIcons = (id: string, dx: number, dy: number) => {
    const moving = selected.has(id) ? ids.filter((k) => selected.has(k)) : [id];
    const from = layout[id];
    let dc = Math.round((from.c * grid.w + dx) / grid.w) - from.c;
    let dr = Math.round((from.r * grid.h + dy) / grid.h) - from.r;
    for (const k of moving) {
      dc = Math.min(cols - 1 - layout[k].c, Math.max(-layout[k].c, dc));
      dr = Math.min(rows - 1 - layout[k].r, Math.max(-layout[k].r, dr));
    }
    if (dc === 0 && dr === 0) return;
    // Dropped on the Recycle Bin: the files among them are deleted (the rest stay where they were).
    const onto = { c: from.c + dc, r: from.r + dr };
    const binAt = layout.recycle;
    if (
      binAt !== undefined &&
      id !== "recycle" &&
      onto.c === binAt.c &&
      onto.r === binAt.r
    ) {
      void deleteFiles(filesOf(moving));
      return;
    }
    const key = (p: Cell) => `${p.c},${p.r}`;
    const next: Layout = { ...savedIcons, ...layout };
    const targets = new Set<string>();
    for (const k of moving) {
      next[k] = { c: layout[k].c + dc, r: layout[k].r + dr };
      targets.add(key(next[k]));
    }
    const vacated = moving
      .map((k) => layout[k])
      .filter((p) => !targets.has(key(p)));
    for (const k of ids.filter(
      (k) => !moving.includes(k) && targets.has(key(layout[k])),
    )) {
      const to = vacated.shift();
      // No cell left behind for it: arrange() gives it the first free one.
      if (to === undefined) delete next[k];
      else next[k] = to;
    }
    const placed = { ...savedIcons, ...arrange(ids, next, cols, rows) };
    log(
      "shell",
      `${moving.length === 1 ? `icon ${id}` : `${moving.length} icons`} moved ${dc} column${Math.abs(dc) === 1 ? "" : "s"}, ${dr} row${Math.abs(dr) === 1 ? "" : "s"}`,
    );
    persist(placed, auto);
  };
  const iconEvents: IconEvents = {
    // Windows' rules: Ctrl toggles one, Shift selects the range from the anchor (Ctrl+Shift adds it), a plain press on an
    // unselected icon selects only it; on a selected one it waits for the release (it may start dragging them all).
    press: (id, e) => {
      setFocusIcon(id);
      if (
        e.shiftKey &&
        anchor.current !== null &&
        ids.includes(anchor.current)
      ) {
        const [a, b] = [ids.indexOf(anchor.current), ids.indexOf(id)].sort(
          (m, n) => m - n,
        );
        const next = new Set(e.ctrlKey ? selected : []);
        for (const k of ids.slice(a, b + 1)) next.add(k);
        setSelected(next);
        return;
      }
      anchor.current = id;
      if (e.ctrlKey) {
        const next = new Set(selected);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        setSelected(next);
      } else if (!selected.has(id)) setSelected(new Set([id]));
    },
    release: (id, e) => {
      if (
        !e.ctrlKey &&
        !e.shiftKey &&
        (selected.size !== 1 || !selected.has(id))
      )
        setSelected(new Set([id]));
    },
    dragging: (id, dx, dy) => {
      for (const [k, b] of iconBoxes)
        if (selected.has(id) ? selected.has(k) : k === id) nudge(b, dx, dy);
    },
    drop: dropIcons,
    open: (id) => icons.find((i) => i.id === id)?.open(),
    context: (id, x, y) => {
      setMenuOpen(false);
      setTray(null);
      setDeskMenu(null);
      setIconMenu({ id, x, y });
    },
    boxes: iconBoxes,
  };

  // Popups (menus) go when the focus leaves the window they're in: the app is asked to close them.
  useEffect(() => {
    const focusRoot =
      state.focus === null ? undefined : rootOf(state.wins, state.focus);
    for (const w of state.wins)
      if (w.kind === "popup" && rootOf(state.wins, w.id) !== focusRoot)
        dismissPopup(state.wins, w);
  }, [state.focus]);
  // ...and on a press anywhere outside them (a press in a submenu keeps its menu: in any of an app's popups, its others stay).
  const pressed = (e: PointerEvent) => {
    const popups = state.wins.filter(
      (w) => w.kind === "popup" && isShown(state.wins, w),
    );
    const inside = popups
      .filter(
        (w) => e.x >= w.x && e.y >= w.y && e.x < w.x + w.w && e.y < w.y + w.h,
      )
      .map((w) => rootOf(state.wins, w.id));
    for (const w of popups)
      if (!inside.includes(rootOf(state.wins, w.id)))
        dismissPopup(state.wins, w);
  };

  // ---- The desktop's right-click menu (Windows 95's) ----
  const closeDesk = () => setDeskMenu(null);
  const DESK_MENU: DropItem[] = [
    {
      label: "Arrange &Icons",
      testID: "desk-arrange",
      submenu: [
        {
          label: "by &Name",
          testID: "desk-by-name",
          onClick: () => arrangeBy("name", [...ids].sort(byTitle)),
        },
        {
          label: "by &Type",
          testID: "desk-by-type",
          onClick: () =>
            arrangeBy(
              "type",
              [...ids].sort(
                (a, b) => typeRank(a) - typeRank(b) || byTitle(a, b),
              ),
            ),
        },
        { separator: true, label: "" },
        {
          label: "&Auto Arrange",
          testID: "desk-auto",
          checked: auto,
          onClick: () =>
            persist(
              auto ? layout : arrange(byPlace(layout), {}, cols, rows),
              !auto,
            ),
        },
      ],
    },
    {
      label: "Line &up Icons",
      testID: "desk-lineup",
      onClick: () => persist(layout, auto),
    },
    { separator: true, label: "" },
    {
      label: "&Paste",
      testID: "desk-paste",
      disabled: fileClipboard.current === null,
      onClick: () => void pasteFiles(),
    },
    { label: "Paste &Shortcut", disabled: true },
    { separator: true, label: "" },
    {
      label: "Ne&w",
      testID: "desk-new",
      submenu: [
        { label: "&Folder", disabled: true },
        { label: "&Shortcut", disabled: true },
        { separator: true, label: "" },
        {
          label: "&Text Document",
          testID: "desk-new-text",
          onClick: () => wm.open("notes"),
        },
      ],
    },
    { separator: true, label: "" },
    {
      label: "P&roperties",
      testID: "desk-properties",
      onClick: () => wm.open("display"),
    },
  ];
  const deskH = aero
    ? aeroMenuHeight(DESK_MENU)
    : itemTop(DESK_MENU, DESK_MENU.length) + 3;
  const deskPick = (it: DropItem) => {
    closeDesk();
    if (it.onClick) it.onClick();
  };

  // A drive's.
  const line: DropItem = { separator: true, label: "" };
  const drive =
    iconMenu === null || !iconMenu.id.startsWith("drive-")
      ? undefined
      : drives.find((d) => `drive-${d.name}` === iconMenu.id);
  const menuFile = iconMenu === null ? undefined : fileOf(iconMenu.id);
  const menuIcon =
    iconMenu === null ? undefined : icons.find((i) => i.id === iconMenu.id);
  const DRIVE_MENU: DropItem[] =
    menuIcon === undefined
      ? []
      : menuIcon.id === "recycle"
        ? [
            { label: "&Open", testID: "recycle-open", onClick: openBin },
            line,
            {
              label: "Empty Recycle &Bin",
              testID: "recycle-empty",
              disabled: !binFull,
              onClick: () => void emptyTheBin(),
            },
          ]
        : menuFile !== undefined
          ? [
              {
                label: "&Open",
                testID: "file-open",
                onClick: () =>
                  meant(menuIcon.id).forEach((k) =>
                    icons.find((i) => i.id === k)?.open(),
                  ),
              },
              line,
              {
                label: "Cu&t",
                testID: "file-cut",
                onClick: () =>
                  (fileClipboard.current = {
                    paths: filesOf(meant(menuIcon.id)).map((f) => f.path),
                    cut: true,
                  }),
              },
              {
                label: "&Copy",
                testID: "file-copy",
                onClick: () =>
                  (fileClipboard.current = {
                    paths: filesOf(meant(menuIcon.id)).map((f) => f.path),
                    cut: false,
                  }),
              },
              line,
              {
                label: "&Delete",
                testID: "file-delete",
                onClick: () => void deleteFiles(filesOf(meant(menuIcon.id))),
              },
            ]
          : drive === undefined
            ? [{ label: "&Open", testID: "icon-open", onClick: menuIcon.open }]
            : [
                {
                  label: "&Open",
                  testID: "drive-open",
                  onClick: () => void openDrive(wm, drive),
                },
                { separator: true, label: "" },
                drive.mounted === null
                  ? {
                      label: "&Mount",
                      testID: "drive-mount",
                      onClick: () =>
                        void mountDrive(drive).catch((e: unknown) =>
                          showError(
                            wm,
                            driveTitle(drive),
                            `${driveTitle(drive)} can't be mounted.\n${e instanceof Error ? e.message : String(e)}`,
                          ),
                        ),
                    }
                  : {
                      label: "Un&mount",
                      testID: "drive-unmount",
                      onClick: () => void closeDrive(wm, drive),
                    },
              ];
  const driveH = aero
    ? aeroMenuHeight(DRIVE_MENU)
    : itemTop(DRIVE_MENU, DRIVE_MENU.length) + 3;

  // A keyboard's volume keys: the master volume a step (a twentieth) up or down, or muted.
  const volumeKey = (code: string): void => {
    const m = defaultMixer();
    if (m === null) return;
    if (code === "AudioVolumeMute") m.setVolume(m.volume, !m.muted);
    else
      m.setVolume(
        Math.max(
          0,
          Math.min(
            1,
            Math.round(
              (m.volume + (code === "AudioVolumeUp" ? 0.05 : -0.05)) * 20,
            ) / 20,
          ),
        ),
        false,
      );
  };
  /** Meta is held, and nothing was done with it yet. */
  const metaAlone = useRef(false);
  /** The keys that are down and the desktop's: their release is, too. */
  const taken = useRef(new Set<string>());
  /** Meta and an arrow: the active window to a half of the desktop, all of it, back, or away. */
  const arrow = (key: string): void => {
    const w = state.wins.find((x) => x.id === state.focus);
    if (w === undefined) return;
    const to = arrowed(key, w.maximized ? "maximized" : w.tiled);
    if (to === undefined) wm.minimize(w.id);
    else if (canArrange(w)) wm.arrange(w.id, to);
  };
  const menus = deskMenu !== null || iconMenu !== null || menuOpen;
  // Meta and Ctrl+Alt are the desktop's: no window hears of keys with them. (What's over all of it takes the keys itself.)
  const onKeyDownCapture = (e: KeyEvent) => {
    taken.current.delete(e.code);
    if (saver !== false || ending !== null) return;
    const switching = aero && useSwitching.getState().now !== null;
    if (e.key === "Meta") metaAlone.current = true;
    else if (aero && e.key === "Tab" && (e.altKey || e.metaKey)) {
      // Alt+Tab, and Flip 3D: until Alt or Meta comes up.
      metaAlone.current = false;
      setMenuOpen(false);
      if (switching) stepSwitching(e.shiftKey ? -1 : 1);
      else startSwitching(state, e.metaKey, e.shiftKey);
    } else if (switching && e.key === "Escape") stopSwitching(null);
    else if (switching && e.key.startsWith("Arrow"))
      stepSwitching(e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1);
    else if (e.metaKey) {
      metaAlone.current = false;
      if (e.key.startsWith("Arrow")) arrow(e.key);
      else if (e.code === "Space") nextKeyboard();
      else if (aero && e.code === "KeyD") toggleDesktop(wm);
      else if (aero && e.code === "KeyE") wm.open("files");
    } else if (e.ctrlKey && e.altKey) {
      if (e.code === "KeyT") wm.open("terminal");
      else if (e.code === "KeyB" && hasUserland()) wm.open("bash");
    } else if (aero && menuOpen && startKey(e)) {
      // (The start menu's search field has it.)
    } else if (e.key === "Escape" && menus) {
      setDeskMenu(null);
      setIconMenu(null);
      setMenuOpen(false);
    } else return;
    taken.current.add(e.code);
    e.stopPropagation();
  };
  const onKeyUpCapture = (e: KeyEvent) => {
    if ((e.key === "Alt" || e.key === "Meta") && aero) {
      if (useSwitching.getState().now !== null) stopSwitching(wm);
    }
    if (!taken.current.delete(e.code)) return;
    if (e.key === "Meta" && metaAlone.current) setMenuOpen((o) => !o);
    if (e.key === "Meta") metaAlone.current = false;
    e.stopPropagation();
  };
  const onKeyDown = (e: KeyEvent) => {
    // Shortcuts that work wherever the focus is (windows stop the keys they use).
    if (e.ctrlKey && e.code === "Space") setMenuOpen((o) => !o);
    else if (
      e.code === "AudioVolumeUp" ||
      e.code === "AudioVolumeDown" ||
      e.code === "AudioVolumeMute"
    )
      volumeKey(e.code);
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
            setTray(null);
            setDeskMenu(null);
            setIconMenu(null);
          }}
          keepFocus
          onKeyDown={onKeyDown}
          onKeyDownCapture={onKeyDownCapture}
          onKeyUpCapture={onKeyUpCapture}
          onMouseDownCapture={pressed}
        >
          <View
            testID="desktop"
            style={{ flexGrow: 1, backgroundGradient: theme.wallpaper.colors }}
          >
            {patternTile !== null ? (
              <View
                image={patternTile}
                imageTile
                style={{
                  position: "absolute",
                  left: 0,
                  top: 0,
                  right: 0,
                  bottom: 0,
                }}
              />
            ) : null}
            <WallpaperArt width={width} height={height} />
            {theme.wallpaper.image !== undefined ? (
              theme.wallpaper.tile ? (
                <View
                  image={theme.wallpaper.image}
                  imageTile
                  style={{
                    position: "absolute",
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                  }}
                />
              ) : (
                <View
                  image={theme.wallpaper.image}
                  style={{
                    position: "absolute",
                    left: Math.floor(
                      (area.w - theme.wallpaper.image.width) / 2,
                    ),
                    top: Math.floor(
                      (area.h - theme.wallpaper.image.height) / 2,
                    ),
                    width: theme.wallpaper.image.width,
                    height: theme.wallpaper.image.height,
                  }}
                />
              )
            ) : null}
            {classic || aero ? null : (
              <View
                style={{
                  position: "absolute",
                  right: 36,
                  bottom: 24,
                  alignItems: "end",
                }}
              >
                <Text
                  style={{
                    fontSize: 44,
                    fontWeight: "bold",
                    color: mix(theme.wallpaper.colors[1], 0xffffff, 0.14),
                  }}
                >
                  TypeScriptOS
                </Text>
                <Text
                  style={{
                    color: mix(theme.wallpaper.colors[1], 0xffffff, 0.22),
                  }}
                >
                  TypeScript, all the way down
                </Text>
              </View>
            )}
            <RubberBand
              ids={ids}
              selected={selected}
              setSelected={setSelected}
              onContext={(x, y) => {
                setMenuOpen(false);
                setTray(null);
                setIconMenu(null);
                setDeskSub(-1);
                setDeskMenu({ x, y });
              }}
            >
              {savedIcons === null
                ? null
                : icons.map((ic) => (
                    <DesktopIcon
                      key={ic.id}
                      id={ic.id}
                      title={ic.title}
                      icon={ic.icon}
                      thumb={ic.thumb}
                      cellW={grid.w}
                      x={grid.x0 + layout[ic.id].c * grid.w}
                      y={grid.y0 + layout[ic.id].r * grid.h}
                      selected={selected.has(ic.id)}
                      focused={focusIcon === ic.id}
                      on={iconEvents}
                    />
                  ))}
            </RubberBand>
            {/* (Under the windows: the one that's peeked at is over the others' outlines.) */}
            {aero ? <PeekPanes state={state} /> : null}
            {/* Minimized windows stay mounted (hidden), so their apps keep their state. */}
            {state.wins.flatMap((w) => {
              const window = (
                <Window
                  key={w.id}
                  win={w}
                  active={state.focus === w.id}
                  areaW={area.w}
                  areaH={area.h}
                  shown={isShown(state.wins, w)}
                  blocked={blockerOf(state.wins, w.id) !== null}
                  flash={
                    state.flash !== null && state.flash.id === w.id
                      ? state.flash.n
                      : 0
                  }
                />
              );
              // (The one that's dragged is the active one: it's over the outline.)
              return state.focus === w.id
                ? [<SnapPreview key="snap" />, window]
                : [window];
            })}
            {aero ? <Ghosts /> : null}
          </View>
          {whole ? null : aero ? (
            <AeroTaskbar state={state} wm={wm} width={width}>
              <Tray open={tray} setOpen={setTray} wm={wm} />
            </AeroTaskbar>
          ) : (
            <Taskbar
              state={state}
              menuOpen={menuOpen}
              toggleMenu={() => setMenuOpen((o) => !o)}
              wm={wm}
              tray={tray}
              setTray={setTray}
            />
          )}
          <TrayFlyout
            open={tray}
            close={() => setTray(null)}
            wm={wm}
            bottom={taskbarHeight(theme.look)}
          />
          {menuOpen && aero ? (
            <AeroStartMenu
              wm={wm}
              close={() => setMenuOpen(false)}
              onEnd={(what) => {
                setMenuOpen(false);
                onEnd(what);
              }}
              openFile={(f) => openDeskFile(wm, f)}
            />
          ) : menuOpen ? (
            <StartMenu
              open={(id) => wm.open(id)}
              close={() => setMenuOpen(false)}
              wm={wm}
            />
          ) : null}
          {aero && !whole ? (
            <StartOrb open={menuOpen} toggle={() => setMenuOpen((o) => !o)} />
          ) : null}
          {aero ? (
            <Switcher
              state={state}
              wm={wm}
              width={width}
              height={area.h}
              screenH={height}
            />
          ) : null}
          {deskMenu !== null && aero ? (
            <AeroContextMenu
              testID="desk-menu"
              items={DESK_MENU}
              x={Math.min(deskMenu.x, width - AERO_MENU_W)}
              y={Math.max(0, Math.min(deskMenu.y, height - deskH))}
              screenW={width}
              sub={deskSub}
              setSub={setDeskSub}
              onPick={deskPick}
            />
          ) : deskMenu !== null ? (
            <>
              {(() => {
                const left = Math.max(
                  0,
                  Math.min(deskMenu.x, width - Math.max(deskW, 120)),
                );
                const top = Math.max(0, Math.min(deskMenu.y, height - deskH));
                const sub = deskSub >= 0 ? DESK_MENU[deskSub] : undefined;
                const subLeft =
                  left + deskW - 3 + 120 > width
                    ? Math.max(0, left - 117)
                    : left + deskW - 3;
                return (
                  <>
                    <View
                      testID="desk-menu"
                      style={{ position: "absolute", left, top, ...MENU_TEXT }}
                    >
                      <Dropdown
                        items={DESK_MENU}
                        onPick={deskPick}
                        onHelp={() => {}}
                        sub={deskSub}
                        setSub={setDeskSub}
                        onWidth={setDeskW}
                      />
                    </View>
                    {sub?.submenu && deskW > 0 ? (
                      <View
                        key={deskSub}
                        testID="desk-submenu"
                        style={{
                          position: "absolute",
                          left: subLeft,
                          top: top + itemTop(DESK_MENU, deskSub) - 3,
                          ...MENU_TEXT,
                        }}
                      >
                        <Dropdown
                          items={sub.submenu}
                          onPick={deskPick}
                          onHelp={() => {}}
                        />
                      </View>
                    ) : null}
                  </>
                );
              })()}
            </>
          ) : null}
          {iconMenu !== null && DRIVE_MENU.length > 0 && aero ? (
            <AeroContextMenu
              testID={drive !== undefined ? "drive-menu" : "icon-menu"}
              items={DRIVE_MENU}
              x={Math.min(iconMenu.x, width - AERO_MENU_W)}
              y={Math.max(0, Math.min(iconMenu.y, height - driveH))}
              screenW={width}
              sub={-1}
              setSub={() => {}}
              onPick={(it) => {
                setIconMenu(null);
                it.onClick?.();
              }}
            />
          ) : iconMenu !== null && DRIVE_MENU.length > 0 ? (
            <View
              testID={drive !== undefined ? "drive-menu" : "icon-menu"}
              style={{
                position: "absolute",
                left: Math.max(0, Math.min(iconMenu.x, width - 120)),
                top: Math.max(0, Math.min(iconMenu.y, height - driveH)),
                ...MENU_TEXT,
              }}
            >
              <Dropdown
                items={DRIVE_MENU}
                onPick={(it) => {
                  setIconMenu(null);
                  it.onClick?.();
                }}
                onHelp={() => {}}
              />
            </View>
          ) : null}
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
          {saver !== false ? (
            <Screensaver
              width={width}
              height={height}
              kind={saver}
              onExit={() => setSaver(false)}
            />
          ) : null}
        </View>
      </WMContext.Provider>
    </ThemeContext.Provider>
  );
}
