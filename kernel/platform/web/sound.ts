// The page's half of the browser's sound output (src/aud/browser.ts is the
// kernel's): it plays a ring of samples in shared memory over and over, as a
// sound card does, in an AudioWorklet, which is on the browser's own thread
// for sound, and says whenever a period of it has gone by.
//
// A browser lets a page play only once somebody has clicked or pressed a
// key in it. Until then the ring is played to nobody, by the clock, so that
// what plays goes on, and isn't all heard at once at the first click.
import { SOUND_FRAME, SOUND_WORKLET } from "./shared";
import type { SoundStart } from "./shared";

/** Whether it can: older engines (Pale Moon's) have no worklets for sound. */
export const canPlay = (): boolean =>
  typeof AudioContext === "function" && typeof AudioWorkletNode === "function";

/** What the worklet does; it's its own world, and gets its code as text. */
const PLAYER = `
registerProcessor("jsos-ring", class extends AudioWorkletProcessor {
  constructor({ processorOptions: o }) {
    super();
    this.ring = new Int16Array(o.ring);
    this.control = new Int32Array(o.control);
    this.channels = o.channels;
    this.frames = o.frames;
    this.period = o.period;
    this.gain = this.goal = o.gain;
    this.on = true;
    this.port.onmessage = (e) => {
      if (e.data === null) this.on = false;
      else this.goal = e.data;
    };
  }
  process(_, [out]) {
    if (!this.on) return false;
    if (Atomics.load(this.control, ${SOUND_WORKLET}) === 0) return true;
    const { ring, channels, frames, period } = this;
    const n = out[0].length;
    let at = Atomics.load(this.control, ${SOUND_FRAME});
    const was = Math.floor(at / period);
    for (let i = 0; i < n; i++) {
      // (A step at a time: a volume that jumps clicks.)
      this.gain += (this.goal - this.gain) * 0.005;
      for (let c = 0; c < out.length; c++)
        out[c][i] = (ring[at * channels + (c < channels ? c : 0)] / 32768) * this.gain;
      if (++at === frames) at = 0;
    }
    Atomics.store(this.control, ${SOUND_FRAME}, at);
    if (Math.floor(at / period) !== was) this.port.postMessage(0);
    return true;
  }
});
`;

/** The gain of a volume of 0 to 1: as loudness is heard, half of it sounds like half. */
const gainOf = (volume: number, muted: boolean): number =>
  muted ? 0 : volume * volume;

export class PageSound {
  private context: AudioContext | null = null;
  private loaded: Promise<void> | null = null;
  private node: AudioWorkletNode | null = null;
  private playing: SoundStart | null = null;
  private control: Int32Array = new Int32Array(1);
  private clock: ReturnType<typeof setInterval> | undefined;
  private gain = 0;
  /** Somebody has clicked, or pressed a key. */
  private allowed = false;

  /** `elapsed`: a period has gone by. */
  constructor(private readonly elapsed: () => void) {
    const wake = (): void => {
      this.allowed = true;
      if (this.playing !== null) this.resume();
    };
    for (const type of ["pointerdown", "pointerup", "keydown"])
      window.addEventListener(type, wake, { capture: true, passive: true });
  }

  start(s: SoundStart): void {
    this.stop();
    this.playing = s;
    this.control = new Int32Array(s.control);
    // Played by the clock, until the worklet does.
    const began = performance.now();
    let periods = 0;
    this.clock = setInterval(() => {
      if (Atomics.load(this.control, SOUND_WORKLET) === 1) return;
      const due = Math.floor(
        ((performance.now() - began) * s.rate) / 1000 / s.period,
      );
      if (due === periods) return;
      const at = Atomics.load(this.control, SOUND_FRAME);
      const on = ((due - periods) * s.period) % s.frames;
      Atomics.store(this.control, SOUND_FRAME, (at + on) % s.frames);
      periods = due;
      this.elapsed();
    }, 5);
    if (this.allowed) this.resume();
  }

  stop(): void {
    this.playing = null;
    clearInterval(this.clock);
    this.node?.port.postMessage(null);
    this.node?.disconnect();
    this.node = null;
    void this.context?.suspend();
  }

  volume(volume: number, muted: boolean): void {
    this.gain = gainOf(volume, muted);
    this.node?.port.postMessage(this.gain);
  }

  /** The browser lets it play now: the worklet takes over. */
  private resume(): void {
    const s = this.playing;
    if (s === null) return;
    this.context ??= new AudioContext({
      sampleRate: s.rate,
      latencyHint: "interactive",
    });
    const { context } = this;
    void context.resume();
    if (this.node !== null) return;
    this.loaded ??= (async () => {
      const url = URL.createObjectURL(
        new Blob([PLAYER], { type: "text/javascript" }),
      );
      await context.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
    })();
    void this.loaded.then(
      () => {
        // (It was stopped, or started again, meanwhile.)
        if (this.playing !== s || this.node !== null) return;
        const node = new AudioWorkletNode(context, "jsos-ring", {
          numberOfInputs: 0,
          outputChannelCount: [2],
          processorOptions: { ...s, gain: this.gain },
        });
        this.node = node;
        node.port.onmessage = () => this.elapsed();
        node.connect(context.destination);
        const take = (): void => {
          if (this.node !== node) return;
          const on = context.state === "running" ? 1 : 0;
          Atomics.store(this.control, SOUND_WORKLET, on);
        };
        context.onstatechange = take;
        take();
      },
      (e: unknown) => console.warn("sound:", e),
    );
  }
}
