// The card's interrupt: one MSI (it has no MSI-X), and what's behind it.
// Everything polls first, and goes on polling where this doesn't come: an
// interrupt only says to look sooner. What's behind the display's is the
// display's to see to (display/blanks.ts), which has them off until it wants
// them.
import { pciVectors } from "@/hw/pci/msi";
import { COMPUTE, COPY, RENDER } from "./engines";
import { clearErrors, errorsIn } from "./look";
import {
  BCS_RSVD_INTR_MASK,
  CCS0_CCS1_INTR_MASK,
  CCS2_CCS3_INTR_MASK,
  CCS_RSVD_INTR_ENABLE,
  CRYPTO_RSVD_INTR_ENABLE,
  CRYPTO_RSVD_INTR_MASK,
  DG1_MSTR_TILE_INTR,
  DISPLAY_INT_CTL,
  GFX_MSTR_IRQ,
  GPM_WGBOXPERF_INTR_ENABLE,
  GPM_WGBOXPERF_INTR_MASK,
  GT_INTR_DW,
  GUC_SG_INTR_ENABLE,
  GUC_SG_INTR_MASK,
  GUNIT_GSC_INTR_ENABLE,
  GUNIT_GSC_INTR_MASK,
  GU_MISC_IRQ,
  HECI2_RSVD_INTR_MASK,
  IIR_REG_SELECTOR,
  INTR_IDENTITY_REG,
  PCU_IRQ,
  RCS0_RSVD_INTR_MASK,
  RENDER_COPY_INTR_ENABLE,
  VCS0_VCS1_INTR_MASK,
  VCS2_VCS3_INTR_MASK,
  VCS_VECS_INTR_ENABLE,
  VECS0_VECS1_INTR_MASK,
  XEHPC_BCS7_BCS8_INTR_MASK,
} from "./regs";
import type { Reg } from "./regs";
import { ArcError } from "./types";
import type { Card, Registers } from "./types";

export type InterruptUsers = {
  /** An engine's, by GuC's class and the instance, and what for (bit 0: a batch's, 4: a flush is done). */
  engine(gucClass: number, instance: number, what: number): void;
  /** GuC has said something. */
  guc(): void;
  /** The display's: it's acknowledged there. Whether it was of any use. */
  display(): boolean;
  /** No more will come, though nothing else is wrong: it's to be polled. */
  off(): void;
  /** The card read as all ones, or had an error it doesn't get over: nothing of it is to be used. */
  gone(why: string): void;
};

const ALL = 0xffffffff;
/** DG1_MSTR_TILE_INTR's: on. */
const ON = 0x80000000;
/** What an engine interrupts for: a batch's MI_USER_INTERRUPT (0), a flush that's done (4) (xe/xe_irq.c:150). */
const WHAT = 0x0011;
/** GuC's, of GUC_SG_INTR_ENABLE and _MASK: it has said something (xe/xe_guc.c:1388). */
const GUC_SAYS = 0x80000000;
/** How long the identity of one may take, µs (xe/xe_irq.c:286). */
const IDENTITY_US = 100;
/** The hardware's classes that aren't GuC's (xe/xe_hw_engine_types.h:14). */
const HW_OTHER = 4;
const GUC_CLASS: Readonly<Record<number, number>> = {
  0: RENDER,
  3: COPY,
  5: COMPUTE,
};
/** After so many in a row that were nobody's, there will be no more of them: it polls. */
const NOBODYS_MAX = 1000;
/** GFX_MSTR_IRQ's: the display's (xe/regs/xe_irq_regs.h:26). */
const DISPLAY = 1 << 16;

/** Those that are on. */
const running = new WeakMap<Card, { on: boolean }>();

/** A unit of the old kind masked, off, and empty (its IIR keeps two): xe/xe_irq.c:80. */
function quiet(regs: Registers, [, imr, iir, ier]: readonly Reg[]): void {
  regs.write(imr, ALL);
  regs.read(imr);
  regs.write(ier, 0);
  for (let i = 0; i < 2; i++) {
    regs.write(iir, ALL);
    regs.read(iir);
  }
}

/** Everything off and acknowledged: dg1_irq_reset and what comes with it (xe/xe_irq.c:541, 605, 647). */
function reset(regs: Registers): void {
  regs.write(DG1_MSTR_TILE_INTR, 0);
  const was = regs.read(DG1_MSTR_TILE_INTR);
  if (was !== 0) regs.write(DG1_MSTR_TILE_INTR, was);
  for (const r of [
    RENDER_COPY_INTR_ENABLE,
    VCS_VECS_INTR_ENABLE,
    CCS_RSVD_INTR_ENABLE,
  ])
    regs.write(r, 0);
  for (const r of [
    RCS0_RSVD_INTR_MASK,
    BCS_RSVD_INTR_MASK,
    XEHPC_BCS7_BCS8_INTR_MASK,
    VCS0_VCS1_INTR_MASK,
    VCS2_VCS3_INTR_MASK,
    VECS0_VECS1_INTR_MASK,
    CCS0_CCS1_INTR_MASK,
    CCS2_CCS3_INTR_MASK,
  ])
    regs.write(r, ALL);
  regs.write(GUNIT_GSC_INTR_ENABLE, 0);
  regs.write(GUNIT_GSC_INTR_MASK, ALL);
  regs.write(HECI2_RSVD_INTR_MASK, ALL);
  regs.write(CRYPTO_RSVD_INTR_ENABLE, 0);
  regs.write(CRYPTO_RSVD_INTR_MASK, ALL);
  regs.write(GPM_WGBOXPERF_INTR_ENABLE, 0);
  regs.write(GPM_WGBOXPERF_INTR_MASK, ALL);
  regs.write(GUC_SG_INTR_ENABLE, 0);
  regs.write(GUC_SG_INTR_MASK, ALL);
  quiet(regs, PCU_IRQ);
  quiet(regs, GU_MISC_IRQ);
  // All of the display's at once; which of them there might be is left as it is (display/blanks.ts).
  regs.write(DISPLAY_INT_CTL, 0);
  // Last, or what's below would show in it again.
  regs.write(GFX_MSTR_IRQ, ALL);
}

/** The engines' and GuC's on (xe/xe_irq.c:139 xe_irq_enable_hwe, xe/xe_guc.c:1388). */
function enable(regs: Registers): void {
  const both = WHAT * 0x10000 + WHAT;
  const upper = ALL - WHAT * 0x10000;
  regs.write(RENDER_COPY_INTR_ENABLE, both);
  regs.write(CCS_RSVD_INTR_ENABLE, WHAT * 0x10000);
  regs.write(RCS0_RSVD_INTR_MASK, upper);
  regs.write(BCS_RSVD_INTR_MASK, upper);
  regs.write(XEHPC_BCS7_BCS8_INTR_MASK, ALL - both);
  regs.write(CCS0_CCS1_INTR_MASK, ALL - both);
  regs.write(GUC_SG_INTR_ENABLE, GUC_SAYS);
  regs.write(GUC_SG_INTR_MASK, ALL - GUC_SAYS);
}

/** Who one of a bank was: its identity, or 0 if it doesn't say (gt_engine_identity). */
function identity(regs: Registers, bank: number, bit: number): number {
  regs.write(IIR_REG_SELECTOR[bank], 2 ** bit);
  let who: number;
  try {
    who = regs.spin(INTR_IDENTITY_REG[bank], ON, ON, IDENTITY_US);
  } catch (e) {
    if (e instanceof ArcError && !e.gone) return 0;
    throw e;
  }
  regs.write(INTR_IDENTITY_REG[bank], who);
  return who;
}

/** What came, dealt with in Linux's order (dg1_irq_handler): whether any of it was somebody's. */
function serve(card: Card, users: InterruptUsers): boolean {
  const { regs, log } = card;
  regs.write(DG1_MSTR_TILE_INTR, 0);
  const tiles = regs.read(DG1_MSTR_TILE_INTR);
  if (tiles === 0) return false;
  regs.write(DG1_MSTR_TILE_INTR, tiles);
  if ((tiles & 1) === 0) return false;
  const master = regs.read(GFX_MSTR_IRQ);
  if (master === ALL)
    throw new ArcError("GFX_MSTR_IRQ reads as all ones", true);
  regs.write(GFX_MSTR_IRQ, master);

  let any = false;
  const came: number[] = [];
  for (const bank of [0, 1]) {
    if ((master & (1 << bank)) === 0) continue;
    const which = regs.read(GT_INTR_DW[bank]);
    for (let bit = 0; bit < 32; bit++)
      if (((which >>> bit) & 1) === 1) {
        const who = identity(regs, bank, bit);
        if (who === 0)
          log.say(`interrupt ${bit} of bank ${bank} doesn't say whose it is`);
        else came.push(who);
      }
    regs.write(GT_INTR_DW[bank], which);
  }
  // (Each is cleared where it's from, too, or it might come for ever.)
  const { all, firmwares, fatal, latched } = errorsIn(regs, master);
  for (const e of all) log.say(e);
  for (const [r, v] of latched) if (v !== 0) regs.write(r, v);
  if (fatal || firmwares !== null) throw new ArcError(all.join("; "));
  if ((master & DISPLAY) !== 0 && users.display()) any = true;

  // (Whom they're for may do much: only once all are acknowledged.)
  for (const who of came) {
    const kind = (who >>> 16) & 7;
    const instance = (who >>> 20) & 0x3f;
    if (kind === HW_OTHER && instance === 0) {
      any = true;
      users.guc();
    } else if (GUC_CLASS[kind] !== undefined) {
      any = true;
      users.engine(GUC_CLASS[kind], instance, who & 0xffff);
    }
  }
  return any;
}

/**
 * Step `interrupts`: everything off and acknowledged (xe/xe_irq.c's
 * dg1_irq_reset, without the display's), an MSI (pciVectors, kinds: ["msi"]),
 * and the engines' and GuC's on. In the handler, Linux's order:
 * DG1_MSTR_TILE_INTR off, read and written back, GFX_MSTR_IRQ the same, the
 * banks, the display's, and DG1_MSTR_TILE_INTR on again last. (So there's one MSI for each
 * time round, and what comes meanwhile makes the next.)
 */
export function startInterrupts(card: Card, users: InterruptUsers): void {
  const { dev, regs, log } = card;
  clearErrors(regs, log);
  reset(regs);
  const state = { on: true };
  let nobodys = 0;
  pciVectors(
    dev,
    "arc",
    () => {
      if (!state.on) return;
      try {
        const any = regs.quietly(() => serve(card, users));
        nobodys = any ? 0 : nobodys + 1;
        // Whom it was for may have ended it all.
        if (!state.on) return;
        if (nobodys < NOBODYS_MAX) {
          regs.quietly(() => regs.write(DG1_MSTR_TILE_INTR, ON));
          return;
        }
        state.on = false;
        log.say(
          `${NOBODYS_MAX} interrupts in a row were nobody's: they stay off, and it polls`,
        );
        users.off();
      } catch (e) {
        state.on = false;
        users.gone(e instanceof Error ? e.message : String(e));
      }
    },
    { max: 1, kinds: ["msi"] },
  );
  running.set(card, state);
  enable(regs);
  regs.write(DG1_MSTR_TILE_INTR, ON);
}

/** DG1_MSTR_TILE_INTR off; doesn't wait. */
export function stopInterrupts(card: Card): void {
  const state = running.get(card);
  if (state === undefined) return;
  state.on = false;
  running.delete(card);
  card.regs.write(DG1_MSTR_TILE_INTR, 0);
}
