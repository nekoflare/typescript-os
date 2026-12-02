// The modern look's window decorations: Windows 11's, in dark mode, as its
// window manager draws them for a window with a standard frame. Everything
// here was measured from screenshots of a real one (./fluent-data.ts,
// kernel/tools/fluent-capture/): the rounded corners and translucent border
// (react-fb's `frame`), the title bar's height, where the icon and the title
// sit, the caption buttons' sizes and colors, and their glyphs pixel for
// pixel in each state. The title is Segoe UI at 12 pixels, white (gray when
// the window is inactive). The shadow is react-fb's own.
import { useState } from "react";
import { Text, View } from "@/react-fb";
import type { Props } from "@/react-fb";
import type { FrameTile, IconName, Surface } from "@/fb";
import { opaque } from "@/fb";
import { AppIcon } from "./ui";
import {
  CLOSE_GLYPH,
  CORNER_MASK,
  CORNER_RING,
  MAX_GLYPH,
  MIN_GLYPH,
  RESTORE_GLYPH,
} from "./fluent-data";
import type { GlyphPatch, GlyphState } from "./fluent-data";

/** The corners and border; the border is about 45% opaque (its premultiplied gray is 47 along the edges). */
export const FRAME: FrameTile = {
  size: 9,
  mask: new Uint8Array(CORNER_MASK),
  ring: new Uint8Array(CORNER_RING),
  ringAlpha: 625,
};

/** The title bar's color, and the title's. */
export const TITLE_BG = 0x202020;
const TITLE_TEXT = 0xffffff;
const TITLE_TEXT_INACTIVE = 0x797979;

// A normal window has a 1 pixel border all round, inside which the title bar
// is 30 pixels: caption buttons 29 high along its top, the icon at (8, 6),
// the title 22 pixels right of the icon. A maximized one has no border and a
// 23 pixel title bar, buttons 21 high, the icon at (2, 3) and every glyph a
// pixel left and 4 up.
export const BORDER = 1;
export const TITLE_H = 30;
export const MAX_TITLE_H = 23;

/** The content area of a w x h window. */
export function contentSize(
  max: boolean,
  w: number,
  h: number,
): { w: number; h: number } {
  return max
    ? { w, h: h - MAX_TITLE_H }
    : { w: w - 2 * BORDER, h: h - 2 * BORDER - TITLE_H };
}
/** The window that has a w x h content area. */
export function frameSize(w: number, h: number): { w: number; h: number } {
  return { w: w + 2 * BORDER, h: h + 2 * BORDER + TITLE_H };
}

// Button backgrounds by state; at rest they are the title bar.
const HOVER = 0x2d2d2d;
const PRESSED = 0x2a2a2a;
const CLOSE_HOVER = 0xc42b1c;
const CLOSE_PRESSED = 0xb22a1b;

const surfaces = new Map<GlyphPatch, Partial<Record<GlyphState, Surface>>>();

/** A glyph's patch for a state, as a surface (made once). */
function glyphSurface(g: GlyphPatch, state: GlyphState): Surface {
  let byState = surfaces.get(g);
  if (byState === undefined) {
    byState = {};
    surfaces.set(g, byState);
  }
  let s = byState[state];
  if (s === undefined) {
    const src = g.pixels[state];
    const pixels = new Uint32Array(src.length);
    for (let i = 0; i < src.length; i++) pixels[i] = opaque(src[i]);
    s = { pixels, width: g.w, height: g.h };
    byState[state] = s;
  }
  return s;
}

type CaptionProps = {
  kind: "min" | "max" | "restore" | "close";
  active: boolean;
  max: boolean;
  disabled?: boolean;
  onClick: () => void;
  testID: string;
};

const GLYPHS: Record<CaptionProps["kind"], GlyphPatch> = {
  min: MIN_GLYPH,
  max: MAX_GLYPH,
  restore: RESTORE_GLYPH,
  close: CLOSE_GLYPH,
};

/** How wide the three caption buttons are together. */
const CAPTIONS_W = 3 * 46;

/** A caption button: 46 wide (the close button of a normal window 45, the border taking its last column). */
function CaptionButton({
  kind,
  active,
  max,
  disabled,
  onClick,
  testID,
}: CaptionProps) {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const close = kind === "close";
  const live = hover && !disabled;
  const state: GlyphState = live
    ? down
      ? "pressed"
      : "hover"
    : active && !disabled
      ? "rest"
      : "inactive";
  const bg =
    state === "pressed"
      ? close
        ? CLOSE_PRESSED
        : PRESSED
      : state === "hover"
        ? close
          ? CLOSE_HOVER
          : HOVER
        : undefined;
  const g = GLYPHS[kind];
  const dx = max ? 1 : 0;
  const dy = max ? 4 : 0;
  return (
    <View
      testID={testID}
      style={{
        width: close && !max ? 45 : 46,
        height: max ? 21 : 29,
        backgroundColor: bg,
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setDown(false);
      }}
      onMouseDown={(e) => {
        if (e.button === 0) setDown(true);
      }}
      onMouseUp={() => setDown(false)}
      onClick={() => !disabled && onClick()}
    >
      <View
        image={glyphSurface(g, state)}
        style={{
          position: "absolute",
          left: g.x - dx,
          top: g.y - dy,
          width: g.w,
          height: g.h,
        }}
      />
    </View>
  );
}

type TitleBarProps = {
  tid: string;
  title: string;
  icon: IconName | Surface;
  active: boolean;
  max: boolean;
  /** No maximize button (a window that fits its content). */
  fixed: boolean;
  /** A dialog's: no icon, and only the close button. */
  dialog?: boolean;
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

/** The title bar: icon, title, and the minimize, maximize (or restore) and close buttons. */
export function FluentTitleBar({
  tid,
  title,
  icon,
  active,
  max,
  fixed,
  dialog,
  onMinimize,
  onMaximize,
  onClose,
  handlers,
  captions,
}: TitleBarProps) {
  const iconX = max ? 2 : 8;
  const iconY = max ? 3 : 6;
  return (
    <View
      testID={`${tid}-title`}
      style={{
        height: max ? MAX_TITLE_H : TITLE_H,
        flexDirection: "row",
        backgroundColor: TITLE_BG,
      }}
      {...handlers}
    >
      {dialog ? null : (
        <View style={{ position: "absolute", left: iconX, top: iconY }}>
          <AppIcon icon={icon} size={16} />
        </View>
      )}
      {/* The title's line box starts level with the icon, its baseline 13 below (Segoe UI's ascent at 12px); it ends 8 short of the buttons. */}
      <View
        style={{
          position: "absolute",
          left: dialog ? iconX + 4 : iconX + 22,
          top: iconY,
          right: CAPTIONS_W + 8,
        }}
      >
        <Text
          numberOfLines={1}
          style={{
            fontFamily: "segoe",
            fontSize: 12,
            fontWeight: "normal",
            color: active ? TITLE_TEXT : TITLE_TEXT_INACTIVE,
          }}
        >
          {title}
        </Text>
      </View>
      <View style={{ flexGrow: 1 }} />
      <View style={{ flexDirection: "row", alignItems: "start" }} {...captions}>
        {dialog ? null : (
          <CaptionButton
            testID={`${tid}-min`}
            kind="min"
            active={active}
            max={max}
            onClick={onMinimize}
          />
        )}
        {dialog ? null : (
          <CaptionButton
            testID={`${tid}-max`}
            kind={max ? "restore" : "max"}
            active={active}
            max={max}
            disabled={fixed}
            onClick={onMaximize}
          />
        )}
        <CaptionButton
          testID={`${tid}-close`}
          kind="close"
          active={active}
          max={max}
          onClick={onClose}
        />
      </View>
    </View>
  );
}
