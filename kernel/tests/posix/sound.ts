// Who plays sound, for the kernel's programs: it takes what it's sent after a while, unless
// that's paused, and says how much there was of what.
import type { FromSound, ToSound } from "../../src/posix/protocol";

type Stream = {
  rate: number;
  channels: number;
  paused: boolean;
  queue: { bytes: number; samples: Int16Array | Float32Array }[];
  frames: number;
  sum: number;
};

export class Speaker {
  readonly log: string[] = [];
  private readonly streams = new Map<number, Stream>();

  constructor(
    private readonly later: (f: () => void) => void,
    private readonly tell: (m: FromSound) => void,
  ) {}

  receive(m: ToSound): void {
    if (m.type === "sound-open") {
      this.log.push(
        `stream on ${m.output}: ${m.rate} Hz, ${m.channels} channels, ${m.program}'s`,
      );
      this.streams.set(m.id, {
        rate: m.rate,
        channels: m.channels,
        paused: false,
        queue: [],
        frames: 0,
        sum: 0,
      });
      return;
    }
    const s = this.streams.get(m.id);
    if (s === undefined) return void this.log.push(`${m.type} of no stream`);
    switch (m.type) {
      case "sound-data":
        s.queue.push(m);
        return this.later(() => this.take(m.id, s));
      case "sound-drain":
        return this.later(() => {
          this.take(m.id, s);
          this.tell({ type: "sound-drained", id: m.id });
        });
      case "sound-pause":
        s.paused = m.paused;
        return this.later(() => this.take(m.id, s));
      case "sound-volume":
        if (m.volume !== 1)
          this.log.push(`volume ${Math.round(m.volume * 100)}%`);
        return;
      case "sound-close":
        if (m.play) this.take(m.id, s);
        this.streams.delete(m.id);
        this.log.push(
          `closed: ${s.frames} frames, sum ${Math.round(s.sum)}${s.queue.length > 0 ? ", and what wasn't heard" : ""}`,
        );
    }
  }
  private take(id: number, s: Stream): void {
    if (s.paused) return;
    for (const m of s.queue.splice(0)) {
      s.frames += m.samples.length / s.channels;
      const scale = m.samples instanceof Float32Array ? 32768 : 1;
      for (const v of m.samples) s.sum += v * scale;
      if (this.streams.get(id) === s)
        this.tell({ type: "sound-taken", id, bytes: m.bytes, waiting: 0 });
    }
  }
}
