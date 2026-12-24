// Plane 1, which shows the screen (display/skl_universal_plane.c): written in
// two parts, what waits for PLANE_SURF and what arms, the second together()
// and well before a vblank.
import { timeNow } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
import {
  PIPEDSL,
  PIPE_FRMCOUNT,
  PLANE_BUF_CFG,
  PLANE_COLOR_CTL,
  PLANE_CTL,
  PLANE_CUS_CTL,
  PLANE_KEYMAX,
  PLANE_KEYMSK,
  PLANE_KEYVAL,
  PLANE_OFFSET,
  PLANE_POS,
  PLANE_SIZE,
  PLANE_STRIDE,
  PLANE_SURF,
  PLANE_SURFLIVE,
  PLANE_WM,
  PLANE_WM_TRANS,
  TRANS_VTOTAL,
} from "../regs";
import type { Reg } from "../regs";
import { ArcError } from "../types";
import type { Card } from "../types";
import type { Surface } from "./display";
import { NO_ROOM, bufferConfig } from "./watermarks";
import type { Allocation } from "./watermarks";

/** PLANE_CTL's for a picture of ours: on, XRGB8888, linear. */
export const SHOW = 0x84000000;
/** PLANE_COLOR_CTL's: no gamma of its own, no alpha (glk_plane_color_ctl, :1226). */
const COLOR = 0x2000;
/** PLANE_KEYMAX's upper byte: the plane's alpha (skl_plane_keymax, :1357). */
const OPAQUE = 0xff000000;

/** PLANE_SIZE's, and the like. */
const both = (upper: number, lower: number): number => upper * 65536 + lower;

/** What it shows of `s`, as registers' values. */
export const planeStride = (s: Pick<Surface, "stride">): number =>
  s.stride / 64;
export const planeSize = (s: Pick<Surface, "width" | "height">): number =>
  both(s.height - 1, s.width - 1);

/** Its part of the display's buffer; from the next PLANE_SURF on. */
function giveRoom(card: Card, pipe: number, a: Allocation): void {
  const { regs } = card;
  PLANE_WM.forEach((l, i) => regs.write(l[pipe]!, a.levels[i] ?? 0));
  regs.write(PLANE_WM_TRANS[pipe]!, a.transition);
  regs.write(PLANE_BUF_CFG[pipe]!, bufferConfig(a));
}

/** The writes that arm what was written before, in time for one frame. */
function arm(card: Card, pipe: number, control: number, surface: number): void {
  const { regs } = card;
  const [c, s] = [PLANE_CTL[pipe]!, PLANE_SURF[pipe]!];
  // (Before the wait: the log's lines take time, too.)
  card.log.say(`arming ${c.name} and ${s.name}`);
  beforeVblank(card, pipe);
  regs.together(() => {
    regs.write(c, control);
    regs.write(s, surface);
  });
}

/** All of the plane's registers (icl_plane_update_noarm and _arm, :1500), for `s` with that much of the display's buffer; PLANE_SURF last. */
export function programPlane(
  card: Card,
  pipe: number,
  s: Surface,
  a: Allocation,
): void {
  if (s.stride % 64 !== 0 || s.stride / 64 > 0xfff || s.mapped.at % 4096 !== 0)
    throw new ArcError(
      `a surface with ${s.stride} bytes a row, at ${s.mapped.at}, can't be shown`,
    );
  const { regs } = card;
  const w = (list: readonly Reg[], v: number): void =>
    regs.write(list[pipe]!, v);
  w(PLANE_STRIDE, planeStride(s));
  w(PLANE_POS, 0);
  w(PLANE_SIZE, planeSize(s));
  w(PLANE_KEYVAL, 0);
  w(PLANE_KEYMSK, 0);
  w(PLANE_KEYMAX, OPAQUE);
  w(PLANE_OFFSET, 0);
  w(PLANE_CUS_CTL, 0);
  w(PLANE_COLOR_CTL, COLOR);
  giveRoom(card, pipe, a);
  arm(card, pipe, SHOW, s.mapped.at);
}

/** Another picture of the same size and kind as the plane's, from the next vblank on, and not a word of it in the log: it's done for each frame. */
export function flipPlane(
  card: Card,
  pipe: number,
  s: Pick<Surface, "stride" | "mapped">,
): void {
  const { regs } = card;
  const [c, a] = [PLANE_CTL[pipe]!, PLANE_SURF[pipe]!];
  regs.quietly(() => {
    // (It waits for PLANE_SURF, as those do.)
    regs.write(PLANE_STRIDE[pipe]!, planeStride(s));
    beforeVblank(card, pipe);
    regs.together(() => {
      regs.write(c, SHOW);
      regs.write(a, s.mapped.at);
    });
  });
}
/** What's scanned out now. */
export const live = (card: Card, pipe: number): number =>
  card.regs.quietly(
    () => card.regs.read(PLANE_SURFLIVE[pipe]!) & 0xfffff000,
  ) >>> 0;

/** Off, and its part of the display's buffer given back, from the next vblank on (icl_plane_disable_arm, :912). */
export function hidePlane(card: Card, pipe: number): void {
  card.regs.write(PLANE_CUS_CTL[pipe]!, 0);
  giveRoom(card, pipe, NO_ROOM);
  arm(card, pipe, 0, 0);
}

/** Waits until PLANE_SURFLIVE is `surface`, 100 ms at most. */
export async function shown(
  card: Card,
  pipe: number,
  surface: number,
): Promise<void> {
  await card.regs.wait(PLANE_SURFLIVE[pipe]!, 0xfffff000, surface, 100);
}

/** registers.ts' wait(); with `anyway`, what doesn't come in time is told and passed over, as Linux does while it sets a mode. */
export async function waitFor(
  card: Card,
  anyway: boolean,
  r: Reg,
  mask: number,
  value: number,
  ms: number,
): Promise<void> {
  try {
    await card.regs.wait(r, mask, value, ms);
  } catch (e) {
    if (!anyway || !(e instanceof ArcError) || card.regs.gone) throw e;
    card.log.say(`${e.message}. On, all the same`);
  }
}

/** How many frames were shown (PIPE_FRMCOUNT): one more from each vblank on. */
export const frames = (card: Card, pipe: number): number =>
  card.regs.quietly(() => card.regs.read(PIPE_FRMCOUNT[pipe]!));

/** `n` vblanks go by (PIPE_FRMCOUNT), or 100 ms for each: then it throws. */
export async function vblanks(
  card: Card,
  pipe: number,
  n: number,
): Promise<void> {
  const from = frames(card, pipe);
  const start = timeNow();
  for (;;) {
    const went = (frames(card, pipe) - from + 2 ** 32) % 2 ** 32;
    if (went >= n) return;
    if (timeNow() - start > n * 100)
      throw new ArcError(
        `${went} of ${n} frames went by in ${n * 100} ms: the pipe stands still`,
      );
    await sleep(1);
  }
}

/** The line that's shown: it counts from the last one's end (display/intel_vblank.c:229). */
export const line = (card: Card, pipe: number, total: number): number =>
  ((card.regs.read(PIPEDSL[pipe]!) & 0xfffff) + 1) % total;

/**
 * Whether PIPEDSL is far enough from the vblank for a few writes (2 % of a
 * frame, 330 µs at 60 Hz, where Linux takes 100); else waits (spins) until
 * it's begun. Where the lines stand still it returns after 5 ms: nothing is
 * shown then that could tear.
 */
export function beforeVblank(card: Card, pipe: number): void {
  const { regs } = card;
  regs.quietly(() => {
    const v = regs.read(TRANS_VTOTAL[pipe]!);
    const total = Math.floor(v / 65536) + 1;
    const blank = (v % 65536) + 1;
    const near = blank - Math.max(4, Math.ceil(total / 50));
    const start = timeNow();
    for (;;) {
      const at = line(card, pipe, total);
      if (at < near || at >= blank || timeNow() - start > 5) return;
    }
  });
}
