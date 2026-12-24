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

/** The in-order pipe that runs it: by what it writes, as Mesa and Intel's IGA have it for Xe2 (64-bit integers are I's there). "": none, and it's not counted. */
export function pipeOf(i: Inst): Pipe {
  if (isMessage(i)) return "";
  if (["sync", "do", "nop", "illegal"].includes(i.op)) return "";
  if (BRANCHES.has(i.op)) return "I";
  if (i.op === "math") return "M";
  const type = (i.dst ?? i.src[0]).type;
  if (type === "df") return "L";
  return ["f", "hf", "bf", "vf"].includes(type) ? "F" : "I";
}

/** The pipe that a distance is of if none is said, which it can't be next to a token: the one of the sources' types. "" if they aren't all alike: jay goes by the first, brw by any. */
function saidBySources(i: Inst): Pipe {
  const pipes = new Set(
    i.src
      .filter((s) => !isNothing(s))
      .map((s): Pipe => {
        if (SIZE[s.type] === 8) return "";
        return ["f", "hf", "bf", "vf"].includes(s.type) ? "F" : "I";
      }),
  );
  return pipes.size === 1 ? [...pipes][0] : "";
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

function eachPlace(t: Touch, each: (place: number) => void): void {
  if (t.file === "arf") {
    const kind = t.nr & 0xf0;
    if (kind === ARF.FLAG) each(FLAGS + (t.nr & 0x0f));
    if (kind === ARF.ACCUMULATOR) each(ACCUMULATORS);
    if (kind === ARF.ADDRESS) each(ADDRESS);
    return;
  }
  const to = Math.ceil(t.to / 4);
  for (let p = t.from >> 2; p < to; p++) each(p);
}
/** Within a pipe the hardware sees to these by itself. */
const isSeenTo = (place: number): boolean =>
  place >= ACCUMULATORS && place < ADDRESS;

/** State, control, which lanes run, time and the like: nobody keeps account of those, so what reads or writes them waits for everything, and so does what comes next. */
function isSpecial(t: Touch): boolean {
  const known: number[] = [ARF.ADDRESS, ARF.ACCUMULATOR, ARF.FLAG];
  return t.file === "arf" && !known.includes(t.nr & 0xf0);
}

/** In-order instructions, in the order they're in memory: what's come to by a branch has nothing to wait for, so going on from what's before it is never too little. */
class InOrder {
  /** How many there were of each pipe, and up to which they're done. */
  private readonly count = [0, 0, 0, 0];
  private readonly done = [0, 0, 0, 0];
  /** For each place and pipe: which one last wrote or read it, counted from 1. */
  private readonly wrote = new Int32Array(PLACES * 4);
  private readonly read = new Int32Array(PLACES * 4);
  /** The one before had to do with something special. */
  private special = false;

  /** What it has to wait for, and then has waited for. */
  wait(i: Inst): { distance: number; pipe: Pipe } {
    const own = PIPES.indexOf(pipeOf(i) as "F");
    const last = [0, 0, 0, 0];
    let special = this.special;
    reads(i, (t) => {
      special ||= isSpecial(t);
      eachPlace(t, (place) => {
        for (let p = 0; p < 4; p++) {
          const at = this.wrote[place * 4 + p];
          if (p === own && (isSeenTo(place) || this.count[p] - at >= FAR[p]))
            continue;
          last[p] = Math.max(last[p], at);
        }
      });
    });
    writes(i, (t) => {
      special ||= isSpecial(t);
      eachPlace(t, (place) => {
        for (let p = 0; p < 4; p++) {
          const at = place * 4 + p;
          if (p !== own)
            last[p] = Math.max(last[p], this.wrote[at], this.read[at]);
        }
      });
    });
    if (special) {
      if (isCertain(i)) this.count.forEach((c, p) => (this.done[p] = c));
      return { distance: 1, pipe: "A" };
    }
    const open = [0, 1, 2, 3].filter((p) => last[p] > this.done[p]);
    if (open.length === 0) return { distance: 0, pipe: "" };
    const back = open.map((p) => this.count[p] - last[p] + 1);
    const distance = Math.max(1, Math.min(7, ...back));
    const pipe = open.length === 1 ? PIPES[open[0]] : "A";
    // (All pipes are waited for then, also those that needn't be.)
    if (isCertain(i))
      for (const p of pipe === "A" ? [0, 1, 2, 3] : open)
        this.done[p] = Math.max(this.done[p], this.count[p] + 1 - distance);
    return { distance, pipe };
  }

  /** It has begun. */
  note(i: Inst): void {
    // (If it may not have run, it may not have waited, either.)
    if (isCertain(i)) this.special = false;
    reads(i, (t) => (this.special ||= isSpecial(t)));
    writes(i, (t) => (this.special ||= isSpecial(t)));
    const pipe = pipeOf(i);
    if (pipe === "") return;
    const p = PIPES.indexOf(pipe as "F");
    // Mesa counts branches as I's. If that weren't so, a distance over one
    // would be too long; too short, it only waits for something later. So
    // they aren't counted, and are taken for the next one there is.
    const at = this.count[p] + 1;
    if (!BRANCHES.has(i.op)) this.count[p] = at;
    reads(i, (t) => eachPlace(t, (k) => (this.read[k * 4 + p] = at)));
    writes(i, (t) => eachPlace(t, (k) => (this.wrote[k * 4 + p] = at)));
  }
}

// ---------------------------------------------------------------- tokens

// Messages are kept account of by whole registers, a bit each; then come a0
// and the flags, which they read as well. (jay leaves a0 out; brw doesn't.)
const WORDS = 5;
function bits(of: typeof reads, i: Inst): Int32Array {
  const all = new Int32Array(WORDS);
  of(i, (t) => {
    let from = Math.floor(t.from / GRF);
    let to = Math.ceil(t.to / GRF);
    if (t.file === "arf") {
      const kind = t.nr & 0xf0;
      if (kind === ARF.ADDRESS) from = GRFS;
      else if (kind === ARF.FLAG) from = GRFS + 1 + (t.nr & 0x0f);
      else return;
      to = from + 1;
    }
    for (let r = from; r < to; r++) all[r >> 5] |= 1 << (r & 31);
  });
  return all;
}

/** For each token what its message, if it's still on its way, will write ("dst"), and what it may not have read yet ("src"). */
class Tokens {
  readonly bits = new Int32Array(SBIDS * 2 * WORDS);

  /** Adds what may be on its way there; true if that's new here. */
  merge(other: Tokens): boolean {
    let changed = false;
    for (let k = 0; k < this.bits.length; k++) {
      const both = this.bits[k] | other.bits[k];
      if (both !== this.bits[k]) changed = true;
      this.bits[k] = both;
    }
    return changed;
  }
  copy(): Tokens {
    const made = new Tokens();
    made.bits.set(this.bits);
    return made;
  }
  private at(token: number, src: boolean): number {
    return (token * 2 + (src ? 1 : 0)) * WORDS;
  }
  meets(token: number, src: boolean, set: Int32Array): boolean {
    const at = this.at(token, src);
    for (let w = 0; w < WORDS; w++)
      if ((this.bits[at + w] & set[w]) !== 0) return true;
    return false;
  }
  busy(token: number, src: boolean): boolean {
    const at = this.at(token, src);
    return this.bits.subarray(at, at + WORDS).some((w) => w !== 0);
  }
  /** Waited for: once the result is there, the payload has been read. */
  clear(token: number, alsoDst: boolean): void {
    const from = this.at(token, !alsoDst);
    this.bits.fill(0, from, this.at(token, true) + WORDS);
  }
  set(token: number, dst: Int32Array, src: Int32Array): void {
    this.bits.set(dst, this.at(token, false));
    this.bits.set(src, this.at(token, true));
  }
}

type Needs = { dst: number; src: number };
type Known = {
  inst: Inst;
  reads: Int32Array;
  writes: Int32Array;
  /** A message's; -1: it has none. */
  token: number;
};

/** What an instruction waits for, a bit for each token; `state` is then as after it. */
function step(state: Tokens, k: Known, choose?: (needs: Needs) => void): Needs {
  const needs: Needs = { dst: 0, src: 0 };
  const last = k.inst.send?.eot === true;
  for (let t = 0; t < SBIDS; t++) {
    if (
      state.meets(t, false, k.reads) ||
      state.meets(t, false, k.writes) ||
      // (What a message writes would come to a thread that's over. Mesa's
      // compilers and Intel's let it, but don't say why they may, and it
      // takes next to no time to wait.)
      (last && state.busy(t, false))
    ) {
      needs.dst |= 1 << t;
      state.clear(t, true);
    } else if (state.meets(t, true, k.writes)) {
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
  state.set(k.token, k.writes, k.reads);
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
function jumps(insts: readonly Inst[]): number[][] {
  const to: number[][] = insts.map(() => []);
  const open: { begin: number; breaks: number[] }[] = [];
  const wrong = (i: Inst, what: string) =>
    new CompilerError(i.line, "waits", `${i.op} ${what}`);
  /** Lanes that leave the innermost block may leave nobody in it: then its end is next. */
  const leaving: number[][] = [];
  const ends = (at: number) => {
    for (const from of leaving.pop() ?? []) to[from].push(at);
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
      to[top.begin].push(i.op === "else" ? at + 1 : at);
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
      for (const from of top.breaks) to[from].push(at);
      to[at].push(top.begin + 1);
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
    for (const t of list) starts.set(t, new Tokens());
    if (list.length > 0) starts.set(at + 1, new Tokens());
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
    for (const next of [at, ...to[at - 1]])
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
    reads: bits(reads, inst),
    writes: bits(writes, inst),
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
    const { distance, pipe } = inOrder.wait(i);
    inOrder.note(i);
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
