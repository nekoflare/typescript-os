// What the aero look's controls are drawn with: Windows 7's buttons, fields,
// check boxes, scroll bars, tabs, tool bars and lists, whose colors were
// measured from its theme at 96 dots per inch. The controls themselves are
// where they always were (../ui.tsx, ../form.tsx, the apps), and ask here how
// they look while that look is on.
import { createContext, useContext, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { bitmap, font } from "@/fb";
import type { Surface } from "@/fb";
import { Text, View } from "@/react-fb";
import type { Props, Style } from "@/react-fb";
import { shrinkSurface } from "@/scale";
import { AERO_FONT_SIZE, useAero, useTheme } from "../theme";
import type { ArtName } from "../theme";
import { HOT, SELECTED } from "./glass";
import { paintArt } from "./wallpaper";

type Stops = NonNullable<Style["gradient"]>;
const stops = (list: [number, number][]): Stops =>
  list.map(([at, color]) => ({ at, color, alpha: 255 }));

// ------------------------------------------------------------ where they are

/** Around an app that imitates a program of Windows 95's (or 2000's): its controls keep that look whatever the desktop's. */
export const Imitation = createContext(false);
/** Whether a control has Windows 7's look here: the aero look is on, and nothing around it imitates another time's. */
export const useSeven = (): boolean => {
  const aero = useAero();
  return !useContext(Imitation) && aero;
};
/** What's behind the controls here: a dialog's gray, or the white of a tab's page. */
export const Ground = createContext(0xf0f0f0);

export const SEVEN = {
  face: 0xf0f0f0,
  white: 0xffffff,
  text: 0x000000,
  gray: 0x6d6d6d,
  line: 0xdfdfdf,
  /** The heading of a page or a dialog ("main instruction"), and links. */
  heading: 0x003399,
  link: 0x0066cc,
  mark: 0x3399ff,
};
export const SEVEN_FONT = AERO_FONT_SIZE;
export const SEGOE = font("segoe", false, false);
export const SEVEN_TEXT: Style = {
  fontFamily: "segoe",
  fontSize: SEVEN_FONT,
  color: SEVEN.text,
};
/**
 * The colors, the font and the edges of Windows 95's controls, by the names
 * its apps have for them; or what those are in Windows 7: a dialog's face,
 * its fields, gray text, what's chosen. An edge takes 2 pixels in both, so
 * that what's laid out in one is laid out in the other.
 */
type ControlColors = {
  FACE: number;
  WHITE: number;
  BLACK: number;
  SHADOW: number;
  NAVY: number;
  FONT: number;
  FAMILY: "pixel" | "segoe";
  SUNKEN: Style;
  RAISED: Style;
  STATUS: Style;
  /** What an item of a list is on, chosen or not, and the color of its text. */
  picked: (on: boolean) => Style;
  ink: (on: boolean) => number;
};
const COLORS_95: ControlColors = {
  FACE: 0xc0c0c0,
  WHITE: 0xffffff,
  BLACK: 0x000000,
  SHADOW: 0x808080,
  NAVY: 0x000080,
  FONT: 13,
  FAMILY: "pixel",
  SUNKEN: { bevel: "sunken" },
  RAISED: { bevel: "raised" },
  STATUS: { bevel: "status" },
  picked: (on) => ({ backgroundColor: on ? 0x000080 : 0xffffff }),
  ink: (on) => (on ? 0xffffff : 0x000000),
};
const COLORS_7: ControlColors = {
  FACE: SEVEN.face,
  WHITE: SEVEN.white,
  BLACK: SEVEN.text,
  SHADOW: SEVEN.gray,
  NAVY: SEVEN.mark,
  FONT: SEVEN_FONT,
  FAMILY: "segoe",
  SUNKEN: {
    borderWidth: 1,
    borderColor: 0x828790,
    innerBorder: { color: 0xffffff, alpha: 255 },
  },
  RAISED: { borderWidth: 1, borderColor: SEVEN.line },
  STATUS: { borderWidth: 1, borderColor: SEVEN.line },
  picked: (on) => rowStyle({ on }),
  ink: () => SEVEN.text,
};
export function useControlColors(): ControlColors {
  const seven = useSeven();
  const ground = useContext(Ground);
  return useMemo(
    () => (seven ? { ...COLORS_7, FACE: ground } : COLORS_95),
    [seven, ground],
  );
}

// ------------------------------------------------------------ buttons

export type Press = "rest" | "hover" | "pressed" | "disabled" | "default";
const WHITE_LINE = { color: 0xffffff, alpha: 205 };
/** A push button's face. The light ends halfway down, as on everything of Windows 7's. */
export const BUTTON: Record<Press, Style> = {
  rest: {
    borderWidth: 1,
    borderColor: 0x707070,
    borderRadius: 3,
    innerBorder: WHITE_LINE,
    gradient: stops([
      [0, 0xf3f3f3],
      [0.5, 0xebebeb],
      [0.5, 0xdddddd],
      [1, 0xcdcdcd],
    ]),
  },
  hover: {
    borderWidth: 1,
    borderColor: 0x3c7fb1,
    borderRadius: 3,
    innerBorder: { color: 0xffffff, alpha: 200 },
    gradient: stops([
      [0, 0xeaf6fd],
      [0.5, 0xd9f0fc],
      [0.5, 0xbee6fd],
      [1, 0xa7d9f5],
    ]),
  },
  pressed: {
    borderWidth: 1,
    borderColor: 0x2c628b,
    borderRadius: 3,
    innerBorder: { color: 0x9eb0ba, alpha: 170 },
    gradient: stops([
      [0, 0xd8ecf6],
      [0.5, 0xc4e5f6],
      [0.5, 0x98d1ef],
      [1, 0x68b3db],
    ]),
  },
  disabled: {
    borderWidth: 1,
    borderColor: 0xadb2b5,
    borderRadius: 3,
    innerBorder: { color: 0xfcfcfc, alpha: 255 },
    gradient: stops([
      [0, 0xf4f4f4],
      [1, 0xf4f4f4],
    ]),
  },
  /** The one Enter presses: a blue light all around inside its edge. */
  default: {
    borderWidth: 1,
    borderColor: 0x3c7fb1,
    borderRadius: 3,
    innerBorder: { color: 0x48d8fb, alpha: 225 },
    gradient: stops([
      [0, 0xeff6f9],
      [0.5, 0xe6eff3],
      [0.5, 0xd7e4ea],
      [1, 0xc6dbe5],
    ]),
  },
};
export const pressOf = (o: {
  hover: boolean;
  down: boolean;
  disabled?: boolean;
  isDefault?: boolean;
  toggled?: boolean;
}): Press =>
  o.disabled
    ? "disabled"
    : (o.down && o.hover) || o.toggled
      ? "pressed"
      : o.hover
        ? "hover"
        : o.isDefault
          ? "default"
          : "rest";

// ------------------------------------------------------------ fields and marks

/** A field to type in: darker at the top, blue while it has the keyboard. */
export const fieldStyle = (o: {
  hover?: boolean;
  focus?: boolean;
  disabled?: boolean;
}): Style => ({
  borderWidth: 1,
  borderRadius: 1,
  borderColor: o.disabled
    ? 0xafafaf
    : o.focus
      ? 0x569de5
      : o.hover
        ? 0x7eb4ea
        : 0xabadb3,
  backgroundColor: o.disabled ? 0xf0f0f0 : 0xffffff,
});
/** A list's or a view's edge. */
export const VIEW_EDGE: Style = { borderWidth: 1, borderColor: 0x828790 };

const TICK = bitmap(
  [
    ".......ab",
    "......akb",
    "a....akb.",
    "ka..akb..",
    "kka.kk...",
    ".kkkkb...",
    "..kkk....",
    "...k.....",
  ],
  { k: 0x31347c, a: 0x6d71a8, b: 0xa8abd0 },
);
const DOT_ROWS = [
  "..abba..",
  ".bccccb.",
  "accddccb",
  "bcddcccb",
  "bcdccceb",
  "bcccceeb",
  ".bceeeb.",
  "..bbbb..",
];
const DOT = bitmap(DOT_ROWS, {
  a: 0x4a86a8,
  b: 0x1f5c80,
  c: 0x2f94c4,
  d: 0xb9ecfd,
  e: 0x35c0f0,
});

/** A check box's square, or a radio button's circle. */
export function SevenMark({
  round,
  on,
  hover,
  down,
  disabled,
}: {
  round?: boolean;
  on: boolean;
  hover?: boolean;
  down?: boolean;
  disabled?: boolean;
}): ReactNode {
  const hot = !disabled && (hover === true || down === true);
  return (
    <View
      style={{
        width: 13,
        height: 13,
        flexShrink: 0,
        borderWidth: 1,
        borderColor: disabled ? 0xb1b1b1 : hot ? 0x3c7fb1 : 0x8e8f8f,
        borderRadius: round ? 6 : 0,
        innerBorder: { color: 0xf4f4f4, alpha: 255 },
        gradient: disabled
          ? stops([
              [0, 0xf0f0f0],
              [1, 0xf0f0f0],
            ])
          : stops(
              down
                ? [
                    [0, 0x9ed5f2],
                    [1, 0xdff4fd],
                  ]
                : hot
                  ? [
                      [0, 0xb8e2f9],
                      [1, 0xf1fafe],
                    ]
                  : [
                      [0, 0xd0d4d9],
                      [1, 0xf6f6f6],
                    ],
            ),
      }}
    >
      {on ? (
        <View
          image={round ? DOT : TICK}
          style={{
            position: "absolute",
            left: round ? 1.5 : 1,
            top: round ? 1.5 : 1,
            width: round ? 8 : 9,
            height: 8,
          }}
        />
      ) : null}
    </View>
  );
}

// ------------------------------------------------------------ scroll bars and sliders

/** A gradient from left to right, a pixel high, to be tiled down (or from top to bottom, to be tiled across). */
function strip(colors: number[], vertical: boolean): Surface {
  const pixels = Uint32Array.from(colors, (c) => (0xff000000 | c) >>> 0);
  return vertical
    ? { pixels, width: colors.length, height: 1 }
    : { pixels, width: 1, height: colors.length };
}
const ramp = (n: number, list: [number, number][]): number[] =>
  Array.from({ length: n }, (_, i) => {
    const at = i / (n - 1);
    let k = 0;
    while (k < list.length - 2 && at > list[k + 1][0]) k++;
    const [a, from] = list[k];
    const [b, to] = list[k + 1];
    const t = b === a ? 1 : Math.max(0, Math.min(1, (at - a) / (b - a)));
    const ch = (s: number): number =>
      Math.round(((from >> s) & 255) * (1 - t) + ((to >> s) & 255) * t) << s;
    return ch(16) | ch(8) | ch(0);
  });
const bar = (list: [number, number][]) => ({
  v: strip(ramp(14, list), true),
  h: strip(ramp(14, list), false),
});
const THUMB = {
  rest: {
    line: 0x979797,
    face: bar([
      [0, 0xf5f5f5],
      [0.48, 0xe9e9eb],
      [0.52, 0xd9dadc],
      [1, 0xc0c0c4],
    ]),
  },
  hover: {
    line: 0x3c7fb1,
    face: bar([
      [0, 0xe3f4fc],
      [0.48, 0xd6eefb],
      [0.52, 0xa9dbf5],
      [1, 0x9acdf0],
    ]),
  },
  pressed: {
    line: 0x18598a,
    face: bar([
      [0, 0xcaecf9],
      [0.48, 0xafe1f7],
      [0.52, 0x6fcaf0],
      [1, 0x66badd],
    ]),
  },
};
const TRACK = {
  v: strip(
    ramp(16, [
      [0, 0xe3e3e3],
      [0.25, 0xefefef],
      [1, 0xf1f1f1],
    ]),
    true,
  ),
  h: strip(
    ramp(16, [
      [0, 0xe3e3e3],
      [0.25, 0xefefef],
      [1, 0xf1f1f1],
    ]),
    false,
  ),
};
/** What a box has to be a scroll bar's track. */
export const trackImage = (
  vertical: boolean,
): Pick<Props, "image" | "imageTile"> => ({
  image: vertical ? TRACK.v : TRACK.h,
  imageTile: true,
});
/** A scroll bar's thumb, or its arrows' face while the pointer is on them. */
export function ThumbFace({
  vertical,
  state,
  grip,
  children,
}: {
  vertical: boolean;
  state: "rest" | "hover" | "pressed";
  /** Three lines across its middle. */
  grip?: boolean;
  children?: ReactNode;
}): ReactNode {
  const { line, face } = THUMB[state];
  return (
    <View
      style={{
        flexGrow: 1,
        alignSelf: "stretch",
        borderWidth: 1,
        borderColor: line,
        borderRadius: 2,
      }}
    >
      <View
        image={vertical ? face.v : face.h}
        imageTile
        style={{
          flexGrow: 1,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {grip ? (
          <View style={{ flexDirection: vertical ? "column" : "row", gap: 1 }}>
            {[0, 1, 2].map((i) => (
              <View
                key={i}
                style={{ flexDirection: vertical ? "column" : "row" }}
              >
                <View
                  style={{
                    width: vertical ? 8 : 1,
                    height: vertical ? 1 : 8,
                    backgroundColor: state === "rest" ? 0x8a8a8c : 0x34657f,
                  }}
                />
                <View
                  style={{
                    width: vertical ? 8 : 1,
                    height: vertical ? 1 : 8,
                    backgroundColor: 0xfafafa,
                  }}
                />
              </View>
            ))}
          </View>
        ) : null}
        {children}
      </View>
    </View>
  );
}
const ARROW_ROWS = {
  up: ["...k...", "..kkk..", ".kkkkk.", "kkkkkkk"],
  down: ["kkkkkkk", ".kkkkk.", "..kkk..", "...k..."],
  left: ["...k", "..kk", ".kkk", "kkkk", ".kkk", "..kk", "...k"],
  right: ["k...", "kk..", "kkk.", "kkkk", "kkk.", "kk..", "k..."],
};
export type Way = keyof typeof ARROW_ROWS;
const arrows = new Map<string, Surface>();
/** A small triangle. */
export function Triangle({
  way,
  color,
}: {
  way: Way;
  color: number;
}): ReactNode {
  const key = `${way}${color}`;
  let img = arrows.get(key);
  if (img === undefined)
    arrows.set(key, (img = bitmap(ARROW_ROWS[way], { k: color })));
  return (
    <View
      image={img}
      style={{ width: img.width, height: img.height, flexShrink: 0 }}
    />
  );
}

/** One of a scroll bar's arrows: only the arrow, but for the pointer's being on it. */
export function ScrollArrow({
  way,
  pressed,
  disabled,
  ...rest
}: {
  way: Way;
  pressed: boolean;
  disabled?: boolean;
  style: Style;
  testID?: string;
} & Pick<Props, "onMouseDown" | "onMouseMove" | "onMouseUp">): ReactNode {
  const [hover, setHover] = useState(false);
  const vertical = way === "up" || way === "down";
  return (
    <View
      {...rest}
      {...trackImage(vertical)}
      style={{
        ...rest.style,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {!disabled && (hover || pressed) ? (
        <ThumbFace vertical={vertical} state={pressed ? "pressed" : "hover"}>
          <Triangle way={way} color={0x1c3a4f} />
        </ThumbFace>
      ) : (
        <Triangle way={way} color={disabled ? 0xb0b0b0 : 0x505050} />
      )}
    </View>
  );
}
/** A scroll bar's thumb. */
export function ScrollThumb({
  vertical,
  length,
  held,
  style,
  testID,
}: {
  vertical: boolean;
  length: number;
  held: boolean;
  style: Style;
  testID?: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{ position: "absolute", ...style }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <ThumbFace
        vertical={vertical}
        state={held ? "pressed" : hover ? "hover" : "rest"}
        grip={length >= 20}
      />
    </View>
  );
}
/** A slider's channel, and its thumb's face. */
export const CHANNEL: Style = {
  borderWidth: 1,
  borderColor: 0xb0b0b0,
  backgroundColor: 0xe7eaea,
};

// ------------------------------------------------------------ rows, tabs, bars

/**
 * A row or an item of a list, whose light is under the pointer, on what's
 * chosen, and gray on what's chosen in a list without the keyboard. Its
 * edge is there without the light, too, so that nothing in it moves.
 */
export function rowStyle(o: {
  hover?: boolean;
  on?: boolean;
  /** The list hasn't got the keyboard. */
  dim?: boolean;
}): Style {
  if (!o.on && !o.hover)
    return { borderWidth: 1, borderColor: 0xffffff, borderAlpha: 0 };
  if (o.on && o.dim && !o.hover)
    return {
      borderWidth: 1,
      borderColor: 0xd9d9d9,
      borderRadius: 3,
      innerBorder: { color: 0xffffff, alpha: 150 },
      gradient: stops([
        [0, 0xf8f8f8],
        [1, 0xe5e5e5],
      ]),
    };
  const l = o.on ? SELECTED : HOT;
  return {
    borderWidth: 1,
    borderColor: l.edge,
    borderRadius: 3,
    innerBorder: l.light,
    gradient: l.gradient,
  };
}

const TAB = {
  rest: stops([
    [0, 0xf2f2f2],
    [0.5, 0xebebeb],
    [0.5, 0xdddddd],
    [1, 0xcfcfcf],
  ]),
  hover: stops([
    [0, 0xeaf6fd],
    [0.5, 0xd9f0fc],
    [0.5, 0xbee6fd],
    [1, 0xa7d9f5],
  ]),
  on: stops([
    [0, 0xffffff],
    [1, 0xffffff],
  ]),
};
/** A tab's face: the page's white if it's the one that's shown, which stands taller. */
export function SevenTab({
  label,
  on,
  style,
}: {
  label: ReactNode;
  on: boolean;
  style: Style;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      style={{
        position: "absolute",
        borderWidth: 1,
        borderColor: !on && hover ? 0x3c7fb1 : 0x898c95,
        borderRadius: [2, 2, 0, 0],
        gradient: on ? TAB.on : hover ? TAB.hover : TAB.rest,
        innerBorder: on ? undefined : { color: 0xffffff, alpha: 190 },
        alignItems: "center",
        justifyContent: "center",
        ...style,
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {typeof label === "string" ? (
        <Text numberOfLines={1} style={SEVEN_TEXT}>
          {label}
        </Text>
      ) : (
        label
      )}
      {on ? (
        // Over the page's line.
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: -1,
            height: 1,
            backgroundColor: 0xffffff,
          }}
        />
      ) : null}
    </View>
  );
}

/** A menu bar's face, a tool bar's (Explorer's), and a list's headers'. */
export const MENU_BAR: Style = {
  gradient: stops([
    [0, 0xfefeff],
    [7 / 19, 0xe5eaf5],
    [7 / 19, 0xd4dbed],
    [18 / 19, 0xe1e6f6],
    [18 / 19, 0xb6bccc],
    [1, 0xb6bccc],
  ]),
};
export const TOOL_BAR: Style = {
  gradient: stops([
    [0, 0xfdfeff],
    [14 / 31, 0xe9f2fb],
    [14 / 31, 0xdce6f4],
    [28 / 31, 0xdde9f7],
    [28 / 31, 0xe4effb],
    [29 / 31, 0xe4effb],
    [29 / 31, 0xcddaea],
    [1, 0xcddaea],
  ]),
};
export const TOOL_BAR_LINE = 0xa0afc3;
export const TOOL_TEXT = 0x1e395b;
/** A button of a tool bar: only its label, but for the pointer. */
export const toolStyle = (state: Press): Style =>
  state === "hover"
    ? {
        borderWidth: 1,
        borderColor: 0xbbcadb,
        borderRadius: 3,
        innerBorder: { color: 0xffffff, alpha: 200 },
        gradient: stops([
          [0, 0xfcfdfe],
          [0.45, 0xeaf1fa],
          [0.5, 0xd9e6f4],
          [1, 0xe5f0fb],
        ]),
      }
    : state === "pressed"
      ? {
          borderWidth: 1,
          borderColor: 0x9ab0ca,
          borderRadius: 3,
          innerBorder: { color: 0xb8c7d9, alpha: 140 },
          gradient: stops([
            [0, 0xdce6f3],
            [0.45, 0xd1ddec],
            [0.5, 0xc0d1e5],
            [1, 0xd0e0f1],
          ]),
        }
      : { borderWidth: 1, borderAlpha: 0, borderColor: 0xffffff };
export const HEADER_TEXT = 0x4c607a;
/** A column's header. */
export function SevenHeader({
  children,
  style,
  arrow,
  ...rest
}: {
  children?: ReactNode;
  style?: Style;
  /** Sorted by it: which way. */
  arrow?: "up" | "down";
} & Props): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      {...rest}
      style={{
        justifyContent: "center",
        ...style,
        gradient: hover
          ? stops([
              [0, 0xf5fbfe],
              [0.45, 0xe3f7ff],
              [0.5, 0xbde9fc],
              [1, 0xb7e7fb],
            ])
          : stops([
              [0, 0xffffff],
              [0.45, 0xffffff],
              [0.5, 0xf7f8fa],
              [1, 0xf1f2f4],
            ]),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {children}
      <View
        style={{
          position: "absolute",
          right: 0,
          top: 0,
          bottom: 0,
          width: 1,
          backgroundColor: hover ? 0x93c9e3 : 0xe0e3e8,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: 1,
          backgroundColor: 0xd5d5d5,
        }}
      />
      {arrow === undefined ? null : (
        <View
          style={{
            position: "absolute",
            top: 1,
            left: 0,
            right: 0,
            alignItems: "center",
          }}
        >
          <Triangle way={arrow} color={0x9fb6cc} />
        </View>
      )}
    </View>
  );
}

/** How far something is (0 to 1): green under glass, in a gray channel. */
export function ProgressBar({
  part,
  width,
  height = 15,
  testID,
}: {
  part: number;
  width: number;
  height?: number;
  testID?: string;
}): ReactNode {
  const done = Math.round((width - 2) * Math.max(0, Math.min(1, part)));
  return (
    <View
      testID={testID}
      style={{
        width,
        height,
        flexShrink: 0,
        borderWidth: 1,
        borderColor: 0xb2b2b2,
        borderRadius: 2,
        gradient: stops([
          [0, 0xf3f3f3],
          [0.45, 0xe0e0e0],
          [0.45, 0xcacaca],
          [1, 0xdedede],
        ]),
      }}
    >
      {done === 0 ? null : (
        <View
          style={{
            width: done,
            height: height - 2,
            gradient: stops([
              [0, 0xcdffcd],
              [0.45, 0x8fee99],
              [0.45, 0x00d328],
              [1, 0x4be469],
            ]),
          }}
        />
      )}
    </View>
  );
}

/** The strip at the bottom of a dialog or a message box that its buttons are in. */
export const BUTTON_STRIP: Style = {
  backgroundColor: 0xf0f0f0,
};

// ------------------------------------------------------------ the wallpaper

/** The last one made: it's kept for as long as the screen and the wallpaper are the same. */
let last: { key: string; art: Surface } | null = null;
/** Wallpaper `name` for a w x h screen, made when it's first asked for. */
export function artWallpaper(name: ArtName, w: number, h: number): Surface {
  const key = `${name} ${w}x${h}`;
  if (last?.key !== key) last = { key, art: paintArt(name, w, h) };
  return last.art;
}

const small = new Map<string, Surface>();
/** A small picture of it: a quarter as big a one would be, shrunk. */
export function smallArt(name: ArtName, w: number, h: number): Surface {
  const key = `${name} ${w}x${h}`;
  let s = small.get(key);
  if (s === undefined)
    small.set(key, (s = shrinkSurface(paintArt(name, w * 4, h * 4), w, h)));
  return s;
}

/** The desktop's wallpaper, if it's one that's made in code and no picture is over it. */
export function WallpaperArt({
  width,
  height,
}: {
  width: number;
  height: number;
}) {
  const { art, image } = useTheme().theme.wallpaper;
  const shown = image === undefined ? art : undefined;
  const surface = useMemo(
    () => (shown === undefined ? null : artWallpaper(shown, width, height)),
    [shown, width, height],
  );
  return surface === null ? null : (
    <View
      image={surface}
      style={{ position: "absolute", left: 0, top: 0, width, height }}
    />
  );
}
