// The Audio Player in the aero look: Windows Media Player 12's library. On the
// left what there is (the sounds, playlists, videos and pictures in the home
// of who's logged on), in the middle those of a kind, on the right the list
// that's played, and below the buttons. Its other mode, Now Playing, is
// ./playing.tsx's. The playback is ../apps/audio's; what's here is the list:
// which one is next, in order or not, and whether it starts over. Sizes and
// colors were measured from pictures of Windows 7 at 96 dots per inch.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { setSessionLevel } from "@/aud/mixer";
import type { AudioSession } from "@/aud/mixer";
import type { IconName } from "@/fb";
import { basename, dirname, isLink, join } from "@/fs/client";
import type { Entry } from "@/fs/client";
import { Text, View } from "@/react-fb";
import type { KeyEvent } from "@/react-fb";
import { sessionFiles } from "@/session";
import { MenuBar, MenuPopup } from "../apps/paint/widgets";
import type { Menu, MenuItem } from "../apps/paint/widgets";
import type { Player } from "../apps/audio/player";
import { useLevels } from "../apps/volume";
import { homeFolder } from "../file-dialog";
import { describeKind, kindOf, sizeText } from "../filetypes";
import { FIELD_7, TextInput, useForm } from "../form";
import type { Form } from "../form";
import { AppIcon, ScrollView } from "../ui";
import { useWM } from "../wm";
import { SEVEN_TEXT, TOOL_TEXT, Triangle, rowStyle } from "./controls";
import { Ball, CommandButton } from "./controls-explorer";
import { PageLink, usePages } from "./controls-pages";
import {
  PlateButton,
  PlayButton,
  SeekBar,
  Sign,
  SignButton,
  VolumeBar,
  stops,
} from "./media";
import { Stage, clock } from "./playing";
import { useTitleBar } from "./windows";

// ------------------------------------------------------------ what there is

type Kind = "sound" | "playlist" | "video" | "picture";
type Item = {
  path: string;
  name: string;
  kind: Kind;
  type: string;
  size: number;
};
const PAGES = ["Music", "Playlists", "Videos", "Pictures"] as const;
type Page = (typeof PAGES)[number];
const SHOWS: Record<Page, { kind: Kind; icon: IconName; none: string }> = {
  Music: { kind: "sound", icon: "aero_wmp_music", none: "sounds" },
  Playlists: {
    kind: "playlist",
    icon: "aero_wmp_playlist",
    none: "playlists",
  },
  Videos: { kind: "video", icon: "aero_wmp_videos", none: "videos" },
  Pictures: { kind: "picture", icon: "aero_wmp_pictures", none: "pictures" },
};

/** How deep folders are looked into, and how many are, at most. */
const DEEP = 5;
const FOLDERS_MAX = 300;
const kindFor = (e: Entry): Kind | null => {
  const kind = kindOf(e);
  if (kind === "sound")
    return describeKind({ ...e, stat: { mode: 0o100644 } }) === "Playlist"
      ? "playlist"
      : "sound";
  return kind === "video" || kind === "picture" ? kind : null;
};
/** The sounds, videos and pictures in `root` and the folders in it (but hidden ones, and what links lead to). */
async function look(root: string): Promise<Item[]> {
  const files = sessionFiles();
  const found: Item[] = [];
  let level = [root];
  let left = FOLDERS_MAX;
  for (let deep = 0; deep < DEEP && level.length > 0; deep++) {
    const below: string[] = [];
    for (const folder of level) {
      if (left-- <= 0) return found;
      // (A folder that can't be read has nothing to show.)
      const all = await files.list(folder).catch((): Entry[] => []);
      for (const e of all) {
        if (e.name.startsWith(".")) continue;
        const path = join(folder, e.name);
        if (kindOf(e) === "folder") {
          if (!isLink(e.stat.mode)) below.push(path);
          continue;
        }
        const kind = kindFor(e);
        if (kind !== null)
          found.push({
            path,
            name: e.name,
            kind,
            type: describeKind(e).replace(/^Link to /, ""),
            size: isLink(e.stat.mode) ? -1 : e.stat.size,
          });
      }
    }
    level = below;
  }
  return found;
}
const byName = (a: Item, b: Item): number =>
  a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1;

// ------------------------------------------------------------ colors

const NAV_H = 37;
const TOOLS_H = 32;
const PLAYER_H = 65;
const PANE_W = 152;
const LIST_W = 262;
const ROW_H = 20;
const BLUE = 0x2d6cc8;
const GRAY = 0x6d7a88;
const LINE = 0xc2c7cc;
const TOP = stops([
  [0, 0xdeebf6],
  [0.2, 0xe1ebf6],
  [0.7, 0xe5edf8],
  [1, 0xe6eef8],
]);
const TOOLS = stops([
  [0, 0xfcffff],
  [0.1, 0xfafbfd],
  [0.18, 0xf2f8ff],
  [0.34, 0xedf6fd],
  [0.5, 0xe7f1fc],
  [0.5, 0xdde6f5],
  [1, 0xdae8f6],
]);
const BACK = stops([
  [0, 0xd8e3ef],
  [0.02, 0xe8f1fa],
  [0.1, 0xf0f6fa],
  [0.2, 0xf6f9fc],
  [0.35, 0xedf4fa],
  [0.55, 0xdceaf3],
  [0.85, 0xdceaf3],
  [1, 0xedf3fb],
]);
const LIST = stops([
  [0, 0xf4f7fc],
  [1, 0xf4f7fc],
]);
const LIST_TOOLS = stops([
  [0, 0xeef7fe],
  [0.35, 0xe7f1fa],
  [0.55, 0xdde6f5],
  [1, 0xe1e9f6],
]);
const FOOT = stops([
  [0, 0xd8e2ee],
  [0.06, 0xe8f1f8],
  [0.11, 0xedf1fa],
  [0.3, 0xe7f0f9],
  [0.7, 0xe3edf7],
  [1, 0xddebf8],
]);
/** A line that fades at both ends. */
function Fading({ width }: { width: number }): ReactNode {
  const n = 12;
  return (
    <View style={{ flexDirection: "row", height: 1, width }}>
      {Array.from({ length: n }, (_, i) => (
        <View
          key={i}
          style={{
            flexGrow: 1,
            height: 1,
            backgroundColor: 0x9aa3bb,
            backgroundAlpha: Math.round(
              230 * (1 - Math.abs((i + 0.5) / n - 0.5) * 2),
            ),
          }}
        />
      ))}
    </View>
  );
}

// ------------------------------------------------------------ the window

export function MediaLibrary({
  id,
  width,
  height,
  player: p,
  source,
  setSource,
  shown,
  time,
  duration,
  canSeek,
  session,
  openFile,
  openUrl,
  busy,
}: {
  id: number;
  width: number;
  height: number;
  player: Player | null;
  source: string | undefined;
  setSource: (s: string | undefined) => void;
  /** What what's played is called. */
  shown: string;
  time: number;
  duration: number | null;
  canSeek: boolean;
  session: AudioSession;
  openFile: () => void;
  openUrl: () => void;
  /** A dialog has the keyboard. */
  busy: boolean;
}): ReactNode {
  const wm = useWM();
  useLevels();
  const pages = usePages<Page>("audio", PAGES);
  const page = pages.page;
  const form = useForm(["none", "find"], "none");
  const [items, setItems] = useState<Item[] | null>(null);
  const [looked, setLooked] = useState(0);
  const [find, setFind] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  /** What's played, one after the other. */
  const [list, setList] = useState<string[]>(
    source === undefined ? [] : [source],
  );
  /** How long those that were played are. */
  const lengths = useRef(new Map<string, number>());
  const [repeat, setRepeat] = useState(false);
  const [shuffle, setShuffle] = useState(false);
  const [small, setSmall] = useState(false);
  useTitleBar(id, { untitled: small });
  const [held, setHeld] = useState<number | null>(null);
  const [bar, setBar] = useState(false);
  const [menu, setMenu] = useState<string | null>(null);
  const [menuX, setMenuX] = useState<Record<string, number>>({});
  const alone = useRef(false);

  useEffect(() => {
    let gone = false;
    void look(homeFolder()).then((all) => {
      if (!gone) setItems(all.sort(byName));
    });
    return () => {
      gone = true;
    };
  }, [looked]);
  // What's opened otherwise (a dialog, an address) is a list of its own.
  useEffect(() => {
    if (source !== undefined && !list.includes(source)) setList([source]);
  }, [source]);
  if (source !== undefined && duration !== null)
    lengths.current.set(source, duration);

  const at = source === undefined ? -1 : list.indexOf(source);
  /** The one after it, if there's any. */
  const following = (): string | null => {
    if (at < 0 || list.length === 0) return null;
    if (shuffle && list.length > 1) {
      const n = Math.floor(Math.random() * (list.length - 1));
      return list[n >= at ? n + 1 : n];
    }
    return list[at + 1] ?? (repeat ? list[0] : null);
  };
  const hasNext =
    at >= 0 &&
    (at < list.length - 1 || (list.length > 1 && (repeat || shuffle)));
  const goTo = (s: string): void => {
    if (s !== source) setSource(s);
    else if (p !== null) {
      p.stop();
      p.play();
    }
  };
  const next = (): void => {
    const s = following();
    if (s !== null) goTo(s);
  };
  /** The first press goes to its start, one there to the one before. */
  const back = (): void => {
    if (p === null) return;
    if (at > 0 && time < 3) goTo(list[at - 1]);
    else goTo(list[Math.max(0, at)]);
  };
  // One after the other.
  useEffect(() => {
    if (p?.phase === "ended") next();
  }, [p?.phase]);

  const playing =
    p !== null &&
    (p.phase === "playing" ||
      p.phase === "buffering" ||
      p.phase === "connecting");
  const ready = p !== null && p.phase !== "error";
  const seconds = held !== null && duration !== null ? held * duration : time;
  const seek =
    canSeek && p !== null && duration !== null
      ? (to: number) => p.seek(to / duration)
      : null;

  // ---- The library, or only what's playing ----
  const was = useRef<{ w: number; h: number } | null>(null);
  const setMode = (now: boolean): void => {
    setSmall(now);
    if (now) {
      was.current = { w: width, h: height };
      wm.fit(id, 238, 238);
    } else wm.fit(id, was.current?.w ?? 800, was.current?.h ?? 540);
  };

  const open = (it: Item, among: Item[]): void => {
    if (it.kind === "video") wm.open("video", it.path);
    else if (it.kind === "picture") wm.open("imageview", it.path);
    else {
      setList(it.kind === "sound" ? among.map((x) => x.path) : [it.path]);
      goTo(it.path);
    }
  };
  const what = SHOWS[page];
  const rows = useMemo(
    () =>
      (items ?? []).filter(
        (x) =>
          x.kind === what.kind &&
          x.name.toLowerCase().includes(find.trim().toLowerCase()),
      ),
    [items, page, find],
  );

  const PLAY: MenuItem[] = [
    {
      label: playing ? (p.live ? "&Stop" : "&Pause") : "&Play",
      shortcut: "Space",
      disabled: !ready,
      onClick: () => p?.toggle(),
    },
    {
      label: "S&top",
      disabled: !ready || p.phase === "stopped",
      onClick: () => p?.stop(),
    },
    { label: "Pre&vious", disabled: !ready, onClick: back },
    { label: "&Next", disabled: !hasNext, onClick: next },
  ];
  const MENUS: Menu[] = [
    {
      name: "&File",
      items: [
        { label: "&Open...", shortcut: "Ctrl+O", onClick: openFile },
        { label: "Open &URL...", shortcut: "Ctrl+U", onClick: openUrl },
        { label: "", separator: true },
        { label: "E&xit", onClick: () => wm.close(id) },
      ],
    },
    {
      name: "&View",
      items: [
        ...PAGES.map((x) => ({
          label: x,
          checked: x === page,
          onClick: () => pages.go(x),
        })),
        { label: "", separator: true },
        { label: "&Now Playing", onClick: () => setMode(true) },
      ],
    },
    {
      name: "&Play",
      items: [
        ...PLAY,
        { label: "", separator: true },
        {
          label: "S&huffle",
          shortcut: "Ctrl+H",
          checked: shuffle,
          onClick: () => setShuffle(!shuffle),
        },
        {
          label: "&Repeat",
          shortcut: "Ctrl+T",
          checked: repeat,
          onClick: () => setRepeat(!repeat),
        },
      ],
    },
  ];
  const TOOL_MENUS: Menu[] = [
    {
      name: "Organize",
      items: [
        { label: "&Refresh", onClick: () => setLooked((n) => n + 1) },
        {
          label: "Show &menu bar",
          checked: bar,
          onClick: () => setBar(!bar),
        },
        { label: "", separator: true },
        { label: "E&xit", onClick: () => wm.close(id) },
      ],
    },
    {
      name: "Stream",
      items: [{ label: "Open &URL...", shortcut: "Ctrl+U", onClick: openUrl }],
    },
  ];

  /** Ctrl's keys: the same in both modes. */
  const onKey = (e: KeyEvent): boolean => {
    if (!e.ctrlKey || e.altKey || e.metaKey) return false;
    const k = e.key.toLowerCase();
    if (k === "o") openFile();
    else if (k === "u") openUrl();
    else if (k === "h") setShuffle(!shuffle);
    else if (k === "t") setRepeat(!repeat);
    else if (k === "f" && hasNext) next();
    else if (k === "b" && ready) back();
    else return false;
    return true;
  };

  if (small)
    return (
      <Stage
        id={id}
        width={width}
        height={height}
        name="audio"
        title={shown === "" ? "Audio Player" : shown}
        note={p === null ? undefined : p.artist}
        message={p !== null && p.phase === "error" ? p.error : undefined}
        choices={[
          ...(p !== null && p.phase !== "error"
            ? [
                {
                  id: "audio-again",
                  sign: "repeat" as const,
                  text: "Play again",
                  go: () => p.play(),
                },
              ]
            : []),
          {
            id: "audio-go-library",
            sign: "library",
            text: "Go to Library",
            go: () => setMode(false),
          },
        ]}
        playing={playing}
        live={p?.live === true}
        ready={ready}
        over={
          p === null ||
          p.phase === "error" ||
          p.phase === "stopped" ||
          p.phase === "ended"
        }
        time={time}
        duration={duration}
        toggle={() => p?.toggle()}
        stop={() => p?.stop()}
        back={back}
        next={hasNext ? next : null}
        seek={seek}
        session={session}
        items={PLAY}
        library={() => setMode(false)}
        onKey={onKey}
        focused={!busy}
      >
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
            paddingBottom: 40,
            gradient: stops([
              [0, 0x0a1a2a],
              [0.5, 0x12405f],
              [1, 0x000000],
            ]),
          }}
        >
          <AppIcon icon="aero_wmp_music" size={96} />
        </View>
      </Stage>
    );

  const onKeyDown = (e: KeyEvent): void => {
    if (!e.repeat) alone.current = e.key === "Alt";
    const i = rows.findIndex((x) => x.path === picked);
    if (onKey(e)) {
      // (Done.)
    } else if (e.altKey || e.metaKey || e.ctrlKey || form.focus !== "none")
      return;
    else if (e.code === "Space") p?.toggle();
    else if (e.key === "Enter" && i >= 0) open(rows[i], rows);
    else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && rows.length > 0)
      setPicked(
        rows[
          Math.max(
            0,
            Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)),
          )
        ].path,
      );
    else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && seek !== null)
      seek(Math.max(0, time + (e.key === "ArrowLeft" ? -5 : 5)));
    else return;
    e.stopPropagation();
  };

  const listW = width >= 720 ? LIST_W : 0;
  const mainW = width - listW;
  const openMenu = [...MENUS, ...TOOL_MENUS].find((m) => m.name === menu);
  const menuTop =
    openMenu !== undefined && TOOL_MENUS.includes(openMenu)
      ? (bar ? 19 : 0) + NAV_H + 28
      : 19;
  return (
    <View
      testID="audio"
      autoFocus={!busy && form.focus === "none"}
      style={{ flexGrow: 1, ...SEVEN_TEXT, backgroundColor: 0xe5edf8 }}
      onKeyDown={onKeyDown}
      onKeyUp={(e) => {
        if (e.key === "Alt" && alone.current) setBar(!bar);
        alone.current = false;
      }}
      onMouseDown={() => form.setFocus("none")}
    >
      {bar ? (
        <MenuBar
          menus={MENUS}
          open={menu}
          setOpen={setMenu}
          onPlace={(name, x) =>
            setMenuX((m) => (m[name] === x ? m : { ...m, [name]: x }))
          }
        />
      ) : null}
      {/* Where it is in the library, and the tab of the list. */}
      <View style={{ height: NAV_H, flexShrink: 0, gradient: TOP }}>
        <View
          style={{
            position: "absolute",
            left: 7,
            top: 4,
            width: 57,
            height: 29,
            borderRadius: 14,
            backgroundColor: 0x1d3550,
            backgroundAlpha: 40,
            flexDirection: "row",
            alignItems: "center",
            paddingX: 2,
            gap: 3,
          }}
        >
          <Ball
            way="back"
            disabled={pages.back === null}
            onClick={() => pages.back?.()}
            testID="audio-back"
          />
          <Ball
            way="forward"
            disabled={pages.forward === null}
            onClick={() => pages.forward?.()}
            testID="audio-forward"
          />
        </View>
        <View
          style={{
            position: "absolute",
            left: 76,
            top: 0,
            height: NAV_H - 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 9,
          }}
        >
          {["Library", page].map((label) => (
            <View
              key={label}
              style={{ flexDirection: "row", alignItems: "center", gap: 9 }}
            >
              <Triangle way="right" color={0x0b2a66} />
              <Text style={{ color: 0x1e3a78 }}>{label}</Text>
            </View>
          ))}
        </View>
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            height: 1,
            backgroundColor: LINE,
          }}
        />
        {listW > 0 ? (
          <View
            style={{
              position: "absolute",
              left: mainW + 5,
              top: 9,
              width: 80,
              height: 28,
              borderWidth: 1,
              borderColor: 0xa8b2bd,
              borderRadius: [2, 2, 0, 0],
              gradient: stops([
                [0, 0xf8fcff],
                [1, 0xf0f7fe],
              ]),
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: 0x1e3a78 }}>Play</Text>
            <View
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: -1,
                height: 1,
                backgroundColor: 0xeef7fe,
              }}
            />
          </View>
        ) : null}
      </View>
      <View style={{ flexGrow: 1, flexShrink: 1, flexDirection: "row" }}>
        <View style={{ width: mainW, flexShrink: 0 }}>
          <Tools
            width={mainW}
            form={form}
            find={find}
            setFind={setFind}
            open={(name, x) => {
              setMenuX((m) => ({ ...m, [name]: x }));
              setMenu(menu === name ? null : name);
            }}
            openFile={openFile}
          />
          <View
            style={{
              flexGrow: 1,
              flexShrink: 1,
              flexBasis: 0,
              flexDirection: "row",
              gradient: BACK,
            }}
          >
            <View style={{ width: PANE_W, flexShrink: 0, paddingTop: 20 }}>
              <Place
                icon="aero_wmp_library"
                label="Library"
                gray
                on={false}
                go={() => pages.go("Music")}
              />
              {PAGES.map((x) => (
                <Place
                  key={x}
                  icon={SHOWS[x].icon}
                  label={x}
                  on={x === page}
                  go={() => pages.go(x)}
                />
              ))}
            </View>
            <Table
              width={mainW - PANE_W}
              rows={rows}
              picked={picked}
              playing={source}
              pick={setPicked}
              open={(it) => open(it, rows)}
              none={
                items === null
                  ? "Looking for them..."
                  : find.trim() !== ""
                    ? "Nothing is called that."
                    : `There are no ${what.none} in ${homeFolder()}.`
              }
              openFile={items !== null && find.trim() === "" ? openFile : null}
            />
          </View>
        </View>
        {listW > 0 ? (
          <List
            list={list}
            at={at}
            title={shown}
            artist={p?.artist ?? ""}
            status={
              p === null
                ? ""
                : p.phase === "error"
                  ? p.error
                  : [p.codec, p.live ? "Live" : ""]
                      .filter((x) => x !== "")
                      .join(", ")
            }
            lengths={lengths.current}
            go={goTo}
            clear={() => {
              setSource(undefined);
              setList([]);
            }}
          />
        ) : null}
      </View>
      {/* The buttons. */}
      <View style={{ height: PLAYER_H, flexShrink: 0, gradient: FOOT }}>
        <View style={{ position: "absolute", left: 14, top: 4 }}>
          <SeekBar
            width={width - 28}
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
            testID="audio-seek"
          />
        </View>
        <Buttons
          middle={Math.round(width / 2)}
          wide={width >= 560}
          playing={playing}
          live={p?.live === true}
          ready={ready}
          stopped={p === null || p.phase === "stopped"}
          hasNext={hasNext}
          toggle={() => p?.toggle()}
          stop={() => p?.stop()}
          back={back}
          next={next}
          shuffle={shuffle}
          setShuffle={setShuffle}
          repeat={repeat}
          setRepeat={setRepeat}
          session={session}
        />
        {p !== null && width >= 560 ? (
          <View
            style={{
              position: "absolute",
              left: 14,
              top: 23,
              height: 32,
              width: Math.max(60, Math.round(width / 2) - 200 - 22),
              flexDirection: "row",
              alignItems: "center",
              gap: 7,
            }}
          >
            {width >= 700 ? <AppIcon icon="aero_sound_file" size={24} /> : null}
            <Text
              testID="audio-title"
              numberOfLines={1}
              style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }}
            >
              {p.phase === "connecting"
                ? "Connecting..."
                : p.phase === "buffering"
                  ? "Buffering..."
                  : p.phase === "error"
                    ? p.error
                    : shown}
            </Text>
            <Text testID="audio-time" style={{ flexShrink: 0 }}>
              {clock(seconds)}
            </Text>
          </View>
        ) : null}
        <View
          testID="audio-now-playing"
          style={{ position: "absolute", left: width - 38, top: 32 }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => setMode(true)}
        >
          <Sign kind="playing" color={0x1a5fb4} />
        </View>
      </View>
      {openMenu !== undefined ? (
        <MenuPopup
          menu={openMenu}
          x={menuX[openMenu.name] ?? 0}
          y={menuTop}
          onClose={() => setMenu(null)}
          onHelp={() => {}}
        />
      ) : null}
    </View>
  );
}

// ------------------------------------------------------------ its parts

/** The bar over the library: what can be done, and what to look for. */
function Tools({
  width,
  form,
  find,
  setFind,
  open,
  openFile,
}: {
  width: number;
  form: Form;
  find: string;
  setFind: (s: string) => void;
  /** Opens one of its menus, from so far across. */
  open: (name: string, x: number) => void;
  openFile: () => void;
}): ReactNode {
  const findW = Math.max(90, Math.min(238, width - 290));
  const [xs, setXs] = useState<Record<string, number>>({});
  return (
    <View
      style={{
        height: TOOLS_H,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        paddingX: 2,
        gap: 4,
        gradient: TOOLS,
      }}
    >
      {["Organize", "Stream"].map((name) => (
        <View
          key={name}
          onLayout={(r) =>
            setXs((o) => (o[name] === r.x ? o : { ...o, [name]: r.x }))
          }
        >
          <CommandButton
            label={name}
            menu
            onClick={() => open(name, xs[name] ?? 0)}
            testID={`audio-${name.toLowerCase()}`}
          />
        </View>
      ))}
      <CommandButton
        label="Open file"
        onClick={openFile}
        testID="audio-open-button"
      />
      <View
        style={{
          position: "absolute",
          left: width - findW - 9,
          top: 5,
          width: findW,
          height: 23,
          borderWidth: 1,
          borderColor: 0x8a929c,
          backgroundColor: 0xf7fbfe,
          flexDirection: "row",
          alignItems: "center",
        }}
        onMouseDown={(e) => {
          e.stopPropagation();
          form.setFocus("find");
        }}
      >
        {find === "" && form.focus !== "find" ? (
          <View style={{ width: findW - 24, paddingLeft: 5 }}>
            <Text
              testID="audio-find"
              style={{ color: GRAY, fontStyle: "italic" }}
            >
              Search
            </Text>
          </View>
        ) : (
          <TextInput
            form={form}
            name="find"
            value={find}
            onChange={setFind}
            width={findW - 24}
            look={{ ...FIELD_7, background: 0xf7fbfe }}
            testID="audio-find"
          />
        )}
        <AppIcon icon="aero_search" size={16} />
      </View>
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: 1,
          backgroundColor: 0xa2adbf,
        }}
      />
    </View>
  );
}

/** A kind of thing there is, in the pane on the left. */
function Place({
  icon,
  label,
  on,
  gray = false,
  go,
}: {
  icon: IconName;
  label: string;
  on: boolean;
  gray?: boolean;
  go: () => void;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={`audio-place-${label}`}
      style={{
        alignSelf: "start",
        height: ROW_H,
        marginLeft: 20,
        paddingLeft: 2,
        paddingRight: 4,
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        borderWidth: 1,
        borderRadius: 2,
        borderColor: on ? 0xd3d8de : 0xb8d6f0,
        borderAlpha: on || hover ? 255 : 0,
        ...(on
          ? {
              gradient: stops([
                [0, 0xf7f8f9],
                [1, 0xe6e8ea],
              ]),
            }
          : hover
            ? {
                gradient: stops([
                  [0, 0xf7fbff],
                  [1, 0xe4f1fc],
                ]),
              }
            : {}),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        if (e.button === 0) go();
      }}
    >
      <AppIcon icon={icon} size={16} />
      <Text style={{ color: gray ? 0x5a6b80 : 0x000000 }}>{label}</Text>
    </View>
  );
}

/** Those of a kind, a row each: a double click plays it, and those after it. */
function Table({
  width,
  rows,
  picked,
  playing,
  pick,
  open,
  none,
  openFile,
}: {
  width: number;
  rows: Item[];
  picked: string | null;
  playing: string | undefined;
  pick: (path: string) => void;
  open: (it: Item) => void;
  /** What it says when there's none, and the way to open one. */
  none: string;
  openFile: (() => void) | null;
}): ReactNode {
  const inside = width - 18;
  const columns: { name: string; w: number; of: (it: Item) => string }[] = [
    {
      name: "Title",
      w: Math.round(inside * 0.38),
      of: (it) => it.name.replace(/\.[^.]*$/, ""),
    },
    { name: "File type", w: Math.round(inside * 0.19), of: (it) => it.type },
    {
      name: "Size",
      w: Math.round(inside * 0.14),
      of: (it) => (it.size < 0 ? "" : sizeText(it.size)),
    },
    { name: "Folder", w: 0, of: (it) => dirname(it.path) },
  ];
  columns[3].w = inside - columns.slice(0, 3).reduce((s, c) => s + c.w, 0);
  let x = 0;
  const ends = columns.map((c) => (x += c.w));
  return (
    <View testID="audio-table" style={{ width, flexShrink: 0 }}>
      <View style={{ height: 23, flexDirection: "row", alignItems: "center" }}>
        {columns.map((c) => (
          <View key={c.name} style={{ width: c.w, paddingLeft: 6 }}>
            <Text numberOfLines={1} style={{ color: GRAY }}>
              {c.name}
            </Text>
          </View>
        ))}
      </View>
      {rows.length === 0 ? (
        <View style={{ paddingLeft: 6, paddingTop: 12, gap: 8 }}>
          <Text testID="audio-none">{none}</Text>
          {openFile === null ? null : (
            <PageLink onClick={openFile}>Open a file...</PageLink>
          )}
        </View>
      ) : (
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }}>
          <ScrollView>
            {rows.map((it) => (
              <Line
                key={it.path}
                it={it}
                columns={columns}
                on={it.path === picked}
                playing={it.path === playing}
                pick={() => pick(it.path)}
                open={() => open(it)}
              />
            ))}
          </ScrollView>
        </View>
      )}
      {(rows.length === 0 ? [] : ends).map((e) => (
        <View
          key={e}
          style={{
            position: "absolute",
            left: e,
            top: 0,
            bottom: 0,
            width: 1,
            backgroundColor: 0xd3dfeb,
          }}
        />
      ))}
    </View>
  );
}
function Line({
  it,
  columns,
  on,
  playing,
  pick,
  open,
}: {
  it: Item;
  columns: { name: string; w: number; of: (it: Item) => string }[];
  on: boolean;
  playing: boolean;
  pick: () => void;
  open: () => void;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={`audio-item-${it.name}`}
      style={{
        height: ROW_H,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        ...rowStyle({ hover, on }),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={pick}
      onDoubleClick={open}
    >
      {columns.map((c, i) => (
        <View
          key={c.name}
          style={{ width: c.w, paddingLeft: i === 0 ? 5 : 6, paddingRight: 4 }}
        >
          <Text
            numberOfLines={1}
            style={{ color: playing ? BLUE : i === 0 ? 0x000000 : 0x5f6b78 }}
          >
            {c.of(it)}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** The list that's played: what of it is now, and all of it. */
function List({
  list,
  at,
  title,
  artist,
  status,
  lengths,
  go,
  clear,
}: {
  list: string[];
  at: number;
  title: string;
  artist: string;
  status: string;
  lengths: ReadonlyMap<string, number>;
  go: (s: string) => void;
  clear: () => void;
}): ReactNode {
  const some = list.length > 0;
  return (
    <View
      testID="audio-list"
      style={{
        width: LIST_W,
        flexShrink: 0,
        gradient: LIST,
        borderWidth: 0,
      }}
    >
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          bottom: 0,
          width: 1,
          backgroundColor: 0xd3d8df,
        }}
      />
      <View
        style={{
          height: TOOLS_H,
          flexShrink: 0,
          marginLeft: 1,
          paddingX: 4,
          flexDirection: "row",
          alignItems: "center",
          gradient: LIST_TOOLS,
        }}
      >
        {some ? (
          <CommandButton
            label="Clear list"
            onClick={clear}
            testID="audio-clear"
          />
        ) : (
          <Text style={{ color: 0xa3abb5, paddingLeft: 11 }}>Clear list</Text>
        )}
      </View>
      <View
        style={{
          height: 86,
          flexShrink: 0,
          marginLeft: 1,
          paddingLeft: 20,
          paddingRight: 8,
          paddingTop: 14,
          flexDirection: "row",
          gap: 14,
          gradient: stops([
            [0, 0xdde5f0],
            [0.12, 0xe4ecf7],
            [0.5, 0xf4f7fc],
            [1, 0xf4f7fc],
          ]),
        }}
      >
        <AppIcon icon="aero_sound_file" size={48} />
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, gap: 3 }}>
          <Text testID="audio-now" numberOfLines={1} style={{ color: BLUE }}>
            {some && title !== "" ? title : "Unsaved list"}
          </Text>
          {artist === "" ? null : <Text numberOfLines={1}>{artist}</Text>}
          <Text testID="audio-status" numberOfLines={2} style={{ color: GRAY }}>
            {status}
          </Text>
        </View>
      </View>
      <View style={{ paddingLeft: 8 }}>
        <Fading width={LIST_W - 16} />
      </View>
      <View
        style={{ height: 32, alignItems: "center", justifyContent: "center" }}
      >
        <Text style={{ fontStyle: "italic" }}>Unsaved list</Text>
      </View>
      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }}>
        <ScrollView>
          {list.map((s, i) => (
            <ListLine
              key={`${i} ${s}`}
              name={basename(s).replace(/\.[^.]*$/, "")}
              length={lengths.get(s) ?? null}
              on={i === at}
              go={() => go(s)}
            />
          ))}
        </ScrollView>
      </View>
      <View style={{ paddingLeft: 8 }}>
        <Fading width={LIST_W - 16} />
      </View>
      <View style={{ height: 20, paddingLeft: 11, justifyContent: "center" }}>
        <Text style={{ color: GRAY }}>
          {`${list.length} ${list.length === 1 ? "item" : "items"}`}
        </Text>
      </View>
    </View>
  );
}
function ListLine({
  name,
  length,
  on,
  go,
}: {
  name: string;
  length: number | null;
  on: boolean;
  go: () => void;
}): ReactNode {
  const [hover, setHover] = useState(false);
  const color = on ? BLUE : 0x000000;
  return (
    <View
      style={{
        height: ROW_H,
        flexShrink: 0,
        marginLeft: 1,
        paddingRight: 6,
        flexDirection: "row",
        alignItems: "center",
        ...rowStyle({ hover }),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onDoubleClick={go}
    >
      <View style={{ width: 9, alignItems: "center" }}>
        {on ? <Triangle way="right" color={BLUE} /> : null}
      </View>
      <Text
        numberOfLines={1}
        style={{ color, flexGrow: 1, flexShrink: 1, flexBasis: 0 }}
      >
        {name}
      </Text>
      <Text style={{ color, flexShrink: 0 }}>
        {length === null ? "" : clock(length)}
      </Text>
    </View>
  );
}

/** The buttons, on their plate; `middle`: where the round one is. */
function Buttons({
  middle,
  wide,
  playing,
  live,
  ready,
  stopped,
  hasNext,
  toggle,
  stop,
  back,
  next,
  shuffle,
  setShuffle,
  repeat,
  setRepeat,
  session,
}: {
  middle: number;
  /** There's room for all of the plate. */
  wide: boolean;
  playing: boolean;
  live: boolean;
  ready: boolean;
  stopped: boolean;
  hasNext: boolean;
  toggle: () => void;
  stop: () => void;
  back: () => void;
  next: () => void;
  shuffle: boolean;
  setShuffle: (on: boolean) => void;
  repeat: boolean;
  setRepeat: (on: boolean) => void;
  session: AudioSession;
}): ReactNode {
  const half = wide ? 200 : 125;
  const at = (left: number, children: ReactNode): ReactNode => (
    <View
      style={{
        position: "absolute",
        left: middle + left,
        top: 17,
        height: 44,
        justifyContent: "center",
      }}
    >
      {children}
    </View>
  );
  return (
    <>
      <View
        style={{
          position: "absolute",
          left: middle - half,
          top: 24,
          width: 2 * half,
          height: 31,
          borderRadius: 15,
          borderWidth: 1,
          borderColor: 0xa0a7b1,
          backgroundColor: 0xffffff,
          backgroundAlpha: 30,
        }}
      />
      {wide
        ? at(
            -181,
            <SignButton
              kind="shuffle"
              on={shuffle}
              onClick={() => setShuffle(!shuffle)}
              testID="audio-shuffle"
            />,
          )
        : null}
      {wide
        ? at(
            -150,
            <SignButton
              kind="repeat"
              on={repeat}
              onClick={() => setRepeat(!repeat)}
              testID="audio-repeat"
            />,
          )
        : null}
      {wide
        ? at(
            -115,
            <View
              style={{ width: 1, height: 18, backgroundColor: 0xb5bdc9 }}
            />,
          )
        : null}
      {at(
        -106,
        <SignButton
          kind="stop"
          disabled={!ready || stopped}
          onClick={stop}
          testID="audio-stop"
        />,
      )}
      {at(
        -72,
        <PlateButton
          side="previous"
          width={53}
          disabled={!ready}
          onClick={back}
          testID="audio-previous"
        />,
      )}
      {at(
        19,
        <PlateButton
          side="next"
          width={53}
          disabled={!hasNext}
          onClick={next}
          testID="audio-next"
        />,
      )}
      {at(
        -23,
        <PlayButton
          size={46}
          playing={playing}
          live={live}
          disabled={!ready}
          onClick={toggle}
          testID="audio-toggle"
        />,
      )}
      {at(
        85,
        <SignButton
          icon={{
            name: session.muted ? "aero_sound_off" : "aero_sound_on",
            size: 32,
          }}
          onClick={() =>
            setSessionLevel(session, session.volume, !session.muted)
          }
          testID="audio-mute"
        />,
      )}
      {wide
        ? at(
            118,
            <VolumeBar
              width={70}
              value={session.volume}
              onChange={(v) => setSessionLevel(session, v, false)}
              testID="audio-volume"
            />,
          )
        : null}
    </>
  );
}
