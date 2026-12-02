// Sound for the POSIX agent: what its programs play (oss.ts) goes to the mixer here, each
// program's in a session of its own, which Volume Control shows by the program's name.
import {
  allMixers,
  endAudioSession,
  newAudioSession,
  onLevels,
} from "@/aud/mixer";
import type { AudioSession } from "@/aud/mixer";
import { onPcm } from "@/aud/pcm";
import { AudioStream } from "@/aud/stream";
import type { FromSound, SoundOutput, ToSound } from "./protocol";

/** How much of a stream the mixer has at most, besides what it has mixed (ms): programs have their own buffers. */
const QUEUE = 40;

type Playing = {
  stream: AudioStream;
  pid: number;
  queue: Extract<ToSound, { type: "sound-data" }>[];
  running: boolean;
  /** What's asked for once the queue is empty. */
  drains: number;
  closing: boolean;
};

export class SoundService {
  private readonly streams = new Map<number, Playing>();
  /** Programs that play, by their process numbers. */
  private readonly sessions = new Map<
    number,
    { session: AudioSession; streams: number }
  >();
  private readonly stops: (() => void)[] = [];

  constructor(private readonly post: (m: FromSound) => void) {
    const outputs = (): void => this.outputs();
    this.stops.push(onLevels(outputs));
    onPcm(outputs, () => setTimeout(outputs, 0));
    outputs();
  }
  private said = "";
  private outputs(): void {
    const outputs: SoundOutput[] = allMixers().map((m) => ({
      name: m.name,
      description: m.pcm.describe(),
    }));
    const now = JSON.stringify(outputs);
    if (now === this.said) return;
    this.said = now;
    this.post({ type: "sound-outputs", outputs });
  }

  receive(m: ToSound): void {
    if (m.type === "sound-open") return this.open(m);
    const p = this.streams.get(m.id);
    if (p === undefined) return;
    switch (m.type) {
      case "sound-data":
        p.queue.push(m);
        return void this.run(m.id, p);
      case "sound-drain":
        p.drains++;
        return void this.run(m.id, p);
      case "sound-pause":
        p.stream.paused = m.paused;
        return;
      case "sound-volume":
        p.stream.volume = m.volume;
        return;
      case "sound-close":
        if (!m.play) return this.close(m.id, p);
        p.closing = true;
        return void this.run(m.id, p);
    }
  }
  private open(m: Extract<ToSound, { type: "sound-open" }>): void {
    const output = allMixers()[m.output];
    if (output === undefined)
      return this.post({ type: "sound-gone", id: m.id });
    let s = this.sessions.get(m.pid);
    if (s === undefined)
      this.sessions.set(
        m.pid,
        (s = { session: newAudioSession(labelOf(m.program)), streams: 0 }),
      );
    s.streams++;
    const stream = AudioStream.open({
      rate: m.rate,
      channels: m.channels,
      output: output.name,
      session: s.session,
      queue: QUEUE,
    });
    this.streams.set(m.id, {
      stream,
      pid: m.pid,
      queue: [],
      running: false,
      drains: 0,
      closing: false,
    });
  }
  /** Gives the mixer what's queued as it takes it, and then does what's to be done after. */
  private async run(id: number, p: Playing): Promise<void> {
    if (p.running) return;
    p.running = true;
    try {
      for (;;) {
        const m = p.queue.shift();
        if (m !== undefined) {
          await p.stream.write(m.samples);
          this.post({
            type: "sound-taken",
            id,
            bytes: m.bytes,
            waiting: Math.round(p.stream.buffered * p.stream.rate),
          });
        } else if (p.drains > 0) {
          await p.stream.drain();
          if (p.queue.length > 0) continue;
          p.drains--;
          this.post({ type: "sound-drained", id });
        } else if (p.closing) {
          await p.stream.drain();
          return this.close(id, p);
        } else return;
      }
    } catch {
      // (Its output went, or it was closed.)
      if (this.streams.get(id) === p) {
        this.close(id, p);
        this.post({ type: "sound-gone", id });
      }
    } finally {
      p.running = false;
    }
  }
  private close(id: number, p: Playing): void {
    if (!this.streams.delete(id)) return;
    p.queue = [];
    p.stream.close();
    const s = this.sessions.get(p.pid);
    if (s === undefined || --s.streams > 0) return;
    this.sessions.delete(p.pid);
    endAudioSession(s.session);
  }
  /** The POSIX agent is gone. */
  stop(): void {
    for (const stop of this.stops) stop();
    for (const [id, p] of [...this.streams]) this.close(id, p);
  }
}

/** What a program is called, for people. */
function labelOf(program: string): string {
  const s = program
    .replace(/[^ -~]/g, "")
    .slice(0, 32)
    .trim();
  return s === "" ? "A program" : s;
}
