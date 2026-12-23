// How much of the display's buffer the plane and the pointer have, and how
// full it has to be (display/skl_watermark.c:1690). Arithmetic, but for
// reading the latencies. Linux has no separate watermarks for SAGV on a
// discrete card, so level 0 is worked out with SAGV's latency added, which
// is right whether that's on or off.
import type { Timing } from "@/hw/display/edid";
import { DISP_ARB_CTL2, MTL_LATENCY, MTL_LATENCY_SAGV } from "../regs";
import { ArcError } from "../types";
import type { Registers } from "../types";

/** How many levels a plane's registers have; those from 6 on have no latency, and are off. */
export const LEVELS = 8;

/** A watermark's registers' values, by level (0: that level's off), and blocks [first, end). */
export type Allocation = {
  readonly first: number;
  readonly end: number;
  readonly levels: readonly number[];
  /** The one for what comes after a level (WM_TRANS): 0 unless IPC is on. */
  readonly transition: number;
};
/** Nothing: a plane that's off. */
export const NO_ROOM: Allocation = {
  first: 0,
  end: 0,
  levels: [0, 0, 0, 0, 0, 0, 0, 0],
  transition: 0,
};
/** µs, by level; 0: there's no such level. `sagv`: more, for level 0. */
export type Latencies = {
  readonly levels: readonly number[];
  readonly sagv: number;
  /** Isochronous priority control is on, which goes by the transition watermark. */
  readonly ipc: boolean;
};

/** The pointer's side, pixels: what its watermarks are worked out for. */
export const POINTER = 256;
/** Bytes of a block. */
const BLOCK = 512;
/** The least a pointer gets where one pipe is lit: display/skl_watermark.c:669. */
const POINTER_BLOCKS = 32;
const MAX_LINES = 255;
const ENABLE = 0x80000000;

/** mtl_read_wm_latency and adjust_wm_latency (:3262, :3234). */
export function readLatencies(regs: Registers): Latencies {
  const raw: number[] = [];
  for (const r of MTL_LATENCY) {
    const v = regs.read(r);
    raw.push(v & 0x1fff, (v >>> 16) & 0x1fff);
  }
  return {
    levels: adjusted(raw),
    sagv: regs.read(MTL_LATENCY_SAGV) & 0x1fff,
    ipc: (regs.read(DISP_ARB_CTL2) & 8) !== 0,
  };
}

/** What the levels' latencies are, of what the registers say: none after the first that's 0, none less than the one before, and 6 µs more for a memory read where level 0 says 0. */
export function adjusted(raw: readonly number[]): number[] {
  const wm = Array.from({ length: LEVELS }, (_, i) => raw[i] ?? 0);
  let n = 1;
  while (n < LEVELS && wm[n] !== 0) n++;
  for (let i = n; i < LEVELS; i++) wm[i] = 0;
  for (let i = 1; i < n; i++) wm[i] = Math.max(wm[i]!, wm[i - 1]!);
  if (wm[0] === 0) for (let i = 0; i < n; i++) wm[i]! += 6;
  return wm;
}

type Level = { blocks: number; lines: number; need: number };
const fixed = (v: number): number => Math.ceil(v * 65536) / 65536;

/** skl_compute_plane_wm for a linear picture, 32 bits a pixel, that isn't scaled: one level after `before`, or null: it can't be. */
function level(
  t: Timing,
  width: number,
  latency: number,
  before: Level | null,
): Level | null {
  if (latency === 0) return null;
  const perLine = Math.ceil((width * 4) / BLOCK) + 1;
  const lineUs = Math.ceil((t.htotal * 1000) / t.clock);
  const selected =
    latency >= lineUs
      ? Math.ceil((latency * t.clock) / (t.htotal * 1000)) * perLine
      : fixed((latency * t.clock * 4) / (1000 * BLOCK)) + 1;
  const blocks = Math.max(
    Math.ceil(selected) + 1,
    perLine,
    before?.blocks ?? 0,
  );
  const lines = Math.max(Math.ceil(selected / perLine), before?.lines ?? 0);
  if (lines > MAX_LINES) return null;
  return { blocks, lines, need: blocks + Math.ceil(blocks / 10) + 1 };
}

/** All of them, for a picture that wide. */
function levels(t: Timing, width: number, l: Latencies): (Level | null)[] {
  const out: (Level | null)[] = [];
  let before: Level | null = null;
  for (let i = 0; i < LEVELS; i++) {
    const us = l.levels[i] ?? 0;
    let now: Level | null = level(t, width, us, before);
    // tgl_compute_sagv_wm (:1970): not less than without it, which it can be,
    // as longer latencies are worked out in whole lines.
    if (i === 0 && us > 0 && l.sagv > 0)
      now = level(t, width, us + l.sagv, now);
    out.push(now);
    before = now ?? before;
  }
  return out;
}

/** The registers' values, where there are `size` blocks. */
function values(
  l: readonly (Level | null)[],
  size: number,
  ipc: boolean,
): Pick<Allocation, "levels" | "transition"> {
  const of = (w: Level | null): number =>
    w !== null && w.need <= size ? ENABLE + w.lines * 16384 + w.blocks : 0;
  // skl_compute_transition_wm (:1989).
  const after = l[0] === null ? 0 : l[0]!.blocks - 1 + 14 + 1;
  return {
    levels: l.map(of),
    transition:
      ipc && l[0] !== null && Math.max(l[0]!.need, after + 1) <= size
        ? ENABLE + after
        : 0,
  };
}

/**
 * [first, end), as much as the firmware's plane had, between the plane and a
 * pointer of 256 pixels, which gets its part at the end (32 blocks at
 * least). They never overlap: the display may hang if they do for a frame,
 * so the plane is made smaller first, two vblanks go by, and only then the
 * pointer gets the rest (cursor.ts). An ArcError if there isn't enough for
 * level 0 of both.
 */
export function allocate(
  t: Timing,
  width: number,
  latencies: Latencies,
  first: number,
  end: number,
): { plane: Allocation; pointer: Allocation } {
  const p = levels(t, POINTER, latencies);
  const q = levels(t, width, latencies);
  const size = Math.max(POINTER_BLOCKS, ...p.map((w) => w?.need ?? 0));
  const split = end - size;
  const [most, least] = [split - first, q[0]?.need ?? Infinity];
  if (p[0] === null || !(least <= most))
    throw new ArcError(
      `the display's buffer is too small: blocks ${first} to ${end - 1}, of which the pointer needs ${size} and the picture ${least}`,
    );
  return {
    plane: { first, end: split, ...values(q, most, latencies.ipc) },
    pointer: { first: split, end, ...values(p, size, latencies.ipc) },
  };
}

/** The picture alone: all of [first, end). */
export function allocateWhole(
  t: Timing,
  width: number,
  latencies: Latencies,
  first: number,
  end: number,
): Allocation {
  const q = levels(t, width, latencies);
  if (!((q[0]?.need ?? Infinity) <= end - first))
    throw new ArcError(
      `the display's buffer is too small: blocks ${first} to ${end - 1}, of which the picture needs ${q[0]?.need ?? "more than there can be"}`,
    );
  return { first, end, ...values(q, end - first, latencies.ipc) };
}

/** PLANE_BUF_CFG's and CUR_BUF_CFG's value. */
export const bufferConfig = (a: Allocation): number =>
  a.end === 0 ? 0 : (a.end - 1) * 65536 + a.first;

/** WM_LINETIME's value: skl_linetime_wm, display/intel_display.c:4277. */
export function lineTime(t: Timing): number {
  return Math.min(0x1ff, Math.ceil((t.htotal * 8000) / t.clock));
}
