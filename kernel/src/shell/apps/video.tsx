// Video Player: a WebM over HTTP (src/media/webm.ts), its VP8 video decoded
// by jsvpx (src/media/vp8.ts) and shown at the timestamps the file gives,
// as it downloads. Fitted to the window, keeping its shape. No sound yet:
// the audio track (Vorbis or Opus) is skipped. Space or a click pauses,
// R starts over.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { timeNow } from "jsos:intrinsics";
import { newSurface } from "../../fb";
import type { Surface } from "../../fb";
import { Text, View, redraw } from "../../react-fb";
import type { KeyEvent } from "../../react-fb";
import { clearTimeout, setTimeout } from "../../globals";
import { WebmDemuxer } from "../../media/webm";
import type { WebmPacket, WebmTrack } from "../../media/webm";
import { Vp8Decoder, yuvToSurface } from "../../media/vp8";
import type { VpxImage } from "../../media/vp8";
import { formatUrl, get } from "../../net/http";
import type { TcpSocket } from "../../net/socket";
import type { AppProps } from "../apps";
import { log } from "../log";
import { useColors } from "../theme";
import { Button } from "../ui";
import { useWM } from "../wm";

const BAR_H = 34;
/** `make serve-media` serves ../media/ here. */
const MEDIA = "http://10.0.2.2:8642/";
const SAMPLES = ["test-vp8.webm"];
/** Frames decoded at most per timer callback when behind, so the desktop still gets time. */
const MAX_CATCHUP = 4;

type Phase = "connecting" | "buffering" | "playing" | "paused" | "ended" | "error";

/** What the status bar shows; set a few times a second, not every frame. */
type Status = { phase: Phase; error: string; time: number; fps: number; dropped: number; loaded: number };

/**
 * The playback itself, outside React: the packets so far, the decoder, the
 * clock. `onStatus` is told what changed, `present` gets each picture.
 */
class Player {
  track: WebmTrack | null = null;
  audio: WebmTrack | null = null;
  duration: number | null = null;
  packets: WebmPacket[] = [];
  loaded = false;
  bytes = 0;
  phase: Phase = "connecting";
  error = "";
  /** The last picture (the decoder's buffer: valid until the next decode). */
  img: VpxImage | null = null;
  private dec = new Vp8Decoder();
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
    private readonly present: (img: VpxImage) => void,
    private readonly onTracks: () => void,
  ) {}

  async load(): Promise<void> {
    const demux = new WebmDemuxer();
    try {
      const res = await get(this.url, {
        timeout: 10000,
        onSocket: (s) => {
          this.sock = s;
          if (this.closed) s.abort("Closed");
        },
      });
      if (res.status !== 200) {
        res.close();
        return this.fail(`${formatUrl(res.url)}: HTTP ${res.status} ${res.statusText}`);
      }
      for await (const bytes of res.body) {
        if (this.closed) return;
        this.bytes += bytes.length;
        this.take(demux, demux.push(bytes));
        if (this.phase === "error") return res.close();
      }
      this.take(demux, demux.end());
      this.loaded = true;
      if (this.track === null) return this.fail("the file has no video track");
      log("video", `${this.url}: ${this.packets.length} frames, ${this.bytes} bytes`);
      if (this.phase === "buffering") this.tick();
      this.onStatus();
    } catch (e) {
      if (!this.closed) this.fail(e instanceof Error ? e.message : String(e));
    }
  }

  private take(demux: WebmDemuxer, packets: WebmPacket[]): void {
    if (this.track === null && demux.tracks !== null) {
      const v = demux.tracks.find((t) => t.type === "video") ?? null;
      if (v === null) return this.fail("the file has no video track");
      if (v.codec !== "V_VP8") return this.fail(`${v.codec} video isn't supported (only VP8 so far)`);
      this.track = v;
      this.audio = demux.tracks.find((t) => t.type === "audio") ?? null;
      this.duration = demux.duration;
      log("video", `${this.url}: ${v.video?.width}x${v.video?.height} ${v.codec}${this.audio ? `, ${this.audio.codec} audio (not played)` : ""}`);
      this.onTracks();
    }
    const n = this.track?.number;
    for (const p of packets) if (p.track === n) this.packets.push(p);
    if (this.phase === "connecting" && this.packets.length) {
      this.phase = "playing";
      this.origin = timeNow() - this.packets[0].time * 1000;
      this.since = timeNow();
      this.tick();
    } else if (this.phase === "buffering" && this.next < this.packets.length) this.tick();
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
    for (let decoded = 0; ; ) {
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
        img = this.dec.decode(p.data);
      } catch (e) {
        return this.fail(`frame ${this.next - 1}: ${e instanceof Error ? e.message : String(e)}`);
      }
      this.time = p.time;
      if (img === null) continue;
      this.img = img;
      // Late, and the next frame is due too: decode it without showing this one.
      const after = this.packets[this.next];
      if (after !== undefined && this.origin + after.time * 1000 <= timeNow()) {
        this.dropped++;
        continue;
      }
      this.present(img);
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

  toggle(): void {
    if (this.phase === "playing") {
      this.phase = "paused";
      this.stoppedAt = timeNow();
      clearTimeout(this.timer);
      this.fps = 0;
    } else if (this.phase === "paused") {
      this.phase = "playing";
      this.origin += timeNow() - this.stoppedAt;
      this.shown = 0;
      this.since = timeNow();
      this.tick();
    } else if (this.phase === "ended") return this.restart();
    this.onStatus();
  }

  /** From the first frame again (a new decoder: VP8 starts at a keyframe). */
  restart(): void {
    if (this.phase === "error" || this.phase === "connecting" || this.packets.length === 0) return;
    clearTimeout(this.timer);
    this.dec = new Vp8Decoder();
    this.next = 0;
    this.dropped = 0;
    this.shown = 0;
    this.since = timeNow();
    this.origin = timeNow() - this.packets[0].time * 1000;
    this.phase = "playing";
    this.tick();
    this.onStatus();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.sock?.abort("Closed");
  }
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export function VideoPlayer({ id, arg, width, height }: AppProps) {
  const C = useColors();
  const wm = useWM();
  const box = useRef<unknown>(null);
  const [status, setStatus] = useState<Status>({ phase: "connecting", error: "", time: 0, fps: 0, dropped: 0, loaded: 0 });
  const [, setTracks] = useState(0);
  const viewW = Math.max(1, width);
  const viewH = Math.max(1, height - BAR_H);

  // The picture's size: the video's (its display size) fitted to the view.
  const surfaceRef = useRef<Surface | null>(null);
  const player = useMemo(() => {
    if (arg === undefined) return null;
    const p: Player = new Player(
      arg,
      () => setStatus({ phase: p.phase, error: p.error, time: p.time, fps: p.fps, dropped: p.dropped, loaded: p.bytes }),
      (img) => {
        const s = surfaceRef.current;
        if (s === null) return;
        yuvToSurface(img, s);
        if (box.current !== null) redraw(box.current);
      },
      () => setTracks((n) => n + 1),
    );
    return p;
  }, [arg]);
  const v = player?.track?.video;
  const surface = useMemo(() => {
    if (v === undefined) return null;
    const k = Math.min(viewW / v.displayWidth, viewH / v.displayHeight);
    return newSurface(Math.max(1, Math.round(v.displayWidth * k)), Math.max(1, Math.round(v.displayHeight * k)));
  }, [v, viewW, viewH]);
  surfaceRef.current = surface;
  // A new size: the picture there is, again.
  useLayoutEffect(() => {
    if (surface !== null && player?.img != null) yuvToSurface(player.img, surface);
  }, [surface]);

  useEffect(() => {
    if (player === null) return;
    wm.setTitle(id, `${arg} - Video Player`);
    void player.load();
    return () => player.close();
  }, [player]);
  // The window starts at the video's size, as much of it as the desktop has room for.
  useLayoutEffect(() => {
    if (v === undefined) return;
    const area = wm.state().area;
    const k = Math.min(1, (area.w - 60) / v.displayWidth, (area.h - 80 - BAR_H) / v.displayHeight);
    wm.fit(id, Math.max(320, Math.round(v.displayWidth * k)), Math.max(120, Math.round(v.displayHeight * k)) + BAR_H);
  }, [v]);

  if (player === null)
    return (
      <View style={{ flexGrow: 1, padding: 12, gap: 8 }}>
        <Text>Open a video (WebM with VP8), from make serve-media:</Text>
        {SAMPLES.map((f) => (
          <Button key={f} testID={`video-open-${f}`} onClick={() => wm.open("video", MEDIA + f)} style={{ alignItems: "start" }}>
            {f}
          </Button>
        ))}
        <Text style={{ color: C.subtext, fontSize: 12 }}>Or in the Terminal: play http://host:port/file.webm</Text>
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
            s.phase === "playing" ? `${s.fps} FPS` : s.phase === "buffering" ? "Buffering..." : s.phase === "paused" ? "Paused" : "Ended",
            s.dropped ? `${s.dropped} dropped` : "",
            player.audio !== null ? "no sound yet" : "",
          ]
            .filter((x) => x !== "")
            .join("  ·  ");
  return (
    <View style={{ flexGrow: 1 }} autoFocus onKeyDown={onKeyDown}>
      <View
        testID="video-picture"
        style={{ flexGrow: 1, alignItems: "center", justifyContent: "center", backgroundColor: 0x000000 }}
        onClick={() => player.toggle()}
      >
        {surface !== null && (
          <View ref={(b) => void (box.current = b)} image={surface} style={{ width: surface.width, height: surface.height }} />
        )}
      </View>
      <View style={{ height: BAR_H, paddingX: 6, gap: 6, flexDirection: "row", alignItems: "center", backgroundColor: C.mantle }}>
        <Button testID="video-toggle" onClick={() => player.toggle()} style={{ width: 64 }}>
          {s.phase === "playing" || s.phase === "buffering" ? "Pause" : s.phase === "ended" ? "Replay" : "Play"}
        </Button>
        <Button testID="video-restart" onClick={() => player.restart()}>
          Restart
        </Button>
        <Text testID="video-status" style={{ color: s.phase === "error" ? C.red : C.subtext, fontSize: 12, flexShrink: 1 }}>
          {what}
        </Text>
      </View>
    </View>
  );
}
