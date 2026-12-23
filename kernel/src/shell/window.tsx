// A window: a title bar to drag (to the desktop's edges, too: snap.ts;
// double-click maximizes), minimize, maximize and close buttons, a grip to
// resize, and the app inside. Pressing anywhere in it raises and focuses it. A
// dialog's title bar has only a close button, and it has no grip; a popup (a
// menu) is only what the app draws.
// While a modal dialog blocks it, a window is veiled in grey, and a press
// on it dings and flashes the dialog's title bar.
import {
  createContext,
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Text, View, nudge } from "@/react-fb";
import type { PointerEvent } from "@/react-fb";
import { app } from "./app-list";
import { AppIcon, Button } from "./ui";
import {
  AgentApp,
  AgentWindow,
  LocalApp,
  WaylandApp,
  askToClose,
} from "./agent-app";
import { clearInterval, setInterval } from "@/globals";
import { useClassic, useTheme, useColors } from "./theme";
import type { Look } from "./theme";
import * as fluent from "./fluent";
import { useWindowMotion } from "./aero/animate";
import * as glass from "./aero/glass";
import {
  AeroTitleBar,
  FrameLights,
  clientStyle,
  frameStyle,
} from "./aero/titlebar";
import { Shake, shaken } from "./aero/shake";
import { peekedThrough, usePeek, windowBox } from "./aero/windows";
import type { Arrangement, Win } from "./wm";
import { placeOf, useWM } from "./wm";
import { LOOSE, dragTo, showSnap, snapAt } from "./snap";

export const TITLE_H = 30;

/** The content area of a w x h window (maximized or not) in a look: the frame and title bar take the rest. */
export function contentSize(
  look: Look,
  max: boolean,
  w: number,
  h: number,
): { w: number; h: number } {
  if (look === "modern") return fluent.contentSize(max, w, h);
  if (look === "aero") return glass.contentSize(max, w, h);
  return look === "classic"
    ? { w: w - 8, h: h - 8 - CLASSIC_TITLE_H - 2 }
    : { w: w - 10, h: h - TITLE_H - 6 };
}
const CLASSIC_TITLE_H = 20;

/** The window that has a w x h content area (contentSize's inverse, not maximized). */
export function frameSize(
  look: Look,
  w: number,
  h: number,
): { w: number; h: number } {
  if (look === "modern") return fluent.frameSize(w, h);
  if (look === "aero") return glass.frameSize(w, h);
  return look === "classic"
    ? { w: w + 8, h: h + 8 + CLASSIC_TITLE_H + 2 }
    : { w: w + 10, h: h + TITLE_H + 6 };
}

/** What a window's decorations depend on. */
type Decorated = Pick<Win, "kind" | "frameless" | "fullscreen">;

/** What the frame of a window that draws its own title bar takes, on each side. */
function border(look: Look): number {
  return look === "modern" ? fluent.BORDER : look === "classic" ? 4 : 1;
}
/** The content area of a w x h window, as it's decorated (maximized or not). */
export function contentOf(
  look: Look,
  win: Decorated,
  max: boolean,
  w: number,
  h: number,
): { w: number; h: number } {
  if (win.kind === "popup" || win.fullscreen === true) return { w, h };
  if (win.frameless !== true) return contentSize(look, max, w, h);
  const b = max ? 0 : border(look);
  return { w: w - 2 * b, h: h - 2 * b };
}
/** contentOf's inverse, for a window that's not maximized. */
export function frameOf(
  look: Look,
  win: Decorated,
  w: number,
  h: number,
): { w: number; h: number } {
  if (win.kind === "popup" || win.fullscreen === true) return { w, h };
  if (win.frameless !== true) return frameSize(look, w, h);
  return { w: w + 2 * border(look), h: h + 2 * border(look) };
}

/** Whether a window is the size its app says (it has no grip, and can't be maximized). */
export const isFixed = (win: Win): boolean =>
  app(win.app).fixed === true || !(win.resizable ?? win.kind !== "dialog");
/** Whether a window can be maximized and tiled. */
export const canArrange = (win: Win): boolean =>
  win.kind === "normal" &&
  win.owner === null &&
  win.fullscreen !== true &&
  !isFixed(win);

/**
 * A drag in progress: where the pointer and the window started, and (moving) where the window is shown and what it'll
 * be when it's let go there. A window that's arranged is dragged a little before it's loose.
 */
type Drag = {
  mode: "move" | "resize";
  mx: number;
  my: number;
  x: number;
  y: number;
  w: number;
  h: number;
  loose: boolean;
  to: { x: number; y: number } | null;
  snap: Arrangement;
  /** Whether it's being shaken (the aero look's windows). */
  shake: Shake | null;
};

/** A window's being dragged, for what's in it (a Wayland client's own title bar): from a press at (x, y) on. */
export type Dragging = {
  begin(mode: "move" | "resize", x: number, y: number): void;
  follow(e: PointerEvent): void;
  stop(): void;
};
export const DragContext = createContext<Dragging | null>(null);

// The classic caption buttons' glyphs, pixel for pixel as Windows 95 draws
// them (Marlett at caption size): where each sits in the 12x10 inside of a
// 16x14 button, and its rows.
const CAPTION_GLYPHS: Record<string, { x: number; y: number; rows: string[] }> =
  {
    min: { x: 2, y: 7, rows: ["######", "######"] },
    max: {
      x: 1,
      y: 0,
      rows: [
        "#########",
        "#########",
        "#.......#",
        "#.......#",
        "#.......#",
        "#.......#",
        "#.......#",
        "#.......#",
        "#########",
      ],
    },
    restore: {
      x: 1,
      y: 0,
      rows: [
        "..######",
        "..######",
        "..#....#",
        "######.#",
        "######.#",
        "#....###",
        "#....#",
        "#....#",
        "######",
      ],
    },
    close: {
      x: 2,
      y: 1,
      rows: [
        "##....##",
        ".##..##.",
        "..####..",
        "...##...",
        "..####..",
        ".##..##.",
        "##....##",
      ],
    },
  };

/** A glyph's rows as one box per run of pixels: black, or (disabled) gray embossed with white. */
export function PixelGlyph({
  name,
  shift,
  disabled,
}: {
  name: string;
  shift: number;
  disabled?: boolean;
}) {
  const g = CAPTION_GLYPHS[name];
  const runs: { x: number; y: number; w: number }[] = [];
  g.rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] !== "#") continue;
      const start = x;
      while (row[x + 1] === "#") x++;
      runs.push({ x: start, y, w: x - start + 1 });
    }
  });
  const draw = (d: number, color: number) =>
    runs.map((r, i) => (
      <View
        key={`${d}:${i}`}
        style={{
          position: "absolute",
          left: g.x + r.x + shift + d,
          top: g.y + r.y + shift + d,
          width: r.w,
          height: 1,
          backgroundColor: color,
        }}
      />
    ));
  return (
    <View style={{ width: 12, height: 10 }}>
      {disabled ? draw(1, 0xffffff) : null}
      {draw(0, disabled ? 0x808080 : 0x000000)}
    </View>
  );
}

/** A Windows 95 caption button: 16x14, raised, its glyph pushed in a pixel while pressed (grayed out when disabled). */
function CaptionButton({
  glyph,
  onClick,
  testID,
  disabled,
}: {
  glyph: string;
  onClick: () => void;
  testID: string;
  disabled?: boolean;
}) {
  const C = useColors();
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const pressed = down && hover && !disabled;
  return (
    <View
      testID={testID}
      style={{
        width: 16,
        height: 14,
        backgroundColor: C.base,
        bevel: pressed ? "pressed" : "window",
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        if (e.button === 0) setDown(true);
      }}
      onMouseUp={() => setDown(false)}
      onClick={() => !disabled && onClick()}
    >
      <PixelGlyph name={glyph} shift={pressed ? 1 : 0} disabled={disabled} />
    </View>
  );
}

function TitleButton({
  glyph,
  onClick,
  danger,
  testID,
}: {
  glyph: string;
  onClick: () => void;
  danger?: boolean;
  testID: string;
}) {
  const C = useColors();
  return (
    <Button
      testID={testID}
      onClick={onClick}
      hoverColor={danger ? C.red : C.surface2}
      style={{
        width: 26,
        height: 22,
        paddingX: 0,
        paddingY: 0,
        borderRadius: 6,
      }}
    >
      <Text style={{ fontSize: 15 }}>{glyph}</Text>
    </Button>
  );
}

/** An app's content, which only re-renders when its window's size does (or the theme, through context). */
const AppContent = memo(function AppContent({
  id,
  appId,
  arg,
  width,
  height,
  active,
}: {
  id: number;
  appId: string;
  arg?: string;
  width: number;
  height: number;
  active: boolean;
}) {
  const a = app(appId);
  // An app in an agent of its own: its content is the surface it draws into.
  if (a.agent === true)
    return (
      <AgentApp
        id={id}
        appId={appId}
        arg={arg}
        width={width}
        height={height}
        active={active}
      />
    );
  const Component = a.component;
  return (
    <LocalApp id={id} appId={appId}>
      <Component id={id} arg={arg} width={width} height={height} />
    </LocalApp>
  );
});

// Props are plain values, so memo can tell when nothing changed: a window
// re-renders only when it changes, not when another one moves (or the theme
// does). areaW x areaH is the desktop. `shown`: its top-level window isn't
// minimized; `blocked`: a modal dialog blocks it; `flash` counts the
// flashes asked for it (a new one starts the title bar flashing).
type Props = {
  win: Win;
  active: boolean;
  areaW: number;
  areaH: number;
  shown: boolean;
  blocked: boolean;
  flash: number;
};

/** How many times a flashing title bar changes, and how often. */
const FLASH_TOGGLES = 8;
const FLASH_MS = 70;

/** Whether the title bar looks active: `active`, inverted on every other step while it flashes. */
function useFlashing(active: boolean, flash: number): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (flash === 0) return;
    let n = 0;
    setOn(true);
    const t = setInterval(() => {
      n++;
      setOn(n % 2 === 0 && n < FLASH_TOGGLES);
      if (n >= FLASH_TOGGLES) clearInterval(t);
    }, FLASH_MS);
    return () => clearInterval(t);
  }, [flash]);
  return on ? !active : active;
}

function WindowFrame({
  win,
  active: focused,
  areaW,
  areaH,
  shown,
  blocked,
  flash,
}: Props) {
  const C = useColors();
  const wm = useWM();
  const { theme } = useTheme();
  const classic = theme.look === "classic";
  const aero = theme.look === "aero";
  const drag = useRef<Drag | null>(null);
  const active = useFlashing(focused, flash);
  const dialog = win.kind === "dialog";
  const max = win.maximized || win.fullscreen === true;
  const { x, y, w, h } = placeOf(win, areaW, areaH);
  const icon = win.icon ?? app(win.app).icon;
  // A window that fits its content (Minesweeper) has no grip and can't be maximized.
  const fixed = isFixed(win);
  const maximize = () => {
    if (!fixed && !dialog) wm.maximize(win.id);
  };
  const inner = contentOf(theme.look, win, max, w, h);
  // Only apps in agents get `active` (the window manager's state goes to them as messages).
  // An owned window shows what its app draws for it.
  const content =
    win.owner !== null ? (
      <AgentWindow
        win={win}
        width={inner.w}
        height={inner.h}
        active={focused}
        shown={shown}
      />
    ) : app(win.app).wayland === true ? (
      <WaylandApp id={win.id} arg={win.arg ?? ""}>
        <AgentWindow
          win={win}
          width={inner.w}
          height={inner.h}
          active={focused}
          shown={shown}
        />
      </WaylandApp>
    ) : (
      <AppContent
        id={win.id}
        appId={win.app}
        arg={win.arg}
        width={inner.w}
        height={inner.h}
        active={app(win.app).agent === true && focused}
      />
    );
  // An app's own window (a dialog) closes when the app says so.
  const close = () => {
    if (!askToClose(wm.state().wins, win)) wm.close(win.id);
  };

  const begin = (mode: Drag["mode"], mx: number, my: number) => {
    if (win.fullscreen === true || (mode === "resize" && max)) return;
    drag.current = {
      mode,
      mx,
      my,
      x,
      y,
      w,
      h,
      loose: !max && win.tiled === null,
      to: null,
      snap: null,
      shake: aero && mode === "move" ? new Shake(mx) : null,
    };
  };
  // A press on a caption button drags nothing.
  const start = (mode: Drag["mode"]) => (e: PointerEvent) => {
    if (e.button === 0 && !onButton.current) begin(mode, e.x, e.y);
    onButton.current = false;
  };
  const onButton = useRef(false);
  const captions = {
    onMouseDown: () => void (onButton.current = true),
    onDoubleClick: (e: PointerEvent) => e.stopPropagation(),
  };
  // Moving shows the window where the pointer takes it with nudge (no
  // render, no layout: its surface just moves); the window manager hears
  // where it ended up on release, and the nudge goes in the same commit.
  const follow = (e: PointerEvent) => {
    const d = drag.current;
    if (d === null || !(e.buttons & 1)) return;
    if (d.mode === "resize") {
      // (A tiled one's from now on a window there.)
      if (!d.loose)
        wm.arrange(win.id, null, { x: d.x, y: d.y, w: d.w, h: d.h });
      d.loose = true;
      wm.resize(win.id, d.w + e.x - d.mx, d.h + e.y - d.my);
      return;
    }
    if (!d.loose) {
      if (Math.abs(e.x - d.mx) < LOOSE && Math.abs(e.y - d.my) < LOOSE) return;
      // It's as big again as it was, with the pointer as far along its title bar.
      const at = dragTo(
        areaW,
        areaH,
        Math.round(e.x - ((d.mx - d.x) / d.w) * win.w),
        d.y + e.y - d.my,
        win.w,
        win.h,
      );
      drag.current = {
        mode: "move",
        mx: e.x,
        my: e.y,
        ...at,
        w: win.w,
        h: win.h,
        loose: true,
        to: at,
        snap: null,
        shake: d.shake,
      };
      wm.arrange(win.id, null, { ...at, w: win.w, h: win.h });
      return;
    }
    if (d.shake?.moved(e.x)) shaken(wm, win.id);
    d.to = dragTo(areaW, areaH, d.x + e.x - d.mx, d.y + e.y - d.my, d.w, d.h);
    // (Not before it's rendered loose.)
    if (frame.current !== null && w === d.w && h === d.h)
      nudge(frame.current, d.to.x - x, d.to.y - y);
    d.snap = canArrange(win) ? snapAt(e.x, e.y, areaW, areaH) : null;
    showSnap(d.snap, areaW, areaH);
  };
  const stop = () => {
    const d = drag.current;
    if (d === null) return;
    drag.current = null;
    showSnap(null, areaW, areaH);
    if (d.snap !== null) wm.arrange(win.id, d.snap);
    else if (d.to !== null && (d.to.x !== x || d.to.y !== y))
      wm.move(win.id, d.to.x, d.to.y);
    if (frame.current !== null) nudge(frame.current, 0, 0);
  };
  // (Another button's coming up is none of its business.)
  const release = (e: PointerEvent) => {
    if (e.button === 0) stop();
  };
  const frame = useRef<unknown>(null);
  // Aero's windows move, fade and are looked through; others are only shown or hidden.
  const through = usePeek(
    (s) => aero && s.at !== null && peekedThrough(s.at, wm.state().wins, win),
  );
  const hidden = useWindowMotion(
    aero,
    win,
    frame,
    shown,
    { x, y, w, h },
    () => drag.current !== null,
    through,
  );
  useEffect(() => {
    if (aero) windowBox(win.id, frame.current);
  });
  useEffect(() => () => windowBox(win.id, null), []);
  useLayoutEffect(() => {
    const d = drag.current;
    if (frame.current !== null)
      nudge(
        frame.current,
        d !== null && d.to !== null && d.loose ? d.to.x - x : 0,
        d !== null && d.to !== null && d.loose ? d.to.y - y : 0,
      );
  }, [x, y, w, h]);
  useEffect(
    () => () => void (drag.current !== null && showSnap(null, areaW, areaH)),
    [],
  );
  const children = (
    <DragContext.Provider value={{ begin, follow, stop }}>
      {content}
    </DragContext.Provider>
  );
  const focus = () => wm.focus(win.id);

  const tid =
    win.owner === null ? `win-${win.app}` : `win-${win.app}-${win.key}`;
  // Over everything while a modal dialog blocks the window: greys it, and takes the presses.
  const veil = blocked ? (
    <View
      testID={`${tid}-veil`}
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        backgroundColor: 0x808080,
        // (Aero's only takes the presses: Windows 7 doesn't gray what's blocked.)
        backgroundAlpha: theme.look === "aero" ? 0 : 110,
      }}
      keepFocus
      onMouseDown={() => wm.blocked(win.id)}
    />
  ) : null;
  if (win.kind === "popup")
    return (
      <View
        testID={tid}
        hidden={hidden}
        style={{
          position: "absolute",
          left: win.x,
          top: win.y,
          width: w,
          height: h,
        }}
        ref={frame}
        layer
        keepFocus
      >
        {children}
      </View>
    );
  const minimize = () => wm.minimize(win.id);
  // Whatever is around it, what's in a window has the same key: it stays, as the frame changes.
  const grip =
    max || fixed ? null : (
      <View
        testID={`${tid}-grip`}
        style={{
          position: "absolute",
          right: 0,
          bottom: 0,
          width: 16,
          height: 16,
        }}
        onMouseDown={start("resize")}
        onMouseMove={follow}
        onMouseUp={release}
      />
    );
  if (win.fullscreen === true)
    return (
      <View
        testID={tid}
        hidden={hidden}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: w,
          height: h,
          backgroundColor: 0x000000,
        }}
        ref={frame}
        layer
        focusScope
        autoFocus={active}
        onMouseDownCapture={focus}
      >
        <View
          key="content"
          testID={`content-${win.id}`}
          style={{ flexGrow: 1 }}
        >
          {children}
        </View>
        {veil}
      </View>
    );
  if (win.frameless === true)
    return (
      <View
        testID={tid}
        hidden={hidden}
        style={{
          position: "absolute",
          left: x,
          top: y,
          width: w,
          height: h,
          ...(aero
            ? max
              ? { opacity: through ? 0 : 1 }
              : {
                  opacity: through ? 0 : 1,
                  borderWidth: 1,
                  borderColor: 0x000000,
                  borderAlpha: active ? 170 : 110,
                  shadow: active ? glass.SHADOW.active : glass.SHADOW.inactive,
                  shadowLook: active
                    ? glass.SHADOW_LOOK.active
                    : glass.SHADOW_LOOK.inactive,
                }
            : {
                backgroundColor:
                  theme.look === "modern"
                    ? undefined
                    : classic
                      ? C.base
                      : active
                        ? theme.accent
                        : C.surface2,
                bevel: classic && !max ? "window" : undefined,
                frame:
                  theme.look === "modern" && !max ? fluent.FRAME : undefined,
                borderRadius:
                  max || classic ? 0 : theme.look === "modern" ? 8 : 10,
                shadow: max || classic ? 0 : active ? 14 : 6,
                padding: max ? 0 : border(theme.look),
              }),
        }}
        ref={frame}
        layer
        focusScope
        autoFocus={active}
        onMouseDownCapture={focus}
      >
        <View
          key="content"
          testID={`content-${win.id}`}
          style={{ flexGrow: 1, backgroundColor: C.base }}
        >
          {children}
        </View>
        {grip}
        {veil}
      </View>
    );
  const glassTop = win.glassTop ?? 0;
  if (aero)
    return (
      <View
        testID={tid}
        hidden={hidden}
        style={{
          position: "absolute",
          left: x,
          top: y,
          width: w,
          height: h,
          opacity: through ? 0 : 1,
          ...frameStyle(theme, active, max),
        }}
        ref={frame}
        layer
        focusScope
        autoFocus={active}
        onMouseDownCapture={focus}
      >
        {max ? null : (
          <FrameLights active={active} w={w} h={h} glassTop={glassTop} />
        )}
        <AeroTitleBar
          tid={tid}
          title={win.title}
          icon={icon}
          active={active}
          max={max}
          fixed={fixed}
          dialog={dialog}
          bare={glassTop > 0 && win.glassTitled !== true}
          closeOnly={win.closeOnly}
          untitled={win.untitled}
          onMinimize={minimize}
          onMaximize={maximize}
          onClose={close}
          handlers={{
            onMouseDown: start("move"),
            onMouseMove: follow,
            onMouseUp: release,
            onDoubleClick: maximize,
          }}
          captions={captions}
        />
        <View
          key="content"
          testID={`content-${win.id}`}
          style={clientStyle(max, C.base, glassTop)}
          {...(glassTop > 0
            ? {
                // (The glass at its top is the title bar's, too.)
                onMouseDown: (e: PointerEvent) => {
                  if (e.localY < glassTop) start("move")(e);
                },
                onMouseMove: follow,
                onMouseUp: release,
                onDoubleClick: (e: PointerEvent) => {
                  if (e.localY < glassTop) maximize();
                },
              }
            : {})}
        >
          {children}
        </View>
        {grip}
        {veil}
      </View>
    );
  if (classic)
    return (
      <View
        testID={tid}
        hidden={!shown}
        style={{
          position: "absolute",
          left: x,
          top: y,
          width: w,
          height: h,
          backgroundColor: C.base,
          bevel: "window",
          padding: 2,
          gap: 2,
        }}
        ref={frame}
        layer
        focusScope
        autoFocus={active}
        onMouseDownCapture={focus}
      >
        <View
          testID={`${tid}-title`}
          style={{
            height: CLASSIC_TITLE_H,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingLeft: 3,
            paddingRight: 2,
            backgroundColor: active ? theme.accent : 0x808080,
          }}
          onMouseDown={start("move")}
          onMouseMove={follow}
          onMouseUp={release}
          onDoubleClick={maximize}
        >
          {dialog ? null : <AppIcon icon={icon} size={16} />}
          <Text
            numberOfLines={1}
            style={{
              color: active ? 0xffffff : 0xc0c0c0,
              fontWeight: "bold",
              fontSize: 13,
              flexShrink: 1,
            }}
          >
            {win.title}
          </Text>
          <View style={{ flexGrow: 1 }} />
          {/* Minimize and maximize touch, as in Windows 9x; close stands 2 pixels apart. */}
          <View style={{ flexDirection: "row" }} {...captions}>
            {dialog ? null : (
              <CaptionButton
                testID={`${tid}-min`}
                glyph="min"
                onClick={minimize}
              />
            )}
            {dialog ? null : (
              <CaptionButton
                testID={`${tid}-max`}
                glyph={max ? "restore" : "max"}
                onClick={maximize}
                disabled={fixed}
              />
            )}
            {dialog ? null : <View style={{ width: 2 }} />}
            <CaptionButton
              testID={`${tid}-close`}
              glyph="close"
              onClick={close}
            />
          </View>
        </View>
        <View
          key="content"
          testID={`content-${win.id}`}
          style={{ flexGrow: 1, backgroundColor: C.base }}
        >
          {children}
        </View>
        {grip}
        {veil}
      </View>
    );
  if (theme.look === "modern")
    return (
      <View
        testID={tid}
        hidden={!shown}
        style={{
          position: "absolute",
          left: x,
          top: y,
          width: w,
          height: h,
          borderRadius: max ? 0 : 8,
          shadow: max ? 0 : active ? 14 : 6,
          frame: max ? undefined : fluent.FRAME,
          padding: max ? 0 : fluent.BORDER,
        }}
        ref={frame}
        layer
        focusScope
        autoFocus={active}
        onMouseDownCapture={focus}
      >
        <fluent.FluentTitleBar
          tid={tid}
          title={win.title}
          icon={icon}
          active={active}
          max={max}
          fixed={fixed}
          dialog={dialog}
          onMinimize={minimize}
          onMaximize={maximize}
          onClose={close}
          handlers={{
            onMouseDown: start("move"),
            onMouseMove: follow,
            onMouseUp: release,
            onDoubleClick: maximize,
          }}
          captions={captions}
        />
        <View
          key="content"
          testID={`content-${win.id}`}
          style={{ flexGrow: 1, backgroundColor: C.base }}
        >
          {children}
        </View>
        {grip}
        {veil}
      </View>
    );
  return (
    <View
      testID={tid}
      hidden={!shown}
      style={{
        position: "absolute",
        left: x,
        top: y,
        width: w,
        height: h,
        backgroundColor: active ? C.surface1 : C.surface0,
        borderWidth: 1,
        borderColor: active ? theme.accent : C.surface2,
        borderRadius: max ? 0 : 10,
        shadow: active ? 14 : 6,
        padding: 4,
        paddingY: 3,
      }}
      ref={frame}
      layer
      focusScope
      autoFocus={active}
      onMouseDownCapture={focus}
    >
      <View
        testID={`${tid}-title`}
        style={{
          height: TITLE_H - 4,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingX: 6,
        }}
        onMouseDown={start("move")}
        onMouseMove={follow}
        onMouseUp={release}
        onDoubleClick={maximize}
      >
        {dialog ? null : <AppIcon icon={icon} size={16} />}
        {/* A title too long for the window ends in "…" (Minesweeper's window fits its field). */}
        <Text
          numberOfLines={1}
          style={{
            color: active ? C.text : C.subtext,
            fontWeight: "bold",
            flexShrink: 1,
          }}
        >
          {win.title}
        </Text>
        <View style={{ flexGrow: 1 }} />
        <View style={{ flexDirection: "row", gap: 8 }} {...captions}>
          {dialog ? null : (
            <TitleButton testID={`${tid}-min`} glyph="−" onClick={minimize} />
          )}
          {fixed ? null : (
            <TitleButton
              testID={`${tid}-max`}
              glyph={max ? "❐" : "□"}
              onClick={maximize}
            />
          )}
          <TitleButton
            testID={`${tid}-close`}
            glyph="×"
            danger
            onClick={close}
          />
        </View>
      </View>
      <View
        key="content"
        testID={`content-${win.id}`}
        style={{
          flexGrow: 1,
          backgroundColor: C.base,
          borderRadius: max ? 0 : 7,
        }}
      >
        {children}
      </View>
      {grip}
      {veil}
    </View>
  );
}

export const Window = memo(WindowFrame);
