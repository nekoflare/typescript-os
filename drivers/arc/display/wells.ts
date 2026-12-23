// Power for the display (display/intel_display_power_well.c): the driver's
// own requests for the wells the firmware turned on, so that they stay.
import {
  CHICKEN_MISC_2,
  CLKGATE_DIS_DSSDSC,
  DC_STATE_EN,
  HSW_NDE_RSTWRN_OPT,
  HSW_PWR_WELL_CTL2,
  POWER_WELLS,
  SKL_FUSE_STATUS,
} from "../regs";
import { ArcError } from "../types";
import type { Card } from "../types";
import type { DisplayState } from "./state";

/** DC_STATE_EN's: DC9, and DC3CO to DC6 (gen9_dc_mask, :803); and what keeps the PHYs' latches (display/intel_display_power.c:1856). */
const DEEP_SLEEP = 0x0000000b;
const HOLD_PHY = 0x00300000;
/** HSW_NDE_RSTWRN_OPT's: RESET_PCH_HANDSHAKE_ENABLE, MTL_RESET_PICA_HANDSHAKE_EN. */
const HANDSHAKES = 0x50;
/** CHICKEN_MISC_2's BMG_DARB_HALF_BLK_END_BURST, and what Linux sets where it means to clear that alone. */
const HALF_BLOCK_BURST = 1 << 27;
/** CLKGATE_DIS_DSSDSC's, by pipe: DSS_PIPE_A_GATING_DISABLED and so on. */
const DSS_GATING_OFF = [2 ** 25, 2 ** 27, 2 ** 29, 2 ** 31];

/** Fuses of power gate `n`: gate i + 1 is well i's. */
const fuses = (n: number): number => 2 ** (27 - n);

/**
 * Step `wells`, for PW1, PW2 and the lit pipe's, one after another: the
 * request, the state (1 ms), the fuses' bit, and the clock gating after
 * (CLKGATE_DIS_DSSDSC, 22021048059). Before them DC_STATE_EN off, read back
 * until it stays (100 times at the most), HSW_NDE_RSTWRN_OPT, and after PW1
 * CHICKEN_MISC_2: left alone if bit 27 is off and bit 0 on, else Linux's
 * change (icl_display_core_init, display/intel_display_power.c:1825, whose
 * order this is). Other wells are left as they are.
 */
export async function holdWells(card: Card, s: DisplayState): Promise<void> {
  const { regs, log } = card;
  sleepNever(card);
  regs.modify(HSW_NDE_RSTWRN_OPT, 0, HANDSHAKES);

  const hold = async (name: string, i: number): Promise<void> => {
    if (((s.wells >>> i) & 1) === 0) log.say(`${name} was off`);
    if (i === POWER_WELLS.PW1)
      await regs.wait(SKL_FUSE_STATUS, fuses(0), fuses(0), 1);
    regs.modify(HSW_PWR_WELL_CTL2, 0, 2 * 4 ** i);
    await regs.wait(HSW_PWR_WELL_CTL2, 4 ** i, 4 ** i, 1);
    await regs.wait(SKL_FUSE_STATUS, fuses(i + 1), fuses(i + 1), 1);
    s.wells |= 1 << i;
  };
  await hold("PW1", POWER_WELLS.PW1);
  regs.modify(DC_STATE_EN, HOLD_PHY, 0);
  const chicken = regs.read(CHICKEN_MISC_2);
  if ((chicken & HALF_BLOCK_BURST) !== 0 || (chicken & 1) === 0)
    regs.modify(CHICKEN_MISC_2, HALF_BLOCK_BURST, 1);
  await hold("PW2", POWER_WELLS.PW2);
  await hold(`pipe ${"ABCD"[s.pipe]}'s`, POWER_WELLS.A + s.pipe);
  regs.modify(CLKGATE_DIS_DSSDSC, DSS_GATING_OFF[s.pipe]!, 0);
}

/** gen9_write_dc_state (:733): it's been seen not to stick at once, so it's read until it was right six times in a row. */
function sleepNever(card: Card): void {
  const { regs } = card;
  regs.modify(DC_STATE_EN, DEEP_SLEEP, 0);
  let rewrites = 0;
  regs.quietly(() => {
    for (let right = 0; right < 6;) {
      if ((regs.read(DC_STATE_EN) & DEEP_SLEEP) === 0) {
        right++;
        continue;
      }
      right = 0;
      if (++rewrites > 100)
        throw new ArcError(
          "DC_STATE_EN doesn't stay off: the display would sleep",
        );
      regs.modify(DC_STATE_EN, DEEP_SLEEP, 0);
    }
  });
  if (rewrites > 0) card.log.say(`DC_STATE_EN written ${rewrites} times more`);
}
