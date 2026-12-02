// Small building blocks for the shell's UI.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import type { PointerEvent, Props, Style } from "@/react-fb";
import { clearTimeout, setTimeout } from "@/globals";
import type { IconName, Surface } from "@/fb";
import { fitSurface } from "@/scale";
import { mix, useClassic, useColors, useTheme } from "./theme";
import type { Palette } from "./theme";

type ButtonProps = {
  children?: ReactNode;
  onClick?: (e: PointerEvent) => void;
  style?: Style;
  /** Background at rest; hover and press lighten it. */
  color?: number;
  textColor?: number;
  hoverColor?: number;
  testID?: string;
  /** Keep the press from reaching ancestors (window dragging, menus closing). */
  stopPropagation?: boolean;
};

/**
 * A box that lights up under the pointer and when pressed; in the classic
 * look, a gray raised button that pushes in.
 */
export function Button({
  children,
  onClick,
  style,
  color,
  textColor,
  hoverColor,
  testID,
  stopPropagation,
}: ButtonProps) {
  const C = useColors();
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const classic = useClassic();
  const base = color ?? C.surface0;
  const bg = classic
    ? C.base
    : down
      ? mix(hoverColor ?? base, 0xffffff, 0.2)
      : hover
        ? (hoverColor ?? mix(base, 0xffffff, 0.12))
        : color;
  const shape: Style = classic
    ? {
        paddingX: 10,
        paddingY: 3,
        ...style,
        borderRadius: 0,
        bevel: down && hover ? "pressed" : "raised",
      }
    : { borderRadius: 6, paddingX: 10, paddingY: 4, ...style };
  return (
    <View
      testID={testID}
      style={{
        alignItems: "center",
        justifyContent: "center",
        ...shape,
        backgroundColor: bg,
        color: textColor ?? (style === undefined ? undefined : style.color),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        if (!classic) setDown(false);
      }}
      onMouseDown={(e) => {
        if (e.button === 0) setDown(true);
        if (stopPropagation) e.stopPropagation();
      }}
      onMouseUp={() => setDown(false)}
      onClick={onClick}
    >
      {typeof children === "string" || typeof children === "number" ? (
        <Text>{children}</Text>
      ) : (
        children
      )}
    </View>
  );
}

/** A card: a rounded panel (modern) or a sunken white well (classic). */
export function cardStyle(C: Palette, classic: boolean): Style {
  return classic
    ? { backgroundColor: C.mantle, bevel: "sunken" }
    : { backgroundColor: C.mantle, borderRadius: 8 };
}

/**
 * A box in a row that takes the space the others leave (and no more: its
 * text wraps to fit).
 */
export const FILL: Style = { flexGrow: 1, flexShrink: 1, flexBasis: 0 };

/**
 * An app's icon, Windows 95's: 16 or 32 pixels show it pixel for pixel. A
 * selected one is dithered with `select`, as Windows marks it.
 */
const scaled = new WeakMap<Surface, Map<number, Surface>>();
/** A picture, as an icon of that size (which may have one of its own for the small size). */
function iconOf(s: Surface & { small?: Surface }, size: number): Surface {
  if (s.small !== undefined && size <= s.small.width) return s.small;
  if (size === s.width && size === s.height) return s;
  let sizes = scaled.get(s);
  if (sizes === undefined) scaled.set(s, (sizes = new Map()));
  let out = sizes.get(size);
  if (out === undefined) sizes.set(size, (out = fitSurface(s, size, size)));
  return out;
}

/** One of the system's icons, or a picture. */
export function AppIcon({
  icon,
  size,
  select,
}: {
  icon: IconName | Surface;
  size: number;
  select?: number;
}) {
  if (typeof icon !== "string")
    return (
      <View
        style={{
          width: size,
          height: size,
          flexShrink: 0,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View
          image={iconOf(icon, size)}
          style={{
            width: iconOf(icon, size).width,
            height: iconOf(icon, size).height,
          }}
        />
      </View>
    );
  return (
    <View
      style={{
        width: size,
        height: size,
        flexShrink: 0,
        icon,
        iconSelect: select,
      }}
    />
  );
}

/** A heading in an app's content. */
export function Heading({ children }: { children?: ReactNode }) {
  const { theme } = useTheme();
  return (
    <Text style={{ color: theme.accent, fontWeight: "bold" }}>{children}</Text>
  );
}

/** label .......... value, the value wrapping in the room the label leaves. */
export function Row({
  label,
  children,
}: {
  label: string;
  children?: ReactNode;
}) {
  const C = useColors();
  return (
    <View style={{ flexDirection: "row", gap: 12 }}>
      <View style={{ width: 120 }}>
        <Text style={{ color: C.subtext }}>{label}</Text>
      </View>
      <View style={FILL}>
        {typeof children === "object" ? children : <Text>{children}</Text>}
      </View>
    </View>
  );
}

/** 1536 -> "1.5 KiB" */
export function bytes(n: number): string {
  const units = ["B", "KiB", "MiB", "GiB"];
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return `${u === 0 ? n : Math.round(n * 10) / 10} ${units[u]}`;
}

// Windows 95's scroll bar arrows (Marlett at 16 pixels): 7x4, at (4, 6) in
// the 16x16 button, a pixel down and right while pressed.
const ARROWS: Record<"up" | "down", string[]> = {
  up: ["...#...", "..###..", ".#####.", "#######"],
  down: ["#######", ".#####.", "..###..", "...#..."],
};

function Arrow({ dir, shift }: { dir: "up" | "down"; shift: number }) {
  const runs: { x: number; y: number; w: number }[] = [];
  ARROWS[dir].forEach((row, y) => {
    const x = row.indexOf("#");
    runs.push({ x, y, w: row.lastIndexOf("#") - x + 1 });
  });
  return (
    <>
      {runs.map((r, i) => (
        <View
          key={i}
          style={{
            position: "absolute",
            left: 4 + r.x + shift,
            top: 6 + r.y + shift,
            width: r.w,
            height: 1,
            backgroundColor: 0x000000,
          }}
        />
      ))}
    </>
  );
}

/** Windows 95's scroll bar metrics: 16 wide, square arrows, a thumb no shorter than 8. */
const SB = 16;
const MIN_THUMB = 8;
/** One click on an arrow scrolls a line; held, it repeats (Windows' timings). */
const LINE = 20;
const FIRST_DELAY = 400;
const REPEAT_DELAY = 50;

/** What a press on the scroll bar is doing while the button is held. */
type Hold =
  | {
      kind: "up" | "down" | "pageUp" | "pageDown";
      inside: boolean;
      target: number;
    }
  | { kind: "thumb"; y: number; offset: number };

/**
 * A box whose content scrolls with the mouse wheel or the bar on its right.
 * It fills its parent (flexGrow). In the classic look it's Windows 95's: a
 * sunken edge with a 16 pixel bar flush inside it, arrow buttons at both
 * ends that repeat while held, a dithered track that pages toward the
 * pointer, and a proportional thumb to drag.
 */
export function ScrollView({
  children,
  testID,
}: {
  children?: ReactNode;
  testID?: string;
}) {
  const C = useColors();
  const classic = useClassic();
  const [offset, setOffset] = useState(0);
  const [view, setView] = useState(0);
  const [content, setContent] = useState(0);
  const [hold, setHold] = useState<Hold | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const bar = classic ? SB : 10;
  const max = Math.max(0, content - view);
  const at = Math.min(offset, max);
  const show = view > 0 && content > view;
  // The track runs between the arrows (classic) or the whole height (modern).
  const track = classic ? Math.max(0, view - 2 * SB) : view;
  const rawThumb = show
    ? Math.max(classic ? MIN_THUMB : 24, Math.round((track * view) / content))
    : 0;
  // Windows drops the thumb when the track has no room for it.
  const thumb = rawThumb <= track ? rawThumb : 0;
  const thumbTop = max > 0 ? Math.round((at / max) * (track - thumb)) : 0;

  // Timers see the latest values through this.
  const live = useRef({ at, max, view, track, thumb, thumbTop, hold });
  live.current = { at, max, view, track, thumb, thumbTop, hold };
  useEffect(() => () => clearTimeout(timer.current), []);

  const scrollTo = (o: number) => {
    const L = live.current;
    const next = Math.max(0, Math.min(L.max, Math.round(o)));
    L.at = next;
    L.thumbTop =
      L.max > 0 ? Math.round((next / L.max) * (L.track - L.thumb)) : 0;
    setOffset(next);
  };
  /** One step of what's held: a line, or a page while the thumb hasn't reached the pointer. */
  const step = (h: Hold) => {
    const L = live.current;
    if (h.kind === "up") scrollTo(L.at - LINE);
    else if (h.kind === "down") scrollTo(L.at + LINE);
    else if (h.kind === "pageUp" && L.thumbTop > h.target)
      scrollTo(L.at - L.view);
    else if (h.kind === "pageDown" && L.thumbTop + L.thumb <= h.target)
      scrollTo(L.at + L.view);
  };
  const repeat = (delay: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const h = live.current.hold;
      if (h === null || h.kind === "thumb") return;
      if (h.inside) step(h);
      repeat(REPEAT_DELAY);
    }, delay);
  };
  const press = (h: Hold) => {
    live.current.hold = h;
    setHold(h);
    if (h.kind !== "thumb") {
      step(h);
      repeat(FIRST_DELAY);
    }
  };
  const release = () => {
    clearTimeout(timer.current);
    live.current.hold = null;
    setHold(null);
  };
  /** The pointer moved while held: a button only acts while it's over it. */
  const moved = (e: PointerEvent) => {
    const h = live.current.hold;
    if (h === null) return;
    if (!(e.buttons & 1)) return release();
    if (h.kind === "thumb") {
      scrollTo(h.offset + ((e.y - h.y) * max) / Math.max(1, track - thumb));
      return;
    }
    const r = e.rect;
    const inside =
      e.x >= r.x && e.x < r.x + r.w && e.y >= r.y && e.y < r.y + r.h;
    const target =
      h.kind === "pageUp" || h.kind === "pageDown" ? e.localY : h.target;
    if (inside !== h.inside || target !== h.target) {
      const next = { ...h, inside, target };
      live.current.hold = next;
      setHold(next);
    }
  };
  const handlers = (start: (e: PointerEvent) => Hold | null) => ({
    onMouseDown: (e: PointerEvent) => {
      e.stopPropagation();
      if (e.button !== 0) return;
      const h = start(e);
      if (h !== null) press(h);
    },
    onMouseMove: moved,
    onMouseUp: release,
  });

  const scroller = (
    <View
      testID={testID}
      style={{ flexGrow: 1 }}
      onLayout={(r) => setView(r.h)}
      onWheel={(e) => scrollTo(at + e.deltaY)}
    >
      <View
        style={{
          position: "absolute",
          left: 0,
          right: show ? bar : 0,
          top: -at,
        }}
        onLayout={(r) => setContent(r.h)}
      >
        {children}
      </View>
      {show && classic ? (
        <View
          testID={testID && `${testID}-bar`}
          style={{
            position: "absolute",
            right: 0,
            top: 0,
            bottom: 0,
            width: SB,
          }}
        >
          <ArrowButton
            testID={testID && `${testID}-up`}
            dir="up"
            pressed={hold !== null && hold.kind === "up" && hold.inside}
            {...handlers(() => ({ kind: "up", inside: true, target: 0 }))}
          />
          <View
            style={{ flexGrow: 1, dither: [0xffffff, C.base] }}
            {...handlers((e) => {
              // Pages toward the pointer, unless it's on the thumb.
              if (thumb && e.localY >= thumbTop && e.localY < thumbTop + thumb)
                return { kind: "thumb", y: e.y, offset: at };
              return {
                kind: e.localY < thumbTop ? "pageUp" : "pageDown",
                inside: true,
                target: e.localY,
              };
            })}
          >
            {hold !== null &&
            hold.kind !== "thumb" &&
            hold.inside &&
            ((hold.kind === "pageUp" && hold.target < thumbTop) ||
              (hold.kind === "pageDown" && hold.target >= thumbTop + thumb)) ? (
              // The held side of the track, inverted.
              <View
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  top: hold.kind === "pageUp" ? 0 : thumbTop + thumb,
                  height:
                    hold.kind === "pageUp"
                      ? thumbTop
                      : Math.max(0, track - thumbTop - thumb),
                  dither: [0x000000, 0x3f3f3f],
                }}
              />
            ) : null}
            {thumb ? (
              <View
                testID={testID && `${testID}-thumb`}
                style={{
                  position: "absolute",
                  left: 0,
                  top: thumbTop,
                  width: SB,
                  height: thumb,
                  backgroundColor: C.base,
                  bevel: "window",
                }}
              />
            ) : null}
          </View>
          <ArrowButton
            testID={testID && `${testID}-down`}
            dir="down"
            pressed={hold !== null && hold.kind === "down" && hold.inside}
            {...handlers(() => ({ kind: "down", inside: true, target: 0 }))}
          />
        </View>
      ) : null}
      {show && !classic ? (
        <View
          style={{
            position: "absolute",
            right: 2,
            top: thumbTop,
            width: 6,
            height: thumb,
            borderRadius: 3,
            backgroundColor: C.surface2,
          }}
          {...handlers((e) => ({ kind: "thumb", y: e.y, offset: at }))}
        />
      ) : null}
    </View>
  );
  // Windows 95 puts a scrolled view in a sunken client edge, its bar flush inside.
  return classic ? (
    <View style={{ flexGrow: 1, bevel: "sunken" }}>{scroller}</View>
  ) : (
    scroller
  );
}

/** A 16x16 scroll arrow: raised, or flat with a gray outline and its glyph a pixel in while pressed. */
function ArrowButton({
  dir,
  pressed,
  testID,
  ...handlers
}: { dir: "up" | "down"; pressed: boolean; testID?: string } & Pick<
  Props,
  "onMouseDown" | "onMouseMove" | "onMouseUp"
>) {
  const C = useColors();
  return (
    <View
      testID={testID}
      style={{ width: SB, height: SB, flexShrink: 0 }}
      {...handlers}
    >
      <View
        style={
          pressed
            ? {
                position: "absolute",
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
                backgroundColor: C.base,
                borderWidth: 1,
                borderColor: 0x808080,
              }
            : {
                position: "absolute",
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
                backgroundColor: C.base,
                bevel: "window",
              }
        }
      />
      <Arrow dir={dir} shift={pressed ? 1 : 0} />
    </View>
  );
}
