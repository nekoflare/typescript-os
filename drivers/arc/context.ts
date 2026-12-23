// A context: an engine's registers as they're saved and set, its ring, and
// its status page, in one block of video memory (xe/xe_lrc.c). Its sequence
// numbers are in video memory as well, where Linux has them in the
// machine's: so nothing depends on the card reaching that.
//
//   0        the ring, 16 KiB
//   0x4000   its status page (what its descriptor is the address of)
//   0x5000   registers, 4 to 12 KiB (Engine.state)
//   after    4 KiB: the sequence numbers (0 finished, 8 begun; ring.ts)
//
// Linux has a page more, a batch that runs whenever a context is put on an
// engine (xe/xe_lrc.c:1101): it only marks the context as running, for its
// accounting. There's none here, and BB_PER_CTX_PTR stays 0.
import { COPY, RENDER } from "./engines";
import type { Engine } from "./engines";
import { MI_ARB_ON, MI_NOOP } from "./ring";
import { tableEntry } from "./space";
import type { Space } from "./space";
import type { Block, Card, Mapped } from "./types";

const PAGE = 4096;
export const RING_BYTES = 16384;
export const STATUS_AT = 0x4000;
export const STATE_AT = 0x5000;
/** Indices of a context's registers' values, in words (xe/regs/xe_lrc_layout.h). */
export const REG = {
  control: 0x03,
  head: 0x05,
  tail: 0x07,
  start: 0x09,
  ringControl: 0x0b,
  perContextBatch: 0x13,
  timestamp: 0x23,
  timestampUpper: 0x25,
  asid: 0x2f,
  rootUpper: 0x31,
  root: 0x33,
} as const;

/** MI_LOAD_REGISTER_IMM, of registers by their offset from the engine's base. */
export const MI_LOAD_REGISTERS = 0x11000000;
export const LRI_ENGINE = 0x00080000;
const LRI_POSTED = 0x00001000;
/** With the number of registers in it. */
export const loadRegisters = (count: number, flags = 0): number =>
  MI_LOAD_REGISTERS | flags | (2 * count - 1);

/** The descriptor's: valid, and addresses of 64 bits; and with page tables of its own (xe/xe_lrc.c:39). */
const DESC_VALID = 0x19;
const DESC_SPACE = 0x100;
/** No switch at a wait, and nothing's restored the first time: there's nothing yet (xe/xe_lrc.c:649). */
const CONTROL_FIRST = 0x00090009;
/** COMMON_SLICE_CHICKEN3's bit 13: DRM's DISABLE_STATE_CACHE_PERF_FIX (xe/xe_lrc.c:1622). */
const NO_STATE_CACHE_FIX = [loadRegisters(1), 0x7304, 0x20002000] as const;

/** The registers a context begins with, by their offsets: XE2_CTX_COMMON of xe/xe_lrc.c:527. */
const COMMON = [
  // CTXT_SR_CTL, head, tail, start, control
  0x244, 0x34, 0x30, 0x38, 0x3c,
  // BB_ADDR (upper, lower), BB_STATE, BB_PER_CTX_PTR, INDIRECT_CTX, its offset
  0x168, 0x140, 0x110, 0x1c0, 0x1c4, 0x1c8,
  // CCID, SEMAPHORE_TOKEN, PRT_BB_STATE (lower, upper)
  0x180, 0x2b4, 0x120, 0x124,
] as const;
const COMMON_TIMES = [
  // CTX_TIMESTAMP (lower, upper), INDIRECT_RING_STATE, a dummy, ACC_CTR_THOLD
  0x3a8, 0x3ac, 0x108, 0x284, 0x280,
  // SYS_PASID, ASID, the root (upper, lower)
  0x27c, 0x278, 0x274, 0x270,
] as const;

/** An engine's first context's registers, as words of its image: which there are, and not their values. */
export function emptyState(e: Engine): Uint32Array {
  const s = new Uint32Array(e.state / 4);
  const put = (at: number, regs: readonly number[], flags: number): number => {
    s[at++] = loadRegisters(regs.length, flags);
    for (const r of regs) {
      s[at] = e.regs.base + r;
      at += 2;
    }
    return at;
  };
  put(0x01, COMMON, LRI_ENGINE | LRI_POSTED);
  let end = put(0x21, COMMON_TIMES, LRI_ENGINE | LRI_POSTED);
  if (e.gucClass === RENDER) {
    // CONTEXT_SCHEDULING_ATTRIBUTES, PREEMPTION_STATUS; R_PWR_CLK_STATE
    put(0x36, [0x5a8, 0x5ac], LRI_ENGINE | LRI_POSTED);
    end = put(0x41, [0xc8], LRI_ENGINE);
  } else if (e.gucClass === COPY) {
    // BCS_SWCTRL, BLIT_CCTL
    end = put(0x41, [0x200, 0x204], LRI_ENGINE | LRI_POSTED);
  }
  // MI_BATCH_BUFFER_END, and nothing after it
  s[end] = 0x05000001;
  s[REG.control] = CONTROL_FIRST;
  return s;
}

export interface Context {
  readonly engine: Engine;
  readonly block: Block;
  readonly mapped: Mapped;
  /** What GuC registers: the status page's GGTT address, valid, 64-bit, and with page tables of its own if it has a space. */
  readonly descriptor: number;
  /** The words of its ring, the numbers' page, and its registers. */
  readonly ring: Uint32Array;
  readonly numbers: Uint32Array;
  readonly state: Uint32Array;
  /** The GGTT address of the numbers' page. */
  readonly numbersAt: number;
  /** Where the ring's next word goes, in bytes: what's told as its tail. */
  tail: number;
}

/** What a context takes of video memory. */
export const contextBytes = (e: Engine): number => STATE_AT + e.state + PAGE;

/**
 * Null `space`: only the GGTT, for the driver's first jobs. `golden`: the
 * image it begins with (golden.ts: a status page, which isn't taken, and the
 * registers), or null, from the tables of xe/xe_lrc.c:527. Its numbers are 0:
 * the first job's is 1. A RangeError if there's no memory for it.
 */
export function makeContext(
  card: Card,
  e: Engine,
  space: Space | null,
  golden: Uint8Array | null,
  noStateCacheFix = false,
): Context {
  const { vram, ggtt } = card;
  const size = contextBytes(e);
  if (golden !== null && golden.length !== PAGE + e.state)
    throw new RangeError(`${e.name}: a first image of ${golden.length} bytes`);
  const block = vram.take(size, PAGE, `context ${e.name}`);
  let mapped: Mapped;
  try {
    vram.clear(block);
    mapped = ggtt.map(
      [{ at: block.at, size, system: false }],
      "cached",
      `context ${e.name}`,
    );
  } catch (error) {
    vram.give(block);
    throw error;
  }
  const words = vram.words(block);
  const part = (at: number, bytes: number): Uint32Array =>
    words.subarray(at / 4, (at + bytes) / 4);
  const c: Context = {
    engine: e,
    block,
    mapped,
    descriptor:
      mapped.at + STATUS_AT + DESC_VALID + (space === null ? 0 : DESC_SPACE),
    ring: part(0, RING_BYTES),
    numbers: part(STATE_AT + e.state, PAGE),
    state: part(STATE_AT, e.state),
    numbersAt: mapped.at + STATE_AT + e.state,
    tail: 0,
  };

  // It's put together here and copied once: video memory is slow to read.
  const s =
    golden === null
      ? emptyState(e)
      : new Uint32Array(golden.slice(PAGE).buffer);
  s[REG.start] = mapped.at;
  // (Pages but one, in bytes, and that it's there.)
  s[REG.ringControl] = RING_BYTES - PAGE + 1;
  s[REG.perContextBatch] = 0;
  s[REG.timestamp] = 0;
  s[REG.timestampUpper] = 0;
  if (space !== null) {
    s[REG.asid] = space.asid;
    const root = tableEntry(space.root);
    s[REG.rootUpper] = root.hi;
    s[REG.root] = root.lo;
  }
  pushRing(c, [MI_ARB_ON, MI_NOOP]);
  if (noStateCacheFix) pushRing(c, [...NO_STATE_CACHE_FIX, MI_NOOP]);
  // (They're read with the first job, for which the tail is told.)
  s[REG.head] = 0;
  s[REG.tail] = 0;
  c.state.set(s);
  card.regs.post();
  return c;
}

/** `words`, an even number of them, where the ring goes on; it begins again after its end. Nobody's told. */
export function pushRing(c: Context, words: readonly number[]): void {
  let i = c.tail / 4;
  for (const w of words) {
    c.ring[i] = w;
    i = (i + 1) % (RING_BYTES / 4);
  }
  c.tail = i * 4;
}
