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
const share = (r: Range | null, from: number, to: number): boolean =>
  r !== null && from < r[1] && r[0] < to;

/** Bytes of one register: what's looked at before they're looked at one by one. */
const ROW = 64;
const ROWS = Math.ceil(BYTES / ROW);

/** Some bytes: each of them once, and what they're all within. */
export type Bytes = {
  readonly list: Int32Array;
  readonly from: number;
  readonly to: number;
  /** They're registers as a whole: from the first of one to the last of another. */
  readonly whole: boolean;
};
export function bytesOf(list: Int32Array): Bytes {
  let [from, to] = [BYTES, 0];
  for (const b of list) {
    if (b < from) from = b;
    if (b >= to) to = b + 1;
  }
  const whole = from % ROW === 0 && to % ROW === 0 && list.length === to - from;
  return { list, from, to, whole };
}
export const NO_BYTES = bytesOf(new Int32Array(0));

export class Board {
  /** Instructions begun in each pipe, and how many of them are known to be done. */
  private readonly begun = [0, 0, 0, 0, 0];
  private readonly done = [0, 0, 0, 0, 0];
  private readonly writer = new Uint8Array(BYTES);
  private readonly wrote = new Int32Array(BYTES);
  /** The same of whole registers; where that's not 0 nothing's been written to a part of it since. */
  private readonly wholeWriter = new Uint8Array(ROWS);
  private readonly wholeWrote = new Int32Array(ROWS);
  /** The last of each pipe that read a byte, and that read a whole register. */
  private readonly read = PIPES.map(() => new Int32Array(BYTES));
  private readonly wholeRead = PIPES.map(() => new Int32Array(ROWS));
  private readonly tokens: (Token | null)[] = new Array(16).fill(null);
  /** Tokens there's something to wait for by, a bit each. */
  private out = 0;
  /** The last of each pipe that wrote any byte of a row, and that read any. */
  private readonly rowWrote = PIPES.map(() => new Int32Array(ROWS));
  private readonly rowRead = PIPES.map(() => new Int32Array(ROWS));

  /** `brw`: goes by what brw takes for sure. */
  constructor(private readonly brw = false) {}
  private writerOf(b: number): number {
    return this.wholeWriter[b >> 6] || this.writer[b];
  }
  private wroteAt(b: number): number {
    const r = b >> 6;
    return this.wholeWriter[r] !== 0 ? this.wholeWrote[r] : this.wrote[b];
  }
  private readAt(p: number, b: number): number {
    return Math.max(this.read[p][b], this.wholeRead[p][b >> 6]);
  }
  private pending(b: number, w: number): boolean {
    const n = this.wroteAt(b);
    if (w === 0 || n <= this.done[w]) return false;
    return !this.brw || n + SURE_TO_BRW[w] > this.begun[w];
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
    if (mode === "dst" || mode === "set") this.over(token);
    else if (mode === "src" && this.tokens[token] !== null)
      this.tokens[token]!.src = [];
    return null;
  }
  private over(token: number): void {
    this.tokens[token] = null;
    this.out &= ~(1 << token);
  }
  /** sync.allwr and allrd: all tokens in a mask. */
  sync(mask: number, all: boolean): void {
    for (let t = 0; t < 16; t++) {
      if ((mask & (1 << t)) === 0) continue;
      if (all) this.over(t);
      else if (this.tokens[t] !== null) this.tokens[t]!.src = [];
    }
  }
  /** A branch that's taken waits for all in-order pipes. */
  branch(): void {
    for (let p = 1; p < PIPES.length; p++) this.done[p] = this.begun[p];
  }

  /** Whether all of some bytes can be read: if not, reads() has to be asked of each. */
  readable({ from, to }: Pick<Bytes, "from" | "to">): boolean {
    for (let m = this.out; m !== 0; m &= m - 1) {
      const { dst } = this.tokens[31 - Math.clz32(m & -m)]!;
      if (share(dst, from, to)) return false;
    }
    for (let p = 1; p < PIPES.length; p++) {
      const [last, done] = [this.rowWrote[p], this.done[p]];
      if (this.begun[p] === done) continue;
      for (let r = from >> 6; r * ROW < to; r++)
        if (last[r] > done) return false;
    }
    return true;
  }
  /** The same of writing them by a pipe, and writes(). */
  writable({ from, to }: Pick<Bytes, "from" | "to">, pipe: number): boolean {
    for (let m = this.out; m !== 0; m &= m - 1) {
      const { dst, src } = this.tokens[31 - Math.clz32(m & -m)]!;
      if (share(dst, from, to)) return false;
      for (const s of src) if (share(s, from, to)) return false;
    }
    for (let p = 1; p < PIPES.length; p++) {
      const done = this.done[p];
      if (p === pipe || this.begun[p] === done) continue;
      const [wrote, read] = [this.rowWrote[p], this.rowRead[p]];
      for (let r = from >> 6; r * ROW < to; r++)
        if (wrote[r] > done || read[r] > done) return false;
    }
    return true;
  }

  /** What isn't there yet of a byte that's read by a pipe; null if nothing. */
  reads(b: number, pipe: number): string | null {
    for (let t = 0; t < 16; t++)
      if (this.tokens[t] !== null && meets(this.tokens[t]!.dst, b))
        return `what $${t} gives`;
    const w = this.writerOf(b);
    if (!this.pending(b, w)) return null;
    const n = this.wroteAt(b);
    if (w === pipe) {
      // (Of accumulators and flags the hardware itself knows, in one pipe.)
      if (b >= ACC && b < A0) return null;
      if (n + SURE[w] <= this.begun[w]) return null;
    }
    return `${PIPES[w]}@${this.begun[w] + 1 - n}`;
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
    const w = this.writerOf(b);
    if (w !== pipe && this.pending(b, w))
      return `${PIPES[w]}@${this.begun[w] + 1 - this.wroteAt(b)}, written before it`;
    for (let p = 1; p < PIPES.length; p++) {
      const n = this.readAt(p, b);
      if (
        p !== pipe &&
        n > this.done[p] &&
        !(this.brw && n + SURE_TO_BRW[p] <= this.begun[p])
      )
        return `${PIPES[p]}@${this.begun[p] + 1 - n} to have read it`;
    }
    return null;
  }

  /** An instruction of a pipe has begun: what it reads and writes is said next. */
  begin(pipe: number): void {
    this.begun[pipe]++;
  }
  hasRead(pipe: number, { list, from, to, whole }: Bytes): void {
    const n = this.begun[pipe];
    const [last, all] = [this.rowRead[pipe], this.wholeRead[pipe]];
    for (let r = from >> 6; r * ROW < to; r++) {
      last[r] = n;
      if (whole) all[r] = n;
    }
    if (whole) return;
    const read = this.read[pipe];
    for (let k = 0; k < list.length; k++) read[list[k]] = n;
  }
  hasWritten(pipe: number, { list, from, to, whole }: Bytes): void {
    const n = this.begun[pipe];
    const last = this.rowWrote[pipe];
    for (let r = from >> 6; r * ROW < to; r++) {
      last[r] = n;
      if (whole) {
        this.wholeWriter[r] = pipe;
        this.wholeWrote[r] = n;
      } else this.split(r);
    }
    if (whole) return;
    for (let k = 0; k < list.length; k++) {
      this.writer[list[k]] = pipe;
      this.wrote[list[k]] = n;
    }
  }
  /** What was written as a whole is noted for each byte. */
  private split(r: number): void {
    if (this.wholeWriter[r] === 0) return;
    this.writer.fill(this.wholeWriter[r], r * ROW, r * ROW + ROW);
    this.wrote.fill(this.wholeWrote[r], r * ROW, r * ROW + ROW);
    this.wholeWriter[r] = 0;
  }
  /** A message with a token has. */
  send(token: number, dst: Range | null, src: Range[]): void {
    this.tokens[token] = { dst, src };
    this.out |= 1 << token;
    // (Of whole registers: nobody else's.)
    if (dst === null) return;
    this.writer.fill(0, dst[0], dst[1]);
    this.wholeWriter.fill(0, dst[0] >> 6, dst[1] >> 6);
  }
}
