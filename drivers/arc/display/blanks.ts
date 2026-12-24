// The lit pipe's vertical blanks, for whoever waits for one: by its interrupt
// (display/intel_display_irq.c), or by looking, where that doesn't come. An
// interrupt only says to look now: what's so is what the pipe's registers
// say, and each wait has a time by which it looks without having heard
// anything. So one that comes late, twice or never costs a millisecond at
// the most, and after a few that weren't there in time they're turned off,
// and the log says so.
//
// Of the pipe's registers IER has the blank's bit for as long as the
// display's interrupts are on, and IMR lets it through only while somebody
// waits, as Linux has it (bdw_enable_vblank, :1809). Nothing else of the
// display's is let through here. What the firmware may have left on of the
// rest is neither changed nor acknowledged: if any of that comes, the
// display's interrupts go off as a whole, as it'd come for ever.
import { timeNow } from "jsos:intrinsics";
import type { Timing } from "@/hw/display/edid";
import { sleep, timer } from "@/hw/wait";
import { hex8 } from "../log";
import {
  DE_PIPE_IER,
  DE_PIPE_IIR,
  DE_PIPE_IMR,
  DISPLAY_INT_CTL,
  VBLANK,
} from "../regs";
import type { Card } from "../types";
import { frames, line } from "./plane";

/** DISPLAY_INT_CTL's: on. Bit 16 is pipe A's, and so on (display/intel_display_regs.h:1548). */
const ON = 0x80000000;
const PIPE_A = 16;
/** How often it's looked where nothing interrupts, ms, but never past a blank by more than AFTER_MS. */
const LOOK_MS = 1;
const AFTER_MS = 0.05;
/** How long after a blank its interrupt is late, ms. */
const LATE_MS = 1;
/** Once a blank has begun, what it's waited for is there or will be soon: so it's looked this often, this many times. */
const SOON_MS = 0.1;
const SOON = 5;
/** So many interrupts in a row that weren't there in time, and there will be no more. */
const MISSED_MAX = 10;
/** So many in a row of the display's that were no blank's, and there will be no more: long before irq.ts gives up all of the card's. */
const NOBODYS_MAX = 100;
/** How many blanks start() waits for, and how many of those it has to hear of in time. */
const TRIED = 5;
const ENOUGH = 4;

export class Blanks {
  /** Whether the display's interrupts are on. */
  private on = false;
  /** How many wait: the blank is let through while there are any. */
  private waiting = 0;
  /** How many there have been, and who's to hear of the next. */
  private heard = 0;
  private hearing: (() => void)[] = [];
  /** How many in a row weren't there in time, and how many were nobody's. */
  private missed = 0;
  private nobodys = 0;

  constructor(
    private readonly card: Card,
    private readonly pipe: number,
    /** The mode the pipe is in. */
    private readonly timing: () => Timing,
  ) {}

  /**
   * Once interrupts come (step `interrupts`): the display's are turned on and
   * tried. The log has how long after they began a few blanks were heard of,
   * or that they weren't: then it goes on looking.
   */
  async start(): Promise<void> {
    const { card, pipe } = this;
    const { regs, log } = card;
    if (this.on) return;
    regs.write(DE_PIPE_IER[pipe]!, 0);
    // (The firmware left it let through, as it looks for blanks in IIR, which keeps two.)
    regs.modify(DE_PIPE_IMR[pipe]!, 0, VBLANK);
    for (let i = 0; i < 2; i++) regs.write(DE_PIPE_IIR[pipe]!, VBLANK);
    // What's raised can be read while it's off, too.
    const raised = regs.read(DISPLAY_INT_CTL);
    if (raised !== 0) {
      log.say(
        `blanks: the display has interrupts that aren't ours (${hex8(raised)}): they stay off, and it looks for blanks`,
      );
      return;
    }
    regs.write(DE_PIPE_IER[pipe]!, VBLANK);
    regs.write(DISPLAY_INT_CTL, ON);
    this.on = true;
    this.missed = 0;
    const after: string[] = [];
    for (let i = 0; i < TRIED && this.on; i++) {
      const from = frames(card, pipe);
      const gone = await this.until(() => frames(card, pipe) !== from, 100);
      if (gone && this.on && this.missed === 0)
        after.push(this.sinceBlank().toFixed(2));
    }
    // (Another's came, and the log says so.)
    if (!this.on) return;
    if (after.length < ENOUGH)
      this.stop(
        `${after.length} of ${TRIED} blanks' interrupts came in time: they're off, and it looks for blanks`,
      );
    else
      log.say(
        `blanks: by interrupts, heard of ${after.join(", ")} ms after they began`,
      );
  }

  /** The display's interrupts are off from now on, and whoever waits looks. `why` is for the log. Doesn't wait. */
  stop(why?: string): void {
    if (!this.on) return;
    this.on = false;
    const { card, pipe } = this;
    const { regs } = card;
    if (why !== undefined) card.log.say(`blanks: ${why}`);
    this.wake();
    regs.quietly(() => {
      regs.write(DISPLAY_INT_CTL, 0);
      regs.write(DE_PIPE_IER[pipe]!, 0);
      regs.modify(DE_PIPE_IMR[pipe]!, 0, VBLANK);
    });
  }

  /**
   * The display's part of an interrupt (gen11_display_irq_handler, :1614):
   * whether it was a blank's. In the handler, before the card may make
   * another.
   */
  interrupt(): boolean {
    const { card, pipe } = this;
    const { regs } = card;
    const raised = regs.read(DISPLAY_INT_CTL) % ON;
    regs.write(DISPLAY_INT_CTL, 0);
    const mine = 1 << (PIPE_A + pipe);
    let blank = false;
    if ((raised & mine) !== 0) {
      const iir = DE_PIPE_IIR[pipe]!;
      blank = (regs.read(iir) & VBLANK) !== 0;
      // (What else is there is troubles()'s: underruns.ts.)
      if (blank) regs.write(iir, VBLANK);
    }
    const others = raised & ~mine;
    if (others !== 0)
      this.stop(
        `an interrupt of the display's that isn't ours came (${hex8(others)}): they're off, and it looks for blanks`,
      );
    this.nobodys = blank ? 0 : this.nobodys + 1;
    if (this.nobodys === NOBODYS_MAX)
      this.stop(
        `${NOBODYS_MAX} interrupts of the display's in a row were nobody's: they're off, and it looks for blanks`,
      );
    if (this.on) regs.write(DISPLAY_INT_CTL, ON);
    if (blank) this.wake();
    return blank;
  }

  /** Whoever waits looks now. */
  wake(): void {
    this.heard++;
    const all = this.hearing;
    this.hearing = [];
    for (const go of all) go();
  }

  /**
   * Resolves once `f` holds, which some blank from now on brings about: true;
   * or false if it doesn't within `ms`. (`f` is asked at once, too.)
   */
  async until(f: () => boolean, ms: number): Promise<boolean> {
    if (f()) return true;
    const { card, pipe } = this;
    const start = timeNow();
    const from = frames(card, pipe);
    let { heard } = this;
    let looks = 0;
    this.listen(1);
    try {
      while (!f()) {
        if (timeNow() - start > ms) return false;
        if (!this.on) {
          await sleep(Math.min(LOOK_MS, this.untilBlank() + AFTER_MS));
          continue;
        }
        if (frames(card, pipe) !== from) {
          await sleep(looks++ < SOON ? SOON_MS : LOOK_MS);
          continue;
        }
        const came = await this.hear(heard, from);
        heard = this.heard;
        // (It may be of the blank before, or be there before what it's about.)
        if (came && !f() && frames(card, pipe) === from) await sleep(SOON_MS);
      }
      return true;
    } finally {
      this.listen(-1);
    }
  }

  /** One more who waits, or one less: the blank is let through, or not any more. */
  private listen(n: 1 | -1): void {
    const { regs } = this.card;
    const before = this.waiting;
    this.waiting += n;
    // (An interrupt that's on its way may still come: nobody minds.)
    if (!this.on || regs.gone || (before > 0 && this.waiting > 0)) return;
    const r = DE_PIPE_IMR[this.pipe]!;
    regs.quietly(() =>
      n > 0 ? regs.modify(r, VBLANK, 0) : regs.modify(r, 0, VBLANK),
    );
  }

  /** The first interrupt after those `heard`, or the time it has to be there by: whether it came. `from`: PIPE_FRMCOUNT before. */
  private async hear(heard: number, from: number): Promise<boolean> {
    if (this.heard !== heard) return true;
    const late = timer(this.untilBlank() + LATE_MS);
    let came = await Promise.race([
      new Promise<boolean>((go) => this.hearing.push(() => go(true))),
      late.done.then(() => false),
    ]);
    late.cancel();
    if (!came) {
      // (This agent may not have had its turn for a while, and the time be up
      // before it takes the interrupt that's there.)
      await sleep(0);
      came = this.heard !== heard;
    }
    // (Where there was no blank, as while a mode is set, there's nothing to
    // hear of; and what's heard before there was one was late for the last.)
    if (!this.on || frames(this.card, this.pipe) === from) return came;
    if (came) this.missed = 0;
    else if (++this.missed === MISSED_MAX)
      this.stop(
        `${MISSED_MAX} interrupts in a row weren't there in time: they're off, and it looks for blanks from now on`,
      );
    return came;
  }

  /** The time to the next blank, or since the last, by the line that's shown, ms. */
  untilBlank(): number {
    return this.lines((at, blank) => blank - at);
  }
  sinceBlank(): number {
    return this.lines((at, blank) => at - blank);
  }
  private lines(apart: (at: number, blank: number) => number): number {
    const { card, pipe } = this;
    const { clock, htotal, height, vtotal } = this.timing();
    const at = card.regs.quietly(() => line(card, pipe, vtotal));
    const ms = (((apart(at, height) + vtotal) % vtotal) * htotal) / clock;
    // (Whatever the timing says: it's looked again after that.)
    return ms >= 0 && ms < 100 ? ms : LOOK_MS;
  }
}

/** After so many pictures the log says how they went. */
const TOLD = [500, 5000];

/** How clients' pictures get to the screen, for the log: what a card that nobody can look into has to tell. */
export class Pace {
  private n = 0;
  private early = 0;
  private least = Infinity;
  private late = 0;
  private most = 0;
  /** PIPE_FRMCOUNT at the last, and how many came at the blank after the last one's, and at the one after that. */
  private last = NaN;
  private next = 0;
  private second = 0;

  constructor(
    private readonly card: Card,
    private readonly pipe: number,
    private readonly blanks: Blanks,
  ) {}

  /** One is on the screen, which was given to the display `early` ms before its blank. */
  shown(early: number): void {
    if (this.n === TOLD.at(-1)) return;
    const late = this.blanks.sinceBlank();
    this.early += early;
    this.least = Math.min(this.least, early);
    this.late += late;
    this.most = Math.max(this.most, late);
    const now = frames(this.card, this.pipe);
    if (now - this.last === 1) this.next++;
    if (now - this.last === 2) this.second++;
    this.last = now;
    const n = ++this.n;
    if (!TOLD.includes(n)) return;
    const mean = (sum: number): string => (sum / n).toFixed(2);
    this.card.log.say(
      `${n} pictures: ready ${mean(this.early)} ms before their blank, ${this.least.toFixed(2)} at the least; heard of ${mean(this.late)} ms after it, ${this.most.toFixed(2)} at the most; ${this.next} came at the blank after the last one's, ${this.second} at the second`,
    );
  }
}
