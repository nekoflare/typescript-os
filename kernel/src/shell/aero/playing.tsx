// What's playing in the aero look, as Windows Media Player 12 shows it:
// nothing but the picture on black, and, while the pointer is there, its
// name, how far it is, and the buttons, over its foot. A menu by the right
// button or Alt. When it has ended, what can be done then. It's how the
// Video Player looks (NowPlaying; the playback is ../apps/video.tsx's), and
// the Audio Player when its library is put away (./library.tsx).
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { setSessionLevel } from "@/aud/mixer";
import type { AudioSession } from "@/aud/mixer";
import { basename, dirname, join } from "@/fs/client";
import { clearTimeout, setTimeout } from "@/globals";
import { Text, View } from "@/react-fb";
import type { KeyEvent } from "@/react-fb";
import { sessionFiles } from "@/session";
import { MenuPopup } from "../apps/paint/widgets";
import type { MenuItem } from "../apps/paint/widgets";
import { useLevels } from "../apps/volume";
import { ALL_FILES, FileDialog, homeFolder } from "../file-dialog";
import { VIDEO_ENDINGS } from "../filetypes";
import { useWM } from "../wm";
import { SEVEN_TEXT } from "./controls";
import { useTitleBar } from "./windows";
import {
  PlateButton,
  PlayButton,
  SeekBar,
  Sign,
  SignButton,
  VolumeBar,
} from "./media";
import type { Glyph } from "./media";

/** What this needs of the playback. */
type Playback = {
  duration: number | null;
  time: number;
  /** What there is to say of the sound ("no sound (...)"). */
  soundNote: string;
  toggle(): void;
  restart(): void;
  seek(to: number): void;
  stop(): void;
};

export const clock = (s: number): string => {
  const t = Math.max(0, Math.floor(s));
  const two = (n: number): string => String(n).padStart(2, "0");
  const h = Math.floor(t / 3600);
  return `${h > 0 ? `${h}:` : ""}${two(Math.floor((t % 3600) / 60))}:${two(t % 60)}`;
};

/** The files around `path` in its folder that have one of the endings, by name. */
export function useNeighbors(
  path: string | undefined,
  endings: readonly string[],
): { previous: string | null; next: string | null; first: string | null } {
  const [names, setNames] = useState<string[]>([]);
  const folder =
    path !== undefined && path.startsWith("/") ? dirname(path) : null;
  useEffect(() => {
    setNames([]);
    if (folder === null) return;
    let gone = false;
    sessionFiles()
      .list(folder)
      .then((all) => {
        if (gone) return;
        setNames(
          all
            .map((e) => e.name)
            .filter((n) =>
              endings.some((e) => n.toLowerCase().endsWith(e.toLowerCase())),
            )
            .sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)),
        );
      })
      // (A folder that can't be read has none to go to.)
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [folder]);
  if (folder === null || path === undefined)
    return { previous: null, next: null, first: null };
  const at = names.indexOf(basename(path));
  const name = (i: number): string | null =>
    at >= 0 && i >= 0 && i < names.length ? join(folder, names[i]) : null;
  return { previous: name(at - 1), next: name(at + 1), first: name(0) };
}

/** How long the buttons stay once the pointer rests (ms). */
const REST = 3000;

export type Choice = { id: string; sign: Glyph; text: string; go: () => void };

/** The picture, and all that's over it. */
export function Stage({
  id,
  width,
  height,
  name,
  title,
  note,
  message,
  waiting,
  choices,
  playing,
  live = false,
  ready,
  over,
  time,
  duration,
  toggle,
  stop,
  back,
  next,
  seek,
  session,
  items,
  library,
  onKey,
  focused,
  children,
}: {
  /** Its window's number, and how big it is inside. */
  id: number;
  width: number;
  height: number;
  /** What its boxes' test IDs begin with. */
  name: string;
  title: string;
  /** Under the title, paler. */
  note?: string;
  /** What went wrong. */
  message?: string;
  /** What it says while there's no picture yet. */
  waiting?: string;
  /** What can be done when nothing plays (`over`). */
  choices: Choice[];
  playing: boolean;
  /** It can't be held, only stopped. */
  live?: boolean;
  /** There's something to play. */
  ready: boolean;
  /** Nothing plays: it ended, or nothing's open. */
  over: boolean;
  time: number;
  duration: number | null;
  toggle: () => void;
  stop: () => void;
  back: () => void;
  /** Null: there's none after it. */
  next: (() => void) | null;
  /** To so many seconds; null: it can't be sought in. */
  seek: ((to: number) => void) | null;
  session: AudioSession;
  /** The menu, but for Full Screen and Exit. */
  items: MenuItem[];
  /** Goes to the library, where there's one. */
  library?: () => void;
  /** Its other keys: whether it knew that one. */
  onKey?: (e: KeyEvent) => boolean;
  /** Whether it's to have the keyboard. */
  focused: boolean;
  children?: ReactNode;
}): ReactNode {
  const wm = useWM();
  useLevels();
  const [near, setNear] = useState(false);
  const [held, setHeld] = useState<number | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const full = wm.state().wins.find((w) => w.id === id)?.fullscreen === true;
  const timer = useRef<number | undefined>(undefined);
  const alone = useRef(false);
  useEffect(() => () => clearTimeout(timer.current), []);

  const setFull = (on: boolean): void => wm.setLook(id, { fullscreen: on });
  const come = (): void => {
    if (!near) setNear(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setNear(false), REST);
  };
  const shown = near || held !== null || over;
  const all: MenuItem[] = [
    ...items,
    { label: "", separator: true },
    {
      label: full ? "Exit &full screen" : "&Full screen",
      shortcut: "Alt+Enter",
      onClick: () => setFull(!full),
    },
    { label: "", separator: true },
    { label: "E&xit", onClick: () => wm.close(id) },
  ];

  const onKeyDown = (e: KeyEvent): void => {
    if (!e.repeat) alone.current = e.key === "Alt";
    if (e.altKey && e.key === "Enter") setFull(!full);
    else if (onKey?.(e) === true) {
      // (Done.)
    } else if (e.altKey || e.metaKey || e.ctrlKey) return;
    else if (e.key === "Escape" && full) setFull(false);
    else if (!ready) return;
    else if (e.code === "Space") toggle();
    else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && seek !== null)
      seek(Math.max(0, time + (e.key === "ArrowLeft" ? -5 : 5)));
    else return;
    e.stopPropagation();
  };

  // There's room for the volume's bar, the time and full screen only in a wide window.
  const wide = width >= 380;
  const middle = Math.round(width / 2);
  return (
    <View
      testID={`${name}-picture`}
      autoFocus={focused}
      style={{
        flexGrow: 1,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: 0x000000,
        ...SEVEN_TEXT,
        color: 0xffffff,
      }}
      onKeyDown={onKeyDown}
      onKeyUp={(e) => {
        if (e.key === "Alt" && alone.current) setMenu({ x: 12, y: 30 });
        alone.current = false;
      }}
      onMouseEnter={come}
      onMouseMove={come}
      onMouseLeave={() => {
        clearTimeout(timer.current);
        setNear(false);
      }}
      onMouseDown={(e) => {
        if (e.button === 2) setMenu({ x: e.localX, y: e.localY });
      }}
      onClick={(e) => {
        if (e.button === 0 && ready && !over) toggle();
      }}
      onDoubleClick={() => setFull(!full)}
    >
      {over ? null : children}
      {waiting !== undefined && !over ? <Text>{waiting}</Text> : null}
      {over ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: 34,
            bottom: 66,
            justifyContent: "center",
            alignItems: "center",
            gap: 10,
          }}
        >
          {message !== undefined ? (
            <Text
              testID={`${name}-status`}
              numberOfLines={4}
              style={{ maxWidth: width - 40 }}
            >
              {message}
            </Text>
          ) : null}
          <View style={{ gap: 9 }}>
            {choices.map((c) => (
              <WhiteLink key={c.id} {...c} />
            ))}
          </View>
        </View>
      ) : null}
      {shown ? (
        <>
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: 0,
              height: 44,
              gradient: [
                { at: 0, color: 0x000000, alpha: 170 },
                { at: 1, color: 0x000000, alpha: 0 },
              ],
            }}
          />
          <View
            style={{
              position: "absolute",
              left: 11,
              top: 8,
              width: Math.max(1, width - (library === undefined ? 23 : 46)),
              gap: 1,
            }}
          >
            <Text testID={`${name}-title`} numberOfLines={1}>
              {title}
            </Text>
            {note !== undefined && note !== "" ? (
              <Text numberOfLines={1} style={{ color: 0xb8c4d0 }}>
                {note}
              </Text>
            ) : null}
          </View>
          {library === undefined ? null : (
            <View
              testID={`${name}-library`}
              style={{ position: "absolute", left: width - 29, top: 9 }}
              onMouseDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                library();
              }}
            >
              <Sign kind="library" color={0xf4f4f4} />
            </View>
          )}
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              height: 74,
              gradient: [
                { at: 0, color: 0x000000, alpha: 0 },
                { at: 0.35, color: 0x000000, alpha: 150 },
                { at: 0.6, color: 0x000000, alpha: 215 },
                { at: 1, color: 0x000000, alpha: 235 },
              ],
            }}
          >
            {/* (A press between the buttons doesn't pause.) */}
            <View
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                top: 8,
                bottom: 0,
              }}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <View style={{ position: "absolute", left: 10, top: 3 }}>
                <SeekBar
                  dark
                  width={width - 20}
                  value={
                    duration === null || duration <= 0
                      ? null
                      : Math.min(1, time / duration)
                  }
                  seek={
                    seek !== null && duration !== null
                      ? (v) => seek(v * duration)
                      : null
                  }
                  onHeld={setHeld}
                  testID={`${name}-seek`}
                />
              </View>
              <Row left={middle - 97} height={39}>
                <SignButton
                  kind="stop"
                  dark
                  disabled={!ready || over}
                  onClick={stop}
                  testID={`${name}-stop`}
                />
              </Row>
              <Row left={middle - 65} height={39}>
                <PlateButton
                  side="previous"
                  dark
                  width={58}
                  disabled={!ready}
                  onClick={back}
                  testID={`${name}-previous`}
                />
              </Row>
              <Row left={middle + 7} height={39}>
                <PlateButton
                  side="next"
                  dark
                  width={58}
                  disabled={next === null}
                  onClick={() => next?.()}
                  testID={`${name}-next`}
                />
              </Row>
              <Row left={middle - 20} height={39}>
                <PlayButton
                  size={40}
                  dark
                  playing={playing}
                  live={live}
                  disabled={!ready}
                  onClick={toggle}
                  testID={`${name}-toggle`}
                />
              </Row>
              <Row left={middle + 72} height={39}>
                <SignButton
                  icon={{
                    name: session.muted
                      ? "aero_tray_speaker_muted"
                      : "aero_tray_speaker_3",
                    size: 16,
                  }}
                  dark
                  onClick={() =>
                    setSessionLevel(session, session.volume, !session.muted)
                  }
                  testID={`${name}-mute`}
                />
              </Row>
              {wide ? (
                <>
                  <Row left={middle + 100} height={39}>
                    <VolumeBar
                      dark
                      width={62}
                      value={session.volume}
                      onChange={(v) => setSessionLevel(session, v, false)}
                      testID={`${name}-volume`}
                    />
                  </Row>
                  <Row left={14} height={39}>
                    <Text testID={`${name}-time`}>
                      {clock(
                        held !== null && duration !== null
                          ? held * duration
                          : time,
                      )}
                    </Text>
                  </Row>
                  <Row left={width - 34} height={39}>
                    <SignButton
                      kind="full"
                      dark
                      onClick={() => setFull(!full)}
                      testID={`${name}-full`}
                    />
                  </Row>
                </>
              ) : null}
            </View>
          </View>
        </>
      ) : null}
      {menu !== null ? (
        <MenuPopup
          menu={{ name, items: all, testID: `${name}-menu` }}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          onHelp={() => {}}
        />
      ) : null}
    </View>
  );
}

/** The Video Player. */
export function NowPlaying({
  source,
  open,
  samples,
  player,
  phase,
  error,
  loaded,
  picture,
  ...window
}: {
  id: number;
  width: number;
  height: number;
  /** What's shown: a file's path or a URL; undefined: nothing yet. */
  source: string | undefined;
  open: (source: string) => void;
  /** Videos there may be to try. */
  samples: { name: string; source: string }[];
  player: Playback | null;
  phase: "connecting" | "buffering" | "playing" | "paused" | "ended" | "error";
  error: string;
  /** Bytes read. */
  loaded: number;
  session: AudioSession;
  picture: ReactNode;
}): ReactNode {
  const [opening, setOpening] = useState(false);
  useTitleBar(window.id, { untitled: true });
  const { previous, next } = useNeighbors(source, VIDEO_ENDINGS);
  const playing = phase === "playing" || phase === "buffering";
  const ready = player !== null && phase !== "connecting" && phase !== "error";
  const local = source !== undefined && source.startsWith("/");
  /** The first press goes to its start, one there to the file before. */
  const back = (): void => {
    if (player === null) return;
    if (previous !== null && player.time < 3) open(previous);
    else player.restart();
  };
  const goNext = next === null ? null : () => open(next);
  const choices: Choice[] = [
    ...(phase === "ended"
      ? [
          {
            id: "video-again",
            sign: "repeat" as const,
            text: "Play again",
            go: () => player?.restart(),
          },
        ]
      : []),
    {
      id: "video-open-file",
      sign: "play",
      text: "Open a file...",
      go: () => setOpening(true),
    },
    ...(source === undefined
      ? samples.map((s) => ({
          id: `video-open-${s.name}`,
          sign: "play" as const,
          text: `${s.name} (from make serve-media)`,
          go: () => open(s.source),
        }))
      : []),
  ];
  return (
    <>
      <Stage
        {...window}
        name="video"
        title={
          source === undefined
            ? "Video Player"
            : local
              ? basename(source)
              : source
        }
        note={
          player !== null && player.soundNote.startsWith("no sound")
            ? player.soundNote
            : undefined
        }
        message={phase === "error" && player !== null ? error : undefined}
        waiting={
          phase === "connecting"
            ? `Opening media...${loaded > 0 ? ` ${Math.round(loaded / 1024)} KB` : ""}`
            : undefined
        }
        choices={choices}
        playing={playing}
        ready={ready}
        over={player === null || phase === "ended" || phase === "error"}
        time={player?.time ?? 0}
        duration={player?.duration ?? null}
        toggle={() => player?.toggle()}
        stop={() => player?.stop()}
        back={back}
        next={goNext}
        seek={ready && player !== null ? (to) => player.seek(to) : null}
        items={[
          {
            label: "&Open...",
            shortcut: "Ctrl+O",
            onClick: () => setOpening(true),
          },
          { label: "", separator: true },
          {
            label: playing ? "&Pause" : "&Play",
            shortcut: "Space",
            disabled: !ready,
            onClick: () => player?.toggle(),
          },
          {
            label: "&Stop",
            disabled: !ready || phase === "ended",
            onClick: () => player?.stop(),
          },
          { label: "Pre&vious", disabled: !ready, onClick: back },
          {
            label: "&Next",
            disabled: goNext === null,
            onClick: () => goNext?.(),
          },
        ]}
        onKey={(e) => {
          if (e.ctrlKey && e.key.toLowerCase() === "o") setOpening(true);
          else if (e.code === "KeyR" && !e.ctrlKey && !e.altKey && !e.metaKey)
            player?.restart();
          else return false;
          return true;
        }}
        focused={!opening}
      >
        {picture}
      </Stage>
      {opening ? (
        <FileDialog
          mode="open"
          folder={local ? dirname(source) : homeFolder()}
          filters={[{ label: "Videos", endings: VIDEO_ENDINGS }, ALL_FILES]}
          onClose={() => setOpening(false)}
          onOk={(path) => {
            setOpening(false);
            open(path);
          }}
        />
      ) : null}
    </>
  );
}

/** Something in the row of buttons, in the middle of its height. */
export function Row({
  left,
  top = 20,
  height,
  children,
}: {
  left: number;
  top?: number;
  height: number;
  children: ReactNode;
}): ReactNode {
  return (
    <View
      style={{
        position: "absolute",
        left,
        top,
        height,
        justifyContent: "center",
      }}
    >
      {children}
    </View>
  );
}

/** What can be done when nothing plays: a sign, and what it does, white, underlined under the pointer. */
function WhiteLink({
  id,
  sign,
  text,
  go,
}: {
  id: string;
  sign: Glyph;
  text: string;
  go: () => void;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={id}
      style={{ flexDirection: "row", alignItems: "center", gap: 9 }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={(e) => {
        e.stopPropagation();
        go();
      }}
    >
      <View style={{ width: 16, alignItems: "center" }}>
        <Sign kind={sign} color={hover ? 0xffffff : 0x8fb8e6} />
      </View>
      <Text style={{ color: hover ? 0xffffff : 0xd6e4f2 }}>{text}</Text>
      {hover ? (
        <View
          style={{
            position: "absolute",
            left: 25,
            right: 0,
            bottom: 1,
            height: 1,
            backgroundColor: 0xffffff,
          }}
        />
      ) : null}
    </View>
  );
}
