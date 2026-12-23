// The global page table: one flat table of 1M entries of 8 bytes, in BAR 0
// from 8 MiB on, for the addresses the display, GuC and the engines' own
// structures are at. The driver has 8 MiB to 0xfee00000 of it, as GuC can't
// reach the rest (xe/xe_ggtt.c:49, xe/xe_wopcm.c:182), less what the
// firmware's picture is mapped by: those entries are never written, in the
// function that writes entries itself, whoever asks.
import { mapPhys, physRead, physWrite64 } from "jsos:intrinsics";
import { Ranges } from "./ranges";
import { GMD_ID, VF_CAP_REG } from "./regs";
import { ArcError } from "./types";
import type {
  Block,
  Facts,
  Halves,
  Log,
  Mapped,
  Piece,
  Registers,
} from "./types";
import type { Vram } from "./vram";

export const GGTT_START = 0x00800000;
/** GUC_GGTT_TOP: xe/regs/xe_gtt_defs.h:19. */
export const GGTT_END = 0xfee00000;
/** An entry's: it's there, and it's of video memory. */
export const PTE_PRESENT = 1;
export const PTE_VRAM = 2;
/** Its PAT index, 0 to 3, in the upper half: bits 53:52. */
export const ptePat = (index: number): number => index * 0x100000;

/**
 * What's behind a mapping's cache index:
 * - `display`: uncached (PAT 3). Before there's a PAT of ours (`gpu`), the
 *   bits the firmware's own entries have (BootPicture.flags);
 * - `cached` (PAT 2): what the card reads of video memory (GuC's, contexts,
 *   rings);
 * - `system` (PAT 2, no PTE_VRAM): the machine's memory, coherent.
 * The last two only once there's a PAT of ours.
 */
export type GgttCache = "display" | "cached" | "system";

export interface Ggtt {
  /** The entry of the page at that address. Of any page: it's how the firmware's are looked at. */
  peek(at: number): Halves;
  /** The pages there are somebody else's, and are never written. (The firmware's picture's are from the start.) */
  keep(at: number, size: number, what: string): void;
  /**
   * Maps the pieces one after another at addresses nothing's at: each entry
   * by one 64-bit store (physWrite64), GMD_ID drained after every 1100 and at
   * the end (Wa_22019338487), VF_CAP_REG read, and the TLB told if it can be.
   * Reads some of them back. One line in the log for each range. A
   * RangeError, with nothing changed, if there are no such addresses.
   *
   * The TLB may have what the addresses led to before (the scratch page)
   * until settled(): that's waited for before the card's told of them.
   */
  map(
    pieces: readonly Piece[],
    cache: GgttCache,
    what: string,
    align?: number,
  ): Mapped;
  /**
   * Its entries lead to the scratch page (or nowhere, before there's one),
   * and it's done when the TLB has forgotten them: only then may what was
   * mapped be given back. If it rejects, that's never, and the addresses
   * stay taken, too.
   */
  unmap(m: Mapped): Promise<void>;
  /** Step `scratch`: every entry that's the driver's and unused leads to a page of zeroes, so that a stray read is harmless. */
  fillScratch(): void;
  /** Once all that the TLB was told so far has been answered. */
  settled(): Promise<void>;
  /** There's a PAT of ours (cache.ts programCaches sets it). */
  patReady: boolean;
  /**
   * How the TLB is told: nobody can before `wake`; by registers from then on
   * (cache.ts invalidateDirectly); by GuC (guc/ invalidate) once that hears.
   * The display's own reads don't go through it.
   */
  invalidate: (() => Promise<void>) | null;
}

const PAGE = 4096;
const TWO_32 = 2 ** 32;
/** Where the entries are in BAR 0, and how many bytes: xe/xe_ggtt.c:422. */
const ENTRIES_AT = 0x800000;
const ENTRIES_BYTES = 0x800000;
/** Wa_22019338487: xe/xe_ggtt.c:189. */
const WRITES_TO_DRAIN = 1100;
/** Of an entry, what has to read back as it was written: 51:12 and 53:52 of it, and what it is. */
const LOWER = 0xfffff003;
const UPPER = 0x003fffff;

const hex = (n: number): string => `0x${n.toString(16)}`;
const entry = (e: Halves): string =>
  (e.hi >>> 0).toString(16).padStart(8, "0") +
  "_" +
  (e.lo >>> 0).toString(16).padStart(8, "0");

export function makeGgtt(
  facts: Facts,
  regs: Registers,
  vram: Vram,
  log: Log,
): Ggtt {
  const ranges = new Ranges(GGTT_START, GGTT_END);
  const kept: { at: number; end: number; what: string }[] = [];
  const live = new Set<Mapped>();
  mapEntries(facts.bar0);
  let scratch: Block | null = null;
  let settled: Promise<void> = Promise.resolve();
  /** Entries written since the last drain. */
  let written = 0;

  /** The only thing that writes an entry. */
  const store = (at: number, lo: number, hi: number): void => {
    if (!(at >= GGTT_START && at < GGTT_END && at % PAGE === 0))
      throw new ArcError(`the GGTT's entry of ${hex(at)} isn't the driver's`);
    for (const k of kept)
      if (at >= k.at && at < k.end)
        throw new ArcError(`the GGTT's entry of ${hex(at)} is ${k.what}`);
    physWrite64(facts.bar0 + ENTRIES_AT + (at / PAGE) * 8, lo >>> 0, hi >>> 0);
    if (++written === WRITES_TO_DRAIN) drain();
  };
  const drain = (): void => {
    regs.drain(GMD_ID);
    written = 0;
  };
  /** The entries that were written are there for the card (xe/xe_ggtt.c:577). */
  const tell = (): Promise<void> => {
    regs.quietly(() => {
      drain();
      regs.read(VF_CAP_REG);
    });
    if (ggtt.invalidate === null) return Promise.resolve();
    const told = ggtt.invalidate();
    settled = Promise.all([settled, told]).then(() => {});
    settled.catch(() => {}); // whoever waits for it hears of it
    return told;
  };
  const empty = (): Halves =>
    scratch === null
      ? { lo: 0, hi: 0 }
      : leaf(scratch.at, PTE_PRESENT | PTE_VRAM, ptePat(2));
  const leaf = (at: number, lo: number, hi: number): Halves => ({
    lo: ((at % TWO_32) + lo) >>> 0,
    hi: (Math.floor(at / TWO_32) | hi) >>> 0,
  });
  /** The first, the last and one in between of what was written from `at` on. */
  const check = (
    at: number,
    pages: number,
    want: (page: number) => Halves,
    what: string,
  ): void => {
    for (const i of new Set([0, pages >> 1, pages - 1])) {
      const e = ggtt.peek(at + i * PAGE);
      const w = want(i);
      if (((e.lo ^ w.lo) & LOWER) !== 0 || ((e.hi ^ w.hi) & UPPER) !== 0)
        throw new ArcError(
          `${what}: the GGTT's entry of ${hex(at + i * PAGE)} reads ${entry(e)}, not ${entry(w)}`,
          regs.gone,
        );
    }
  };

  const ggtt: Ggtt = {
    invalidate: null,
    patReady: false,
    settled: () => settled,
    peek: (at) => readEntry(facts.bar0, at),
    keep(at, size, what) {
      const from = Math.floor(at / PAGE) * PAGE;
      const end = Math.ceil((at + size) / PAGE) * PAGE;
      if (!(from >= 0 && end > from && end <= TWO_32))
        throw new ArcError(
          `${what}: ${hex(at)} isn't an address of the GGTT's`,
        );
      for (const m of live)
        if (m.at < end && from < m.at + m.size)
          throw new ArcError(`${what}: ${hex(at)} was given out already`);
      kept.push({ at: from, end, what });
      ranges.cut(from, end);
    },
    map(pieces, cache, what, align = PAGE) {
      if (cache !== "display" && !ggtt.patReady)
        throw new ArcError(`${what}: mapped before there's a PAT`);
      let size = 0;
      for (const p of pieces) {
        if (
          p.system !== (cache === "system") ||
          !(p.at >= 0 && p.size > 0 && p.at % PAGE === 0) ||
          p.size % PAGE !== 0 ||
          p.at + p.size > (p.system ? 2 ** 46 : vram.limit)
        )
          throw new ArcError(
            `${what}: ${hex(p.size)} bytes at ${hex(p.at)} of ${p.system ? "the machine's" : "video"} memory can't be mapped as ${cache}`,
          );
        size += p.size;
      }
      if (size === 0) throw new ArcError(`${what}: nothing to map`);
      const flags =
        cache === "display"
          ? ggtt.patReady
            ? { lo: PTE_PRESENT | PTE_VRAM, hi: ptePat(3) }
            : facts.boot.flags
          : {
              lo: cache === "system" ? PTE_PRESENT : PTE_PRESENT | PTE_VRAM,
              hi: ptePat(2),
            };
      const at = ranges.take(size, Math.max(align, PAGE));
      if (at < 0)
        throw new RangeError(`${what}: no ${hex(size)} addresses in the GGTT`);
      const m: Mapped = { at, size };
      live.add(m);
      const first = leaf(pieces[0]!.at, flags.lo, flags.hi);
      log.say(
        `ggtt ${hex(at)} + ${hex(size)} ${what}: ${entry(ggtt.peek(at))} > ${entry(first)}${pieces.length > 1 ? `, ${pieces.length} pieces` : ""}`,
      );
      regs.quietly(() => {
        let to = at;
        for (const p of pieces)
          for (let o = 0; o < p.size; o += PAGE, to += PAGE) {
            const e = leaf(p.at + o, flags.lo, flags.hi);
            store(to, e.lo, e.hi);
          }
      });
      void tell().catch(() => {}); // settled() says it
      check(
        at,
        size / PAGE,
        (page) => {
          let o = page * PAGE;
          let k = 0;
          while (o >= pieces[k]!.size) o -= pieces[k++]!.size;
          return leaf(pieces[k]!.at + o, flags.lo, flags.hi);
        },
        what,
      );
      return m;
    },
    async unmap(m) {
      if (!live.delete(m))
        throw new Error(`arc: nothing's mapped at ${hex(m.at)}`);
      const e = empty();
      regs.quietly(() => {
        for (let o = 0; o < m.size; o += PAGE) store(m.at + o, e.lo, e.hi);
      });
      await tell();
      ranges.give(m.at, m.at + m.size);
    },
    fillScratch() {
      if (scratch !== null) return;
      if (!ggtt.patReady)
        throw new ArcError("the GGTT's scratch page before there's a PAT");
      const page = vram.take(PAGE, PAGE, "the GGTT's scratch page");
      vram.clear(page);
      scratch = page;
      const e = empty();
      let pages = 0;
      regs.quietly(() => {
        ranges.each((from, end) => {
          for (let at = from; at < end; at += PAGE, pages++)
            store(at, e.lo, e.hi);
        });
      });
      void tell().catch(() => {});
      ranges.each((from, end) =>
        check(from, (end - from) / PAGE, () => e, "scratch"),
      );
      log.say(`ggtt: ${pages} unused entries > ${entry(e)}`);
    },
  };
  ggtt.keep(facts.boot.surface, facts.boot.size, "the firmware's picture's");
  return ggtt;
}

/** The BAR 0 whose entries the CPU can reach. */
let mapped = -1;
function mapEntries(bar0: number): void {
  if (mapped === bar0) return;
  mapPhys(bar0 + ENTRIES_AT, ENTRIES_BYTES, true);
  mapped = bar0;
}

/** An entry, as makeGgtt's peek gives it, for whoever has no Ggtt yet (step `proof`): a plain read of BAR 0. */
export function readEntry(bar0: number, at: number): Halves {
  if (!(at >= 0 && at < TWO_32))
    throw new ArcError(`${hex(at)} isn't an address of the GGTT's`);
  mapEntries(bar0);
  const e = bar0 + ENTRIES_AT + Math.floor(at / PAGE) * 8;
  return { lo: physRead(e, 32), hi: physRead(e + 4, 32) };
}
