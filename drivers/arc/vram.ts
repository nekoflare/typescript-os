// Video memory: who has what of it, and the CPU's way to it, BAR 2. Its last
// part isn't anybody's: compression's state, the GGTT's entries, stolen
// memory and WOPCM are there, so nothing at or above `limit` is given out,
// mapped or written. What's given out isn't moved, and there's no swapping:
// when it's full, it's full.
import { deviceMemory } from "jsos:intrinsics";
import { Ranges } from "./ranges";
import { ArcError } from "./types";
import type { Block, Facts, Registers } from "./types";

export interface Vram {
  /** Bytes there are for the driver, from 0 on. */
  readonly limit: number;
  /** Less from now on (a multiple of 2 MiB): throws, with nothing changed, if something's above. Never more again. */
  lower(limit: number): void;
  /**
   * What's somebody else's already: the firmware's picture, for as long as
   * the machine's on. Throws if any of it was given out before. What of it
   * is above `limit` nobody gets anyway.
   */
  reserve(at: number, size: number, what: string): Block;
  /**
   * Whole 4 KiB pages; a RangeError if there's no such stretch. `align` is a
   * power of two; 2 MiB and more begin at a multiple of 2 MiB whatever it
   * says, as big pages (space.ts) need that. What's in it is what was: see
   * clear(), and queue.ts for programs'.
   */
  take(size: number, align: number, what: string): Block;
  /** Only once nothing the card does can reach it (space.ts). The views bytes() gave of it are of no use from then on. */
  give(b: Block): void;
  /** Its bytes through BAR 2, write-combined, mapped when they're first asked for. Slow to read: nothing big is. */
  bytes(b: Block): Uint8Array;
  words(b: Block): Uint32Array;
  /** Zeroes by the CPU, and post(). For the driver's own, which are never compressed; programs' are cleared by the copy engine, which resets compression's state with them (xe/xe_migrate.c:407). */
  clear(b: Block): void;
  readonly free: number;
}

const PAGE = 4096;
const MIB_2 = 2 ** 21;
const hex = (n: number): string => `0x${n.toString(16)}`;

/** Compression's state is that much of all there is: xe/xe_vram.c:78. */
export const ccsSize = (vram: number): number => vram / 512;

/**
 * `limit` is GSMBASE - size / 512 (compression's state, if there's no gap),
 * rounded down to 256 MiB: 0x2f0000000 on this card. It isn't raised when
 * the true base is known (0x2fb800000, step `ccs`): 184 MiB less, and
 * nothing that was right is wrong then.
 *
 * The firmware's picture isn't known here: whoever makes this reserves it
 * before anything's taken.
 */
export function makeVram(facts: Omit<Facts, "boot">, regs: Registers): Vram {
  let limit = Math.floor((facts.gsm - ccsSize(facts.vram)) / 2 ** 28) * 2 ** 28;
  if (!(limit > 0 && limit <= facts.gsm && limit <= facts.bar2.size))
    throw new ArcError(
      `video memory: GSMBASE ${hex(facts.gsm)} of ${hex(facts.vram)}, BAR 2 has ${hex(facts.bar2.size)}`,
    );
  const ranges = new Ranges(0, limit);
  /** Who has what, with the view of it once there's one. */
  const blocks = new Map<Block, Uint8Array | null>();
  /** Those of them that are somebody else's. */
  const reserved = new Set<Block>();
  const mine = (b: Block): Uint8Array | null => {
    const view = blocks.get(b);
    if (view === undefined)
      throw new Error(`arc: ${b.what} at ${hex(b.at)} isn't anybody's`);
    return view;
  };

  const vram: Vram = {
    get limit() {
      return limit;
    },
    get free() {
      return ranges.free;
    },
    lower(to) {
      if (!(to > 0 && to % MIB_2 === 0))
        throw new ArcError(`video memory can't end at ${hex(to)}`);
      if (to >= limit) return;
      if (!ranges.has(to, limit)) {
        const above = [...blocks.keys()].find((b) => b.at + b.size > to);
        throw new ArcError(
          `video memory ends at ${hex(to)}, and ${above?.what ?? "something"} is above`,
        );
      }
      ranges.cut(to, limit);
      limit = to;
    },
    reserve(at, size, what) {
      const from = Math.floor(at / PAGE) * PAGE;
      const end = Math.ceil((at + size) / PAGE) * PAGE;
      if (!(from >= 0 && end > from && end <= facts.vram))
        throw new ArcError(`${what}: no video memory at ${hex(at)}`);
      if (!ranges.has(Math.min(from, limit), Math.min(end, limit)))
        throw new ArcError(`${what}: ${hex(at)} was given out already`);
      ranges.cut(from, end);
      const b = { at: from, size: end - from, what };
      blocks.set(b, null);
      reserved.add(b);
      return b;
    },
    take(size, align, what) {
      const pages = Math.ceil(size / PAGE) * PAGE;
      let a = Math.max(align, PAGE);
      if (!(pages > 0 && Number.isInteger(Math.log2(a))))
        throw new Error(`arc: ${what}: ${size} bytes, aligned to ${align}?`);
      if (pages >= MIB_2) a = Math.max(a, MIB_2);
      const at = ranges.take(pages, a);
      if (at < 0)
        throw new RangeError(
          `${what}: no ${hex(pages)} bytes of video memory (${hex(ranges.free)} free)`,
        );
      const b = { at, size: pages, what };
      blocks.set(b, null);
      return b;
    },
    give(b) {
      mine(b);
      if (reserved.has(b))
        throw new Error(`arc: ${b.what} isn't the driver's to give`);
      blocks.delete(b);
      ranges.give(b.at, b.at + b.size);
    },
    bytes(b) {
      const have = mine(b);
      if (regs.gone) throw new ArcError("the card is gone", true);
      if (have !== null) return have;
      if (b.at + b.size > limit)
        throw new ArcError(`${b.what} at ${hex(b.at)} isn't the driver's`);
      const view = deviceMemory(facts.bar2.address + b.at, b.size);
      if (view === undefined)
        throw new ArcError(
          `${b.what}: video memory at ${hex(b.at)} is mapped another way already`,
        );
      blocks.set(b, view);
      return view;
    },
    words(b) {
      const u8 = vram.bytes(b);
      return new Uint32Array(u8.buffer, u8.byteOffset, b.size / 4);
    },
    clear(b) {
      vram.bytes(b).fill(0);
      regs.post();
    },
  };
  return vram;
}
