// PCM outputs, whatever their driver: the one thing the audio stack
// (mixer.ts) knows of the hardware, as net/nic.ts is for the network. A
// sound driver (../../../drivers/hda/) plays a ring of samples and nothing
// more: it adds a Pcm for each output it can drive, says what formats it
// takes, and, once started, plays the ring over and over, telling the Pcm
// every time a period of it has gone by. Who fills the ring (the mixer, or
// anything else that takes a Pcm for itself) watches Pcms come and go with
// onPcm.
//
//   const pcm = addPcm(dev, { describe, rates: [48000, 44100], channels: 2, start, position, stop });
//   pcm.elapsed();   // from the interrupt handler, every period
//
// Samples are signed 16-bit, interleaved (L R L R ... for stereo), native
// (little) endian. The ring is the driver's DMA memory: whoever started it
// writes straight into it, ahead of where the hardware reads (position()).
//
// Drivers run in agents of their own (hw/agent.ts): there, an output added
// is added in agent 0 too (which names it), whose start, position, stop and
// volume are calls to the driver's agent; the ring is shared memory there
// (dmaPages' `shared`), and elapsed periods come as news.
import { print } from "jsos:intrinsics";
import { deviceAt, root } from "@/hw/device";
import type { Device } from "@/hw/device";
import { askNow, handle, isDriverAgent, onAgentEnded, tell } from "@/hw/link";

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
  /** How loud it is to start with, if not as the mixer has it. */
  volume?: number;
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
  /** How loud it is to start with (undefined: the mixer's to say). */
  get firstVolume(): number | undefined {
    return this.ops.volume;
  }
  get hasVolume(): boolean {
    return this.ops.setVolume !== undefined;
  }

  describe(): string {
    return this.ops.describe();
  }

  /** Starts it playing (stopping it first if it was); the ring to fill. */
  start(format: PcmFormat, frames: number, period: number): Int16Array {
    if (frames % period !== 0)
      throw new RangeError(
        `${this.name}: a ${frames}-frame ring isn't whole ${period}-frame periods`,
      );
    if (this.format !== null) this.stop();
    const ring = this.ops.start(format, frames, period);
    if (ring.length !== frames * format.channels)
      throw new Error(
        `${this.name}: the driver gave a ${ring.length}-sample ring for ${frames} frames`,
      );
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
  if (isDriverAgent()) return addRemote(device, ops);
  let i = 0;
  while (pcms.some((p) => p.name === `hw${i}`)) i++;
  const pcm = new Pcm(`hw${i}`, device, ops);
  pcms.push(pcm);
  for (const w of watchers) w.added(pcm);
  return pcm;
}

/** Takes an output away (its driver is going): watchers are told first, then it's stopped. */
export function removePcm(pcm: Pcm): void {
  const id = remoteIds.get(pcm);
  if (id !== undefined) {
    tell(0, "pcm.remove", id);
    remotePcms.delete(id);
    remoteIds.delete(pcm);
    pcm.stop();
    return;
  }
  const i = pcms.indexOf(pcm);
  if (i < 0) return;
  pcms.splice(i, 1);
  for (const w of watchers) w.removed(pcm);
  pcm.onElapsed = null;
  pcm.stop();
}

/** Calls `added` with every output there is and every one that comes, `removed` with every one that goes. */
export function onPcm(
  added: (pcm: Pcm) => void,
  removed: (pcm: Pcm) => void,
): void {
  watchers.push({ added, removed });
  for (const p of pcms) added(p);
}

// ---------------------------------------------------------------- drivers' agents

let lastRemote = 0;
/** In a driver's agent: its outputs, by their numbers (and the other way). */
const remotePcms = new Map<number, Pcm>();
const remoteIds = new Map<Pcm, number>();

function addRemote(device: Device, ops: PcmOps): Pcm {
  const id = ++lastRemote;
  const name = askNow(0, "pcm.add", [
    id,
    device.path(),
    ops.describe(),
    ops.rates,
    ops.channels,
    ops.setVolume !== undefined,
  ]) as string;
  const pcm = new Pcm(name, device, ops);
  pcm.onElapsed = () => void tell(0, "pcm.elapsed", id);
  remotePcms.set(id, pcm);
  remoteIds.set(pcm, id);
  return pcm;
}

function local(id: number): Pcm {
  const pcm = remotePcms.get(id);
  if (pcm === undefined) throw new Error(`no output ${id} here`);
  return pcm;
}

handle(
  "pcm.start",
  (_from, id: number, format: PcmFormat, frames: number, period: number) => {
    const ring = local(id).start(format, frames, period);
    if (!(ring.buffer instanceof SharedArrayBuffer))
      throw new Error(
        "the driver's ring isn't shared memory (dmaPages' `shared`)",
      );
    return ring;
  },
);
handle("pcm.position", (_from, id: number) => local(id).position());
handle("pcm.stop", (_from, id: number) => remotePcms.get(id)?.stop());
handle("pcm.volume", (_from, id: number, volume: number, muted: boolean) =>
  remotePcms.get(id)?.setVolume(volume, muted),
);

/** How long agent 0 waits for a driver's agent to start an output, or say where it is. */
const START_MS = 2000;
const POSITION_MS = 50;

/** Agent 0: the outputs drivers' agents have, by agent and number. */
const fromAgents = new Map<string, Pcm>();

handle(
  "pcm.add",
  (
    from,
    id: number,
    path: string,
    what: string,
    rates: number[],
    channels: number,
    volume: boolean,
  ) => {
    let last = 0;
    const ops: PcmOps = {
      describe: () => what,
      rates,
      channels,
      start: (format, frames, period) => {
        try {
          const ring = askNow(
            from,
            "pcm.start",
            [id, format, frames, period],
            START_MS,
          ) as Int16Array;
          last = 0;
          return ring;
        } catch (e) {
          // (It may start yet, if it only didn't answer in time.)
          tell(from, "pcm.stop", id);
          throw e;
        }
      },
      position: () => {
        try {
          last = askNow(from, "pcm.position", [id], POSITION_MS) as number;
        } catch {
          // (It's busy, or gone: where it was.)
        }
        return last;
      },
      stop: () => void tell(from, "pcm.stop", id),
    };
    if (volume)
      ops.setVolume = (v, muted) => void tell(from, "pcm.volume", id, v, muted);
    const pcm = addPcm(deviceAt(path) ?? root, ops);
    fromAgents.set(`${from}:${id}`, pcm);
    return pcm.name;
  },
);
handle("pcm.elapsed", (from, id: number) =>
  fromAgents.get(`${from}:${id}`)?.elapsed(),
);
handle("pcm.remove", (from, id: number) => {
  const pcm = fromAgents.get(`${from}:${id}`);
  fromAgents.delete(`${from}:${id}`);
  if (pcm !== undefined) removePcm(pcm);
});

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
onAgentEnded((agent) => {
  for (const [key, x] of [...fromAgents])
    if (key.startsWith(`${agent}:`)) {
      fromAgents.delete(key);
      removePcm(x);
    }
});
