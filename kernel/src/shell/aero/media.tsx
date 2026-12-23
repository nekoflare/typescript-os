// What Windows Media Player 12 and the Windows Photo Viewer have in common in
// the aero look: the round button in the middle, the ones beside it, the bar
// to seek with and the one for the volume. In Windows 7 they're bitmaps of
// those programs' own; these are made to their measure, as the glass is. The
// media player has them twice: on light blue (its library), and on black (a
// video that plays).
import { useState } from "react";
import type { ReactNode } from "react";
import type { IconName, Surface } from "@/fb";
import { View } from "@/react-fb";
import type { PointerEvent, Style } from "@/react-fb";
import { mix } from "../theme";
import { AppIcon } from "../ui";

export type Stops = NonNullable<Style["gradient"]>;
export const stops = (list: [number, number][]): Stops =>
  list.map(([at, color]) => ({ at, color, alpha: 255 }));

// ------------------------------------------------------------ shapes

/** How finely a shape's edges are looked at: that many points a pixel, each way. */
const FINE = 4;
/** A picture `w` x `h` of the points `inside` says are, in `color` of each row. */
function shape(
  w: number,
  h: number,
  color: (y: number) => number,
  inside: (x: number, y: number) => boolean,
): Surface {
  const pixels = new Uint32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let n = 0;
      for (let j = 0; j < FINE; j++)
        for (let i = 0; i < FINE; i++)
          if (inside(x + (i + 0.5) / FINE, y + (j + 0.5) / FINE)) n++;
      if (n === 0) continue;
      const a = Math.round((255 * n) / (FINE * FINE));
      const c = color(y);
      const ch = (s: number): number =>
        Math.round((((c >> s) & 255) * a) / 255) << s;
      pixels[y * w + x] = ((a << 24) | ch(16) | ch(8) | ch(0)) >>> 0;
    }
  return { pixels, width: w, height: h };
}

export type Glyph =
  | "play"
  | "pause"
  | "stop"
  | "previous"
  | "next"
  | "repeat"
  | "shuffle"
  | "full"
  | "library"
  | "playing"
  | "zoom"
  | "actual"
  | "fit"
  | "left"
  | "right"
  | "cross"
  | "before"
  | "after";
/** Whether (x, y) is in a triangle from `x0` that points to the right, `w` long and `h` high. */
const arrowhead = (
  x: number,
  y: number,
  x0: number,
  w: number,
  h: number,
): boolean =>
  x >= x0 && x <= x0 + w && Math.abs(y - h / 2) <= ((x0 + w - x) / w) * (h / 2);
const near = (
  x: number,
  y: number,
  [ax, ay]: readonly [number, number],
  [bx, by]: readonly [number, number],
  r: number,
): boolean => {
  const [dx, dy] = [bx - ax, by - ay];
  const t = Math.max(
    0,
    Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)),
  );
  return Math.hypot(x - ax - t * dx, y - ay - t * dy) <= r;
};
const squares = (x: number, y: number): boolean =>
  (y < 5 && (x < 5 || (x >= 8 && x < 13))) || (x < 5 && y >= 8 && y < 13);
const shaft = (x: number, y: number): boolean =>
  x >= 9 && x < 17 && Math.abs(y - 11.5) < 1.5;
/** Most of a ring, open at its top left, with an arrow there that points to the left. */
const turning = (x: number, y: number): boolean => {
  const [dx, dy] = [x - 8, y - 9];
  const d = Math.hypot(dx, dy);
  return (
    (d >= 3.6 && d <= 6.2 && !(dx < 0 && dy < 2.5)) ||
    arrowhead(9 - x, y - 1, 0, 6.5, 8)
  );
};
/** A frame `w` x `h` from (x0, y0), its line `t` wide. */
const framed = (
  x: number,
  y: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  t: number,
): boolean =>
  x >= x0 &&
  x < x0 + w &&
  y >= y0 &&
  y < y0 + h &&
  (x < x0 + t || x >= x0 + w - t || y < y0 + t || y >= y0 + h - t);
/** Four small arrows around it, that point away from its middle, or to it. */
const around = (x: number, y: number, away: boolean): boolean => {
  const tip = (at: number, off: number): boolean => {
    const t = away ? at : 3 - at;
    return at >= 0 && at <= 3 && Math.abs(off) <= t * 0.9 + 0.2;
  };
  const [dx, dy] = [x - 9, y - 8];
  return tip(y, dx) || tip(16 - y, dx) || tip(x, dy) || tip(18 - x, dy);
};
const GLYPHS: Record<
  Glyph,
  { w: number; h: number; inside: (x: number, y: number) => boolean }
> = {
  play: { w: 16, h: 18, inside: (x, y) => arrowhead(x, y, 0.5, 15, 18) },
  pause: {
    w: 13,
    h: 19,
    inside: (x, y) => (x < 5 || x >= 8) && x < 13 && y >= 0,
  },
  stop: { w: 11, h: 11, inside: () => true },
  previous: {
    w: 23,
    h: 11,
    inside: (x, y) =>
      x < 3 ||
      arrowhead(23 - x, y, 0, 10, 11) ||
      arrowhead(23 - x, y, 10, 10, 11),
  },
  next: {
    w: 23,
    h: 11,
    inside: (x, y) =>
      x >= 20 || arrowhead(x, y, 0, 10, 11) || arrowhead(x, y, 10, 10, 11),
  },
  // Three quarters of a ring, and an arrow at its end.
  repeat: {
    w: 14,
    h: 14,
    inside: (x, y) => {
      const [dx, dy] = [x - 7, y - 7.5];
      const d = Math.hypot(dx, dy);
      const gap = dx < 0 && dy < 0 && dx > -5;
      return (
        (d >= 4 && d <= 6.2 && !(gap && dy < -2)) ||
        arrowhead(8 - x, y, 1, 5, 6)
      );
    },
  },
  // Three squares, and an arrow to them, or away.
  library: {
    w: 18,
    h: 15,
    inside: (x, y) =>
      squares(x, y) || arrowhead(16 - x, y - 8, 0, 8, 7) || shaft(x, y),
  },
  playing: {
    w: 18,
    h: 15,
    inside: (x, y) =>
      squares(x, y) || arrowhead(x - 10, y - 8, 0, 8, 7) || shaft(x, y),
  },
  // An arrow with a head at both ends, from corner to corner.
  full: {
    w: 14,
    h: 14,
    inside: (x, y) =>
      near(x, y, [3, 11], [11, 3], 0.9) ||
      (x > 7 && y < 7 && x - y > 7) ||
      (x < 7 && y > 7 && y - x > 7),
  },
  zoom: {
    w: 17,
    h: 17,
    inside: (x, y) => {
      const d = Math.hypot(x - 10, y - 6.5);
      return (
        (d >= 4.7 && d <= 6.5) ||
        near(x, y, [5.6, 10.9], [2, 14.6], 1.6) ||
        (Math.abs(x - 10) < 0.8 && Math.abs(y - 6.5) < 3) ||
        (Math.abs(y - 6.5) < 0.8 && Math.abs(x - 10) < 3)
      );
    },
  },
  actual: {
    w: 18,
    h: 16,
    inside: (x, y) => framed(x, y, 4.5, 4.5, 9, 7, 1.7) || around(x, y, true),
  },
  fit: {
    w: 18,
    h: 16,
    inside: (x, y) => framed(x, y, 4.5, 4.5, 9, 7, 1.7) || around(x, y, false),
  },
  left: { w: 15, h: 16, inside: turning },
  right: { w: 15, h: 16, inside: (x, y) => turning(15 - x, y) },
  cross: {
    w: 14,
    h: 14,
    inside: (x, y) =>
      near(x, y, [1.5, 1.5], [12.5, 12.5], 1.1) ||
      near(x, y, [12.5, 1.5], [1.5, 12.5], 1.1),
  },
  before: {
    w: 15,
    h: 11,
    inside: (x, y) => x < 3 || arrowhead(15 - x, y, 0, 10, 11),
  },
  after: {
    w: 15,
    h: 11,
    inside: (x, y) => x >= 12 || arrowhead(x, y, 0, 10, 11),
  },
  // Two ways up that cross, each with an arrow at its end.
  shuffle: {
    w: 14,
    h: 13,
    inside: (x, y) =>
      near(x, y, [3, 11.5], [10.5, 3.5], 1) ||
      near(x, y, [11, 11.5], [3.5, 3.5], 1) ||
      (y < 5.5 && (x > 8 ? x - y > 7 : x < 6 && 14 - x - y > 7)),
  },
};
const glyphs = new Map<string, Surface>();
/** A button's sign, from `top` to `foot` in color. */
export function glyph(kind: Glyph, top: number, foot = top): Surface {
  const key = `${kind} ${top} ${foot}`;
  let s = glyphs.get(key);
  if (s === undefined) {
    const { w, h, inside } = GLYPHS[kind];
    s = shape(w, h, (y) => mix(top, foot, y / (h - 1)), inside);
    glyphs.set(key, s);
  }
  return s;
}
/** The same with a white light around it, a pixel wide, `alpha` (0 to 255) strong: two pixels bigger. */
export function haloed(
  kind: Glyph,
  top: number,
  foot: number,
  alpha: number,
): Surface {
  const key = `${kind} ${top} ${foot} ${alpha}`;
  let s = glyphs.get(key);
  if (s === undefined) {
    const over = glyph(kind, top, foot);
    const [width, height] = [over.width + 2, over.height + 2];
    const pixels = new Uint32Array(width * height);
    const opaque = (x: number, y: number): number =>
      x < 0 || y < 0 || x >= over.width || y >= over.height
        ? 0
        : over.pixels[y * over.width + x] >>> 24;
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        let light = 0;
        for (let j = -1; j <= 1; j++)
          for (let i = -1; i <= 1; i++)
            light = Math.max(light, opaque(x - 1 + i, y - 1 + j));
        const a = Math.round((light * alpha) / 255);
        const mine = opaque(x - 1, y - 1);
        const c = mine === 0 ? 0 : over.pixels[(y - 1) * over.width + x - 1];
        const ch = (s: number): number =>
          Math.min(
            255,
            ((c >>> s) & 255) + Math.round((a * (255 - mine)) / 255),
          );
        pixels[y * width + x] =
          ((ch(24) << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)) >>> 0;
      }
    glyphs.set(key, (s = { pixels, width, height }));
  }
  return s;
}
export function Sign({
  kind,
  color,
  foot,
}: {
  kind: Glyph;
  color: number;
  foot?: number;
}): ReactNode {
  const s = glyph(kind, color, foot);
  return (
    <View
      image={s}
      style={{ width: s.width, height: s.height, flexShrink: 0 }}
    />
  );
}

// ------------------------------------------------------------ the round button

export type Pressed = "rest" | "hover" | "down" | "disabled";
const balls = new Map<string, Surface>();
/** Colors down the ball's middle: over the arc its shine ends in, and under it. */
const SHINE: [number, number][] = [
  [0, 0xacbfe6],
  [0.14, 0x91aacd],
  [0.4, 0x7ca6cd],
  [0.5, 0x6892ca],
];
const DEEP: [number, number][] = [
  [0.4, 0x1d419c],
  [0.6, 0x1c56a8],
  [0.74, 0x1a69ba],
  [0.88, 0x0a88d8],
  [1, 0x45b8f0],
];
const along = (list: [number, number][], at: number): number => {
  let k = 0;
  while (k < list.length - 2 && at > list[k + 1][0]) k++;
  const [a, from] = list[k];
  const [b, to] = list[k + 1];
  return mix(from, to, Math.max(0, Math.min(1, (at - a) / (b - a))));
};
/** The blue ball, `size` across. `rim`: a pale ring around it, as it has on light blue. */
function ball(size: number, rim: boolean, state: Pressed): Surface {
  const key = `${size} ${rim} ${state}`;
  const had = balls.get(key);
  if (had !== undefined) return had;
  const pixels = new Uint32Array(size * size);
  const middle = size / 2;
  // The ring takes two pixels, the blue's own light line one.
  const R = middle - (rim ? 3 : 0.5);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const [dx, dy] = [x + 0.5 - middle, y + 0.5 - middle];
      const d = Math.hypot(dx, dy);
      const at = (dy + R) / (2 * R);
      // The shine ends in an arc, highest in the middle.
      const arc = 0.41 + (dx / R) ** 2 * 0.13;
      let c = at < arc ? along(SHINE, at) : along(DEEP, at);
      // Darker towards its sides, but for its foot, which is lit.
      const side = Math.max(0, (d / R - 0.72) / 0.28) * (at < arc ? 0.25 : 0.7);
      c = mix(
        c,
        0x14306e,
        side * Math.max(0, 1 - Math.max(0, at - 0.7) / 0.25),
      );
      if (state === "hover") c = mix(c, 0x9fe0ff, 0.28);
      if (state === "down") c = mix(c, 0x001a50, 0.35);
      if (state === "disabled") c = mix(c, 0xb9c6da, 0.72);
      const line = Math.max(0, 1 - Math.abs(d - (R - 1)) / 0.9);
      c = mix(c, at < 0.5 ? 0xc4d2ee : 0x7fd0f4, line * 0.75);
      // Outside it: the ring, white and then gray, or on black a dark line.
      let alpha = Math.max(0, Math.min(1, R + 0.5 - d));
      const out = d - R;
      if (rim && out > -0.5 && alpha < 1) {
        const ring = out < 1.3 ? 0xbccbe0 : 0x97a4b5;
        const cover = Math.max(0, Math.min(1, middle - d));
        c = mix(ring, c, alpha);
        alpha = Math.max(alpha, cover);
      }
      const a = Math.round(255 * alpha);
      const ch = (s: number): number =>
        Math.round((((c >> s) & 255) * a) / 255) << s;
      pixels[y * size + x] = ((a << 24) | ch(16) | ch(8) | ch(0)) >>> 0;
    }
  const made = { pixels, width: size, height: size };
  balls.set(key, made);
  return made;
}

/** The pointer on a button, and pressing it: what it's to look like, and what it's to listen to. */
export function usePressed(disabled: boolean): {
  state: Pressed;
  events: {
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    onMouseDown: (e: PointerEvent) => void;
    onMouseUp: () => void;
    onDoubleClick: (e: PointerEvent) => void;
  };
} {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  return {
    state: disabled ? "disabled" : hover ? (down ? "down" : "hover") : "rest",
    events: {
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => {
        setHover(false);
        setDown(false);
      },
      onMouseDown: (e) => {
        e.stopPropagation();
        setDown(true);
      },
      onMouseUp: () => setDown(false),
      onDoubleClick: (e) => e.stopPropagation(),
    },
  };
}

/** The round button in the middle, with a sign or a picture in it. */
export function RoundButton({
  size,
  dark = false,
  disabled = false,
  onClick,
  children,
  testID,
}: {
  size: number;
  /** It's on black. */
  dark?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
  testID?: string;
}): ReactNode {
  const { state, events } = usePressed(disabled);
  return (
    <View
      testID={testID}
      image={ball(size, !dark, state)}
      style={{
        width: size,
        height: size,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
      }}
      {...events}
      onClick={() => {
        if (!disabled) onClick();
      }}
    >
      {children}
    </View>
  );
}
/** Play, or pause, in the round button. */
export function PlayButton({
  playing,
  live = false,
  ...rest
}: {
  playing: boolean;
  /** What plays can't be held: it's stopped instead. */
  live?: boolean;
  size: number;
  dark?: boolean;
  disabled?: boolean;
  onClick: () => void;
  testID?: string;
}): ReactNode {
  return (
    <RoundButton {...rest}>
      <View style={{ paddingLeft: playing ? 0 : 4 }}>
        <Sign
          kind={playing ? (live ? "stop" : "pause") : "play"}
          color={0xffffff}
          foot={0xe2e6ea}
        />
      </View>
    </RoundButton>
  );
}

// ------------------------------------------------------------ the buttons beside it

const PLATE: Record<Pressed, Stops> = {
  rest: stops([
    [0, 0xf1f9fe],
    [0.48, 0xd1e3f5],
    [0.48, 0xb0c4da],
    [0.9, 0xc8e0f1],
    [1, 0xe3f2fe],
  ]),
  hover: stops([
    [0, 0xf8fdff],
    [0.48, 0xdff0fd],
    [0.48, 0xb5daf5],
    [0.9, 0xc4ecfc],
    [1, 0xe8fbff],
  ]),
  down: stops([
    [0, 0xc3d6e8],
    [0.48, 0xa9c4de],
    [0.48, 0x8db0d2],
    [1, 0xa8d0ea],
  ]),
  disabled: stops([
    [0, 0xf1f9fe],
    [0.48, 0xd1e3f5],
    [0.48, 0xb0c4da],
    [0.9, 0xc8e0f1],
    [1, 0xe3f2fe],
  ]),
};
/**
 * Previous or Next, on a plate that goes on under the round button, whose
 * other end is round: `side` says which one it's on.
 */
export function PlateButton({
  side,
  single = false,
  dark = false,
  disabled = false,
  width,
  onClick,
  testID,
}: {
  side: "previous" | "next";
  /** One arrowhead, not two (the Photo Viewer's). */
  single?: boolean;
  dark?: boolean;
  disabled?: boolean;
  width: number;
  onClick: () => void;
  testID?: string;
}): ReactNode {
  const { state, events } = usePressed(disabled);
  const left = side === "previous";
  return (
    <View
      testID={testID}
      style={{
        width,
        height: dark ? 21 : 26,
        flexShrink: 0,
        borderRadius: left ? [7, 0, 0, 7] : [0, 7, 7, 0],
        borderWidth: 1,
        borderColor: dark ? 0x303030 : 0x75808d,
        justifyContent: "center",
        // (On black it goes on under the round one.)
        alignItems: dark ? (left ? "start" : "end") : "center",
        paddingX: dark ? 9 : 0,
        ...(dark
          ? {
              backgroundColor:
                state === "hover"
                  ? 0x24425e
                  : state === "down"
                    ? 0x102a44
                    : 0x000000,
              backgroundAlpha:
                state === "hover" || state === "down" ? 220 : 110,
            }
          : {
              innerBorder: { color: 0xffffff, alpha: 150 },
              gradient: PLATE[state],
            }),
      }}
      {...events}
      onClick={() => {
        if (!disabled) onClick();
      }}
    >
      <Sign
        kind={single ? (left ? "before" : "after") : side}
        color={
          dark
            ? disabled
              ? 0x6a6a6a
              : 0xf4f4f4
            : disabled
              ? 0x98a4b0
              : 0x1c61b8
        }
        foot={
          dark
            ? disabled
              ? 0x5a5a5a
              : 0xdadada
            : disabled
              ? 0x8b98a8
              : 0x0b4a9c
        }
      />
    </View>
  );
}

/** A button that's only its sign, but for a light under the pointer; `on`: it's a switch, and on. */
export function SignButton({
  kind,
  icon,
  dark = false,
  disabled = false,
  on = false,
  onClick,
  testID,
}: {
  kind?: Glyph;
  /** A picture instead of a sign, 32 pixels wide or 16. */
  icon?: { name: IconName; size: number };
  dark?: boolean;
  disabled?: boolean;
  on?: boolean;
  onClick: () => void;
  testID?: string;
}): ReactNode {
  const { state, events } = usePressed(disabled);
  const lit = state === "hover" || state === "down" || on;
  return (
    <View
      testID={testID}
      style={{
        width: 24,
        height: 22,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: 3,
        borderWidth: 1,
        borderColor: dark ? 0x7ba7d0 : 0x9db9d8,
        borderAlpha: lit ? (dark ? 150 : 255) : 0,
        ...(lit
          ? {
              backgroundColor: dark ? 0x3d6c98 : 0xffffff,
              backgroundAlpha: state === "down" ? 60 : dark ? 90 : 130,
            }
          : {}),
      }}
      {...events}
      onClick={() => {
        if (!disabled) onClick();
      }}
    >
      {icon !== undefined ? (
        <AppIcon icon={icon.name} size={icon.size} />
      ) : kind !== undefined ? (
        <Sign
          kind={kind}
          color={
            dark
              ? disabled
                ? 0x6a6a6a
                : 0xf4f4f4
              : disabled
                ? 0xacb3bb
                : 0x1a5fb4
          }
        />
      ) : null}
    </View>
  );
}

// ------------------------------------------------------------ the bars

/** Where along a bar the pointer is (0 to 1), while it's held: what it gives is told when it's let go, or as it moves. */
function useDrag(
  width: number,
  onChange: ((v: number) => void) | null,
  onDone: ((v: number) => void) | null,
): {
  held: number | null;
  events: {
    onMouseDown: (e: PointerEvent) => void;
    onMouseMove: (e: PointerEvent) => void;
    onMouseUp: (e: PointerEvent) => void;
    onDoubleClick: (e: PointerEvent) => void;
  };
} {
  const [held, setHeld] = useState<number | null>(null);
  const at = (e: PointerEvent): number =>
    Math.max(0, Math.min(1, e.localX / Math.max(1, width)));
  const move = (e: PointerEvent): void => {
    setHeld(at(e));
    onChange?.(at(e));
  };
  return {
    held,
    events: {
      onMouseDown: (e) => {
        e.stopPropagation();
        if (e.button === 0) move(e);
      },
      onMouseMove: (e) => {
        if (held !== null && e.buttons & 1) move(e);
      },
      onMouseUp: (e) => {
        if (held === null) return;
        setHeld(null);
        onDone?.(at(e));
      },
      onDoubleClick: (e) => e.stopPropagation(),
    },
  };
}

/** How far it is (0 to 1; null: nobody knows), a blue line in a groove, `width` long; `seek`: a press goes there. */
export function SeekBar({
  value,
  seek,
  onHeld,
  width,
  dark = false,
  testID,
}: {
  value: number | null;
  seek: ((v: number) => void) | null;
  /** The pointer holds it there, for the time to say so; null: no longer. */
  onHeld?: (v: number | null) => void;
  width: number;
  dark?: boolean;
  testID?: string;
}): ReactNode {
  const { held, events } = useDrag(width, onHeld ?? null, (v) => {
    onHeld?.(null);
    seek?.(v);
  });
  const [hover, setHover] = useState(false);
  const done = held ?? value ?? 0;
  const H = dark ? 6 : 4;
  const fill = Math.round(done * (width - 2));
  return (
    <View
      testID={testID}
      style={{
        width,
        height: 14,
        flexShrink: 0,
        justifyContent: "center",
      }}
      {...(seek === null ? {} : events)}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <View
        style={{
          height: H,
          borderWidth: 1,
          borderColor: dark ? 0x44454f : 0xa9aeb7,
          borderRadius: dark ? 3 : 0,
          ...(dark
            ? { backgroundColor: 0x08080c, backgroundAlpha: 200 }
            : { backgroundColor: 0xedf2fa }),
        }}
      >
        {fill > 0 ? (
          <View
            style={{
              width: fill,
              height: H - 2,
              borderRadius: dark ? 1 : 0,
              gradient: dark
                ? stops([
                    [0, 0x234a7c],
                    [0.25, 0x89c6ff],
                    [0.5, 0x1458b4],
                    [0.75, 0x3f78c4],
                    [1, 0x7b9bce],
                  ])
                : stops([
                    [0, 0x408bd8],
                    [1, 0xa6c7f4],
                  ]),
            }}
          />
        ) : null}
      </View>
      {seek !== null && (hover || held !== null) ? (
        <Knob left={fill - 5} top={1} />
      ) : null}
    </View>
  );
}
/** The small ball on a bar. */
function Knob({ left, top }: { left: number; top: number }): ReactNode {
  return (
    <View
      style={{
        position: "absolute",
        left,
        top,
        width: 12,
        height: 12,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: 0x1d3f86,
        gradient: stops([
          [0, 0x9db8de],
          [0.45, 0x5d87c4],
          [0.5, 0x1d4c9c],
          [1, 0x4fb7ee],
        ]),
      }}
    />
  );
}
/** The volume: a line with a small ball on it. */
export function VolumeBar({
  value,
  onChange,
  width,
  dark = false,
  testID,
}: {
  value: number;
  onChange: (v: number) => void;
  width: number;
  dark?: boolean;
  testID?: string;
}): ReactNode {
  const { events } = useDrag(width, onChange, null);
  const at = Math.round(value * (width - 12));
  return (
    <View
      testID={testID}
      style={{ width, height: 14, flexShrink: 0 }}
      {...events}
    >
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 5,
          width: at + 6,
          height: 3,
          gradient: stops(
            dark
              ? [
                  [0, 0x6ea5e0],
                  [1, 0x2a62b0],
                ]
              : [
                  [0, 0x9ab6e0],
                  [0.5, 0x2f6cc0],
                  [1, 0x8fb0de],
                ],
          ),
        }}
      />
      <View
        style={{
          position: "absolute",
          left: at + 6,
          top: 6,
          width: Math.max(0, width - at - 6),
          height: 1,
          backgroundColor: dark ? 0x6a6a72 : 0x9aa9bd,
        }}
      />
      <Knob left={at} top={1} />
    </View>
  );
}
