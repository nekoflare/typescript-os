// What each instruction has to wait for: on Xe2 that's said by software, in
// the instruction (SWSB). What's forgotten here shows as a wrong pixel now
// and then, on the card only.
//
// The rules are those of Mesa's jay_lower_scoreboard.c, and where its
// brw_lower_scoreboard.cpp is more careful, that one's. Where neither knows
// for certain what the hardware does, this waits.
import { ONE, instruction } from "../emit";
import { CompilerError } from "../ir";
import {
  ARF,
  GRF,
  GRFS,
  NO_WAIT,
  SBIDS,
  SIZE,
  imm,
  isNothing,
  nothing,
  reads,
  writes,
} from "../machine";
import type { Code, Inst, Pipe, Touch, Wait } from "../machine";

/**
 * Sets `wait` of every instruction, and puts `sync`s in between where one
 * can't say it all. Registers are real by now.
 *
 * Instructions of one in-order pipe (F, I, L, M: ../machine.ts) begin and end
 * in order, but a read doesn't wait for the write before it by itself, not
 * even in the same pipe; and pipes know nothing of each other. Messages end
 * whenever they do. So one has to wait
 *
 * - to read what another writes: always, whichever pipes they're of;
 * - to write what another writes or reads: if that's of another pipe;
 * - to read or write what a message gives: for its token, "dst";
 * - to write what a message has as its payload: for its token, "src";
 * - the same for flags, the accumulator and a0, across pipes. (Within one the
 *   hardware sees to flags and the accumulator, but not to a0.)
 *
 * A distance says how many instructions of a pipe back, 7 at most. As a pipe
 * is in order, all before that one are done then, too: so 7 does for what's
 * further back, and nothing's needed for what's so far back that it's done for
 * certain (FAR). Taking a branch waits for all in-order pipes, so distances
 * only matter from one instruction to the next one in memory (brw takes them
 * around loops nevertheless; jay doesn't, and nor does Intel's compiler, whose
 * loops for this chip begin without waiting for what their ends wrote); tokens
 * stay from block to block, around loops, too, until nothing changes.
 *
 * "all": each instruction waits for the one before it in every pipe (A@1),
 * and after each message comes a sync for its token.
 *
 * The syncs are for one lane, noMask and without a destination: "nop" with
 * null as its source, and "allwr" and "allrd" with the tokens they wait for, a
 * bit each, as an immediate (ud).
 */
export function addWaits(code: Code, how: "needed" | "all"): void {
  code.insts =
    how === "all" ? waitForAll(code.insts) : waitAsNeeded(code.insts);
}

const isMessage = (i: Inst): boolean => i.send !== null;
/** Those that do nothing, and of which nobody says that they'd wait. */
const NOTHING = new Set(["do", "nop", "sync"]);
const BRANCHES = new Set("if else endif while break cont".split(" "));
const UNCOUNTED = new Set("sync do nop illegal".split(" "));
const FLOATS = new Set("f hf bf vf".split(" "));

/** The in-order pipe that runs it: by what it writes, as Mesa and Intel's IGA have it for Xe2 (64-bit integers are I's there). "": none, and it's not counted. */
export function pipeOf(i: Inst): Pipe {
  if (isMessage(i)) return "";
  if (UNCOUNTED.has(i.op)) return "";
  if (BRANCHES.has(i.op)) return "I";
  if (i.op === "math") return "M";
  const type = (i.dst ?? i.src[0]).type;
  if (type === "df") return "L";
  return FLOATS.has(type) ? "F" : "I";
}

/** The pipe that a distance is of if none is said, which it can't be next to a token: the one of the sources' types. "" if they aren't all alike: jay goes by the first, brw by any. */
function saidBySources(i: Inst): Pipe {
  let said: Pipe | null = null;
  for (const s of i.src) {
    if (isNothing(s)) continue;
    const pipe = SIZE[s.type] === 8 ? "" : FLOATS.has(s.type) ? "F" : "I";
    if (said !== null && said !== pipe) return "";
    said = pipe;
  }
  return said ?? "";
}

/**
 * Whether it runs whenever control flow comes by. If all its lanes are off,
 * the hardware may drop an instruction and what it waits for with it: then
 * nobody after it can count on that. (A block isn't run for no lane at all, so
 * one for all 16 lanes is certain.)
 */
const isCertain = (i: Inst): boolean =>
  i.predicate === null && (i.noMask || (i.exec >= 16 && i.first === 0));

const sync = (
  line: number,
  wait: Wait,
  of: "nop" | "allwr" | "allrd" = "nop",
  tokens = 0,
): Inst => {
  const src = of === "nop" ? nothing() : imm("ud", tokens);
  const made = instruction("sync", null, [src], {
    ...ONE,
    sync: of,
    line,
  });
  made.wait = wait;
  return made;
};

function waitForAll(insts: readonly Inst[]): Inst[] {
  const out: Inst[] = [];
  const all: Wait = { distance: 1, pipe: "A", token: 0, mode: "" };
  for (const i of insts) {
    out.push(i);
    if (i.op === "do") continue;
    i.wait = all;
    if (i.send === null || i.send.eot) continue;
    i.wait = { ...all, mode: "set" };
    out.push(sync(i.line, { ...NO_WAIT, mode: "dst" }));
  }
  return out;
}

// ---------------------------------------------------------------- distances

const PIPES = ["F", "I", "L", "M"] as const;
/** What was written so many instructions of the same pipe ago, or fewer, may not be there yet: IGC's numbers, by way of jay. */
const FAR = [11, 11, 15, 18];

// What's kept account of: four bytes of a register, a whole flag register
// (both halves), all of a0, and all accumulators as one. brw has these three
// so, and of flags and a0 Intel's own assembler, too (iga64 -Xauto-deps). An
// integer multiplication for 16 lanes has 64 bits for each in acc0, which are
// acc1's as well (jay_assign_accumulators.c), and that's nothing reads() would
// say.
const ACCUMULATORS = GRFS * (GRF / 4);
const FLAGS = ACCUMULATORS + 1;
const ADDRESS = FLAGS + 16;
const PLACES = ADDRESS + 1;

/** Within a pipe the hardware sees to these by itself. */
const isSeenTo = (place: number): boolean =>
  place >= ACCUMULATORS && place < ADDRESS;

/** State, control, which lanes run, time and the like: nobody keeps account of those, so what reads or writes them waits for everything, and so does what comes next. */
function isSpecial(t: Touch): boolean {
  if (t.file !== "arf") return false;
  const kind = t.nr & 0xf0;
  return kind !== ARF.ADDRESS && kind !== ARF.ACCUMULATOR && kind !== ARF.FLAG;
}

/** The greatest number from `begin` to before `end`. */
function latest(all: Int32Array, begin: number, end: number): number {
  let most = 0;
  for (let k = begin; k < end; k++) if (all[k] > most) most = all[k];
  return most;
}

/** In-order instructions, in the order they're in memory: what's come to by a branch has nothing to wait for, so going on from what's before it is never too little. */
class InOrder {
  /** How many there were of each pipe, and up to which they're done. */
  private readonly count = [0, 0, 0, 0];
  private readonly done = [0, 0, 0, 0];
  /** For each pipe and place: which one last wrote or read it, counted from 1. */
  private readonly wrote = PIPES.map(() => new Int32Array(PLACES));
  private readonly read = PIPES.map(() => new Int32Array(PLACES));
  /** The one before had to do with something special. */
  private special = false;

  /** What it has to wait for, and then has waited for. */
  wait({ inst: i, given, taken }: Known): { distance: number; pipe: Pipe } {
    const own = PIPES.indexOf(pipeOf(i) as "F");
    const last = [0, 0, 0, 0];
    if (this.special || given.special || taken.special) {
      if (isCertain(i))
        for (let p = 0; p < 4; p++) this.done[p] = this.count[p];
      return { distance: 1, pipe: "A" };
    }
    for (let n = 0; n < taken.places.length; n += 2) {
      const begin = taken.places[n];
      const end = taken.places[n + 1];
      for (let p = 0; p < 4; p++) {
        if (p === own && isSeenTo(begin)) continue;
        const at = latest(this.wrote[p], begin, end);
        if (p === own && this.count[p] - at >= FAR[p]) continue;
        if (at > last[p]) last[p] = at;
      }
    }
    for (let n = 0; n < given.places.length; n += 2) {
      const begin = given.places[n];
      const end = given.places[n + 1];
      for (let p = 0; p < 4; p++) {
        if (p === own) continue;
        const wrote = latest(this.wrote[p], begin, end);
        const read = latest(this.read[p], begin, end);
        last[p] = Math.max(last[p], wrote, read);
      }
    }
    // One pipe can be said, or all of them.
    let pipe: Pipe = "";
    let distance = 7;
    for (let p = 0; p < 4; p++) {
      if (last[p] <= this.done[p]) continue;
      pipe = pipe === "" ? PIPES[p] : "A";
      distance = Math.min(distance, this.count[p] - last[p] + 1);
    }
    if (pipe === "") return { distance: 0, pipe };
    distance = Math.max(1, distance);
    // (All pipes are waited for then, also those that needn't be.)
    if (isCertain(i))
      for (let p = 0; p < 4; p++)
        if (pipe === "A" || pipe === PIPES[p])
          this.done[p] = Math.max(this.done[p], this.count[p] + 1 - distance);
    return { distance, pipe };
  }

  /** It has begun. */
  note({ inst: i, given, taken }: Known): void {
    // (If it may not have run, it may not have waited, either.)
    if (isCertain(i)) this.special = false;
    this.special ||= given.special || taken.special;
    const pipe = pipeOf(i);
    if (pipe === "") return;
    const p = PIPES.indexOf(pipe as "F");
    // Mesa counts branches as I's. If that weren't so, a distance over one
    // would be too long; too short, it only waits for something later. So
    // they aren't counted, and are taken for the next one there is.
    const at = this.count[p] + 1;
    if (!BRANCHES.has(i.op)) this.count[p] = at;
    for (let n = 0; n < taken.places.length; n += 2)
      this.read[p].fill(at, taken.places[n], taken.places[n + 1]);
    for (let n = 0; n < given.places.length; n += 2)
      this.wrote[p].fill(at, given.places[n], given.places[n + 1]);
  }
}

// ---------------------------------------------------------------- tokens

// Messages are kept account of by whole registers, a bit each; then come a0
// and the flags, which they read as well. (jay leaves a0 out; brw doesn't.)
const WORDS = 5;
/** What an instruction reads, or writes. */
type Touched = {
  /** A bit for each register, a0 and the flags. */
  readonly bits: Int32Array;
  /** Places of in-order instructions' account: of each piece the first, and the one after its last. */
  readonly places: number[];
  /** Any of it is special. */
  special: boolean;
};
function touched(of: typeof reads, i: Inst): Touched {
  const all: Touched = {
    bits: new Int32Array(WORDS),
    places: [],
    special: false,
  };
  of(i, (t) => {
    let from = t.from >> 6;
    let to = (t.to + GRF - 1) >> 6;
    if (isSpecial(t)) {
      all.special = true;
      return;
    }
    if (t.file === "arf") {
      const kind = t.nr & 0xf0;
      const flag = t.nr & 0x0f;
      if (kind === ARF.ADDRESS) {
        from = GRFS;
        all.places.push(ADDRESS, ADDRESS + 1);
      } else if (kind === ARF.FLAG) {
        from = GRFS + 1 + flag;
        all.places.push(FLAGS + flag, FLAGS + flag + 1);
      } else {
        all.places.push(ACCUMULATORS, ACCUMULATORS + 1);
        return;
      }
      to = from + 1;
    } else all.places.push(t.from >> 2, (t.to + 3) >> 2);
    for (let r = from; r < to; r++) all.bits[r >> 5] |= 1 << (r & 31);
  });
  return all;
}

// (Functions of arrays: our compiler makes good loops of them.)
/** Whether they have a bit both, the first from `at` on. */
function meet(a: Int32Array, at: number, b: Int32Array): boolean {
  for (let w = 0; w < 5; w++) if ((a[at + w] & b[w]) !== 0) return true;
  return false;
}
function meetEither(all: Int32Array, a: Int32Array, b: Int32Array): boolean {
  for (let w = 0; w < 5; w++) if ((all[w] & (a[w] | b[w])) !== 0) return true;
  return false;
}
/** Which bits were new, in any word. */
function join(to: Int32Array, from: Int32Array, words: number): number {
  let more = 0;
  for (let k = 0; k < words; k++) {
    more |= from[k] & ~to[k];
    to[k] |= from[k];
  }
  return more;
}
/** What's in any of the sets. */
function together(all: Int32Array, bits: Int32Array, words: number): void {
  for (let w = 0; w < 5; w++) all[w] = 0;
  for (let k = 0; k < words; k += 5)
    for (let w = 0; w < 5; w++) all[w] |= bits[k + w];
}

/** For each token what its message, if it's still on its way, will write ("dst"), and what it may not have read yet ("src"). */
class Tokens {
  readonly bits = new Int32Array(SBIDS * 2 * WORDS);
  /** All of them together: most instructions have to do with none. */
  private readonly all = new Int32Array(WORDS);
  /** Which of the sets have any bits: a bit each, dst's the even ones. */
  private some = 0;

  /** Adds what may be on its way there; true if that's new here. */
  merge(other: Tokens): boolean {
    if (other.some === 0) return false;
    this.some |= other.some;
    join(this.all, other.all, WORDS);
    return join(this.bits, other.bits, this.bits.length) !== 0;
  }
  copy(): Tokens {
    const made = new Tokens();
    made.bits.set(this.bits);
    made.all.set(this.all);
    made.some = this.some;
    return made;
  }
  /** Whether any token has to do with what's read or written. */
  anyMeets(reads: Int32Array, writes: Int32Array): boolean {
    return meetEither(this.all, reads, writes);
  }
  meets(token: number, src: boolean, set: Int32Array): boolean {
    const at = (token * 2 + (src ? 1 : 0)) * WORDS;
    return this.busy(token, src) && meet(this.bits, at, set);
  }
  busy(token: number, src: boolean): boolean {
    return ((this.some >>> (token * 2 + (src ? 1 : 0))) & 1) !== 0;
  }
  /** Waited for: once the result is there, the payload has been read. */
  clear(token: number, alsoDst: boolean): void {
    const n = token * 2;
    const goes = (alsoDst ? 3 : 2) << n;
    if ((this.some & goes) === 0) return;
    this.bits.fill(0, (alsoDst ? n : n + 1) * WORDS, (n + 2) * WORDS);
    this.some &= ~goes;
    together(this.all, this.bits, this.bits.length);
  }
  set(token: number, dst: Int32Array, src: Int32Array): void {
    // (What was there goes.)
    this.clear(token, true);
    const { bits, all } = this;
    const at = token * 2 * WORDS;
    let given = 0;
    let read = 0;
    for (let w = 0; w < WORDS; w++) {
      bits[at + w] = dst[w];
      bits[at + WORDS + w] = src[w];
      all[w] |= dst[w] | src[w];
      given |= dst[w];
      read |= src[w];
    }
    const some = (given !== 0 ? 1 : 0) | (read !== 0 ? 2 : 0);
    this.some |= some << (token * 2);
  }
}

type Needs = { dst: number; src: number };
type Known = {
  readonly inst: Inst;
  /** What it reads, and what it writes. */
  readonly taken: Touched;
  readonly given: Touched;
  /** A message's; -1: it has none. */
  token: number;
};

/** What an instruction waits for, a bit for each token; `state` is then as after it. */
function step(state: Tokens, k: Known, choose?: (needs: Needs) => void): Needs {
  const needs: Needs = { dst: 0, src: 0 };
  const taken = k.taken.bits;
  const given = k.given.bits;
  const last = k.inst.send?.eot === true;
  const any = last || state.anyMeets(taken, given);
  for (let t = 0; any && t < SBIDS; t++) {
    if (
      state.meets(t, false, taken) ||
      state.meets(t, false, given) ||
      // (What a message writes would come to a thread that's over. Mesa's
      // compilers and Intel's let it, but don't say why they may, and it
      // takes next to no time to wait.)
      (last && state.busy(t, false))
    ) {
      needs.dst |= 1 << t;
      state.clear(t, true);
    } else if (state.meets(t, true, given)) {
      needs.src |= 1 << t;
      state.clear(t, false);
    }
  }
  choose?.(needs);
  if (k.token < 0) return needs;
  const bit = 1 << k.token;
  if (isCertain(k.inst)) {
    // To set a token waits for the one that had it.
    needs.dst &= ~bit;
    needs.src &= ~bit;
  } else if (state.busy(k.token, false) || state.busy(k.token, true)) {
    needs.dst |= bit;
    needs.src &= ~bit;
  }
  state.set(k.token, given, taken);
  return needs;
}

/** Gives messages their tokens, in the order they're in memory: one that's waited for anyway, or one that's free, or else the one that's been out for longest. */
function giveTokens(all: readonly Known[]): void {
  const state = new Tokens();
  const since = new Array<number>(SBIDS).fill(-1);
  let next = 0;
  all.forEach((k, n) => {
    const { send } = k.inst;
    step(state, k, (needs) => {
      if (send === null || send.eot) return;
      const free: number[] = [];
      for (let j = 0; j < SBIDS; j++) {
        const t = (next + j) % SBIDS;
        if (!state.busy(t, false) && !state.busy(t, true)) free.push(t);
      }
      const waited = free.find((t) => ((needs.dst >> t) & 1) !== 0);
      k.token = waited ?? free[0] ?? since.indexOf(Math.min(...since));
      if (waited === undefined) next = k.token + 1;
      since[k.token] = n;
    });
  });
}

/** For each instruction those that may run next, but for the one after it. */
function jumps(insts: readonly Inst[]): (number[] | undefined)[] {
  const to: (number[] | undefined)[] = insts.map(() => undefined);
  const jump = (from: number, at: number) => {
    (to[from] ??= []).push(at);
  };
  const open: { begin: number; breaks: number[] }[] = [];
  const wrong = (i: Inst, what: string) =>
    new CompilerError(i.line, "waits", `${i.op} ${what}`);
  /** Lanes that leave the innermost block may leave nobody in it: then its end is next. */
  const leaving: number[][] = [];
  const ends = (at: number) => {
    for (const from of leaving.pop() ?? []) jump(from, at);
  };
  insts.forEach((i, at) => {
    const top = open[open.length - 1];
    if (i.op === "do" || i.op === "if") {
      open.push({ begin: at, breaks: [] });
      leaving.push([]);
    } else if (i.op === "else" || i.op === "endif") {
      if (top === undefined || insts[top.begin].op === "do")
        throw wrong(i, "without its if");
      ends(at);
      jump(top.begin, i.op === "else" ? at + 1 : at);
      if (i.op === "endif") {
        open.pop();
        // (If nobody's left there, either, it goes on to the next end.)
        leaving[leaving.length - 1]?.push(at);
      } else {
        // (Those that come to the end of the first part go to the endif.)
        top.begin = at;
        leaving.push([]);
      }
    } else if (i.op === "while") {
      if (top === undefined || insts[top.begin].op !== "do")
        throw wrong(i, "without its loop");
      ends(at);
      for (const from of top.breaks) jump(from, at);
      jump(at, top.begin + 1);
      open.pop();
    } else if (i.op === "break" || i.op === "cont") {
      const loop = [...open].reverse().find((o) => insts[o.begin].op === "do");
      if (loop === undefined) throw wrong(i, "outside of a loop");
      loop.breaks.push(at);
      leaving[leaving.length - 1].push(at);
    } else if (["halt", "goto", "join", "jmpi"].includes(i.op))
      throw wrong(i, "isn't known here");
  });
  if (open.length > 0) throw wrong(insts[open[0].begin], "has no end");
  return to;
}

/** What messages may be on their way when each block begins, by its first instruction. */
function whatsOut(all: readonly Known[]): Map<number, Tokens> {
  const to = jumps(all.map((k) => k.inst));
  const starts = new Map<number, Tokens>([[0, new Tokens()]]);
  to.forEach((list, at) => {
    if (list === undefined) return;
    for (const t of list) starts.set(t, new Tokens());
    starts.set(at + 1, new Tokens());
  });
  // (Each block is looked at once at least.)
  const again = new Set([...starts.keys()].sort((a, b) => a - b));
  for (const start of again) {
    again.delete(start);
    if (start >= all.length) continue;
    const state = starts.get(start)!.copy();
    let at = start;
    do step(state, all[at++]);
    while (at < all.length && !starts.has(at));
    for (const next of [at, ...(to[at - 1] ?? [])])
      if (starts.get(next)?.merge(state) === true) again.add(next);
  }
  return starts;
}

// ---------------------------------------------------------------- both

/** The token if there's one alone, or -1. */
const single = (mask: number): number =>
  mask !== 0 && (mask & (mask - 1)) === 0 ? 31 - Math.clz32(mask) : -1;

function waitAsNeeded(insts: readonly Inst[]): Inst[] {
  const all = insts.map((inst): Known => ({
    inst,
    taken: touched(reads, inst),
    given: touched(writes, inst),
    token: -1,
  }));
  giveTokens(all);
  const starts = whatsOut(all);
  const inOrder = new InOrder();
  const out: Inst[] = [];
  let state = new Tokens();
  all.forEach((k, at) => {
    const i = k.inst;
    state = starts.get(at) ?? state;
    const needs = step(state, k);
    if (NOTHING.has(i.op)) {
      // (What the one before it leaves to wait for is the next one's.)
      out.push(i);
      return;
    }
    const { distance, pipe } = inOrder.wait(k);
    inOrder.note(k);
    if (k.token >= 0) {
      // (Next to a token that's set there's only room for these.)
      const said = distance === 0 || pipe === "F" || pipe === "I" ? pipe : "A";
      i.wait = { distance, pipe: said, token: k.token, mode: "set" };
    } else i.wait = { distance, pipe, token: 0, mode: "" };

    // One token has room in the instruction itself, if it's no message and
    // the pipe needn't be said; but only if it's certain to run.
    if (!isMessage(i) && isCertain(i)) {
      const alike = distance === 0 || pipe === saidBySources(i);
      for (const mode of ["dst", "src"] as const) {
        const token = single(needs[mode]);
        const fits = alike || (mode === "dst" && pipe === "A");
        if (token < 0 || !fits || i.wait.mode !== "") continue;
        i.wait = { distance, pipe: pipe === "A" ? "A" : "", token, mode };
        needs[mode] = 0;
      }
    }
    for (const mode of ["dst", "src"] as const) {
      const token = single(needs[mode]);
      if (token >= 0) out.push(sync(i.line, { ...NO_WAIT, token, mode }));
      else if (needs[mode] !== 0) {
        const of = mode === "dst" ? "allwr" : "allrd";
        out.push(sync(i.line, NO_WAIT, of, needs[mode]));
      }
    }
    out.push(i);
  });
  return out;
}
