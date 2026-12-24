// What drawing with a GPU takes, for the log: a line once the first frame is
// there (how big, how long its shaders took to compile and how much code they
// are), and then one every ten seconds while there are frames, of how many
// and how long they took, on average and at worst. The first of those comes
// sooner, so that who only looked for a moment sees one, too. A frame that
// doesn't come is said as well.
import { print } from "jsos:intrinsics";
import { clearTimeout, performance, setTimeout } from "@/globals";

/** The first line of frames, and the others. */
const FIRST_MS = 2000;
const EACH_MS = 10000;
/** Few frames wait for more of them so long. */
const FEW_MS = 60000;
/** How often it's looked, while there are frames; and one that isn't there after so long isn't slow. */
const LOOK_MS = 5000;

const ms = (n: number): string => n.toFixed(n < 100 ? 1 : 0);

export type FrameLogOptions = {
  /** What lines begin with: who draws, and with what. */
  name: string;
  /** What's done before a frame is begun, if it's known how long that takes. */
  before: string;
  /** What a frame waits for once it's drawn. */
  after: string;
  /** Fewer frames than that in ten seconds aren't worth a line, unless there are no more for a minute. */
  least?: number;
};

/** What a frame took (ms). */
export type Took = {
  before: number | null;
  /** This agent's part, until the GPU had it. */
  cpu: number;
  /** The GPU's, by its own clock. */
  gpu: number | null;
  /** From when it was drawn until it was there. */
  after: number;
  /** All of it, but `before`. */
  all: number;
};
const PARTS = ["before", "cpu", "gpu", "after", "all"] as const;

type Shaders = { count: number; ms: number; worst: number; which: string };
const NONE: Shaders = { count: 0, ms: 0, worst: 0, which: "" };
type Sum = { n: number; sum: number; worst: number };

export class FrameLog {
  private size = "";
  /** Compiled since the last line; and how many bytes all are. */
  private shaders = NONE;
  private bytes = 0;
  /** It was said that some are being compiled. */
  private compiling = false;
  /** The first frame was there. */
  private started = false;
  /** Frames since the last line, and since when. */
  private frames = 0;
  private since = 0;
  private readonly sums = new Map<string, Sum>();
  private each = FIRST_MS;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** When the frame that's on its way began, and whether it was said that it's late. */
  private begun: number | null = null;
  private late = false;

  constructor(private readonly options: FrameLogOptions) {}

  private say(text: string): void {
    print(`${this.options.name}: ${text}`);
  }

  /** A shader is going to be compiled. It's said once for a frame, as nothing else may ever be, if that takes too long for whoever waits. */
  compile(which: string): void {
    if (!this.compiling) this.say(`compiling shaders, first ${which}`);
    this.compiling = true;
  }
  /** It was. */
  compiled(which: string, took: number, bytes: number): void {
    const s = this.shaders;
    const longest = took >= s.worst ? { worst: took, which } : s;
    this.shaders = { ...longest, count: s.count + 1, ms: s.ms + took };
    this.bytes += bytes;
  }
  private code(): string {
    const { count, ms: all, worst, which } = this.shaders;
    this.shaders = NONE;
    if (count === 0) return "no shaders were compiled";
    return `${count} shaders compiled in ${ms(all)} ms (${which} in ${ms(worst)}), ${(this.bytes / 1024).toFixed(1)} KiB of code in all`;
  }

  /** A frame begins. */
  begin(width: number, height: number, samples: number): void {
    const now = performance.now();
    this.size = `${width}x${height}${samples > 1 ? `, ${samples} samples a pixel` : ""}`;
    this.begun = now;
    this.late = false;
    if (this.timer !== null) return;
    this.since = now;
    this.look(now);
  }

  /** It's there. */
  done(took: Took): void {
    this.begun = null;
    this.compiling = false;
    if (!this.started) {
      this.started = true;
      this.say(
        `${this.size}; ${this.code()}; the first frame took ${ms(took.all)} ms`,
      );
      this.stop();
      return;
    }
    this.frames++;
    for (const p of PARTS) {
      const v = took[p];
      if (v === null) continue;
      const s = this.sums.get(p) ?? { n: 0, sum: 0, worst: 0 };
      s.n++;
      s.sum += v;
      s.worst = Math.max(s.worst, v);
      this.sums.set(p, s);
    }
  }

  /** Every now and then, while there are frames; the next one begins it anew. */
  private look(now: number): void {
    this.timer = null;
    if (this.begun !== null && now - this.begun >= LOOK_MS && !this.late) {
      this.late = true;
      this.say(`a frame isn't there after ${ms(now - this.begun)} ms`);
    }
    const { least = 1 } = this.options;
    const age = now - this.since;
    const few =
      this.each === EACH_MS &&
      this.frames * EACH_MS < least * age &&
      age < FEW_MS;
    if (age >= this.each && !few) this.tell(now);
    if (this.begun === null && this.frames === 0) return;
    const left = this.since + this.each - now;
    this.timer = setTimeout(
      () => this.look(performance.now()),
      left > 0 ? Math.min(left, LOOK_MS) : LOOK_MS,
    );
  }
  private tell(now: number): void {
    const { frames, sums, since, options } = this;
    if (frames > 0) {
      const seconds = Math.max(1, now - since) / 1000;
      const names = { ...options, cpu: "CPU", gpu: "GPU", all: "all" };
      const parts = PARTS.flatMap((p) => {
        const s = sums.get(p);
        if (s === undefined) return [];
        return [`${names[p]} ${ms(s.sum / s.n)} (${ms(s.worst)})`];
      });
      const more = this.shaders.count > 0 ? `; ${this.code()}` : "";
      this.say(
        `${this.size}: ${frames} frames in ${seconds.toFixed(1)} s, ${(frames / seconds).toFixed(1)} a second; ms each, and the worst: ${parts.join(", ")}${more}`,
      );
      this.each = EACH_MS;
    }
    this.frames = 0;
    this.since = now;
    sums.clear();
  }

  private stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
  /** Nothing more is drawn. */
  end(): void {
    this.stop();
    this.begun = null;
    this.tell(performance.now());
  }
}
