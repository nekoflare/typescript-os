// Audio streams, what apps use (as net/socket.ts is for the network): an app
// opens one at its own rate and channel count and writes samples to it;
// the mixer (mixer.ts) converts them and plays them with everyone else's
// on an output. Apps never see the hardware, its format or its ring.
//
//   const s = AudioStream.open({ rate: 22050, channels: 1 });
//   for (const chunk of chunks) await s.write(chunk);   // waits while ~200 ms is queued
//   await s.drain();                                     // until it has all been heard
//   s.close();
//
// Samples are interleaved, Int16Array (-32768..32767) or Float32Array
// (-1..1). close() stops at once, dropping what's queued; drain() first to
// hear it all.
import { defaultMixer, findMixer } from "./mixer";
import type { AudioSession, MixerStream } from "./mixer";
import { RemoteStream, streamsRelayed } from "./remote";

export type AudioStreamOptions = {
  /** Frames a second (default 48000). */
  rate?: number;
  /** 1 (mono, default 2) or more: what the output has fewer of is dropped. */
  channels?: number;
  /** The output ("hw0"); default the first. */
  output?: string;
  /** The session it plays in (at its level): the one the shell gave the app (agent-app.tsx's useAudioSession). */
  session?: AudioSession;
  /** How much of it is queued before write() waits (ms; 200 by default). */
  queue?: number;
};

/** What's behind a stream: the mixer, or what reaches it from an app's agent (remote.ts). */
export type StreamSide = {
  readonly rate: number;
  readonly channels: number;
  readonly output: string;
  volume: number;
  muted: boolean;
  speed: number;
  paused: boolean;
  /** In seconds. */
  readonly position: number;
  readonly buffered: number;
  queue(samples: Int16Array | Float32Array): void;
  room(): Promise<void>;
  drain(): Promise<void>;
  close(): void;
};

export class AudioStream {
  private constructor(private readonly s: StreamSide) {}

  /** A stream on an output. Throws if there's no output (no sound device with a driver); in an app's own agent, what's written to it then does. */
  static open(opts: AudioStreamOptions = {}): AudioStream {
    const rate = opts.rate ?? 48000;
    const channels = opts.channels ?? 2;
    if (!(rate >= 1000 && rate <= 384000))
      throw new RangeError(`audio: a rate of ${rate} Hz`);
    if (!Number.isInteger(channels) || channels < 1 || channels > 8)
      throw new RangeError(`audio: ${channels} channels`);
    if (streamsRelayed())
      return new AudioStream(
        new RemoteStream(rate, channels, opts.queue ?? 200, opts.output),
      );
    const m =
      opts.output !== undefined ? findMixer(opts.output) : defaultMixer();
    if (m === null)
      throw new Error(
        opts.output !== undefined
          ? `audio: no output ${opts.output}`
          : "audio: no output (no sound device with a driver)",
      );
    return new AudioStream(
      sideOf(m.attach(rate, channels, opts.session, opts.queue)),
    );
  }

  get rate(): number {
    return this.s.rate;
  }
  get channels(): number {
    return this.s.channels;
  }
  /** The output it plays on. */
  get output(): string {
    return this.s.output;
  }

  /** Its own volume: 0 to 1 (more amplifies, and may clip). */
  get volume(): number {
    return this.s.volume;
  }
  set volume(v: number) {
    this.s.volume = Math.max(0, v);
  }
  get muted(): boolean {
    return this.s.muted;
  }
  set muted(m: boolean) {
    this.s.muted = m;
  }

  /** How fast it plays (0.95 to 1.05; 1 as written): a little faster or slower, to follow a live source's clock. */
  get speed(): number {
    return this.s.speed;
  }
  set speed(v: number) {
    this.s.speed = Math.max(0.95, Math.min(1.05, v));
  }

  /** Paused: it stops where it is (after the few ms already sent to the hardware) and goes on from there. */
  get paused(): boolean {
    return this.s.paused;
  }
  set paused(p: boolean) {
    this.s.paused = p;
  }

  /** Seconds of it heard so far (by the output's clock). */
  get position(): number {
    return this.s.position;
  }

  /** Seconds written and not yet heard (0: it has run dry). */
  get buffered(): number {
    return this.s.buffered;
  }

  /** Queues samples (whole frames), then waits while there's more than ~200 ms queued. */
  async write(samples: Int16Array | Float32Array): Promise<void> {
    this.s.queue(samples);
    await this.s.room();
  }

  /** Resolves once everything written has been played. */
  drain(): Promise<void> {
    return this.s.drain();
  }

  /** Stops it at once; what's queued is dropped. */
  close(): void {
    this.s.close();
  }
}

/** A mixer's stream, which counts in its output's frames, in seconds. */
function sideOf(s: MixerStream): StreamSide {
  return {
    rate: s.rate,
    channels: s.channels,
    output: s.mixer.name,
    get volume() {
      return s.volume;
    },
    set volume(v: number) {
      s.volume = v;
    },
    get muted() {
      return s.muted;
    },
    set muted(m: boolean) {
      s.muted = m;
    },
    get speed() {
      return s.speed;
    },
    set speed(v: number) {
      s.speed = v;
    },
    get paused() {
      return s.paused;
    },
    set paused(p: boolean) {
      s.paused = p;
    },
    get position() {
      return s.heard / s.mixer.format.rate;
    },
    get buffered() {
      return s.buffered / s.mixer.format.rate;
    },
    queue: (samples) => s.queue(samples),
    room: () => s.room(),
    drain: () => s.drain(),
    close: () => s.close(),
  };
}

/**
 * A sine wave: `ms` milliseconds of `hz` at `volume` (0 to 1), as mono
 * samples at `rate`, faded in and out over 5 ms (no clicks).
 */
export function sine(
  hz: number,
  ms: number,
  rate = 48000,
  volume = 0.5,
): Float32Array {
  const n = Math.round((rate * ms) / 1000);
  const fade = Math.min(n >> 1, Math.round(rate * 0.005));
  const out = new Float32Array(n);
  const step = (2 * Math.PI * Math.min(hz, rate / 2)) / rate;
  for (let i = 0; i < n; i++) {
    const env = i < fade ? i / fade : i >= n - fade ? (n - 1 - i) / fade : 1;
    out[i] = Math.sin(step * i) * volume * env;
  }
  return out;
}

/** Plays a tone on the default output and resolves once it's been heard. */
export async function beep(
  hz = 880,
  ms = 200,
  volume = 0.5,
  session?: AudioSession,
): Promise<void> {
  const s = AudioStream.open({ rate: 48000, channels: 1, session });
  try {
    await s.write(sine(hz, ms, 48000, volume));
    await s.drain();
  } finally {
    s.close();
  }
}
