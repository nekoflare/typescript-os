// The card's registers, as data: each one's name and offset in BAR 0, who may
// write it and what of it, what has to be on for it to be there, and where
// Linux's driver has it from. They're defined in the files next to this one
// (index.ts has them all); ../registers.ts reads and writes them, and nothing
// else does, so a register that isn't here can't be touched, and one that
// doesn't say so can't be written.
//
// `from` is a file of Linux's (v7.3) and a line: xe/ is drivers/gpu/drm/xe/,
// display/ is drivers/gpu/drm/i915/display/. Where the register is of a kind
// (PLANE_SURF of each pipe), it's the first one's line.
//
// This runs in node, too (the build, the tests): nothing of the kernel's is
// imported in this folder.
import type { Level } from "../types";

/** What has to be awake for a register to be there: nothing of the GT, or its GT or its render forcewake domain. */
export type Domain = "nothing" | "gt" | "render";

export type Reg = {
  readonly name: string;
  /** Its offset in BAR 0, a multiple of 4. */
  readonly at: number;
  /** The first level that may write it; null: nobody, ever. */
  readonly write: Level | null;
  /** The bits of it that may be changed: write() needs all 32 of them, modify() and masked() any. */
  readonly bits: number;
  /** The only values that may be written, where there are but a few; null: any (of `bits`). */
  readonly only: readonly number[] | null;
  /** It can't be written, and 0 is written to it all the same, to push out what was written before (drain()): nothing else ever is. */
  readonly drain: boolean;
  /** The upper 16 bits say which of the lower 16 a write changes (masked()). */
  readonly masked: boolean;
  /** 64 bits, the upper half at `at` + 4 (read64()). */
  readonly wide: boolean;
  /** There are several, one for each slice, node or core: read by steering to one, written all at once ("MCR"). */
  readonly steered: boolean;
  readonly needs: Domain;
  /** Reading it changes something: it's never read for the log. */
  readonly touchy: boolean;
  /** "xe/regs/xe_gt_regs.h:375" */
  readonly from: string;
};

/** All 32 bits, for `bits`. */
export const ALL = 0xffffffff;

const defined = new Map<number, Reg>();
/** Every register there is for the driver, by its offset. */
export const table: ReadonlyMap<number, Reg> = defined;

/** Defines a register; what `o` doesn't say is that nobody writes it, and that it needs nothing. Throws if it makes no sense, or if there's one at that offset. */
export function reg(
  name: string,
  at: number,
  from: string,
  o: Partial<Omit<Reg, "name" | "at" | "from">> = {},
): Reg {
  const r: Reg = {
    name,
    at,
    from,
    write: null,
    bits: 0,
    only: null,
    drain: false,
    masked: false,
    wide: false,
    steered: false,
    needs: "nothing",
    touchy: false,
    ...o,
  };
  const wrong = (why: string): never => {
    throw new Error(`register ${name} (0x${at.toString(16)}): ${why}`);
  };
  if (!(at >= 0 && at < 0x400000 && at % 4 === 0)) wrong("no such offset");
  if (defined.has(at)) wrong(`${defined.get(at)!.name} is there`);
  if (r.write === null) {
    if (r.bits !== 0 || r.only !== null || r.drain) wrong("who writes it?");
  } else if (r.drain !== (r.bits === 0)) wrong("which bits?");
  if (r.write === "look") wrong("nothing's written at `look`");
  if (r.masked && r.bits > 0xffff) wrong("the upper bits are the mask");
  if (r.wide && r.write !== null) wrong("64-bit ones are only read");
  defined.set(at, r);
  return r;
}

/** `count` of a kind, `step` bytes apart: # in the name is which, from 0 on or as `names` says. */
export function each(
  name: string,
  at: number,
  step: number,
  count: number,
  from: string,
  o: Partial<Omit<Reg, "name" | "at" | "from">> = {},
  names?: readonly string[],
): readonly Reg[] {
  return Array.from({ length: count }, (_, i) =>
    reg(name.replace("#", names?.[i] ?? String(i)), at + i * step, from, o),
  );
}
