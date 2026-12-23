// The volume in the aero look, as Windows 7 has it: what the tray's speaker
// opens, and the Volume Mixer, a column for the output and one for each
// program that has played something. Sizes and colors were measured from
// pictures of both. A program's slider stands where it's heard, on the
// output's scale: the line across is the output's volume, which none is over.
import { Fragment, useEffect, useLayoutEffect, useState } from "react";
import type { ReactNode } from "react";
import type { IconName, Surface } from "@/fb";
import { Text, View } from "@/react-fb";
import type { PointerEvent, Style } from "@/react-fb";
import {
  audioSessions,
  defaultMixer,
  setSessionLevel,
  systemSession,
} from "@/aud/mixer";
import type { AudioSession, Mixer } from "@/aud/mixer";
import { systemSound } from "@/aud/sounds";
import { ScrollBar } from "../apps/paint/widgets";
import { app, SHOWN_APPS } from "../app-list";
import { AppIcon } from "../ui";
import { useWM } from "../wm";
import type { WM } from "../wm";
import { SEVEN, SEVEN_TEXT } from "./controls";
import { labelLines } from "./label";
import { useTitleBar } from "./windows";

const LINE = 0xd5dfe5;

// ------------------------------------------------------------ the slider

/** A color over white, `alpha` (0 to 1) opaque, premultiplied. */
const ink = (color: number, alpha: number): number => {
  const a = Math.round(255 * alpha);
  const ch = (s: number): number =>
    Math.round((((color >> s) & 255) * a) / 255);
  return ((a << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)) >>> 0;
};
/** Color `c` over `under`, `alpha` (0 to 1) opaque. */
const over = (c: number, under: number, alpha: number): number => {
  const ch = (s: number): number =>
    Math.round(((c >> s) & 255) * alpha + ((under >> s) & 255) * (1 - alpha)) <<
    s;
  return ch(16) | ch(8) | ch(0);
};

type ThumbState = "rest" | "hover" | "focus";
type ThumbLook = {
  line: number;
  /** Of its eight rows inside the line, the first and the last are only the light. */
  light: readonly number[];
  face: readonly number[];
};
const BLUE_FACE = [0xe7f5fd, 0xe2f3fc, 0xdbf1fc, 0xbde6fd, 0xb6e2fb, 0xaedef8];
const THUMBS: Record<ThumbState, ThumbLook> = {
  rest: {
    line: 0x707070,
    light: [
      0xfcfcfc, 0xfcfcfc, 0xfbfbfb, 0xfafafa, 0xf6f6f6, 0xf5f5f5, 0xf4f4f4,
      0xf3f3f3,
    ],
    face: [0xf2f2f2, 0xefefef, 0xececec, 0xdcdcdc, 0xd8d8d8, 0xd2d2d2],
  },
  hover: {
    line: 0x3c7fb1,
    light: [
      0xfafdfe, 0xf9fcfe, 0xf8fcfe, 0xf6fbfe, 0xeef9fe, 0xedf8fe, 0xebf7fd,
      0xe9f6fc,
    ],
    face: BLUE_FACE,
  },
  focus: {
    line: 0x3c7fb1,
    light: [
      0x41f7fd, 0x40f5fd, 0x3ff3fd, 0x3df1fd, 0x35e6fd, 0x34e2fc, 0x32defc,
      0x30dafb,
    ],
    face: BLUE_FACE,
  },
};
/**
 * The thumb, a small button that points to the right, and its shadow: "#" is
 * its line, "+" half of it, "'" a trace of it, "g" its light, "m" that on the
 * face, "h" that on the line, "f" the face; the digits are the shadow, from
 * faint to dark.
 */
const THUMB_ROWS = [
  "'+###########+'    ",
  "+gggggggggggghx'   ",
  "#gffffffffffmghx'  ",
  "#gfffffffffffmghx' ",
  "#gffffffffffffmghx1",
  "#gffffffffffffmgh#2",
  "#gfffffffffffmgh#52",
  "#gffffffffffmgh#531",
  "+gggggggggggh#531  ",
  "'+###########531   ",
  " 1444444444444321  ",
];
const SHADE: Record<string, number> = {
  "1": 0.03,
  "2": 0.08,
  "3": 0.15,
  "4": 0.18,
  "5": 0.4,
};
const thumbs = new Map<ThumbState, Surface>();
function thumb(state: ThumbState): Surface {
  const had = thumbs.get(state);
  if (had !== undefined) return had;
  const { line, light, face } = THUMBS[state];
  const width = THUMB_ROWS[0].length;
  const pixels = new Uint32Array(width * THUMB_ROWS.length);
  THUMB_ROWS.forEach((row, y) => {
    const glow = light[Math.max(0, Math.min(7, y - 1))];
    const fill = face[Math.max(0, Math.min(5, y - 2))];
    [...row].forEach((c, x) => {
      const shade = SHADE[c];
      pixels[y * width + x] =
        c === " "
          ? 0
          : shade !== undefined
            ? ink(0x000000, shade)
            : c === "#"
              ? ink(line, 1)
              : c === "+"
                ? ink(line, 0.77)
                : c === "x"
                  ? ink(line, 0.64)
                  : c === "'"
                    ? ink(line, y === 0 || y === 9 ? 0.37 : 0.12)
                    : ink(
                        c === "g"
                          ? glow
                          : c === "h"
                            ? over(glow, line, 0.55)
                            : c === "m"
                              ? over(glow, fill, 0.15)
                              : fill,
                        1,
                      );
    });
  });
  const made = { pixels, width, height: THUMB_ROWS.length };
  thumbs.set(state, made);
  return made;
}

/** The slider: its channel, and beside it the wedge that says louder, 117 pixels high, in a box with room for the thumb. */
export const SLIDER_W = 25;
export const SLIDER_H = 123;
const TRACK_TOP = 3;
const TRACK_H = 117;
const TRAVEL = 113.5;
/** What's over the output's volume, and so out of a program's reach, is this pale. */
const PALE = 0.4;

/** The channel, the wedge and the marks at full, half and no volume. `limit`: how much of it the output lets through (1: all). */
function scale(limit: number): Surface {
  const pixels = new Uint32Array(SLIDER_W * SLIDER_H);
  // The marks are where the thumb's middle is at those volumes.
  const middle = (v: number): number => TRACK_TOP + 1.5 + (1 - v) * TRAVEL;
  const marks = [limit, limit / 2, 0].map(middle);
  const cut = limit < 1 ? middle(limit) : 0;
  for (let j = 0; j < TRACK_H; j++) {
    const y = TRACK_TOP + j;
    // The last row is where the slider ends between two pixels.
    const alpha = (y < cut ? PALE : 1) * (j === TRACK_H - 1 ? 0.2 : 1);
    const put = (x: number, c: number, cover = 1): void => {
      const at = y * SLIDER_W + x;
      const was = pixels[at];
      const under = was === 0 ? 0xffffff : was & 0xffffff;
      pixels[at] =
        (0xff000000 | over(c, was === 0 ? 0xffffff : under, cover * alpha)) >>>
        0;
    };
    put(2, j === 0 ? 0x9b9c9c : 0xb0b0b0);
    for (let x = 3; x < 7; x++) put(x, j === 0 ? 0xb0b0b0 : 0xe7eaea);
    if (j > 0) put(7, 0xfdfdfd);
    if (j === 0) continue;
    // (A mark that falls between two rows is half in each.)
    for (const m of marks) {
      const cover = 1 - Math.abs(y + 0.5 - m - 0.5);
      if (cover > 0)
        for (let x = 8; x < SLIDER_W; x++)
          put(x, 0xcfcfcf, (x === SLIDER_W - 1 ? 0.75 : 1) * cover);
    }
    // The wedge's right side goes in by a pixel every eleven and a half rows.
    const right = 19.56 - (j - 1) * 0.0867;
    for (let x = 8; x < right; x++)
      put(x, LINE, Math.min(1, right - x) * (x === 8 ? 0.5 : 1));
  }
  return { pixels, width: SLIDER_W, height: SLIDER_H };
}
const scales = new Map<number, Surface>();
/** The same, for the output's volume `limit`, to a row. */
function scaleFor(limit: number): Surface {
  const key = Math.round(limit * TRAVEL);
  let s = scales.get(key);
  if (s === undefined) scales.set(key, (s = scale(key / TRAVEL)));
  return s;
}

/**
 * A volume's slider, from the bottom (0) to the top (1); the arrow keys, Page
 * Up and Down, Home and End move it, too. `limit`: the output's volume, for a
 * program's.
 */
export function VolumeSlider({
  value,
  limit = 1,
  onChange,
  onDone,
  focused,
  testID,
}: {
  value: number;
  limit?: number;
  onChange: (v: number) => void;
  /** It was let go, or a key moved it. */
  onDone?: () => void;
  /** It has the keyboard, as it shows. */
  focused?: boolean;
  testID?: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  const [held, setHeld] = useState(false);
  const clamp = (v: number): number => Math.max(0, Math.min(1, v));
  const at = (e: PointerEvent): void =>
    onChange(clamp(1 - (e.localY - 4.5) / TRAVEL));
  return (
    <View
      testID={testID}
      image={scaleFor(limit)}
      style={{ width: SLIDER_W, height: SLIDER_H, flexShrink: 0 }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button !== 0) return;
        setHeld(true);
        at(e);
      }}
      onMouseMove={(e) => {
        if (held && e.buttons & 1) at(e);
      }}
      onMouseUp={() => {
        if (held) onDone?.();
        setHeld(false);
      }}
      onKeyDown={(e) => {
        const step = (
          {
            ArrowUp: 0.02,
            ArrowDown: -0.02,
            PageUp: 0.2,
            PageDown: -0.2,
          } as Record<string, number | undefined>
        )[e.key];
        if (step !== undefined) onChange(clamp(value + step));
        else if (e.key === "Home") onChange(1);
        else if (e.key === "End") onChange(0);
        else return;
        e.stopPropagation();
        onDone?.();
      }}
    >
      <View
        image={thumb(focused ? "focus" : hover || held ? "hover" : "rest")}
        style={{
          position: "absolute",
          left: 0,
          top: Math.round((1 - clamp(value)) * TRAVEL),
          width: THUMB_ROWS[0].length,
          height: THUMB_ROWS.length,
        }}
      />
    </View>
  );
}

// ------------------------------------------------------------ mute

type Stops = NonNullable<Style["gradient"]>;
const FLAT_HOT: Stops = [
  { at: 0, color: 0xfefefe, alpha: 255 },
  { at: 0.32, color: 0xf4f4f4, alpha: 255 },
  { at: 0.32, color: 0xe7e7e7, alpha: 255 },
  { at: 1, color: 0xfefefe, alpha: 255 },
];
/** The speaker under a slider: only its picture, but for the pointer, which shows it's a button. */
export function MuteButton({
  muted,
  onClick,
  testID,
}: {
  muted: boolean;
  onClick: () => void;
  testID?: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        width: 38,
        height: 34,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
        borderColor: 0xb2b2b2,
        borderAlpha: hover ? 255 : 0,
        borderRadius: 3,
        ...(hover
          ? {
              innerBorder: { color: 0xffffff, alpha: 255 },
              gradient: FLAT_HOT,
            }
          : {}),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={onClick}
    >
      <AppIcon icon={muted ? "aero_sound_off" : "aero_sound_on"} size={32} />
    </View>
  );
}

// ------------------------------------------------------------ what the tray opens

/** The output's volume, over the taskbar: its picture, its slider, mute, and the way to the mixer. */
export function VolumePopup({
  m,
  close,
  wm,
}: {
  m: Mixer;
  close: () => void;
  wm: WM;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID="tray-volume-flyout"
      focusScope
      autoFocus
      style={{
        ...SEVEN_TEXT,
        width: 68,
        height: 289,
        backgroundColor: 0xffffff,
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") close();
      }}
    >
      <View style={{ position: "absolute", left: 17, top: 14 }}>
        <AppIcon icon="aero_speakers" size={32} />
      </View>
      <View style={{ position: "absolute", left: 21, top: 65 }}>
        <VolumeSlider
          value={m.volume}
          onChange={(v) => m.setVolume(v, m.muted)}
          onDone={() => systemSound("ding")}
          focused
          testID="tray-volume-slider"
        />
      </View>
      <View style={{ position: "absolute", left: 16, top: 196 }}>
        <MuteButton
          muted={m.muted}
          onClick={() => m.setVolume(m.volume, !m.muted)}
          testID="tray-volume-mute"
        />
      </View>
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: 43,
          alignItems: "center",
          justifyContent: "center",
          gradient: [
            { at: 0, color: 0xccd9ea, alpha: 255 },
            { at: 1 / 43, color: 0xd9e3f0, alpha: 255 },
            { at: 2 / 43, color: 0xe8eef7, alpha: 255 },
            { at: 3 / 43, color: 0xedf2f9, alpha: 255 },
            { at: 5 / 43, color: 0xf1f5fb, alpha: 255 },
            { at: 1, color: 0xf1f5fb, alpha: 255 },
          ],
        }}
      >
        <Text
          testID="tray-volume-mixer"
          style={{ color: hover ? 0x3399ff : SEVEN.link }}
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
          onClick={() => {
            close();
            wm.open("volume");
          }}
        >
          Mixer
        </Text>
      </View>
    </View>
  );
}

// ------------------------------------------------------------ the mixer

const COL_W = 110;
const DEVICE_W = 112;
/** The groups' tops and bottoms, from the content's. */
const FRAME_TOP = 18;
const FRAME_H = 279;
const H = 311;

/** The icon of the program a session is for: the app's of that name, else a program's. */
function iconOf(s: AudioSession): IconName | Surface {
  if (s === systemSession) return "aero_system_sounds";
  return SHOWN_APPS().find((a) => a.title === s.label)?.icon ?? "programs";
}

/** A frame with its name in its top line. */
function Frame({
  left,
  width,
  label,
}: {
  left: number;
  width: number;
  label: string;
}): ReactNode {
  return (
    <>
      <View
        style={{
          position: "absolute",
          left,
          top: FRAME_TOP,
          width,
          height: FRAME_H,
          borderWidth: 1,
          borderColor: LINE,
          borderRadius: 3,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: left + 9,
          top: FRAME_TOP - 8,
          paddingX: 1,
          backgroundColor: 0xffffff,
        }}
      >
        <Text style={SEVEN_TEXT}>{label}</Text>
      </View>
    </>
  );
}

/** A column's picture, its name, its slider and its mute; `left` is where the slider is. */
function Column({
  left,
  icon,
  iconTop,
  name,
  slider,
  mute,
  testID,
}: {
  left: number;
  icon: IconName | Surface;
  iconTop: number;
  name: string;
  slider: ReactNode;
  mute: ReactNode;
  testID: string;
}): ReactNode {
  return (
    <View
      testID={testID}
      style={{
        position: "absolute",
        left: left - 39,
        top: 0,
        width: COL_W - 1,
        height: 278,
      }}
    >
      <View style={{ position: "absolute", left: 35, top: iconTop }}>
        <AppIcon icon={icon} size={32} />
      </View>
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 71,
          width: COL_W - 6,
          alignItems: "center",
        }}
      >
        {labelLines(name, 104).map((l, i) => (
          <Text key={i} numberOfLines={1} style={{ ...SEVEN_TEXT, height: 15 }}>
            {l}
          </Text>
        ))}
      </View>
      <View style={{ position: "absolute", left: 39, top: 112 }}>{slider}</View>
      <View style={{ position: "absolute", left: 34, top: 243 }}>{mute}</View>
    </View>
  );
}

/** The Volume Mixer; the app has it drawn again when a level changes. */
export function VolumeMixer({ id }: { id: number }): ReactNode {
  const wm = useWM();
  const m = defaultMixer();
  useTitleBar(id, { closeOnly: true });
  const [scrolled, setScrolled] = useState(0);
  const [focus, setFocus] = useState<AudioSession | null>(null);
  const sessions = audioSessions();
  const what = m === null ? null : m.pcm.describe();
  // As many columns as the desktop has room for; the rest by the scroll bar.
  const room = Math.floor((wm.state().area.w - 200) / COL_W);
  const shown = Math.max(1, Math.min(room, sessions.length));
  const first = Math.max(0, Math.min(scrolled, sessions.length - shown));
  const framesW = COL_W * shown + 8;
  useLayoutEffect(
    () =>
      wm.fit(
        id,
        m === null ? 360 : 11 + DEVICE_W + 1 + framesW + 11,
        m === null ? 120 : H,
      ),
    [m === null, shown],
  );
  useEffect(() => {
    wm.setTitle(
      id,
      `${app("volume").title}${what === null ? "" : ` - Speakers (${what})`}`,
    );
  }, [what]);
  // In another look it's called as it was again.
  useEffect(() => () => wm.setTitle(id, app("volume").title), []);
  if (m === null)
    return (
      <View style={{ flexGrow: 1, padding: 14, backgroundColor: 0xffffff }}>
        <Text style={SEVEN_TEXT}>No audio devices are installed.</Text>
      </View>
    );
  const level = (s: AudioSession): number => s.volume * m.volume;
  /** A program set louder than the output takes the output with it; the others stay as loud as they were. */
  const setLevel = (s: AudioSession, v: number): void => {
    if (v > m.volume) {
      const were = sessions.map((x) => [x, level(x)] as const);
      m.setVolume(v, m.muted);
      for (const [x, l] of were)
        if (x !== s) setSessionLevel(x, l / v, x.muted);
    }
    setSessionLevel(s, m.volume === 0 ? s.volume : v / m.volume, s.muted);
  };
  const lineTop = 112 + 4 + Math.round((1 - m.volume) * TRAVEL);
  const APPS_LEFT = 11 + DEVICE_W + 1;
  return (
    <View
      testID="volume"
      style={{ flexGrow: 1, backgroundColor: 0xffffff, ...SEVEN_TEXT }}
    >
      <Frame left={11} width={DEVICE_W} label="Device" />
      <Frame left={APPS_LEFT} width={framesW} label="Applications" />
      {/* The output's volume, across all of them, under the thumbs. */}
      <View
        style={{
          position: "absolute",
          left: 70,
          top: lineTop,
          width: APPS_LEFT + COL_W * (shown - 1) + 43 - 70,
          height: 2,
          backgroundColor: LINE,
        }}
      />
      <Column
        left={51}
        icon="aero_speakers"
        iconTop={33}
        name="Speakers"
        testID="volume-col-master"
        slider={
          <VolumeSlider
            value={m.volume}
            onChange={(v) => {
              setFocus(null);
              m.setVolume(v, m.muted);
            }}
            onDone={() => systemSound("ding")}
            focused={focus === null}
            testID="volume-slider-master"
          />
        }
        mute={
          <MuteButton
            muted={m.muted}
            onClick={() => m.setVolume(m.volume, !m.muted)}
            testID="volume-mute-master"
          />
        }
      />
      {sessions.slice(first, first + shown).map((s, i) => (
        <Fragment key={first + i}>
          <View
            style={{
              position: "absolute",
              left: APPS_LEFT + COL_W * (i + 1) + 3,
              top: 34,
              width: 1,
              height: FRAME_H - 40,
              backgroundColor: LINE,
            }}
          />
          <Column
            left={APPS_LEFT + COL_W * i + 43}
            icon={iconOf(s)}
            iconTop={35}
            name={s.label}
            testID={`volume-col-${s.label}`}
            slider={
              <VolumeSlider
                value={level(s)}
                limit={m.volume}
                onChange={(v) => {
                  setFocus(s);
                  setLevel(s, v);
                }}
                onDone={
                  s === systemSession ? () => systemSound("ding") : undefined
                }
                focused={focus === s}
                testID={`volume-slider-${s.label}`}
              />
            }
            mute={
              // (With the output muted, all of them are.)
              <MuteButton
                muted={m.muted || s.muted}
                onClick={() => {
                  const muted = m.muted || s.muted;
                  if (m.muted) m.setVolume(m.volume, false);
                  setSessionLevel(s, s.volume, !muted);
                }}
                testID={`volume-mute-${s.label}`}
              />
            }
          />
        </Fragment>
      ))}
      {sessions.length > shown ? (
        <View style={{ position: "absolute", left: APPS_LEFT + 4, top: 278 }}>
          <ScrollBar
            vertical={false}
            length={COL_W * shown}
            view={shown}
            content={sessions.length}
            pos={first}
            line={1}
            onScroll={setScrolled}
            testID="volume-scroll"
          />
        </View>
      ) : null}
    </View>
  );
}
