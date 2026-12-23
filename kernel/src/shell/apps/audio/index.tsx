// Audio Player: a sound file, an internet radio station, or HLS (an .m3u8),
// as player.ts plays them. A display of what's playing (the station's or
// the tags' title, the time, the codec), a bar to seek with (files), and
// the buttons. File > Open URL takes a station's address: its stream, or
// the playlist (M3U, PLS, HLS) that says where that is. In the aero look it's
// Windows Media Player's library (../../aero/library.tsx).
import { useSeven } from "@/shell/aero/controls";
import { MediaLibrary } from "@/shell/aero/library";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import type { AppProps } from "@/shell/app-list";
import { useAudioSession } from "@/shell/agent-app";
import { ALL_FILES, FileDialog, homeFolder } from "@/shell/file-dialog";
import { SOUND_ENDINGS } from "@/shell/filetypes";
import { FormView, TextInput, useForm } from "@/shell/form";
import { useColors } from "@/shell/theme";
import { Button } from "@/shell/ui";
import { useWM } from "@/shell/wm";
import {
  Dialog,
  FONT,
  MenuBar,
  MenuPopup,
  Mnemonic,
  PushButton,
} from "@/shell/apps/paint/widgets";
import type { Menu } from "@/shell/apps/paint/widgets";
import { Player } from "./player";
import type { Phase } from "./player";

/** `make serve-media` serves ../media/ here. */
const MEDIA = "http://10.0.2.2:8642/";

const clock = (s: number) => {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600),
    m = Math.floor((t % 3600) / 60),
    sec = t % 60;
  return `${h > 0 ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(sec).padStart(2, "0")}`;
};

const PHASES: Record<Phase, string> = {
  connecting: "Connecting...",
  buffering: "Buffering...",
  playing: "Playing",
  paused: "Paused",
  stopped: "Stopped",
  ended: "Ended",
  error: "Error",
};

export function AudioPlayer({ id, arg, width, height }: AppProps) {
  const seven = useSeven();
  const C = useColors();
  const wm = useWM();
  const session = useAudioSession();
  const [source, setSource] = useState<string | undefined>(arg);
  const [, setRev] = useState(0);
  const [menu, setMenu] = useState<string | null>(null);
  const [menuX, setMenuX] = useState<Record<string, number>>({});
  const [dialog, setDialog] = useState<"file" | "url" | null>(null);
  /** Where the seek bar's thumb is being dragged to (0 to 1), or null. */
  const [drag, setDrag] = useState<number | null>(null);
  const [barW, setBarW] = useState(0);

  const player = useMemo(
    () =>
      source === undefined
        ? null
        : new Player(source, session, () => setRev((n) => n + 1)),
    [source],
  );
  useEffect(() => {
    if (player === null) return;
    player.play();
    return () => player.close();
  }, [player]);
  const shown =
    player === null ? "" : player.title !== "" ? player.title : player.name;
  useEffect(() => {
    wm.setTitle(id, shown === "" ? "Audio Player" : `${shown} - Audio Player`);
  }, [shown]);

  const open = (s: string) => {
    setDialog(null);
    setSource(s.trim());
  };
  const MENUS: Menu[] = [
    {
      name: "&File",
      testID: "audio-menu-file",
      items: [
        {
          label: "&Open...",
          shortcut: "Ctrl+O",
          onClick: () => setDialog("file"),
          testID: "audio-open",
        },
        {
          label: "Open &URL...",
          shortcut: "Ctrl+U",
          onClick: () => setDialog("url"),
          testID: "audio-open-url",
        },
        { label: "", separator: true },
        { label: "E&xit", onClick: () => wm.close(id) },
      ],
    },
    {
      name: "&Play",
      items: [
        {
          label:
            player?.phase === "playing" || player?.phase === "buffering"
              ? player.live
                ? "&Stop"
                : "&Pause"
              : "&Play",
          shortcut: "Space",
          onClick: () => player?.toggle(),
          disabled: player === null,
        },
        {
          label: "&Stop",
          onClick: () => player?.stop(),
          disabled: player === null,
        },
      ],
    },
  ];
  const openMenu = MENUS.find((m) => m.name === menu);

  const p = player;
  const duration = p?.duration ?? null;
  // Ended: all of it was heard (what was heard rounds down short of the length).
  const time =
    p?.phase === "ended" && duration !== null ? duration : (p?.time ?? 0);
  const fraction =
    drag ??
    (duration !== null && duration > 0 ? Math.min(1, time / duration) : 0);
  const canSeek =
    p !== null && p.seekable && duration !== null && p.phase !== "error";
  const PAD = 7;
  const at = (e: PointerEvent) =>
    Math.max(0, Math.min(1, (e.localX - PAD) / Math.max(1, barW - 2 * PAD)));

  const onKeyDown = (e: KeyEvent) => {
    if (e.ctrlKey && e.key.toLowerCase() === "o") setDialog("file");
    else if (e.ctrlKey && e.key.toLowerCase() === "u") setDialog("url");
    else if (e.altKey || e.metaKey || e.ctrlKey) return;
    else if (e.code === "Space") p?.toggle();
    else if (
      (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
      canSeek &&
      duration !== null
    )
      p.seek((time + (e.key === "ArrowLeft" ? -5 : 5)) / duration);
    else return;
    e.stopPropagation();
  };

  const playing =
    p !== null &&
    (p.phase === "playing" ||
      p.phase === "buffering" ||
      p.phase === "connecting");
  const status =
    p === null
      ? "Open a sound file, or a station's address (File > Open URL)."
      : p.phase === "error"
        ? p.error
        : [
            PHASES[p.phase],
            p.codec,
            p.live ? "Live" : "",
            p.bytes > 0 && p.network ? `${Math.round(p.bytes / 1024)} KB` : "",
          ]
            .filter((x) => x !== "")
            .join("  ·  ");
  const sub =
    p === null
      ? ""
      : [p.artist, p.title !== "" && p.name !== p.title ? p.name : ""]
          .filter((x) => x !== "")
          .join("  ·  ");

  const dialogs = (
    <>
      {dialog === "file" ? (
        <FileDialog
          mode="open"
          folder={
            source !== undefined && source.startsWith("/")
              ? source.replace(/\/[^/]*$/, "") || "/"
              : homeFolder()
          }
          filters={[
            { label: "Sounds and Playlists", endings: SOUND_ENDINGS },
            ALL_FILES,
          ]}
          testID="audio-filedlg"
          onClose={() => setDialog(null)}
          onOk={open}
        />
      ) : null}
      {dialog === "url" ? (
        <OpenUrl
          area={{ w: width, h: height }}
          initial={
            source !== undefined && !source.startsWith("/") ? source : MEDIA
          }
          onOk={open}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
  if (seven)
    return (
      <>
        <MediaLibrary
          id={id}
          width={width}
          height={height}
          player={p}
          source={source}
          setSource={setSource}
          shown={shown}
          time={time}
          duration={p?.live === true ? null : duration}
          canSeek={canSeek}
          session={session}
          openFile={() => setDialog("file")}
          openUrl={() => setDialog("url")}
          busy={dialog !== null}
        />
        {dialogs}
      </>
    );

  return (
    <View
      testID="audio"
      autoFocus={dialog === null}
      style={{ flexGrow: 1, backgroundColor: C.base }}
      onKeyDown={onKeyDown}
    >
      <MenuBar
        menus={MENUS}
        open={menu}
        setOpen={setMenu}
        onPlace={(name, x) =>
          setMenuX((m) => (m[name] === x ? m : { ...m, [name]: x }))
        }
      />
      {/* What's playing. */}
      <View
        style={{
          flexGrow: 1,
          margin: 6,
          marginTop: 2,
          padding: 10,
          gap: 4,
          backgroundColor: 0x000000,
          bevel: "sunken",
          justifyContent: "center",
        }}
        onClick={() => p?.toggle()}
      >
        <Text
          testID="audio-title"
          style={{ color: 0x00ff66, fontSize: 18, flexShrink: 1 }}
        >
          {p === null ? "No sound" : shown}
        </Text>
        <Text
          testID="audio-sub"
          style={{ color: 0x00b84a, fontSize: 13, flexShrink: 1 }}
        >
          {sub}
        </Text>
        <Text testID="audio-time" style={{ color: 0x00ff66, fontSize: 13 }}>
          {p === null
            ? ""
            : `${clock(drag !== null && duration !== null ? drag * duration : time)}${duration !== null && !p.live ? ` / ${clock(duration)}` : ""}`}
        </Text>
      </View>
      {/* The seek bar: a file's, as far as it's known how long it is. */}
      <View
        testID="audio-seek"
        style={{ height: 22, marginX: 6, flexShrink: 0 }}
        onLayout={(r) => r.w !== barW && setBarW(r.w)}
        onMouseDown={(e) => {
          if (!canSeek) return;
          e.stopPropagation();
          setDrag(at(e));
        }}
        onMouseMove={(e) => {
          if (drag !== null && e.buttons & 1) setDrag(at(e));
        }}
        onMouseUp={(e) => {
          if (drag === null) return;
          setDrag(null);
          p?.seek(at(e));
        }}
      >
        <View
          style={{
            position: "absolute",
            left: PAD,
            right: PAD,
            top: 9,
            height: 4,
            bevel: "sunken",
            backgroundColor: canSeek ? C.surface0 : C.mantle,
          }}
        />
        {canSeek ? (
          <View
            style={{
              position: "absolute",
              left:
                PAD + Math.round(fraction * Math.max(0, barW - 2 * PAD)) - 5,
              top: 2,
              width: 11,
              height: 18,
              bevel: "raised",
              backgroundColor: C.surface1,
            }}
          />
        ) : null}
      </View>
      <View
        style={{
          height: 34,
          paddingX: 6,
          gap: 6,
          flexDirection: "row",
          alignItems: "center",
          flexShrink: 0,
        }}
      >
        <Button
          testID="audio-toggle"
          onClick={() => p?.toggle()}
          style={{ width: 64 }}
        >
          {playing ? (p.live ? "Stop" : "Pause") : "Play"}
        </Button>
        {p?.live === true ? null : (
          <Button
            testID="audio-stop"
            onClick={() => p?.stop()}
            style={{ width: 64 }}
          >
            Stop
          </Button>
        )}
        <Button testID="audio-open-button" onClick={() => setDialog("file")}>
          Open...
        </Button>
        <Button testID="audio-url-button" onClick={() => setDialog("url")}>
          URL...
        </Button>
      </View>
      <View
        style={{
          height: 20,
          paddingX: 6,
          justifyContent: "center",
          backgroundColor: C.mantle,
          flexShrink: 0,
        }}
      >
        <Text
          testID="audio-status"
          style={{
            color: p?.phase === "error" ? C.red : C.subtext,
            fontSize: 12,
            flexShrink: 1,
          }}
        >
          {status}
        </Text>
      </View>
      {openMenu !== undefined ? (
        <MenuPopup
          menu={openMenu}
          x={menuX[openMenu.name] ?? 0}
          onClose={() => setMenu(null)}
          onHelp={() => {}}
        />
      ) : null}
      {dialogs}
    </View>
  );
}

function OpenUrl({
  area,
  initial,
  onOk,
  onClose,
}: {
  area: { w: number; h: number };
  initial: string;
  onOk: (url: string) => void;
  onClose: () => void;
}) {
  const form = useForm(["url"]);
  const [url, setUrl] = useState(initial);
  const ok = () => url.trim() !== "" && onOk(url);
  return (
    <Dialog
      title="Open URL"
      area={area}
      width={380}
      height={128}
      onClose={onClose}
      onEnter={ok}
      testID="audio-urldlg"
    >
      <FormView form={form} onEnter={ok} onEscape={onClose} style={{ gap: 8 }}>
        <Text style={{ fontSize: FONT }}>
          A stream, or a playlist that says where it is (M3U, PLS, HLS's .m3u8):
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Mnemonic label="&Address:" />
          <TextInput
            form={form}
            name="url"
            value={url}
            onChange={setUrl}
            width={290}
            testID="audio-url"
          />
        </View>
        <View style={{ flexDirection: "row", gap: 6, justifyContent: "end" }}>
          <PushButton label="OK" isDefault onClick={ok} testID="audio-url-ok" />
          <PushButton label="Cancel" onClick={onClose} />
        </View>
      </FormView>
    </Dialog>
  );
}
