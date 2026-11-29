// PCM outputs, whatever their driver: the one thing the audio stack
// (mixer.ts) knows of the hardware, as net/nic.ts is for the network. A
// sound driver (hw/hda.ts) plays a ring of samples and nothing more: it adds
// a Pcm for each output it can drive, says what formats it takes, and, once
// started, plays the ring over and over, telling the Pcm every time a
// period of it has gone by. Who fills the ring (the mixer, or anything else
// that takes a Pcm for itself) watches Pcms come and go with onPcm.
//
//   const pcm = addPcm(dev, { describe, rates: [48000, 44100], channels: 2, start, position, stop });
//   pcm.elapsed();   // from the interrupt handler, every period
//
// Samples are signed 16-bit, interleaved (L R L R ... for stereo), native
// (little) endian. The ring is the driver's DMA memory: whoever started it
// writes straight into it, ahead of where the hardware reads (position()).
import type { Device } from "../hw/device";

export type PcmFormat = {
  /** Frames a second: 48000, 44100, ... */
  rate: number;
  /** Samples a frame (1: mono, 2: stereo). */
  channels: number;
};

/** What a driver gives for each output. */
export type PcmOps = {
  /** What it is: "QEMU hda-output, Line Out (green jack)". */
  describe(): string;
  /** The rates it plays, best first. */
  rates: readonly number[];
  /** The most channels it plays. */
  channels: number;
  /**
   * Starts playing a ring of `frames` frames, interrupting (elapsed()) every
   * `period` frames; `frames` is a multiple of `period`. The ring starts as
   * silence. Throws if it can't (a format it doesn't take).
   */
  start(format: PcmFormat, frames: number, period: number): Int16Array;
  /** Where in the ring the hardware is reading, in frames from its start. */
  position(): number;
  /** Stops playing. The ring is the driver's again. */
  stop(): void;
  /** Hardware volume, if it has amplifiers: 0 to 1 (1 is 0 dB, lower is that fraction of its steps), and muted. */
  setVolume?(volume: number, muted: boolean): void;
};

export type PcmStats = {
  /** Periods the hardware said it played. */
  periods: number;
  /** Times the ring ran dry before it was filled (heard as a gap). */
  underruns: number;
};

export class Pcm {
  readonly stats: PcmStats = { periods: 0, underruns: 0 };
  /** What it's playing (null: stopped). */
  format: PcmFormat | null = null;
  ring: Int16Array | null = null;
  /** The ring's size and period, in frames. */
  frames = 0;
  period = 0;
  /** Told every period while it plays (the mixer, to fill it). */
  onElapsed: (() => void) | null = null;

  constructor(
    /** "hw0". */
    readonly name: string,
    /** The device its driver is bound to. */
    readonly device: Device,
    private readonly ops: PcmOps,
  ) {}

  get rates(): readonly number[] {
    return this.ops.rates;
  }
  get channels(): number {
    return this.ops.channels;
  }
  get hasVolume(): boolean {
    return this.ops.setVolume !== undefined;
  }

  describe(): string {
    return this.ops.describe();
  }

  /** Starts it playing (stopping it first if it was); the ring to fill. */
  start(format: PcmFormat, frames: number, period: number): Int16Array {
    if (frames % period !== 0) throw new RangeError(`${this.name}: a ${frames}-frame ring isn't whole ${period}-frame periods`);
    if (this.format !== null) this.stop();
    const ring = this.ops.start(format, frames, period);
    if (ring.length !== frames * format.channels) throw new Error(`${this.name}: the driver gave a ${ring.length}-sample ring for ${frames} frames`);
    this.format = format;
    this.ring = ring;
    this.frames = frames;
    this.period = period;
    return ring;
  }

  /** Where the hardware is reading, in frames from the ring's start. */
  position(): number {
    return this.ops.position() % this.frames;
  }

  stop(): void {
    if (this.format === null) return;
    this.ops.stop();
    this.format = null;
    this.ring = null;
  }

  /** Hardware volume (does nothing without amplifiers: the mixer scales the samples then). */
  setVolume(volume: number, muted: boolean): void {
    this.ops.setVolume?.(Math.min(1, Math.max(0, volume)), muted);
  }

  // ---- for the driver

  /** A period went by. */
  elapsed(): void {
    if (this.format === null) return;
    this.stats.periods++;
    if (this.onElapsed !== null) this.onElapsed();
  }
}

type Watcher = { added: (pcm: Pcm) => void; removed: (pcm: Pcm) => void };

const pcms: Pcm[] = [];
const watchers: Watcher[] = [];

/** The outputs there are, in the order they came. */
export function allPcms(): readonly Pcm[] {
  return pcms;
}

/** An output by name ("hw0"), or null. */
export function findPcm(name: string): Pcm | null {
  return pcms.find((p) => p.name === name) ?? null;
}

/** Adds an output (from its driver, once it can play): hw0, hw1, ... in that order. */
export function addPcm(device: Device, ops: PcmOps): Pcm {
  let i = 0;
  while (pcms.some((p) => p.name === `hw${i}`)) i++;
  const pcm = new Pcm(`hw${i}`, device, ops);
  pcms.push(pcm);
  for (const w of watchers) w.added(pcm);
  return pcm;
}

/** Takes an output away (its driver is going): watchers are told first, then it's stopped. */
export function removePcm(pcm: Pcm): void {
  const i = pcms.indexOf(pcm);
  if (i < 0) return;
  pcms.splice(i, 1);
  for (const w of watchers) w.removed(pcm);
  pcm.onElapsed = null;
  pcm.stop();
}

/** Calls `added` with every output there is and every one that comes, `removed` with every one that goes. */
export function onPcm(added: (pcm: Pcm) => void, removed: (pcm: Pcm) => void): void {
  watchers.push({ added, removed });
  for (const p of pcms) added(p);
}
