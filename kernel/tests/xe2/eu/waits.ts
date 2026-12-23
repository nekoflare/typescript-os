// What has to be waited for, and whether it was. On Xe2 an instruction that
// reads what isn't there yet gets something else, now and then: here it's
// said each time. This is a second telling of the rules that
// src/gfx/xe2/waits/ goes by, for one way through the code, as it runs: from
// Mesa's jay_lower_scoreboard.c and brw_lower_scoreboard.cpp (../NOTICES.md).
//
// Instructions are begun one after the other, and one that waits keeps all
// after it waiting. So what has been waited for once is done, for everybody.
import type { Inst, Pipe } from "../../../src/gfx/xe2/machine";

/** All registers' bytes in one row. */
export const GRF_BYTES = 128 * 64;
export const ACC = GRF_BYTES;
export const FLAGS = ACC + 16 * 64;
/** (Some more, as Mesa reads 32 bits from f3.1 on, and only looks at 16 of them.) */
export const A0 = FLAGS + 16 + 4;
export const SR0 = A0 + 32;
/** mask0: which lanes run now. */
export const MASK = SR0 + 16;
export const BYTES = MASK + 4;

/** In-order pipes, by number; 0 is none (messages, sync). */
const PIPES = ["", "F", "I", "L", "M"] as const;
/** How many instructions of its own pipe back one is surely done, though nobody waited (IGC's SWSB_MAX_*_DEPENDENCE_DISTANCE; jay goes by it). */
const SURE = [0, 11, 11, 15, 18];
/** The same as brw has it: it counts on that whichever pipe waits. */
const SURE_TO_BRW = [0, 10, 10, 14, 10];

const isFloat = (t: string): boolean =>
  t === "f" || t === "hf" || t === "bf" || t === "df" || t === "vf";
const isLong = (t: string): boolean => t === "df" || t === "q" || t === "uq";

/** Which pipe an instruction is done by. */
export function pipeOf(i: Inst): number {
  if (["send", "sendc", "sync", "nop", "illegal"].includes(i.op)) return 0;
  if (i.op === "math") return 4;
  if (i.dst === null) return 2;
  if (i.dst.type === "df") return 3;
  return isFloat(i.dst.type) ? 1 : 2;
}
/** Which one it waits for if it doesn't say. */
function inferred(i: Inst): Pipe {
  if (i.src.some((s) => isLong(s.type))) return "L";
  return i.src.some((s) => !isFloat(s.type)) ? "I" : "F";
}

type Range = readonly [from: number, to: number];
type Token = {
  /** What it will write, and what it has read, once it's done or has begun. */
  dst: Range | null;
  src: Range[];
};
const meets = (r: Range | null, b: number): boolean =>
  r !== null && b >= r[0] && b < r[1];

export class Board {
  /** Instructions begun in each pipe, and how many of them are known to be done. */
  private readonly begun = [0, 0, 0, 0, 0];
  private readonly done = [0, 0, 0, 0, 0];
  private readonly writer = new Uint8Array(BYTES);
  private readonly wrote = new Int32Array(BYTES);
  /** The last of each pipe that read a byte. */
  private readonly read = PIPES.map(() => new Int32Array(BYTES));
  private readonly tokens: (Token | null)[] = new Array(16).fill(null);

  /** `brw`: goes by what brw takes for sure. */
  constructor(private readonly brw = false) {}
  private pending(b: number, w: number): boolean {
    if (w === 0 || this.wrote[b] <= this.done[w]) return false;
    return !this.brw || this.wrote[b] + SURE_TO_BRW[w] > this.begun[w];
  }

  /** What an instruction waits for has happened. */
  wait(i: Inst): string | null {
    const { distance, pipe, token, mode } = i.wait;
    if (distance > 0) {
      const which = pipe === "" ? inferred(i) : pipe;
      for (let p = 1; p < PIPES.length; p++)
        if (which === "A" || which === PIPES[p])
          this.done[p] = Math.max(this.done[p], this.begun[p] + 1 - distance);
    }
    if (mode !== "" && token > 15) return `there's no token ${token}`;
    // (Having a token again waits for whoever had it.)
    if (mode === "dst" || mode === "set") this.tokens[token] = null;
    else if (mode === "src" && this.tokens[token] !== null)
      this.tokens[token]!.src = [];
    return null;
  }
  /** sync.allwr and allrd: all tokens in a mask. */
  sync(mask: number, all: boolean): void {
    for (let t = 0; t < 16; t++) {
      if ((mask & (1 << t)) === 0) continue;
      if (all) this.tokens[t] = null;
      else if (this.tokens[t] !== null) this.tokens[t]!.src = [];
    }
  }
  /** A branch that's taken waits for all in-order pipes. */
  branch(): void {
    for (let p = 1; p < PIPES.length; p++) this.done[p] = this.begun[p];
  }

  /** What isn't there yet of a byte that's read by a pipe; null if nothing. */
  reads(b: number, pipe: number): string | null {
    for (let t = 0; t < 16; t++)
      if (this.tokens[t] !== null && meets(this.tokens[t]!.dst, b))
        return `what $${t} gives`;
    const w = this.writer[b];
    if (!this.pending(b, w)) return null;
    if (w === pipe) {
      // (Of accumulators and flags the hardware itself knows, in one pipe.)
      if (b >= ACC && b < A0) return null;
      if (this.wrote[b] + SURE[w] <= this.begun[w]) return null;
    }
    return `${PIPES[w]}@${this.begun[w] + 1 - this.wrote[b]}`;
  }
  /** What still has to happen before a byte can be written. */
  writes(b: number, pipe: number): string | null {
    for (let t = 0; t < 16; t++) {
      const k = this.tokens[t];
      if (k === null) continue;
      if (meets(k.dst, b)) return `what $${t} gives, written before it`;
      if (k.src.some((r) => meets(r, b)))
        return `$${t} to have read it, written before that`;
    }
    const w = this.writer[b];
    if (w !== pipe && this.pending(b, w))
      return `${PIPES[w]}@${this.begun[w] + 1 - this.wrote[b]}, written before it`;
    for (let p = 1; p < PIPES.length; p++)
      if (
        p !== pipe &&
        this.read[p][b] > this.done[p] &&
        !(this.brw && this.read[p][b] + SURE_TO_BRW[p] <= this.begun[p])
      )
        return `${PIPES[p]}@${this.begun[p] + 1 - this.read[p][b]} to have read it`;
    return null;
  }

  /** An instruction of a pipe has begun, which reads and writes these. */
  begin(pipe: number, reads: readonly Int32Array[], writes: Int32Array): void {
    const n = ++this.begun[pipe];
    for (const list of reads) for (const b of list) this.read[pipe][b] = n;
    for (const b of writes) {
      this.writer[b] = pipe;
      this.wrote[b] = n;
    }
  }
  /** A message with a token has. */
  send(token: number, dst: Range | null, src: Range[]): void {
    this.tokens[token] = { dst, src };
    if (dst !== null) this.writer.fill(0, dst[0], dst[1]);
  }
}
