// Video Player: a WebM (src/media/webm.ts), a file or over HTTP, its VP8 video decoded
// by jsvpx (src/media/vp8.ts) and shown at the timestamps the file gives,
// as it's read. Its colors are converted, and it's fitted to the window,
// keeping its shape, by @/gfx: by the GPU, smoothly, where there's one. Vorbis sound
// (src/media/vorbis.ts) plays on the default output, and while it does its
// clock is the video's: what's been heard says which frame is due. Opus
// isn't supported yet. Space or a click pauses, R starts over. In the aero
// look it's Windows Media Player's Now Playing (../aero/playing.tsx).
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { timeNow } from "jsos:intrinsics";
import { SwapChain } from "@/gfx";
import type { AdapterDesc, Texture } from "@/gfx";
import { Text, View } from "@/react-fb";
import type { KeyEvent } from "@/react-fb";
import { clearTimeout, setTimeout } from "@/globals";
import { later, now } from "@/media/later";
import type { Media } from "@/media/later";
import type { WebmDemuxer, WebmPacket, WebmTrack } from "@/media/webm";
import type { Vp8Decoder, VpxImage } from "@/media/vp8";
import type { VorbisDecoder } from "@/media/vorbis";
import { AudioStream } from "@/aud/stream";
import type { AudioSession } from "@/aud/mixer";
import { useAudioSession } from "@/shell/agent-app";
import { formatUrl, get } from "@/net/http";
import type { TcpSocket } from "@/net/socket";
import { useSeven } from "@/shell/aero/controls";
import { NowPlaying } from "@/shell/aero/playing";
import type { AppProps } from "@/shell/app-list";
import { basename } from "@/fs/client";
import { sessionFiles } from "@/session";
import { ALL_FILES, FileDialog, homeFolder } from "@/shell/file-dialog";
import { VIDEO_ENDINGS } from "@/shell/filetypes";
import { log } from "@/shell/log";
import { useColors } from "@/shell/theme";
import { Button } from "@/shell/ui";
import { useWM } from "@/shell/wm";

const BAR_H = 34;
/** `make serve-media` serves ../media/ here. */
const MEDIA = "http://10.0.2.2:8642/";
const SAMPLES = ["test-vp8.webm", "bad-apple.webm"];
/**
 * Frames decoded at most per timer callback when behind: one, so the
 * desktop and the mixer's fills (from the same event loop) get their turn
 * between frames.
 */
const MAX_CATCHUP = 1;

type Phase =
  "connecting" | "buffering" | "playing" | "paused" | "ended" | "error";

/** What the status bar shows; set a few times a second, not every frame. */
type Status = {
  phase: Phase;
  error: string;
  time: number;
  fps: number;
  dropped: number;
  loaded: number;
};

/** The decoders: null until the first time something's played, where they're loaded then. */
let codecs: Media | null = now;

/**
 * The playback itself, outside React: the packets so far, the decoder, the
 * clock. `onStatus` is told what changed, `present` gets each picture.
 */
class Player {
  track: WebmTrack | null = null;
  audio: WebmTrack | null = null;
  duration: number | null = null;
  packets: WebmPacket[] = [];
  /** The sound: its packets, decoder and stream, the next packet to decode, the media time its stream starts at. */
  private audioPackets: WebmPacket[] = [];
  private vorbis: VorbisDecoder | null = null;
  private sound: AudioStream | null = null;
  private audioNext = 0;
  /** The packet its stream started with. */
  private audioFrom = 0;
  private audioBase = 0;
  private pumping = false;
  /** Bumped on a restart, so a pump from before stops. */
  private generation = 0;
  /** What the status bar says of the sound: "Vorbis 48 kHz", or why there's none. */
  soundNote = "";
  loaded = false;
  bytes = 0;
  phase: Phase = "connecting";
  error = "";
  /** The last picture (the decoder's buffer: valid until the next decode). */
  img: VpxImage | null = null;
  /** Whether it's another than `made` is of (the decoder may use the same object). */
  private changed = false;
  private made: Texture | null = null;
  /** Null until the decoders are there. */
  private dec: Vp8Decoder | null = null;
  private next = 0;
  /** timeNow() at which the stream's time 0 is (moves on when paused or starved). */
  private origin = 0;
  /** When it stopped (paused or starved), to move the origin on by as much. */
  private stoppedAt = 0;
  private timer: number | undefined;
  private sock: TcpSocket | null = null;
  private closed = false;
  dropped = 0;
  time = 0;
  private shown = 0;
  private since = 0;
  fps = 0;

  constructor(
    readonly url: string,
    private readonly onStatus: () => void,
    private readonly present: () => void,
    private readonly onTracks: () => void,
    /** The session the shell gave the app: its sound plays at its level. */
    private readonly session: AudioSession,
  ) {}

  async load(): Promise<void> {
    try {
      codecs ??= await later();
      if (this.closed) return;
      this.dec = new codecs.Vp8Decoder();
      const demux = new codecs.WebmDemuxer();
      if (this.url.startsWith("/")) return await this.read(demux);
      const res = await get(this.url, {
        timeout: 10000,
        onSocket: (s) => {
          this.sock = s;
          if (this.closed) s.abort("Closed");
        },
      });
      if (res.status !== 200) {
        res.close();
        return this.fail(
          `${formatUrl(res.url)}: HTTP ${res.status} ${res.statusText}`,
        );
      }
      for await (const bytes of res.body) {
        if (this.closed) return;
        this.bytes += bytes.length;
        this.take(demux, demux.push(bytes));
        if (this.phase === "error") return res.close();
      }
      this.finish(demux);
    } catch (e) {
      if (this.closed) return;
      const msg = e instanceof Error ? e.message : String(e);
      const hint =
        msg === "Connection refused" || msg === "Connection timed out"
          ? ` (is make serve-media running? it serves ${MEDIA})`
          : "";
      this.fail(msg + hint);
    }
  }

  /** A file, as fast as it's needed. */
  private async read(demux: WebmDemuxer): Promise<void> {
    const files = sessionFiles();
    for (let pos = 0; ;) {
      const { data, size } = await files.read(this.url, pos, 256 * 1024);
      if (this.closed) return;
      pos += data.length;
      this.bytes = pos;
      this.take(demux, demux.push(data));
      if (this.phase === "error") return;
      if (pos >= size || data.length === 0) return this.finish(demux);
    }
  }
  private finish(demux: WebmDemuxer): void {
    this.take(demux, demux.end());
    this.loaded = true;
    if (this.track === null) return this.fail("the file has no video track");
    log(
      "video",
      `${this.url}: ${this.packets.length} frames, ${this.bytes} bytes`,
    );
    if (this.phase === "buffering") this.tick();
    this.onStatus();
  }

  private take(demux: WebmDemuxer, packets: WebmPacket[]): void {
    if (this.track === null && demux.tracks !== null) {
      const v = demux.tracks.find((t) => t.type === "video") ?? null;
      if (v === null) return this.fail("the file has no video track");
      if (v.codec !== "V_VP8")
        return this.fail(`${v.codec} video isn't supported (only VP8 so far)`);
      this.track = v;
      this.audio = demux.tracks.find((t) => t.type === "audio") ?? null;
      this.duration = demux.duration;
      this.setUpSound();
      log(
        "video",
        `${this.url}: ${v.video?.width}x${v.video?.height} ${v.codec}${this.audio ? `, ${this.audio.codec} audio: ${this.soundNote}` : ""}`,
      );
      this.onTracks();
    }
    const n = this.track?.number,
      a = this.vorbis !== null ? this.audio?.number : undefined;
    for (const p of packets) {
      if (p.track === n) this.packets.push(p);
      else if (p.track === a) this.audioPackets.push(p);
    }
    if (this.phase === "connecting" && this.packets.length) {
      this.phase = "playing";
      this.origin = timeNow() - this.packets[0].time * 1000;
      this.since = timeNow();
      this.startSound();
      this.tick();
    } else if (this.phase === "buffering" && this.next < this.packets.length)
      this.tick();
    if (this.sound !== null) void this.pump();
  }

  /** A decoder for the audio track, if it's one we play. */
  private setUpSound(): void {
    const t = this.audio;
    if (t === null) return;
    if (t.codec !== "A_VORBIS") {
      this.soundNote = `no sound (${t.codec === "A_OPUS" ? "Opus" : t.codec} isn't supported yet)`;
      return;
    }
    try {
      if (t.codecPrivate === null) throw new Error("the track has no headers");
      this.vorbis = codecs!.VorbisDecoder.fromXiphLaced(t.codecPrivate);
      const ch = this.vorbis.channels;
      this.soundNote = `Vorbis ${Math.round(this.vorbis.rate / 100) / 10} kHz${ch === 1 ? " mono" : ch === 2 ? "" : ` ${ch} ch`}`;
    } catch (e) {
      this.soundNote = `no sound (${e instanceof Error ? e.message : String(e)})`;
    }
  }

  /** A stream for the sound, from its first packet, or that of the media time `from`. */
  private startSound(from = 0): void {
    const v = this.vorbis;
    if (v === null) return;
    this.sound?.close();
    this.sound = null;
    this.generation++;
    try {
      this.sound = AudioStream.open({
        rate: v.rate,
        channels: Math.min(2, v.channels),
        session: this.session,
      });
    } catch (e) {
      this.soundNote = `no sound (${e instanceof Error ? e.message : String(e)})`;
      this.vorbis = null;
      return;
    }
    v.reset();
    const first = this.audioPackets.findIndex((p) => p.time >= from);
    this.audioNext =
      from === 0 ? 0 : first < 0 ? this.audioPackets.length : first;
    this.audioFrom = this.audioNext;
  }

  /** Decodes the sound and writes it to its stream, as far as there are packets (write() waits while it's ~200 ms ahead). */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    const gen = this.generation;
    try {
      while (
        !this.closed &&
        gen === this.generation &&
        this.sound !== null &&
        this.vorbis !== null
      ) {
        const p = this.audioPackets[this.audioNext];
        if (p === undefined) break;
        if (this.audioNext === this.audioFrom) this.audioBase = p.time;
        this.audioNext++;
        const pcm = codecs!.vorbisToStereo(
          this.vorbis.decode(p.data),
          this.vorbis.channels,
        );
        if (pcm.length) await this.sound.write(pcm);
      }
    } catch (e) {
      // A restart closes the stream under a write; anything else ends the sound.
      if (!this.closed && gen === this.generation) {
        this.soundNote = `no sound (${e instanceof Error ? e.message : String(e)})`;
        log("video", `${this.url}: ${this.soundNote}`);
        this.sound?.close();
        this.sound = null;
        this.onStatus();
      }
    } finally {
      this.pumping = false;
    }
    // Packets may have come, or a restart begun, while the last write waited.
    if (
      !this.closed &&
      this.sound !== null &&
      this.audioPackets[this.audioNext] !== undefined
    )
      void this.pump();
  }

  /** While the sound plays, its clock is the video's: the origin follows what's been heard. */
  private followSound(): void {
    const s = this.sound;
    if (s === null || this.audioNext === this.audioFrom || s.buffered <= 0)
      return;
    this.origin = timeNow() - (this.audioBase + s.position) * 1000;
  }

  private fail(msg: string): void {
    this.phase = "error";
    this.error = msg;
    clearTimeout(this.timer);
    log("video", `${this.url}: ${msg}`);
    this.onStatus();
  }

  /** Shows the frames that are due, then waits for the next one. */
  private tick = (): void => {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.phase === "buffering") {
      // Data came: the clock goes on from where it stopped.
      this.origin += timeNow() - this.stoppedAt;
      this.phase = "playing";
      this.onStatus();
    }
    if (this.phase !== "playing") return;
    this.followSound();
    for (let decoded = 0; ;) {
      if (this.next >= this.packets.length) {
        if (this.loaded) {
          this.phase = "ended";
          this.fps = 0;
        } else {
          this.phase = "buffering";
          this.stoppedAt = timeNow();
        }
        this.onStatus();
        return;
      }
      const p = this.packets[this.next];
      const now = timeNow();
      const due = this.origin + p.time * 1000;
      if (due > now) {
        this.timer = setTimeout(this.tick, due - now);
        return;
      }
      if (decoded === MAX_CATCHUP) {
        this.timer = setTimeout(this.tick, 0);
        return;
      }
      this.next++;
      decoded++;
      let img: VpxImage | null;
      try {
        // (The decoder keeps its place in what it's given, so a packet that's decoded again needs a new view.)
        img = this.dec!.decode(p.data.subarray());
      } catch (e) {
        return this.fail(
          `frame ${this.next - 1}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      this.time = p.time;
      if (img === null) continue;
      this.img = img;
      this.changed = true;
      // Late, and the next frame is due too: decode it without showing this one.
      const after = this.packets[this.next];
      if (after !== undefined && this.origin + after.time * 1000 <= timeNow()) {
        this.dropped++;
        continue;
      }
      this.present();
      this.shown++;
      const t = timeNow();
      if (t - this.since >= 500) {
        this.fps = Math.round((this.shown * 1000) / (t - this.since));
        this.shown = 0;
        this.since = t;
        this.onStatus();
      }
    }
  };

  /** The last picture, to draw. */
  get texture(): Texture | null {
    if (this.img !== null && this.changed) {
      this.made = codecs!.vp8Texture(this.img, this.made);
      this.changed = false;
    }
    return this.made;
  }

  toggle(): void {
    if (this.phase === "playing") {
      this.phase = "paused";
      this.stoppedAt = timeNow();
      clearTimeout(this.timer);
      this.fps = 0;
      if (this.sound !== null) this.sound.paused = true;
    } else if (this.phase === "paused") {
      this.phase = "playing";
      if (this.sound !== null) this.sound.paused = false;
      this.origin += timeNow() - this.stoppedAt;
      this.shown = 0;
      this.since = timeNow();
      this.tick();
    } else if (this.phase === "ended") return this.restart();
    this.onStatus();
  }

  /** From the first frame again (a new decoder: VP8 starts at a keyframe). */
  restart(): void {
    if (
      this.phase === "error" ||
      this.phase === "connecting" ||
      this.packets.length === 0
    )
      return;
    clearTimeout(this.timer);
    this.dec = new codecs!.Vp8Decoder();
    this.next = 0;
    this.dropped = 0;
    this.shown = 0;
    this.since = timeNow();
    this.origin = timeNow() - this.packets[0].time * 1000;
    this.phase = "playing";
    this.startSound();
    if (this.sound !== null) void this.pump();
    this.tick();
    this.onStatus();
  }

  /** To media time `to`, as far as it's loaded, and on from there: decoded from the keyframe before it, without showing what comes between. */
  seek(to: number): void {
    if (this.phase === "error" || this.packets.length === 0) return;
    const last = this.packets[this.packets.length - 1].time;
    const time = Math.max(this.packets[0].time, Math.min(to, last));
    let from = 0;
    this.packets.forEach((p, i) => {
      if (p.keyframe && p.time <= time) from = i;
    });
    clearTimeout(this.timer);
    this.dec = new codecs!.Vp8Decoder();
    this.next = from;
    this.time = time;
    this.shown = 0;
    this.since = timeNow();
    this.origin = timeNow() - time * 1000;
    this.phase = "playing";
    this.startSound(time);
    if (this.sound !== null) void this.pump();
    this.tick();
    this.onStatus();
  }

  /** Ends it, as if all of it had been seen. */
  stop(): void {
    if (this.phase === "error" || this.packets.length === 0) return;
    clearTimeout(this.timer);
    this.generation++;
    this.sound?.close();
    this.sound = null;
    this.phase = "ended";
    this.time = 0;
    this.fps = 0;
    this.onStatus();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.sound?.close();
    this.sock?.abort("Closed");
  }
}

const clock = (s: number) =>
  `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** What there is to say of one that's just been opened. */
const NOTHING: Status = {
  phase: "connecting",
  error: "",
  time: 0,
  fps: 0,
  dropped: 0,
  loaded: 0,
};

export function VideoPlayer({ id, arg, width, height }: AppProps) {
  const C = useColors();
  const wm = useWM();
  const audio = useAudioSession();
  const [status, setStatus] = useState<Status>(NOTHING);
  const [, setTracks] = useState(0);
  const [opening, setOpening] = useState(false);
  const seven = useSeven();
  // (In the aero look another file is shown in the same window, and the buttons are over the picture.)
  const [source, setSource] = useState(arg);
  const barH = seven ? 0 : BAR_H;
  const viewW = Math.max(1, width);
  const viewH = Math.max(1, height - barH);

  /** Has the last picture drawn (SwapChain's). */
  const present = useRef<(() => void) | null>(null);
  const [drawing, setDrawing] = useState<AdapterDesc | null>(null);
  const player = useMemo(() => {
    if (source === undefined) return null;
    const p: Player = new Player(
      source,
      () =>
        setStatus({
          phase: p.phase,
          error: p.error,
          time: p.time,
          fps: p.fps,
          dropped: p.dropped,
          loaded: p.bytes,
        }),
      () => present.current?.(),
      () => setTracks((n) => n + 1),
      audio,
    );
    return p;
  }, [source]);
  const v = player?.track?.video;
  // The picture's size: the video's (its display size) fitted to the view.
  const k =
    v === undefined
      ? 0
      : Math.min(viewW / v.displayWidth, viewH / v.displayHeight);

  useEffect(() => {
    if (player === null) return;
    wm.setTitle(
      id,
      `${source?.startsWith("/") ? basename(source) : source} - Video Player`,
    );
    void player.load();
    return () => player.close();
  }, [player]);
  // The window starts at the video's size, as much of it as the desktop has room for.
  useLayoutEffect(() => {
    if (v === undefined) return;
    const area = wm.state().area;
    const k = Math.min(
      1,
      (area.w - 60) / v.displayWidth,
      (area.h - 80 - barH) / v.displayHeight,
    );
    wm.fit(
      id,
      Math.max(320, Math.round(v.displayWidth * k)),
      Math.max(seven ? 240 : 120, Math.round(v.displayHeight * k)) + barH,
    );
  }, [v]);

  const picture =
    v === undefined || player === null ? null : (
      <SwapChain
        width={Math.max(1, Math.round(v.displayWidth * k))}
        height={Math.max(1, Math.round(v.displayHeight * k))}
        present={present}
        onRender={(context) => {
          const t = player.texture;
          if (t !== null)
            context.StretchRect(t, 0, 0, context.Width, context.Height);
        }}
        onDevice={setDrawing}
      />
    );
  if (seven)
    return (
      <NowPlaying
        id={id}
        width={width}
        height={height}
        source={source}
        open={(path) => {
          setStatus(NOTHING);
          setSource(path);
        }}
        samples={SAMPLES.map((f) => ({ name: f, source: MEDIA + f }))}
        player={player}
        phase={status.phase}
        error={status.error}
        loaded={status.loaded}
        session={audio}
        picture={picture}
      />
    );

  if (player === null)
    return (
      <View style={{ flexGrow: 1, padding: 12, gap: 8 }}>
        <View style={{ alignItems: "start" }}>
          <Button testID="video-open-file" onClick={() => setOpening(true)}>
            Open a file...
          </Button>
        </View>
        {opening ? (
          <FileDialog
            mode="open"
            folder={homeFolder()}
            filters={[{ label: "Videos", endings: VIDEO_ENDINGS }, ALL_FILES]}
            onClose={() => setOpening(false)}
            onOk={(path) => {
              setOpening(false);
              wm.open("video", path);
            }}
          />
        ) : null}
        <Text>Or a video (WebM with VP8) from make serve-media:</Text>
        {SAMPLES.map((f) => (
          <Button
            key={f}
            testID={`video-open-${f}`}
            onClick={() => wm.open("video", MEDIA + f)}
            style={{ alignItems: "start" }}
          >
            {f}
          </Button>
        ))}
        <Text style={{ color: C.subtext, fontSize: 12 }}>
          Or in the Terminal: play file.webm, play http://host:port/file.webm
        </Text>
      </View>
    );

  const onKeyDown = (e: KeyEvent) => {
    if (e.altKey || e.metaKey || e.ctrlKey) return;
    if (e.code === "Space") player.toggle();
    else if (e.code === "KeyR") player.restart();
    else return;
    e.stopPropagation();
  };
  const s = status;
  const what =
    s.phase === "error"
      ? s.error
      : s.phase === "connecting"
        ? `Connecting... ${s.loaded ? `${Math.round(s.loaded / 1024)} KB` : ""}`
        : [
            `${clock(s.time)}${player.duration !== null ? ` / ${clock(player.duration)}` : ""}`,
            v !== undefined ? `${v.width} × ${v.height} VP8` : "",
            s.phase === "playing"
              ? `${s.fps} FPS`
              : s.phase === "buffering"
                ? "Buffering..."
                : s.phase === "paused"
                  ? "Paused"
                  : "Ended",
            s.dropped ? `${s.dropped} dropped` : "",
            drawing?.DriverType === "HAL" ? "GPU" : "",
            player.soundNote,
          ]
            .filter((x) => x !== "")
            .join("  ·  ");
  return (
    <View style={{ flexGrow: 1 }} autoFocus onKeyDown={onKeyDown}>
      <View
        testID="video-picture"
        style={{
          flexGrow: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: 0x000000,
        }}
        onClick={() => player.toggle()}
      >
        {picture}
      </View>
      <View
        style={{
          height: BAR_H,
          paddingX: 6,
          gap: 6,
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: C.mantle,
        }}
      >
        <Button
          testID="video-toggle"
          onClick={() => player.toggle()}
          style={{ width: 64 }}
        >
          {s.phase === "playing" || s.phase === "buffering"
            ? "Pause"
            : s.phase === "ended"
              ? "Replay"
              : "Play"}
        </Button>
        <Button testID="video-restart" onClick={() => player.restart()}>
          Restart
        </Button>
        <Text
          testID="video-status"
          style={{
            color: s.phase === "error" ? C.red : C.subtext,
            fontSize: 12,
            flexShrink: 1,
          }}
        >
          {what}
        </Text>
      </View>
    </View>
  );
}
