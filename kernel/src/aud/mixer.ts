// The audio stack: a mixer for every PCM output (pcm.ts), as net/stack.ts
// is an interface for every NIC. Apps' streams (stream.ts, what apps use)
// come at whatever rate and channel count they have; each is converted
// when it's written (to float, to the output's channels, resampled to its
// rate: linear interpolation) and queued, and the mixer sums the queues
// into the output's ring as the hardware plays it.
//
// The ring: the hardware reads it round and round (position()); the mixer
// keeps `ahead` frames written past that point (the latency), filling more
// every period (the driver's interrupt, pcm.elapsed) and whenever a stream
// is written. Everything past what's written, up to what the hardware has
// played, is zeroed, so a late fill (interrupts are dispatched from the
// event loop, which a long frame of rendering holds up) is heard as a gap
// of silence and not as the ring's old contents. Frames are counted from
// the start, never wrapped: `played` is where the hardware is, `written`
// where the mixer is, and a stream is drained once `played` passes its
// last frame.
//
// The output runs only while it has streams (and a second after the last
// one closes), so an idle machine takes no audio interrupts.
import { print, timeNow } from "jsos:intrinsics";
import { realTime, setTimeout } from "@/globals";
import { handle, isDriverAgent, tell } from "@/hw/link";
import { onPcm } from "./pcm";
import type { Pcm, PcmFormat } from "./pcm";

/** Ring and latency: interrupts every ~10 ms, data kept ~60 ms ahead of the hardware, a ring of ~170 ms. */
const PERIOD_MS = 10;
const AHEAD_MS = 60;
const RING_PERIODS = 16;
/** How much a stream may have queued before write() waits. */
const QUEUE_MS = 200;
/** How long an output with no streams keeps running. */
const IDLE_MS = 1000;

type Waiter = { resolve: () => void; reject: (e: Error) => void };

/** A stream's side in the mixer: its queue, already at the output's rate and channels. */
export class MixerStream {
  /** Its own volume (0 to 1, more amplifies), and muted. */
  volume = 1;
  muted = false;
  /** Paused: nothing more of it is mixed (what already was, ~AHEAD_MS, still plays). */
  paused = false;
  /**
   * How fast it plays, from what's queued next: 1.002 a fifth of a percent
   * faster (and higher). A live stream's player follows its source's clock
   * with it, rather than the output's.
   */
  speed = 1;
  closed = false;
  /** Frames it has queued in all (at the output's rate), and played. */
  queuedFrames = 0;
  /** Frames of it mixed so far, and where they went: (absolute frame, its frame, count) triples, until played. */
  private mixedFrames = 0;
  private spans: number[] = [];
  private heardBefore = 0;
  private chunks: Float32Array[] = [];
  /** How far into chunks[0] (in samples). */
  private cursor = 0;
  /** The absolute frame its last queued sample goes out at (once mixed). */
  private endFrame = 0;
  private writers: Waiter[] = [];
  private drainers: Waiter[] = [];
  // Resampling: where the next output frame falls, in input frames from the
  // last frame of the previous write (prev).
  private phase = 1;
  private prev: Float32Array;

  constructor(
    readonly mixer: Mixer,
    /** The app's rate and channels. */
    readonly rate: number,
    readonly channels: number,
    /** The session it plays in (whose level it's played at). */
    readonly session: AudioSession,
    /** How much of it may be queued before a writer waits (ms). */
    readonly queueMs: number = QUEUE_MS,
  ) {
    this.prev = new Float32Array(channels);
  }

  /** Samples (interleaved, at its rate and channels: -32768..32767 or -1..1) to play after what's queued. */
  queue(samples: Int16Array | Float32Array): void {
    if (this.closed) throw new Error("the stream is closed");
    const ch = this.channels;
    if (samples.length % ch !== 0)
      throw new RangeError(
        `${samples.length} samples aren't whole ${ch}-channel frames`,
      );
    const scale = samples instanceof Int16Array ? 1 / 32768 : 1;
    const out = this.mixer.format.channels;
    const n = samples.length / ch;
    // To the output's channels: mono to every channel, more to fewer by taking the first ones (or averaging, to mono).
    const mapped = new Float32Array(n * out);
    for (let f = 0; f < n; f++) {
      const s = f * ch,
        d = f * out;
      if (out === 1) {
        let sum = 0;
        for (let c = 0; c < ch; c++) sum += samples[s + c];
        mapped[d] = (sum / ch) * scale;
      } else
        for (let c = 0; c < out; c++)
          mapped[d + c] =
            samples[s + (ch === 1 ? 0 : Math.min(c, ch - 1))] * scale;
    }
    const chunk = this.resample(mapped, out);
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.queuedFrames += chunk.length / out;
    this.mixer.kick();
  }

  /** Linear interpolation from the stream's rate (times its speed) to the output's (nothing if they're the same). */
  private resample(x: Float32Array, ch: number): Float32Array {
    const to = this.mixer.format.rate;
    if (this.prev.length !== ch) this.prev = new Float32Array(ch);
    const m = x.length / ch;
    if (m === 0) return x;
    if (to === this.rate && this.speed === 1) {
      // The last frame kept, for when the speed changes.
      this.phase = 1;
      for (let c = 0; c < ch; c++) this.prev[c] = x[(m - 1) * ch + c];
      return x;
    }
    const step = (this.rate * this.speed) / to;
    const count = Math.max(0, Math.ceil((m - this.phase) / step));
    const y = new Float32Array(count * ch);
    let pos = this.phase;
    for (let k = 0; k < count; k++, pos += step) {
      // pos counts from prev (0) then x[0] (1) ...
      const i = Math.floor(pos),
        f = pos - i;
      for (let c = 0; c < ch; c++) {
        const a = i === 0 ? this.prev[c] : x[(i - 1) * ch + c];
        const b = x[i * ch + c];
        y[k * ch + c] = a + (b - a) * f;
      }
    }
    this.phase = pos - m;
    for (let c = 0; c < ch; c++) this.prev[c] = x[(m - 1) * ch + c];
    return y;
  }

  /** Frames still queued (not yet mixed). */
  get pending(): number {
    let n = -this.cursor;
    for (const c of this.chunks) n += c.length;
    return n / this.mixer.format.channels;
  }

  /** Resolves once it has room (less than queueMs queued). */
  room(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("the stream is closed"));
    if (this.pending * 1000 < this.queueMs * this.mixer.format.rate)
      return Promise.resolve();
    return new Promise((resolve, reject) =>
      this.writers.push({ resolve, reject }),
    );
  }

  /** Resolves once everything queued has been played. */
  drain(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("the stream is closed"));
    if (this.drained()) return Promise.resolve();
    return new Promise((resolve, reject) =>
      this.drainers.push({ resolve, reject }),
    );
  }

  private drained(): boolean {
    return this.chunks.length === 0 && this.mixer.played >= this.endFrame;
  }

  /** Frames of it the hardware has played (at the output's rate): where in it the listener is. */
  get heard(): number {
    const played = this.mixer.playedNow();
    const sp = this.spans;
    while (sp.length && sp[0] + sp[2] <= played) {
      this.heardBefore = sp[1] + sp[2];
      sp.splice(0, 3);
    }
    return sp.length && played > sp[0]
      ? sp[1] + (played - sp[0])
      : this.heardBefore;
  }

  /** Frames queued or mixed and not yet heard. */
  get buffered(): number {
    return this.pending + this.mixedFrames - this.heard;
  }

  /** Adds `n` frames of it into acc (from the frame `at`), scaled by its volume. */
  mixInto(acc: Float32Array, n: number, at: number): void {
    if (this.paused) return;
    const ch = this.mixer.format.channels;
    const ses = this.session;
    const gain = this.muted || ses.muted ? 0 : this.volume * ses.volume;
    let i = 0;
    const want = n * ch;
    while (i < want && this.chunks.length) {
      const c = this.chunks[0];
      const take = Math.min(want - i, c.length - this.cursor);
      for (let k = 0; k < take; k++) acc[i + k] += c[this.cursor + k] * gain;
      i += take;
      this.cursor += take;
      if (this.cursor === c.length) {
        this.chunks.shift();
        this.cursor = 0;
      }
    }
    if (i > 0) {
      this.endFrame = at + i / ch;
      this.spans.push(at, this.mixedFrames, i / ch);
      this.mixedFrames += i / ch;
    }
  }

  /** After a fill: wakes writers with room and drainers that are done. */
  wake(): void {
    if (
      this.writers.length &&
      this.pending * 1000 < this.queueMs * this.mixer.format.rate
    ) {
      const w = this.writers;
      this.writers = [];
      for (const x of w) x.resolve();
    }
    if (this.drainers.length && this.drained()) {
      const d = this.drainers;
      this.drainers = [];
      for (const x of d) x.resolve();
    }
  }

  /** Stops it at once (what's queued is dropped); waiters are rejected with `why`. */
  close(why = "the stream is closed"): void {
    if (this.closed) return;
    this.closed = true;
    this.chunks = [];
    this.cursor = 0;
    for (const x of [...this.writers, ...this.drainers])
      x.reject(new Error(why));
    this.writers = [];
    this.drainers = [];
    this.mixer.detach(this);
  }
}

export type MixerStats = {
  /** Fills that found the hardware past what was written while there was something to play. */
  underruns: number;
  /** Frames mixed. */
  frames: number;
};

export class Mixer {
  /** The format it runs the output at (chosen when it's made: 48 kHz stereo if it can). */
  readonly format: PcmFormat;
  readonly stats: MixerStats = { underruns: 0, frames: 0 };
  /** Master volume and mute (the hardware's when it has amplifiers, else applied here): quiet to start with. */
  volume = 0.15;
  muted = false;
  /** Absolute frames the hardware has played, and the mixer written. */
  played = 0;
  written = 0;
  /** The ring is silence from `written` up to this absolute frame (only what's played since needs zeroing). */
  private zeroedTo = 0;
  private streams: MixerStream[] = [];
  private ring: Int16Array | null = null;
  private last = 0;
  private lastTime = 0;
  private ahead = 0;
  private idleSince = 0;
  /** Times it has gone idle (the clock's stop is for the last one). */
  private idles = 0;
  private acc = new Float32Array(0);
  /** Whether what the last fill wrote had sound (an underrun after silence isn't heard). */
  private sounding = false;
  /** Whether it's starting or filling: it waits for the output's position then, and a period may end meanwhile (elapsed). */
  private filling = false;

  constructor(readonly pcm: Pcm) {
    const rate =
      [48000, 44100].find((r) => pcm.rates.includes(r)) ?? pcm.rates[0];
    this.format = { rate, channels: Math.min(2, pcm.channels) };
    this.volume = pcm.firstVolume ?? this.volume;
    pcm.onElapsed = () => this.fill();
  }

  get name(): string {
    return this.pcm.name;
  }
  get running(): boolean {
    return this.ring !== null;
  }
  /** The streams playing on it. */
  get streamCount(): number {
    return this.streams.length;
  }
  /** Frames the hardware has played by now: as of the last fill, plus the time since (no further than what's written). */
  playedNow(): number {
    if (this.ring === null) return this.played;
    return Math.min(
      this.written,
      this.played + ((timeNow() - this.lastTime) * this.format.rate) / 1000,
    );
  }

  /** Its latency: how far ahead of the hardware it writes, in ms. */
  get latencyMs(): number {
    return (this.ahead * 1000) / this.format.rate;
  }

  /** A new stream on it, at the app's rate and channels; starts the output. */
  attach(
    rate: number,
    channels: number,
    session: AudioSession = otherSession,
    queueMs = QUEUE_MS,
  ): MixerStream {
    const s = new MixerStream(this, rate, channels, session, queueMs);
    heardIn(session);
    this.streams.push(s);
    try {
      this.start();
    } catch (e) {
      this.streams.pop();
      throw e;
    }
    return s;
  }

  detach(s: MixerStream): void {
    const i = this.streams.indexOf(s);
    if (i >= 0) this.streams.splice(i, 1);
    if (this.streams.length) return;
    this.idleSince = timeNow();
    // A fill stops it once it has been idle a while, but fills come with the
    // hardware's interrupts, and an output that doesn't play (QEMU's
    // AUDIODEV=none) may not send any: the clock stops it too.
    const idle = ++this.idles;
    setTimeout(() => {
      if (idle === this.idles && !this.streams.length) this.stop();
    }, IDLE_MS + PERIOD_MS);
  }

  setVolume(volume: number, muted: boolean): void {
    this.volume = Math.max(0, Math.min(1, volume));
    this.muted = muted;
    this.pcm.setVolume(this.volume, muted);
    levelsChanged();
  }

  private start(): void {
    if (this.ring !== null) return;
    this.filling = true;
    try {
      this.startRing();
    } finally {
      this.filling = false;
    }
  }

  private startRing(): void {
    const rate = this.format.rate;
    // A period of whole 128-byte pieces: HDA wants its buffers 128-byte aligned.
    const piece = 64 / this.format.channels;
    const period = Math.max(
      piece,
      Math.round((rate * PERIOD_MS) / 1000 / piece) * piece,
    );
    const frames = period * RING_PERIODS;
    this.ahead = Math.min(
      frames - 2 * period,
      Math.round((rate * AHEAD_MS) / 1000),
    );
    this.ring = this.pcm.start(this.format, frames, period);
    this.pcm.setVolume(this.volume, this.muted);
    this.last = this.pcm.position();
    this.lastTime = timeNow();
    // (Absolute frames are the ring's, so they start where the hardware is by now.)
    this.played = this.written = this.zeroedTo = this.last;
    this.sounding = false;
    this.fillRing();
  }

  private stop(): void {
    if (this.ring === null) return;
    this.pcm.stop();
    this.ring = null;
  }

  /** Something was queued: fill now rather than at the next period. */
  kick(): void {
    if (this.ring !== null) this.fill();
  }

  /** Fills the ring, unless it's at that already: what's queued is in that fill, or the next period's. */
  private fill(): void {
    if (this.filling) return;
    this.filling = true;
    try {
      this.fillRing();
    } finally {
      this.filling = false;
    }
  }

  /** Brings `played` up to the hardware, then writes up to `ahead` past it. */
  private fillRing(): void {
    const ring = this.ring;
    if (ring === null) return;
    const frames = this.pcm.frames,
      ch = this.format.channels,
      len = ring.length;
    const pos = this.pcm.position(),
      now = timeNow();
    // The position wraps: if the fill came more than a ring late, the clock says how many times.
    let delta = (pos - this.last + frames) % frames;
    const byClock = ((now - this.lastTime) * this.format.rate) / 1000;
    while (delta + frames <= byClock + this.pcm.period) delta += frames;
    this.played += delta;
    this.last = pos;
    this.lastTime = now;
    if (this.written < this.played) {
      // (On the scripted boot's virtual clock fills come only while something waits for a
      // device, so the hardware is always ahead then: that says nothing.)
      if (this.sounding && realTime()) {
        this.stats.underruns++;
        this.pcm.stats.underruns++;
      }
      this.written = this.played;
    }
    if (!this.streams.length && now - this.idleSince > IDLE_MS)
      return this.stop();

    const n = this.played + this.ahead - this.written;
    if (n > 0) {
      if (this.acc.length < n * ch) this.acc = new Float32Array(n * ch);
      const acc = this.acc;
      acc.fill(0, 0, n * ch);
      for (const s of this.streams) s.mixInto(acc, n, this.written);
      // (Muted here too with hardware volume: not every amplifier can mute.)
      const gain = this.muted ? 0 : this.pcm.hasVolume ? 1 : this.volume;
      let at = (this.written % frames) * ch;
      let loud = false;
      for (let i = 0; i < n * ch; i++) {
        let v = acc[i] * gain * 32767;
        if (v > 32767) v = 32767;
        else if (v < -32768) v = -32768;
        const s = Math.round(v);
        if (s !== 0) loud = true;
        ring[at++] = s;
        if (at === len) at = 0;
      }
      this.sounding = loud;
      this.written += n;
      this.stats.frames += n;
    }
    // What the hardware would reach after what's written is silence: of
    // that, only what it has played since the last fill isn't zero yet.
    const from = Math.max(this.written, this.zeroedTo),
      to = this.played + frames;
    let at = (from % frames) * ch;
    for (let i = (to - from) * ch; i > 0; i--) {
      ring[at++] = 0;
      if (at === len) at = 0;
    }
    this.zeroedTo = Math.max(this.zeroedTo, to);
    for (const s of [...this.streams]) s.wake();
  }

  /** The output went away: its streams end. */
  gone(): void {
    for (const s of [...this.streams]) s.close(`${this.pcm.name} went away`);
    this.ring = null;
  }
}

const mixers: Mixer[] = [];

// ---------------------------------------------------------------- sessions

// Per-application volume, as Windows has it: every stream plays in an audio
// session, at the session's volume and mute on top of its own and the
// output's. Who a session is for is the system's to say, never the app's:
// the shell makes one for each app window it starts (shell/agent-app.tsx,
// named from its own list of apps) and hands it to the app; the system's
// sounds have their own. An app in an agent of its own can't reach the
// sound device: what it plays comes through the desktop (remote.ts), which
// knows which agent it's from.

export class AudioSession {
  volume = 1;
  muted = false;
  /** Something has played in it (sessions show in Volume Control from then on). */
  heard = false;
  ended = false;
  constructor(
    /** What the user sees it as (the shell's name for the app). */
    readonly label: string,
  ) {}
}

const sessions: AudioSession[] = [];
const listeners = new Set<() => void>();

function levelsChanged(): void {
  for (const f of listeners) f();
}

/** A session for something the system started (the shell: an app window). */
export function newAudioSession(label: string): AudioSession {
  const s = new AudioSession(label);
  sessions.push(s);
  return s;
}

/** The app it was for is gone: it leaves Volume Control. */
export function endAudioSession(s: AudioSession): void {
  s.ended = true;
  const i = sessions.indexOf(s);
  if (i >= 0) sessions.splice(i, 1);
  if (s.heard) levelsChanged();
}

/** The system's own sounds (aud/sounds.ts). */
export const systemSession = newAudioSession("System Sounds");
systemSession.heard = true;
/** Streams opened with no session (nothing the shell started). */
export const otherSession = newAudioSession("Other");

export function setSessionLevel(
  s: AudioSession,
  volume: number,
  muted: boolean,
): void {
  s.volume = Math.max(0, Math.min(1, volume));
  s.muted = muted;
  levelsChanged();
}

/** The sessions to show: the system's sounds, and every live one that has played something. */
export function audioSessions(): AudioSession[] {
  return sessions.filter((s) => s.heard);
}

function heardIn(s: AudioSession): void {
  if (s.heard) return;
  s.heard = true;
  levelsChanged();
}

/** Calls `f` when an output's or a session's level changes, or a session plays for the first time or ends; returns the way to stop. */
export function onLevels(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

/** The mixers, one per output, in the outputs' order. */
export function allMixers(): readonly Mixer[] {
  return mixers;
}

/** The output streams go to unless they name one: the first. */
export function defaultMixer(): Mixer | null {
  return mixers[0] ?? null;
}

export function findMixer(name: string): Mixer | null {
  return mixers.find((m) => m.name === name) ?? null;
}

/** One line per output: name, what it is, its format and state. */
export function describeMixer(m: Mixer): string {
  const f = m.format;
  const state = m.running
    ? `playing, ${m.streamCount} stream${m.streamCount === 1 ? "" : "s"}, ${Math.round(m.latencyMs)} ms latency`
    : "idle";
  const vol = `volume ${Math.round(m.volume * 100)}%${m.muted ? " (muted)" : ""}${m.pcm.hasVolume ? "" : " (software)"}`;
  return `${m.name}: ${m.pcm.describe()}; ${f.rate} Hz ${f.channels === 1 ? "mono" : f.channels === 2 ? "stereo" : `${f.channels} channels`}, ${state}, ${vol}; ${m.stats.underruns} underruns`;
}

// ---------------------------------------------------------------- log

// Held until the boot settles (flushAudioLog), as the network's lines are:
// drivers start concurrently, and the boot log is compared line by line.
let held: { name: string; text: string }[] | null = [];

/** Prints "hw0: ..." (held back while the boot settles). */
export function audioLog(name: string, text: string): void {
  if (isDriverAgent()) return void tell(0, "audio.log", name, text);
  if (held !== null) held.push({ name, text });
  else print(`${name}: ${text}`);
}

handle("audio.log", (_from, name: string, text: string) =>
  audioLog(name, text),
);

export function flushAudioLog(): void {
  if (held === null) return;
  const lines = held;
  held = null;
  const names = [...new Set(lines.map((l) => l.name))].sort();
  for (const n of names)
    for (const l of lines) if (l.name === n) print(`${l.name}: ${l.text}`);
}

/** Makes a mixer for every output that comes (and ends its streams when one goes). */
export function startAudio(): void {
  onPcm(
    (pcm) => {
      const m = new Mixer(pcm);
      mixers.push(m);
      audioLog(pcm.name, pcm.describe());
    },
    (pcm) => {
      const i = mixers.findIndex((m) => m.pcm === pcm);
      if (i < 0) return;
      mixers[i].gone();
      mixers.splice(i, 1);
    },
  );
}
