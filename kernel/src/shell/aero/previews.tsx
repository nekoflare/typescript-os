// The previews over a taskbar button: a panel of glass with a small picture
// of each of an app's windows, which goes on moving as the window does, its
// title, and a red button that closes it. The pointer resting on one shows
// where its window is: the others turn to glass (Aero Peek).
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
import { useTheme } from "../theme";
import { AppIcon } from "../ui";
import type { Win } from "../wm";
import {
  CAPTION_CLOSE,
  SHADOW,
  SHADOW_LOOK,
  TASKBAR_H,
  contentSize,
  glassOf,
} from "./glass";
import { CloseGlyph } from "./titlebar";
import { peek, thumbnail } from "./windows";

/** The biggest picture, and the room around it (measured of Windows 7's at 96 dots per inch). */
const PICTURE = { w: 200, h: 150 };
const PAD = 8;
const HEADER = 21;
const TOP = 7;
/** The panel's own edge. */
const EDGE = 9;
const CELL_W = PICTURE.w + 2 * PAD + 1;
/** A cell is as high as the highest of the pictures needs. */
const pictureHeight = (wins: Win[]): number =>
  Math.max(
    40,
    ...wins.map((w) => {
      const c = contentSize(w.maximized, w.w, w.h);
      return Math.round(
        c.h * Math.min(1, PICTURE.w / c.w, PICTURE.h / Math.max(1, c.h)),
      );
    }),
  );
const cellHeight = (picture: number): number => TOP + HEADER + picture + PAD;
/** How often the pictures are made anew (ms), and how long until the pointer on one shows its window. */
const LIVE_MS = 200;
const PEEK_MS = 500;

/** How many go beside each other: what the screen has room for. */
const perRow = (n: number, screenW: number): number =>
  Math.min(n, Math.max(1, Math.floor((screenW - 2 * EDGE - 8) / CELL_W)));
export const previewsWidth = (n: number, screenW: number): number =>
  perRow(n, screenW) * CELL_W + 2 * EDGE;

/** A small picture of a window, as it is now. */
export function LivePicture({
  win,
  maxW,
  maxH,
  inside,
  every = LIVE_MS,
}: {
  win: Win;
  maxW: number;
  maxH: number;
  /** Without its frame. */
  inside: boolean;
  every?: number;
}): ReactNode {
  const [picture, setPicture] = useState(() =>
    thumbnail(win, maxW, maxH, inside),
  );
  const now = useRef(win);
  now.current = win;
  useEffect(() => {
    const t = setInterval(
      () => setPicture(thumbnail(now.current, maxW, maxH, inside)),
      every,
    );
    return () => clearInterval(t);
  }, [maxW, maxH, inside, every]);
  if (picture === null) return null;
  return (
    <View
      image={picture}
      style={{ width: picture.width, height: picture.height, flexShrink: 0 }}
    >
      {inside ? (
        // (A dark line around it.)
        <View
          style={{
            flexGrow: 1,
            borderWidth: 1,
            borderColor: 0x000000,
            borderAlpha: 130,
          }}
        />
      ) : null}
    </View>
  );
}

function Preview({
  win,
  icon,
  high,
  onPick,
  onClose,
}: {
  win: Win;
  icon: IconName | Surface;
  /** How high the pictures' place is. */
  high: number;
  onPick: () => void;
  onClose: () => void;
}) {
  const [hover, setHover] = useState(false);
  const [onX, setOnX] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      peek(null);
    },
    [],
  );
  const red = CAPTION_CLOSE[onX ? "hover" : "rest"];
  return (
    <View
      testID={`preview-${win.id}`}
      style={{
        width: CELL_W,
        height: cellHeight(high),
        borderWidth: 1,
        borderColor: 0xffffff,
        borderAlpha: hover ? 90 : 0,
        borderRadius: 3,
        backgroundColor: 0xffffff,
        backgroundAlpha: hover ? 46 : 0,
      }}
      onMouseEnter={() => {
        setHover(true);
        timer.current = setTimeout(() => peek(win.id), PEEK_MS);
      }}
      onMouseLeave={() => {
        setHover(false);
        clearTimeout(timer.current);
        peek(null);
      }}
      onClick={() => {
        clearTimeout(timer.current);
        peek(null);
        onPick();
      }}
    >
      <View
        style={{
          height: HEADER,
          paddingBottom: 5,
          marginTop: TOP - 1,
          marginHorizontal: PAD,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
        }}
      >
        <AppIcon icon={icon} size={16} />
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }}>
          <Text numberOfLines={1} style={{ fontSize: 12, color: 0xffffff }}>
            {win.title}
          </Text>
        </View>
        {hover ? (
          <View
            testID={`preview-${win.id}-close`}
            style={{
              width: 17,
              height: 17,
              borderWidth: 1,
              borderColor: red.edge.color,
              borderRadius: 3,
              innerBorder: red.inner,
              gradient: red.gradient,
              alignItems: "center",
              justifyContent: "center",
            }}
            onMouseEnter={() => setOnX(true)}
            onMouseLeave={() => setOnX(false)}
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
          >
            <CloseGlyph small />
          </View>
        ) : null}
      </View>
      <View
        style={{
          width: CELL_W - 2,
          height: high,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <LivePicture win={win} maxW={PICTURE.w} maxH={PICTURE.h} inside />
      </View>
    </View>
  );
}

export function Previews({
  wins,
  icon,
  left,
  screenW,
  onEnter,
  onLeave,
  onPick,
  onClose,
}: {
  wins: Win[];
  icon: IconName | Surface;
  left: number;
  screenW: number;
  onEnter: () => void;
  onLeave: () => void;
  onPick: (w: Win) => void;
  onClose: (w: Win) => void;
}) {
  const { theme } = useTheme();
  const n = perRow(wins.length, screenW);
  const high = pictureHeight(wins);
  return (
    <View
      testID="previews"
      layer
      style={{
        position: "absolute",
        left: Math.round(left),
        bottom: TASKBAR_H + 8,
        width: previewsWidth(wins.length, screenW),
        padding: EDGE - 1,
        flexDirection: "row",
        flexWrap: "wrap",
        ...panelStyle(theme),
        height: Math.ceil(wins.length / n) * cellHeight(high) + 2 * EDGE,
      }}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {wins.map((w) => (
        <Preview
          key={w.id}
          win={w}
          icon={w.icon ?? icon}
          high={high}
          onPick={() => onPick(w)}
          onClose={() => onClose(w)}
        />
      ))}
    </View>
  );
}

/** A panel of dark glass: the previews', Alt+Tab's. */
export const panelStyle = (theme: Parameters<typeof glassOf>[0]) =>
  ({
    glass: glassOf(theme, { radius: 7 }),
    borderWidth: 1,
    borderColor: 0x000000,
    borderAlpha: 153,
    borderRadius: 7,
    innerBorder: { color: 0xffffff, alpha: 102 },
    gradient: [
      { at: 0, color: 0x000000, alpha: 76 },
      { at: 1, color: 0x000000, alpha: 10 },
    ],
    shadow: SHADOW.inactive,
    shadowLook: SHADOW_LOOK.inactive,
    fontFamily: "segoe",
  }) as const;
