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
import type { MixerStream } from "./mixer";

export type AudioStreamOptions = {
  /** Frames a second (default 48000). */
  rate?: number;
  /** 1 (mono, default 2) or more: what the output has fewer of is dropped. */
  channels?: number;
  /** The output ("hw0"); default the first. */
  output?: string;
};

export class AudioStream {
  private constructor(private readonly s: MixerStream) {}

  /** A stream on an output. Throws if there's no output (no sound device with a driver). */
  static open(opts: AudioStreamOptions = {}): AudioStream {
    const rate = opts.rate ?? 48000;
    const channels = opts.channels ?? 2;
    if (!(rate >= 1000 && rate <= 384000)) throw new RangeError(`audio: a rate of ${rate} Hz`);
    if (!Number.isInteger(channels) || channels < 1 || channels > 8) throw new RangeError(`audio: ${channels} channels`);
    const m = opts.output !== undefined ? findMixer(opts.output) : defaultMixer();
    if (m === null) throw new Error(opts.output !== undefined ? `audio: no output ${opts.output}` : "audio: no output (no sound device with a driver)");
    return new AudioStream(m.attach(rate, channels));
  }

  get rate(): number {
    return this.s.rate;
  }
  get channels(): number {
    return this.s.channels;
  }
  /** The output it plays on. */
  get output(): string {
    return this.s.mixer.name;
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

/** cos and sin of x (|x| <= pi), by their Taylor series: the runtime has no Math.sin yet (TODO.md). */
function cosSin(x: number): [number, number] {
  let c = 0, s = 0, term = 1;
  for (let k = 0; k < 30; k++) {
    // term is x^k / k!
    if (k % 4 === 0) c += term;
    else if (k % 4 === 1) s += term;
    else if (k % 4 === 2) c -= term;
    else s -= term;
    term *= x / (k + 1);
  }
  return [c, s];
}

/**
 * A sine wave: `ms` milliseconds of `hz` at `volume` (0 to 1), as mono
 * samples at `rate`, faded in and out over 5 ms (no clicks). A phasor
 * turned by the step each sample, renormalized now and then.
 */
export function sine(hz: number, ms: number, rate = 48000, volume = 0.5): Float32Array {
  const n = Math.round((rate * ms) / 1000);
  const fade = Math.min(n >> 1, Math.round(rate * 0.005));
  const out = new Float32Array(n);
  const [dc, ds] = cosSin((2 * Math.PI * Math.min(hz, rate / 2)) / rate);
  let re = 1, im = 0;
  for (let i = 0; i < n; i++) {
    const env = i < fade ? i / fade : i >= n - fade ? (n - 1 - i) / fade : 1;
    out[i] = im * volume * env;
    const r = re * dc - im * ds;
    im = re * ds + im * dc;
    re = r;
    if ((i & 1023) === 1023) {
      const m = Math.sqrt(re * re + im * im);
      re /= m;
      im /= m;
    }
  }
  return out;
}

/** Plays a tone on the default output and resolves once it's been heard. */
export async function beep(hz = 880, ms = 200, volume = 0.5): Promise<void> {
  const s = AudioStream.open({ rate: 48000, channels: 1 });
  try {
    await s.write(sine(hz, ms, 48000, volume));
    await s.drain();
  } finally {
    s.close();
  }
}
