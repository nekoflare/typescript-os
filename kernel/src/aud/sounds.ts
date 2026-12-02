// The system's sounds: short cues anything may play (the window manager's
// ding when a press lands on a window a dialog blocks), on the default
// output, mixed with whatever else plays. They're Windows 98's, carried in
// the kernel image (platform/sounds.c) as WAV files, decoded the first time
// each plays. Without an output they're silent.
import { soundFile } from "jsos:intrinsics";
import { setTimeout } from "@/globals";
import { AudioStream } from "./stream";
import { systemSession } from "./mixer";
import { WavReader } from "./wav";

/** platform/sounds.c's SOUND_FILES, in order. */
const SOUND_FILES = [
  "ding",
  "chord",
  "chimes",
  "notify",
  "tada",
  "recycle",
  "startup",
] as const;
export type SystemSound = (typeof SOUND_FILES)[number];

type Decoded = {
  rate: number;
  channels: number;
  samples: Int16Array | Float32Array;
};
const decoded = new Map<SystemSound, Decoded | null>();

function decode(name: SystemSound): Decoded | null {
  const bytes = soundFile(SOUND_FILES.indexOf(name));
  if (bytes === undefined) return null;
  try {
    const wav = new WavReader();
    const samples = wav.push(bytes);
    const f = wav.format;
    return samples === null || f === null
      ? null
      : { rate: f.rate, channels: f.channels, samples };
  } catch {
    return null;
  }
}

/** Where an agent without the sound device (an app's) sends its sounds: to the desktop's agent, which plays them. */
let relay: ((name: SystemSound) => void) | null = null;

export function relaySounds(to: (name: SystemSound) => void): void {
  relay = to;
}

/** Plays sound `name` (and returns at once). */
export function systemSound(name: SystemSound): void {
  if (relay !== null) return relay(name);
  if (!decoded.has(name)) decoded.set(name, decode(name));
  const d = decoded.get(name);
  if (d === null || d === undefined) return;
  let s: AudioStream;
  try {
    s = AudioStream.open({
      rate: d.rate,
      channels: d.channels,
      session: systemSession,
    });
  } catch {
    return; // no output
  }
  // Closed once it has been heard (by the clock: with no sound device
  // behind it, as under QEMU's AUDIODEV=none, the output may never get
  // that far, and a drain would never end).
  const ms = (d.samples.length / d.channels / d.rate) * 1000;
  void s.write(d.samples).catch(() => {});
  setTimeout(() => s.close(), ms + 250);
}
