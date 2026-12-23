// The Audio Player's playback, outside React: where the sound comes from
// (a file; an HTTP stream, with SHOUTcast's titles in it; HLS, a playlist
// of segments, live or not; an M3U or PLS that says where the stream is),
// a queue of its bytes, and a pump that decodes them (media/audio.ts) into
// an AudioStream. A file can be sought in and paused; a live stream is
// stopped, and started again from where it is then.
import type { AudioSession } from "@/aud/mixer";
import { AudioStream } from "@/aud/stream";
import { basename, dirname, join } from "@/fs/client";
import { clearInterval, setInterval, setTimeout } from "@/globals";
import type { AudioDecoder, Pcm } from "@/media/audio";
import { AudioError } from "@/media/error";
import type { Tags } from "@/media/id3";
import { later, now } from "@/media/later";
import type { Media } from "@/media/later";
import type { Playlist } from "@/media/playlist";
import { formatUrl, get, parseUrl, resolveUrl } from "@/net/http";
import type { HttpResponse } from "@/net/http";
import type { TcpSocket } from "@/net/socket";
import { sessionFiles } from "@/session";
import { log } from "@/shell/log";
import { timeNow } from "jsos:intrinsics";

export type Phase =
  | "connecting"
  | "buffering"
  | "playing"
  | "paused"
  | "stopped"
  | "ended"
  | "error";

/** Bytes read ahead of what's decoded: a file's are read as they're needed, a stream's as they come. */
const QUEUE_MAX = 4 << 20;
/** A file's reads. */
const CHUNK = 64 * 1024;
/**
 * What's decoded at once: about a quarter of a second of a 128 kb/s stream
 * (5 ms or so). The mixer is fed from this event loop and keeps only ~60 ms
 * ahead of the hardware, so a whole HLS segment (6 s, 130 ms to decode) at
 * once was a gap heard every segment.
 */
const PIECE = 4096;
/** A playlist's most, and a segment's. */
const PLAYLIST_MAX = 1 << 20;
const SEGMENT_MAX = 32 << 20;
/** Seconds of sound decoded ahead of what's heard: more for what comes over the network, in case it's late. */
const AHEAD_LOCAL = 0.5;
const AHEAD_NETWORK = 3;
/** Seconds of it there before a stream starts (or goes on after running dry). */
const START_NETWORK = 1.5;
/**
 * Seconds of it, still to decode, that a stream that ran dry waits for
 * before it goes on: an HLS segment's worth, so a source a little slower
 * than the output's clock stops once for a while, not every segment.
 */
const REFILL = 6;
/**
 * Following a live source's clock: the output's runs a little fast or slow
 * against it, and what's in hand would run out, or pile up, over hours. So
 * what's in hand is smoothed (over SMOOTH seconds: HLS brings it a segment at
 * a time), what it averages from WARMUP seconds to SETTLE (after the burst a
 * stream starts with, HLS's three segments) is kept to, and the speed
 * is moved by GAIN for each second it's off, and by what INTEGRAL has added up
 * of that (so a steady drift is followed with nothing left off), at most
 * SPEED_MAX either way (0.4%: 7 cents, not heard). Simulated: a source 0.3%
 * slow or fast is followed within ±0.02%, and an HLS station keeps 11.5 s of
 * its 12 in hand (a stream without HLS's head start, 0.8 s of 1.5), where
 * without the INTEGRAL it ran dry. A source more than SPEED_MAX slow still
 * runs dry now and then (REFILL).
 */
const TICK = 0.25;
const SMOOTH = 30;
const WARMUP = 30;
const SETTLE = 60;
const GAIN = 0.002;
const INTEGRAL = 0.00002;
const SPEED_MAX = 0.004;
/** Playlists that lead to others: how many, at most. */
const HOPS_MAX = 5;

const isPath = (s: string) => s.startsWith("/");
const PLAYLIST_ENDINGS = [".m3u", ".m3u8", ".pls"];
const PLAYLIST_TYPES = ["mpegurl", "x-scpls", "pls+xml"];
/** A file name or URL path that says it's a playlist. */
const playlistName = (s: string) =>
  PLAYLIST_ENDINGS.some((e) =>
    s
      .replace(/[?#].*$/, "")
      .toLowerCase()
      .endsWith(e),
  );

/** What a URL is called: its path's last part ("x.mp3"), or its host. */
function urlName(url: string): string {
  const m = /^[a-z]+:\/\/([^/?#]*)([^?#]*)/i.exec(url);
  if (m === null) return url;
  const last = m[2]
    .split("/")
    .filter((p) => p !== "")
    .pop();
  if (last === undefined) return m[1];
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** `ref` from where `base` is: an absolute path or an http(s) URL. */
export function resolve(base: string, ref: string): string {
  if (/^https?:\/\//i.test(ref)) return ref;
  if (ref.startsWith("file://")) return ref.slice(7);
  if (isPath(base)) return ref.startsWith("/") ? ref : join(dirname(base), ref);
  return formatUrl(resolveUrl(parseUrl(base), ref));
}

/** Bytes, until there are enough of them, or the end; and a station's titles, where they come in them. */
class ByteQueue {
  private chunks: (Uint8Array | { title: string })[] = [];
  size = 0;
  ended = false;
  private taker: (() => void) | null = null;
  private putter: (() => void) | null = null;

  async put(b: Uint8Array, alive: () => boolean): Promise<void> {
    while (this.size >= QUEUE_MAX && alive())
      await new Promise<void>((r) => (this.putter = r));
    this.chunks.push(b);
    this.size += b.length;
    this.wakeTaker();
  }

  /** A title, after the bytes so far: it's said once they've been played. */
  title(title: string): void {
    this.chunks.push({ title });
  }

  end(): void {
    this.ended = true;
    this.wakeTaker();
  }

  /** The next bytes (PIECE of them at most), or title. */
  take(): Uint8Array | { title: string } | null {
    let b = this.chunks.shift();
    if (b === undefined) return null;
    if (!(b instanceof Uint8Array)) return b;
    if (b.length > PIECE) {
      this.chunks.unshift(b.subarray(PIECE));
      b = b.subarray(0, PIECE);
    }
    this.size -= b.length;
    const p = this.putter;
    this.putter = null;
    p?.();
    return b;
  }

  /** Waits for bytes, or the end. */
  async wait(alive: () => boolean): Promise<void> {
    while (this.chunks.length === 0 && !this.ended && alive())
      await new Promise<void>((r) => (this.taker = r));
  }

  /** Wakes both sides (a stop: they see they're done). */
  release(): void {
    this.wakeTaker();
    const p = this.putter;
    this.putter = null;
    p?.();
  }

  private wakeTaker(): void {
    const t = this.taker;
    this.taker = null;
    t?.();
  }
}

const sleep = (ms: number) =>
  new Promise<void>((r) => setTimeout(() => r(), ms));

/** The decoders: null until the first time something's played, where they're loaded then. */
let codecs: Media | null = now;

export class Player {
  phase: Phase = "stopped";
  error = "";
  /** What's open: a file's name, a station's (its icy-name), or the URL. */
  name: string;
  /** What's playing, if tags or the station say. */
  title = "";
  artist = "";
  /** "AAC 48 kHz", and so on. */
  codec = "";
  /** A stream with no end (a radio station, live HLS): stopped, not paused; no seeking. */
  live = false;
  /** A file: it can be sought in. */
  seekable = false;
  /** Seconds it lasts (exact for WAV, else estimated as it's decoded); null if not known. */
  duration: number | null = null;
  /** What's been read of it, for the status bar. */
  bytes = 0;

  private gen = 0;
  private closed = false;
  private sockets = new Set<TcpSocket>();
  private queue = new ByteQueue();
  /** Null until the decoders are there. */
  private dec: AudioDecoder | null = null;
  private stream: AudioStream | null = null;
  /** Seconds heard before the current stream started (an earlier one's, or where a seek went to). */
  private base = 0;
  /** A file's size, or a stream's Content-Length. */
  private size: number | null = null;
  /** It comes over the network (so it's read ahead further, and starts once there's some in hand). */
  readonly network: boolean;
  private wantPaused = false;
  private ticker: number | undefined;
  /** Bytes the queue holds before a stream that ran dry goes on (0: as soon as it can). */
  private refill = 0;
  /** Seconds in hand, smoothed, and what they settled at (null: not yet); seconds played since they were last unsettled. */
  private inHand: number | null = null;
  private target: number | null = null;
  private steady = 0;
  /** What's in hand added up, and how many times, from WARMUP to SETTLE. */
  private settling = 0;
  private settled = 0;
  /** The speed's part that follows a steady drift (what INTEGRAL has added up). */
  private drift = 0;
  /** The tags shown (the decoder's, as the samples written said them). */
  private tags: Tags = {};

  constructor(
    readonly source: string,
    /** The session the shell gave the app: its sound plays at its level. */
    private readonly session: AudioSession,
    private readonly onChange: () => void,
  ) {
    this.name = isPath(source) ? basename(source) : urlName(source);
    this.network = !isPath(source);
  }

  /** Seconds heard. */
  get time(): number {
    return this.base + (this.stream?.position ?? 0);
  }

  /** Starts it (again, from the start, if it was stopped or ended), or goes on if it was paused. */
  play(): void {
    if (this.closed) return;
    if (this.phase === "paused") {
      this.wantPaused = false;
      if (this.stream !== null) this.stream.paused = false;
      this.phase = "playing";
      this.onChange();
      return;
    }
    if (
      this.phase === "playing" ||
      this.phase === "buffering" ||
      this.phase === "connecting"
    )
      return;
    void this.run(null);
  }

  /** Pauses a file; stops a live stream (it can't be held: it goes on without us). */
  pause(): void {
    if (this.live) return this.stop();
    if (this.phase !== "playing" && this.phase !== "buffering") return;
    this.wantPaused = true;
    if (this.stream !== null) this.stream.paused = true;
    this.phase = "paused";
    this.onChange();
  }

  toggle(): void {
    if (
      this.phase === "playing" ||
      this.phase === "buffering" ||
      this.phase === "connecting"
    )
      this.pause();
    else this.play();
  }

  stop(): void {
    this.halt();
    this.base = 0;
    this.wantPaused = false;
    this.phase = "stopped";
    this.onChange();
  }

  /** To `fraction` (0 to 1) of the way through a file. */
  seek(fraction: number): void {
    if (
      !this.seekable ||
      this.size === null ||
      this.dec === null ||
      this.closed ||
      this.phase === "error"
    )
      return;
    const to = this.dec.seekTarget(
      Math.max(0, Math.min(1, fraction)),
      this.size,
    );
    if (this.phase === "stopped" || this.phase === "ended")
      this.wantPaused = false;
    void this.run(to);
  }

  close(): void {
    this.closed = true;
    this.halt();
  }

  /** Everything going stops: reads, sockets, the pump, the sound. */
  private halt(): void {
    this.gen++;
    for (const s of this.sockets) s.abort("Stopped");
    this.sockets.clear();
    this.queue.release();
    this.stream?.close();
    this.stream = null;
    clearInterval(this.ticker);
    this.ticker = undefined;
  }

  private fail(e: unknown): void {
    this.halt();
    this.phase = "error";
    let msg = e instanceof Error ? e.message : String(e);
    // An address that can't be one: said with it, so a typo shows.
    if (/^(URL rejected|Protocol|Port number|No host part|IPv6)/.test(msg))
      msg = `"${this.source}": ${msg}`;
    const hint =
      this.network &&
      (msg === "Connection refused" || msg === "Connection timed out")
        ? " (is make serve-media running?)"
        : "";
    this.error = msg + hint;
    log("audio", `${this.source}: ${msg}`);
    this.onChange();
  }

  /** Plays from the start (`from` null: a new decoder) or from where a seek said. */
  private async run(
    from: { offset: number; time: number } | null,
  ): Promise<void> {
    this.halt();
    const gen = this.gen;
    const alive = () => gen === this.gen && !this.closed;
    this.queue = new ByteQueue();
    this.refill = 0;
    this.inHand = this.target = null;
    this.steady = this.settling = this.settled = 0;
    this.drift = 0;
    if (from === null) {
      this.dec = null;
      this.codec = "";
      this.base = 0;
      this.bytes = 0;
      this.phase = "connecting";
    } else {
      this.base = from.time;
      this.phase = "buffering";
    }
    this.error = "";
    this.ticker = setInterval(() => this.tick(), TICK * 1000);
    this.onChange();
    try {
      codecs ??= await later();
    } catch (e) {
      if (alive()) this.fail(e);
      return;
    }
    if (!alive()) return;
    if (this.dec === null) {
      this.dec = new codecs.AudioDecoder();
      this.tags = this.dec.tags;
    }
    const load = this.load(gen, from?.offset ?? 0).catch((e: unknown) => {
      if (alive()) this.fail(e);
    });
    try {
      await this.pump(gen);
    } catch (e) {
      if (alive()) this.fail(e);
    }
    await load;
  }

  /** A few times a second: the time shown; a stream that's run dry waits until it's got some again. */
  private tick(): void {
    const s = this.stream;
    if (
      s !== null &&
      this.dec !== null &&
      this.phase === "playing" &&
      !this.queue.ended &&
      s.buffered <= 0.02
    ) {
      s.paused = true;
      this.phase = "buffering";
      // What REFILL seconds are, in its bytes (as many as it's taken a second so far).
      this.refill =
        this.dec.seconds > 0
          ? Math.round((REFILL * this.dec.bytes) / this.dec.seconds)
          : 0;
      log("audio", `${this.name}: ran dry, at ${Math.round(this.time)} s`);
      s.speed = 1;
      this.inHand = this.target = null;
      this.steady = this.settling = this.settled = 0;
    }
    this.resume();
    this.follow();
    if (this.size !== null && this.dec !== null)
      this.duration = this.dec.duration(this.size);
    this.onChange();
  }

  // ---- Where the bytes come from

  private track(s: TcpSocket, gen: number): void {
    if (gen !== this.gen) s.abort("Stopped");
    else this.sockets.add(s);
  }

  private async load(gen: number, offset: number): Promise<void> {
    const alive = () => gen === this.gen && !this.closed;
    let uri = this.source;
    for (let hops = 0; ; hops++) {
      if (hops > HOPS_MAX)
        throw new AudioError(
          "playlists that lead to playlists, too many times",
        );
      if (isPath(uri)) {
        if (!playlistName(uri)) return this.readFile(uri, offset, alive);
        const next = await this.playlist(
          uri,
          new TextDecoder().decode(await this.fetch(uri, PLAYLIST_MAX, gen)),
          gen,
        );
        if (next === null) return;
        uri = next;
        continue;
      }
      const res = await get(uri, {
        headers: [["Icy-MetaData", "1"]],
        insecure: true,
        timeout: 15000,
        onSocket: (s) => this.track(s, gen),
      });
      if (!alive()) return res.close();
      if (res.status !== 200) {
        res.close();
        throw new AudioError(
          `${formatUrl(res.url)}: HTTP ${res.status} ${res.statusText}`,
        );
      }
      uri = formatUrl(res.url);
      const type = (res.header("content-type") ?? "").toLowerCase();
      if (
        PLAYLIST_TYPES.some((t) => type.includes(t)) ||
        (playlistName(res.url.path) &&
          !type.startsWith("audio/") &&
          !type.startsWith("video/"))
      ) {
        const next = await this.playlist(
          uri,
          new TextDecoder().decode(await res.bytes(PLAYLIST_MAX)),
          gen,
        );
        if (next === null) return;
        uri = next;
        continue;
      }
      return this.progressive(res, alive);
    }
  }

  /** A playlist: HLS plays here (null: done); a plain list gives the URI it leads to. */
  private async playlist(
    uri: string,
    text: string,
    gen: number,
  ): Promise<string | null> {
    const pl = codecs!.parsePlaylist(text);
    if (pl.kind === "list") {
      const e = pl.entries[0];
      if (e.title !== "" && this.title === "") this.name = e.title;
      log(
        "audio",
        `${uri}: a playlist of ${pl.entries.length}, playing ${e.uri}`,
      );
      return resolve(uri, e.uri);
    }
    await this.hls(uri, pl, gen);
    return null;
  }

  /** The whole of something (a playlist, a segment), from a file or over HTTP. */
  private async fetch(
    uri: string,
    max: number,
    gen: number,
  ): Promise<Uint8Array> {
    if (isPath(uri)) {
      const files = sessionFiles();
      const parts: Uint8Array[] = [];
      let n = 0;
      for (let pos = 0; ;) {
        const { data, size } = await files.read(uri, pos, CHUNK);
        if (size > max) throw new AudioError(`${basename(uri)} is too large`);
        parts.push(data);
        n += data.length;
        pos += data.length;
        if (pos >= size || data.length === 0) break;
      }
      const out = new Uint8Array(n);
      let at = 0;
      for (const p of parts) {
        out.set(p, at);
        at += p.length;
      }
      return out;
    }
    const res: HttpResponse = await get(uri, {
      insecure: true,
      timeout: 15000,
      onSocket: (s) => this.track(s, gen),
    });
    if (res.status !== 200) {
      res.close();
      throw new AudioError(
        `${formatUrl(res.url)}: HTTP ${res.status} ${res.statusText}`,
      );
    }
    return res.bytes(max);
  }

  /** fetch(), tried again (twice, a second apart) when the network fails it: a live stream goes on through a hiccup. */
  private async fetchAgain(
    uri: string,
    max: number,
    gen: number,
  ): Promise<Uint8Array> {
    for (let tries = 1; ; tries++) {
      try {
        return await this.fetch(uri, max, gen);
      } catch (e) {
        if (
          tries >= 3 ||
          gen !== this.gen ||
          this.closed ||
          e instanceof AudioError
        )
          throw e;
        log(
          "audio",
          `${uri}: ${e instanceof Error ? e.message : String(e)}; trying again`,
        );
        await sleep(1000);
      }
    }
  }

  private async readFile(
    path: string,
    offset: number,
    alive: () => boolean,
  ): Promise<void> {
    const files = sessionFiles();
    this.seekable = true;
    for (let pos = offset; alive();) {
      const { data, size } = await files.read(path, pos, CHUNK);
      if (!alive()) return;
      this.size = size;
      pos += data.length;
      this.bytes = pos;
      if (data.length) await this.queue.put(data, alive);
      if (pos >= size || data.length === 0) break;
    }
    if (alive()) this.queue.end();
  }

  /** An HTTP body, as it comes: a radio station's (with SHOUTcast titles in it), or a file's. */
  private async progressive(
    res: HttpResponse,
    alive: () => boolean,
  ): Promise<void> {
    const metaint = Number(res.header("icy-metaint") ?? "0");
    const icy =
      Number.isInteger(metaint) && metaint > 0 && metaint <= 1 << 20
        ? new codecs!.IcySplitter(metaint)
        : null;
    const station = res.header("icy-name");
    if (station !== null && station.trim() !== "") this.name = station.trim();
    const length = res.header("content-length");
    this.live = length === null || station !== null;
    this.size = this.live ? null : Number(length);
    this.onChange();
    for await (const b of res.body) {
      if (!alive()) return res.close();
      this.bytes += b.length;
      if (icy === null) await this.queue.put(b, alive);
      else {
        const { audio, title } = icy.push(b);
        for (const a of audio) await this.queue.put(a, alive);
        if (title !== null) this.queue.title(title);
      }
    }
    if (alive()) this.queue.end();
  }

  /** HLS (RFC 8216): a variant, then its segments; a live playlist is loaded again for more, as it says how often. */
  private async hls(uri: string, first: Playlist, gen: number): Promise<void> {
    const alive = () => gen === this.gen && !this.closed;
    let pl = first;
    if (pl.kind === "variants") {
      const v = codecs!.pickVariant(pl.variants);
      uri = resolve(uri, v.uri);
      log(
        "audio",
        `HLS: ${pl.variants.length} variants, playing ${v.bandwidth} b/s ${v.codecs}`,
      );
      pl = codecs!.parsePlaylist(
        new TextDecoder().decode(await this.fetch(uri, PLAYLIST_MAX, gen)),
      );
    }
    if (pl.kind !== "media")
      throw new AudioError("an HLS variant that isn't a media playlist");
    let media = pl;
    if (media.unsupported !== null)
      throw new AudioError(`HLS with ${media.unsupported} isn't supported`);
    this.live = !media.ended;
    if (!this.live)
      this.duration = media.segments.reduce((t, s) => t + s.duration, 0);
    this.onChange();
    const firstSeq = (p: typeof media) => p.segments[0]?.sequence ?? 0;
    // Live: three segments from the end (6.3.3), so there's some in hand.
    let next = media.ended
      ? firstSeq(media)
      : Math.max(firstSeq(media), firstSeq(media) + media.segments.length - 3);
    /** When the playlist last began to be loaded: the next load is timed from then (6.3.4), not from when its segments were in. */
    let loadedAt = timeNow();
    for (;;) {
      // Fallen behind (the segments wanted are gone): from the oldest there is.
      if (next < firstSeq(media)) {
        log(
          "audio",
          `HLS: segments ${next} to ${firstSeq(media) - 1} were missed`,
        );
        next = firstSeq(media);
      }
      const todo = media.segments.filter((s) => s.sequence >= next);
      for (const s of todo) {
        const bytes = await this.fetchAgain(
          resolve(uri, s.uri),
          SEGMENT_MAX,
          gen,
        );
        if (!alive()) return;
        this.bytes += bytes.length;
        await this.queue.put(bytes, alive);
        next = s.sequence + 1;
      }
      if (media.ended || !alive()) break;
      // Again a target duration after it was last loaded; half of one when nothing was new (6.3.4).
      // (After the segments came, it would fall behind by as long as they took, every time.)
      const wait =
        (todo.length ? media.targetDuration : media.targetDuration / 2) * 1000;
      await sleep(Math.max(0, loadedAt + wait - timeNow()));
      if (!alive()) return;
      loadedAt = timeNow();
      const again = codecs!.parsePlaylist(
        new TextDecoder().decode(await this.fetchAgain(uri, PLAYLIST_MAX, gen)),
      );
      if (again.kind !== "media")
        throw new AudioError(
          "a live HLS playlist that changed into something else",
        );
      media = again;
    }
    if (alive()) this.queue.end();
  }

  // ---- Where they go

  private async pump(gen: number): Promise<void> {
    const alive = () => gen === this.gen && !this.closed;
    const { dec } = this;
    if (dec === null) return;
    for (;;) {
      await this.queue.wait(alive);
      if (!alive()) return;
      const b = this.queue.take();
      if (b === null) break; // the end
      if (!(b instanceof Uint8Array)) {
        this.setStreamTitle(b.title);
        continue;
      }
      for (const p of dec.push(b)) {
        if (!alive()) return;
        await this.write(p, gen);
      }
      // The event loop's turn (the mixer's fills, the desktop), even when the stream had room for all of it.
      await sleep(0);
    }
    for (const p of dec.end()) await this.write(p, gen);
    if (!alive()) return;
    if (this.stream === null) throw new AudioError("there's no sound in it");
    // What's left of it, heard.
    this.stream.paused = this.wantPaused;
    if (this.phase === "buffering") this.phase = "playing";
    await this.stream.drain();
    if (!alive()) return;
    this.base += this.stream.position;
    this.stream.close();
    this.stream = null;
    clearInterval(this.ticker);
    this.ticker = undefined;
    this.phase = "ended";
    this.onChange();
  }

  /** Samples into the stream: a new one when their format changes (after the old one's been heard). */
  private async write(p: Pcm, gen: number): Promise<void> {
    if (gen !== this.gen) return;
    // What they're of, as they go to be heard (a few seconds ahead of it at most).
    if (p.description !== this.codec || p.tags !== this.tags) {
      this.codec = p.description;
      if (p.tags !== this.tags) this.setTags(p.tags);
      this.onChange();
    }
    let s = this.stream;
    if (s === null || s.rate !== p.rate || s.channels !== p.channels) {
      if (s !== null) {
        s.paused = this.wantPaused;
        await s.drain();
        if (gen !== this.gen) return;
        this.base += s.position;
        s.close();
      }
      const ahead = this.network ? AHEAD_NETWORK : AHEAD_LOCAL;
      s = this.stream = AudioStream.open({
        rate: p.rate,
        channels: p.channels,
        session: this.session,
        queue: ahead * 1000,
      });
      // Held until there's enough of it (a stream's), and while it's paused.
      s.paused = true;
      if (this.phase !== "paused") this.phase = "buffering";
    }
    this.resume();
    await s.write(p.samples);
  }

  /** A live stream at the speed that keeps what's in hand where it settled (see SMOOTH). */
  private follow(): void {
    const s = this.stream;
    if (
      s === null ||
      !this.live ||
      this.dec === null ||
      this.phase !== "playing" ||
      this.dec.bytes === 0 ||
      this.dec.seconds === 0
    )
      return;
    // Seconds in hand: what's still to decode (at the bytes a second it's had so far), and what's decoded.
    const level =
      (this.queue.size * this.dec.seconds) / this.dec.bytes + s.buffered;
    this.steady += TICK;
    if (this.steady < WARMUP) return;
    if (this.steady < SETTLE) {
      this.settling += level;
      this.settled++;
      return;
    }
    if (this.target === null || this.inHand === null)
      this.target = this.inHand = this.settling / Math.max(1, this.settled);
    this.inHand += ((level - this.inHand) * TICK) / SMOOTH;
    const off = this.inHand - this.target;
    this.drift = Math.max(
      -SPEED_MAX,
      Math.min(SPEED_MAX, this.drift + off * INTEGRAL * TICK),
    );
    s.speed =
      1 + Math.max(-SPEED_MAX, Math.min(SPEED_MAX, off * GAIN + this.drift));
  }

  /** A stream that's buffering goes on once it has enough (for a start, and after running dry). */
  private resume(): void {
    const s = this.stream;
    if (s === null || this.phase !== "buffering") return;
    if (s.buffered < (this.network ? START_NETWORK : 0) && !this.queue.ended)
      return;
    if (this.queue.size < this.refill && !this.queue.ended) return;
    this.refill = 0;
    this.phase = this.wantPaused ? "paused" : "playing";
    s.paused = this.wantPaused;
    this.onChange();
  }

  private setTags(t: Tags): void {
    this.tags = t;
    this.title = t.title ?? "";
    this.artist = t.artist ?? "";
    this.onChange();
  }

  /** A station's StreamTitle: "Artist - Title" as most send it. */
  private setStreamTitle(s: string): void {
    const k = s.indexOf(" - ");
    this.artist = k > 0 ? s.slice(0, k) : "";
    this.title = k > 0 ? s.slice(k + 3) : s;
    log("audio", `${this.name}: now ${s}`);
    this.onChange();
  }
}
