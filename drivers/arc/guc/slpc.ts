// The GT's clock, by GuC (SLPC: xe/xe_guc_pc.c). Without it the GT stays at
// the clock the firmware left. Only with arc.slpc=on, which GuC has to be
// started with.
//
// Nothing here goes beyond what the fuses say the card may do, RPn to RP0,
// and nobody can ask it to: GuC's own setting for the highest clock is
// lowered, never raised, and the "overclocking" parameters it has (14, 15)
// aren't known here.
import { timeNow } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
import { MTL_GT_RPE_FREQUENCY, MTL_RP_STATE_CAP } from "../regs";
import { ArcError } from "../types";
import type { Card } from "../types";
import type { Guc } from "./guc";
import { mhz, rawClock } from "./load";
import { post, share } from "./memory";

/** The page both sides have (xe/abi/guc_actions_slpc_abi.h), in words: its size, its state, and the clocks (7:0 the highest, 15:8 the lowest, in 50/3 MHz). */
const BYTES = 8192;
const SIZE = 0;
const STATE = 1;
const CLOCKS = 132 / 4;
const RUNNING = 3;

const PC_REQUEST = 0x3003;
/** What's asked: 15:8, and how many words go with it. */
const RESET = 0x0002;
const QUERY = 0x0502;
const SET = 0x0602;
/** Parameters. */
const LOWEST = 6;
const HIGHEST = 7;
/** 1: the lowest clock is what's said, though a higher one would be more efficient. */
const IGNORE_EFFICIENT = 28;

/** Linux's lowest on this card (14022085890, xe/xe_guc_pc.c:957). */
const LOWEST_MHZ = 1200;
/** The highest at which the L2 may be written back (22019338487, BMG_MERT_FLUSH_FREQ_CAP). Linux lowers the clock to it around each time; here that's done whenever something's drawn by the CPU, so it's never higher. */
const HIGHEST_MHZ = 2600;

/** What it's to be, in MHz, of what the fuses say (50/3 MHz each); throws if that's nothing to go by. */
export function clockRange(
  rpn: number,
  rp0: number,
): { lowest: number; highest: number } {
  if (rpn < 1 || rp0 < rpn || rp0 > 255)
    throw new ArcError(`the fuses' clocks make no sense: ${rpn} to ${rp0}`);
  const highest = Math.min(rp0, Math.max(rpn, rawClock(HIGHEST_MHZ)));
  const lowest = Math.min(highest, Math.max(rpn, rawClock(LOWEST_MHZ)));
  return { lowest: mhz(lowest), highest: mhz(highest) };
}

/**
 * Step `slpc`, right after `guc` and before any job: its highest clock is set
 * first, as its own default may be above what the fuses allow
 * (pc_adjust_freq_bounds says so), to RP0 or 2600 MHz, its lowest to 1200
 * MHz, within RPn and RP0. Nothing outside those two is ever asked for. If
 * any of it fails, GuC is reset and loaded without SLPC, and that's thrown:
 * an unknown highest clock isn't lived with.
 */
export async function startSlpc(card: Card, g: Guc): Promise<void> {
  try {
    await g.trying(() => start(card, g));
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    card.log.say(`no SLPC: ${why}; GuC is loaded again, without it`);
    await g.reload(false);
    throw new ArcError(`${why}. GuC runs without it`, card.regs.gone);
  }
}

async function start(card: Card, g: Guc): Promise<void> {
  const { regs, log } = card;
  const cap = regs.read(MTL_RP_STATE_CAP);
  const [rp0, rpn] = [cap & 0x1ff, (cap >>> 16) & 0x1ff];
  const { lowest, highest } = clockRange(rpn, rp0);
  const efficient = mhz(regs.read(MTL_GT_RPE_FREQUENCY) & 0x1ff);
  log.say(
    `the fuses allow ${mhz(rpn)} to ${mhz(rp0)} MHz, ${efficient} is efficient; it's to have ${lowest} to ${highest}`,
  );

  const { words, mapped } = share(card, BYTES, "SLPC");
  words[SIZE] = BYTES;
  post(card);
  await card.ggtt.settled();
  // Linux doesn't wait for answers to these (but to the query): i915, which
  // talks to the same firmware, does, and so what's refused is known.
  const ask = async (what: number, a: number, b: number): Promise<void> => {
    const [r] = await g.ask([PC_REQUEST, what, a, b]);
    if (r !== 0)
      throw new ArcError(`SLPC answers ${r} to ${what.toString(16)} ${a}`);
  };
  await ask(RESET, mapped.at, 0);
  const until = timeNow() + 1000;
  while (words[STATE] !== RUNNING) {
    if (timeNow() > until)
      throw new ArcError(`SLPC doesn't start (state ${words[STATE]})`);
    await sleep(1);
    post(card);
  }
  const clocks = async (): Promise<[number, number]> => {
    await ask(QUERY, mapped.at, 0);
    const v = words[CLOCKS];
    return [mhz((v >>> 8) & 0xff), mhz(v & 0xff)];
  };
  const own = await clocks();
  log.say(`SLPC runs; by itself it would have ${own[0]} to ${own[1]} MHz`);
  await ask(SET, HIGHEST, highest);
  await ask(SET, IGNORE_EFFICIENT, lowest < efficient ? 1 : 0);
  await ask(SET, LOWEST, lowest);
  const now = await clocks();
  if (now[1] > highest)
    throw new ArcError(`SLPC keeps ${now[1]} MHz, though told ${highest}`);
  log.say(`SLPC has ${now[0]} to ${now[1]} MHz`);
}
