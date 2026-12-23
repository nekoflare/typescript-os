// A window's frame in the aero look, as Windows 7's: glass between a dark
// line and a light one, a title in black with a white cloud behind it, and
// caption buttons that hang from the top edge and light up under the pointer,
// blue, or red for the close button. The numbers are glass.ts's.
import { useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import type { Props, Style } from "@/react-fb";
import type { IconName, Surface } from "@/fb";
import { AppIcon } from "../ui";
import type { Theme } from "../theme";
import {
  BORDER,
  CAPTION,
  CAPTION_CLOSE,
  CAPTION_H,
  CAPTION_HALO,
  CAPTION_RIGHT,
  CAPTION_W,
  CLIENT_DARK,
  CLIENT_LIGHT,
  CORNER,
  CORNER_LIGHT,
  GLYPHS,
  GLYPH_OFF,
  GLYPH_OUTLINE,
  MAX_TITLE_H,
  OUTLINE,
  SHADOW,
  SHADOW_LOOK,
  SIDE_LIGHT,
  TITLE_H,
  glassOf,
} from "./glass";
import type { CaptionState } from "./glass";

/** 0xRRGGBB, so opaque (0-255), premultiplied. */
function premultiplied(color: number, alpha: number): number {
  const ch = (s: number) =>
    Math.round((((color >> s) & 0xff) * alpha) / 255) << s;
  return ((alpha << 24) | ch(16) | ch(8) | ch(0)) >>> 0;
}

type Kind = keyof typeof GLYPHS;
const glyphs = new Map<string, Surface>();
/** A caption button's glyph, as a picture (made once): `off` is what a button that does nothing has. */
function glyphSurface(kind: Kind, off = false): Surface {
  const key = `${kind}${off ? " off" : ""}`;
  let s = glyphs.get(key);
  if (s === undefined) {
    const { rows, whites } = GLYPHS[kind];
    const width = rows[0].length;
    const pixels = new Uint32Array(width * rows.length);
    rows.forEach((row, y) => {
      for (let x = 0; x < width; x++) {
        const c = row[x];
        if (c === " ") continue;
        const alpha = off ? GLYPH_OFF.alpha : 255;
        pixels[y * width + x] =
          c === "o"
            ? premultiplied(off ? 0xffffff : whites[y], alpha)
            : premultiplied(
                off ? GLYPH_OFF.outline : GLYPH_OUTLINE,
                c === "#" ? alpha : Math.round(alpha * 0.59),
              );
      }
    });
    s = { pixels, width, height: rows.length };
    glyphs.set(key, s);
  }
  return s;
}

const halos = new Map<string, Surface>();
/** The light around a w x h box: strongest at its edge, gone `reach` pixels from it. */
function halo(
  w: number,
  h: number,
  { color, alpha }: { color: number; alpha: number },
): Surface {
  const key = `${w}x${h}:${color}`;
  let s = halos.get(key);
  if (s === undefined) {
    const { reach } = CAPTION_HALO;
    const width = w + 2 * reach;
    const height = h + 2 * reach;
    const pixels = new Uint32Array(width * height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const dx = Math.max(reach - x, 0, x - (reach + w - 1));
        const dy = Math.max(reach - y, 0, y - (reach + h - 1));
        const t = 1 - Math.hypot(dx, dy) / (reach + 1);
        if (t > 0)
          pixels[y * width + x] = premultiplied(
            color,
            Math.round(alpha * t * t),
          );
      }
    s = { pixels, width, height };
    halos.set(key, s);
  }
  return s;
}

/** A caption button; `first` and `last` are the ones with a round corner at the bottom left and right. */
function CaptionButton({
  kind,
  active,
  disabled,
  first,
  last,
  onHot,
  onClick,
  testID,
}: {
  kind: Kind;
  active: boolean;
  disabled?: boolean;
  first: boolean;
  last: boolean;
  /** The pointer came onto it, or left it: the light around it is the title bar's to draw. */
  onHot: (on: boolean) => void;
  onClick: () => void;
  testID: string;
}) {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const live = hover && !disabled;
  const state: CaptionState = live
    ? down
      ? "pressed"
      : "hover"
    : active
      ? "rest"
      : "inactive";
  const close = kind === "close";
  const look = (close ? CAPTION_CLOSE : CAPTION)[state];
  const w = CAPTION_W[kind];
  const h = CAPTION_H - 1;
  const glyph = glyphSurface(kind, disabled);
  const corners: [number, number, number, number] = [
    0,
    0,
    last ? 5 : 0,
    first ? 5 : 0,
  ];
  return (
    <View
      testID={testID}
      style={{ width: w, height: CAPTION_H }}
      onMouseEnter={() => {
        setHover(true);
        if (!disabled) onHot(true);
      }}
      onMouseLeave={() => {
        setHover(false);
        setDown(false);
        onHot(false);
      }}
      onMouseDown={(e) => {
        if (e.button === 0) setDown(true);
      }}
      onMouseUp={() => setDown(false)}
      onClick={() => !disabled && onClick()}
    >
      {/* (Its edge is the frame's at the top, and shared with the button before it.) */}
      <View
        style={{
          position: "absolute",
          left: first ? 0 : -1,
          top: -1,
          right: 0,
          height: h,
          borderWidth: 1,
          borderColor: look.edge.color,
          borderAlpha: look.edge.alpha,
          borderRadius: corners,
          innerBorder: look.inner,
          gradient: look.gradient,
          glow:
            look.glow === undefined
              ? undefined
              : { ...look.glow, x: (w + 1) / 2, y: h },
        }}
      />
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: -1,
          height: 1,
          backgroundColor: 0xfcfcfc,
          backgroundAlpha: active ? 255 : 100,
        }}
      />
      <View
        image={glyph}
        style={{
          position: "absolute",
          left: GLYPHS[kind].x,
          top: GLYPHS[kind].y - 1,
          width: glyph.width,
          height: glyph.height,
        }}
      />
    </View>
  );
}

/** The style of a window's outermost box: glass and its lines, or the title bar's glass alone when it's maximized. */
export function frameStyle(theme: Theme, active: boolean, max: boolean): Style {
  const line = active ? OUTLINE.active : OUTLINE.inactive;
  if (max)
    return {
      glass: glassOf(theme, { active }),
      // (Maximized, Windows 7's glass is darker.)
      backgroundColor: 0x000000,
      backgroundAlpha: active ? 56 : 30,
    };
  return {
    glass: glassOf(theme, { active, radius: CORNER }),
    borderWidth: 1,
    borderColor: 0x000000,
    borderAlpha: line,
    borderRadius: CORNER,
    innerBorder: { color: 0xffffff, alpha: line },
    shadow: active ? SHADOW.active : SHADOW.inactive,
    shadowLook: active ? SHADOW_LOOK.active : SHADOW_LOOK.inactive,
  };
}

/** What's in a window goes in a box with this style: inside the frame, in a dark line (which isn't its own if the glass goes on into it: FrameLights draws it, lower). */
export function clientStyle(
  max: boolean,
  background: number,
  glassTop = 0,
): Style {
  if (glassTop > 0)
    return max
      ? { flexGrow: 1 }
      : {
          flexGrow: 1,
          marginHorizontal: BORDER - 1,
          marginBottom: BORDER - 1,
          marginTop: 0,
        };
  return max
    ? { flexGrow: 1, backgroundColor: background }
    : {
        flexGrow: 1,
        marginHorizontal: BORDER - 2,
        marginBottom: BORDER - 2,
        borderWidth: 1,
        borderColor: CLIENT_DARK.color,
        borderAlpha: CLIENT_DARK.alpha,
        backgroundColor: background,
      };
}

/** The lights in the glass, and the light line around what's in the window: under the title bar and the content. `frameless`: without the title bar's. */
export function FrameLights({
  active,
  w,
  h,
  glassTop = 0,
}: {
  active: boolean;
  w: number;
  h: number;
  /** How far the glass goes on into the content (wm.ts's WinLook). */
  glassTop?: number;
}): ReactNode {
  const light = active ? SIDE_LIGHT.active : SIDE_LIGHT.inactive;
  const side = Math.max(25, Math.floor(h / 4));
  const corner = {
    color: 0xffffff,
    alpha: active ? CORNER_LIGHT.alpha : CORNER_LIGHT.alpha >> 1,
    radius: CORNER_LIGHT.height,
    flat: true,
  };
  const lit = CORNER_LIGHT.width;
  // (From the inside of the frame's dark line on. The boxes are in one as big
  // as the window that leaves its room to the next, for what's placed
  // absolutely is painted over what isn't.)
  const box = (left: number, top: number, width: number, height: number) =>
    ({ position: "absolute", left, top, width, height }) as const;
  return (
    <View style={{ height: h - 2, marginBottom: 2 - h }}>
      <View
        style={{
          ...box(1, 1, lit, CORNER_LIGHT.height),
          borderRadius: [CORNER - 2, 0, 0, 0],
          glow: { ...corner, x: 0, y: 0 },
        }}
      />
      <View
        style={{
          ...box(w - 3 - lit, 1, lit, CORNER_LIGHT.height),
          borderRadius: [0, CORNER - 2, 0, 0],
          glow: { ...corner, x: lit, y: 0 },
        }}
      />
      {[1, w - BORDER + 1].map((x) => (
        <View
          key={x}
          style={{ ...box(x, TITLE_H - 1, BORDER - 4, side), gradient: light }}
        />
      ))}
      <View
        style={{
          ...box(
            BORDER - 3,
            TITLE_H + glassTop - 3,
            w - 2 * BORDER + 4,
            h - TITLE_H - glassTop - BORDER + 4,
          ),
          borderWidth: 1,
          borderColor: CLIENT_LIGHT.color,
          borderAlpha: CLIENT_LIGHT.alpha,
          borderRadius: 1,
        }}
      />
      {glassTop > 0 ? (
        // (What's in the window has no line of its own then.)
        <View
          style={{
            ...box(
              BORDER - 2,
              TITLE_H + glassTop - 2,
              w - 2 * BORDER + 2,
              h - TITLE_H - glassTop - BORDER + 2,
            ),
            borderWidth: 1,
            borderColor: CLIENT_DARK.color,
            borderAlpha: CLIENT_DARK.alpha,
          }}
        />
      ) : null}
    </View>
  );
}

export type TitleBarProps = {
  tid: string;
  title: string;
  icon: IconName | Surface;
  active: boolean;
  max: boolean;
  /** Its maximize button does nothing (a window that fits its content). */
  fixed: boolean;
  /** A dialog's: no icon, and only the close button. */
  dialog: boolean;
  /** No title and no icon: the content goes on up into the glass. */
  bare?: boolean;
  /** Only the close button, but the icon and the title are there. */
  closeOnly?: boolean;
  /** No title beside the icon. */
  untitled?: boolean;
  onMinimize: () => void;
  onMaximize: () => void;
  onClose: () => void;
  /** Dragging and double-clicking the bar. */
  handlers: Pick<
    Props,
    "onMouseDown" | "onMouseMove" | "onMouseUp" | "onDoubleClick"
  >;
  /** Presses on the buttons, which are none on the bar. */
  captions: Pick<Props, "onMouseDown" | "onDoubleClick">;
};

/** The title bar: icon, title, and the buttons. */
export function AeroTitleBar({
  tid,
  title,
  icon,
  active,
  max,
  fixed,
  dialog,
  bare = false,
  closeOnly = false,
  untitled = false,
  onMinimize,
  onMaximize,
  onClose,
  handlers,
  captions,
}: TitleBarProps) {
  // (In a frame the bar is inside its dark line, and ends above the lines around the content.)
  const height = max ? MAX_TITLE_H : TITLE_H - 2;
  const iconY = max ? 2 : 6;
  const alone = dialog || closeOnly;
  const buttons = CAPTION_W.close + (alone ? 0 : CAPTION_W.min + CAPTION_W.max);
  const right = (max ? 2 : CAPTION_RIGHT) - (max ? 0 : 1);
  const top = max ? 0 : 1;
  const [hot, setHot] = useState<Kind | null>(null);
  const onHot = (kind: Kind) => (on: boolean) =>
    setHot((now) => (on ? kind : now === kind ? null : now));
  const restore: Kind = max ? "restore" : "max";
  const lit =
    hot === null
      ? null
      : halo(
          CAPTION_W[hot],
          CAPTION_H - 1,
          hot === "close" ? CAPTION_HALO.close : CAPTION_HALO.button,
        );
  /** How far the button that's lit is from the right one's end. */
  const hotRight =
    hot === "close" ? 0 : CAPTION_W.close + (hot === "min" ? CAPTION_W.max : 0);
  return (
    <View testID={`${tid}-title`} style={{ height }} {...handlers}>
      {dialog || bare ? null : (
        <View
          style={{ position: "absolute", left: max ? 4 : 7, top: iconY }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
        >
          <AppIcon icon={icon} size={16} />
        </View>
      )}
      <View
        style={{
          position: "absolute",
          left: (dialog ? 7 : max ? 25 : 28) - GLOW_PAD,
          top: iconY - 1 - GLOW_PAD,
          right: right + buttons + 4,
          // (As wide as the title is: so is the cloud behind it.)
          alignItems: "start",
        }}
      >
        <Text
          numberOfLines={1}
          style={{
            fontFamily: "segoe",
            fontSize: 12,
            color: 0x000000,
            paddingHorizontal: GLOW_PAD,
            paddingVertical: GLOW_PAD,
            textGlow: {
              color: 0xffffff,
              alpha: active ? 240 : 190,
              radius: 12,
            },
          }}
        >
          {bare || untitled ? "" : title}
        </Text>
      </View>
      {lit === null ? null : (
        <View
          image={lit}
          style={{
            position: "absolute",
            right: right + hotRight - CAPTION_HALO.reach,
            top: top - 1 - CAPTION_HALO.reach,
            width: lit.width,
            height: lit.height,
          }}
        />
      )}
      {/* The light line below and beside the buttons. */}
      <View
        style={{
          position: "absolute",
          right: right - 1,
          top: top - 1,
          width: buttons + 2,
          height: CAPTION_H,
          borderWidth: 1,
          borderColor: 0xfefefe,
          borderAlpha: active ? 169 : 95,
          borderRadius: [0, 0, 6, 6],
        }}
      />
      <View
        style={{
          position: "absolute",
          right,
          top,
          flexDirection: "row",
        }}
        {...captions}
      >
        {alone ? null : (
          <CaptionButton
            testID={`${tid}-min`}
            kind="min"
            onHot={onHot("min")}
            active={active}
            first
            last={false}
            onClick={onMinimize}
          />
        )}
        {alone ? null : (
          <CaptionButton
            testID={`${tid}-max`}
            kind={restore}
            onHot={onHot(restore)}
            active={active}
            disabled={fixed}
            first={false}
            last={false}
            onClick={onMaximize}
          />
        )}
        <CaptionButton
          testID={`${tid}-close`}
          kind="close"
          onHot={onHot("close")}
          active={active}
          first={alone}
          last
          onClick={onClose}
        />
      </View>
    </View>
  );
}
/** Room for the cloud around the title. */
const GLOW_PAD = 14;

/** The close button's X, for the other red buttons there are. */
export function CloseGlyph({ small }: { small?: boolean }): ReactNode {
  const g = glyphSurface("close");
  return (
    <View
      image={g}
      style={{ width: g.width, height: g.height, marginTop: small ? 0 : 1 }}
    />
  );
}
