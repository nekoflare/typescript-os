import { Mp4Error } from "./types.js";
import type { Source } from "./types.js";

/** At least so much is read at once while looking for boxes. */
const WINDOW = 4096;

/** A source, a piece of which is kept, so that headers aren't a read each. */
export class File {
  readonly size: number;
  private readonly source: Source;
  private window: Uint8Array = new Uint8Array(0);
  private windowAt = 0;

  constructor(source: Source) {
    this.source = source;
    const size = source.size;
    if (!(size > 0)) throw new Mp4Error("the file is empty");
    this.size = size;
  }

  /** The bytes from `at` on: `length`, or as many as there are. */
  async bytes(at: number, length: number): Promise<Uint8Array> {
    const want = Math.max(0, Math.min(length, this.size - at));
    let from = at - this.windowAt;
    if (from < 0 || from + want > this.window.length) {
      const ask = Math.min(Math.max(want, WINDOW), this.size - at);
      this.window = want > 0 ? await this.ask(at, ask) : new Uint8Array(0);
      this.windowAt = at;
      from = 0;
    }
    return this.window.subarray(from, from + want);
  }

  /** Forget what's kept. */
  release(): void {
    this.window = new Uint8Array(0);
  }

  /** `length` bytes from `at` on, or an error. */
  async exactly(at: number, length: number): Promise<Uint8Array> {
    if (length === 0) return new Uint8Array(0);
    if (!(at >= 0 && at + length <= this.size)) {
      throw new Mp4Error("the sample isn't in the file");
    }
    const data = await this.ask(at, length);
    if (data.length < length) {
      throw new Mp4Error("the file is shorter than it was");
    }
    return data;
  }

  private async ask(at: number, length: number): Promise<Uint8Array> {
    const data = await this.source.read(at, length);
    return data.length > length ? data.subarray(0, length) : data;
  }
}
