// Video memory that's GuC's: its firmware, its log, its data (ads.ts), both
// rings (channel.ts), and a page for what's told or asked by address. It's
// taken once and stays taken: GuC, and the card for it, may write there
// until the next reset, so it's nobody else's again, whatever happens.
import type { GgttCache } from "../ggtt";
import { ArcError } from "../types";
import type { Block, Card, Mapped } from "../types";
import type { GucFile } from "./file";

/** A stretch of video memory that both sides see: its place there, its address in the GGTT, and its words for the CPU (slow to read). */
export type Shared = {
  readonly block: Block;
  readonly mapped: Mapped;
  readonly words: Uint32Array;
};

const PAGE = 4096;
export const pages = (bytes: number): number => Math.ceil(bytes / PAGE) * PAGE;

/** What the CPU wrote to video memory is there for GuC; not in the log. */
export const post = (card: Card): void =>
  card.regs.quietly(() => card.regs.post());
export const zero = (card: Card, s: Shared): void =>
  card.regs.quietly(() => card.vram.clear(s.block));

/** Zeroed. The TLB may not know of it until ggtt.settled(). `display`: uncached, for what the hardware itself writes; everything of GuC's own is `cached`. */
export function share(
  card: Card,
  bytes: number,
  what: string,
  cache: GgttCache = "cached",
  align = PAGE,
): Shared {
  const size = pages(bytes);
  const block = card.vram.take(size, align, what);
  card.regs.quietly(() => card.vram.clear(block));
  const mapped = card.ggtt.map(
    [{ at: block.at, size, system: false }],
    cache,
    what,
  );
  return { block, mapped, words: card.vram.words(block) };
}

// The log (xe/xe_guc_log.h, sizes without Linux's debugging): a page with the
// state of its three parts, 9 words each, in the order events, crash dump,
// capture; then the parts, in that order too.
export const LOG = {
  state: 0,
  stateWords: 9,
  events: 0x1000,
  crash: 0x11000,
  capture: 0x15000,
  size: 0x115000,
} as const;

export type GucMemory = {
  readonly firmware: Shared;
  readonly log: Shared;
  /** For the hardware's table and lists of keys: 64 KiB. */
  readonly page: Shared;
  /** ads.ts and channel.ts have theirs here once they've made them. */
  ads: Shared | null;
  faults: Shared | null;
  rings: Shared | null;
  /** What was said last, both ways, for dumpGuc. */
  readonly said: string[];
};

/** By card, so that whoever has only that can say what's known of a GuC that failed. */
const memories = new WeakMap<Card, GucMemory>();
export const memoryOf = (card: Card): GucMemory | null =>
  memories.get(card) ?? null;

/** The firmware put into video memory, with a look whether it arrived; and the rest that every load needs. */
export function makeMemory(card: Card, f: GucFile): GucMemory {
  const had = memories.get(card);
  if (had !== undefined) return had;
  const firmware = share(card, f.bytes.length, "GuC's firmware");
  card.vram.bytes(firmware.block).set(f.bytes);
  post(card);
  // Reading is slow, so not all of it: a word of each 1 KiB, and the last.
  const { words } = firmware;
  const last = (f.bytes.length >>> 2) - 1;
  let looked = 0;
  for (let i = 0; ; i = Math.min(i + 257, last)) {
    const b = f.bytes;
    const at = i * 4;
    const v =
      (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
    if (words[i] !== v)
      throw new ArcError(
        `GuC's firmware isn't in video memory as it was written: word ${i} is ${words[i].toString(16)}, not ${v.toString(16)}`,
      );
    looked++;
    if (i === last) break;
  }
  card.log.say(
    `firmware at ${firmware.block.at.toString(16)}, GGTT ${firmware.mapped.at.toString(16)}; ${looked} words read back right`,
  );
  const m: GucMemory = {
    firmware,
    log: share(card, LOG.size, "GuC's log"),
    page: share(card, 65536, "GuC's answers"),
    ads: null,
    faults: null,
    rings: null,
    said: [],
  };
  memories.set(card, m);
  return m;
}
