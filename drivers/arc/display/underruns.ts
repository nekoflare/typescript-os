// Whether the display ran out of pixels, or its addresses led nowhere: bits
// of a pipe's IIR, which only gets what IMR lets through. IER has none of
// them, so they don't interrupt: it's asked. (The blanks', beside them, does:
// blanks.ts.)
import {
  CURSOR_FAULT,
  DE_PIPE_IER,
  DE_PIPE_IIR,
  DE_PIPE_IMR,
  PLANE_FAULT,
  UNDERRUN,
} from "../regs";
import type { Card } from "../types";

const WATCHED = UNDERRUN + PLANE_FAULT + CURSOR_FAULT;

/** What those bits mean, for people. */
export function describe(iir: number): string | null {
  const out: string[] = [];
  if (iir >= UNDERRUN) out.push("an underrun");
  if ((iir & PLANE_FAULT) !== 0) out.push("the picture's address led nowhere");
  if ((iir & CURSOR_FAULT) !== 0) out.push("the pointer's address led nowhere");
  return out.length === 0 ? null : out.join(", ");
}

/** What IIR had of those, which are cleared: twice, as it keeps a second one behind the first. */
function take(card: Card, pipe: number): number {
  const iir = DE_PIPE_IIR[pipe]!;
  const { regs } = card;
  let had = 0;
  for (let i = 0; i < 2; i++) {
    const v = (regs.read(iir) & WATCHED) >>> 0;
    had = (had | v) >>> 0;
    if (v !== 0) regs.write(iir, v);
  }
  return had;
}

/** Step `underruns`: IER = 0, IMR lets UNDERRUN, PLANE_FAULT and CURSOR_FAULT through, for the lit pipe only, and IIR is cleared twice (it keeps two). What it had is logged: the firmware's own mode set may have left some. */
export function watchPipe(card: Card, pipe: number): void {
  const { regs } = card;
  regs.write(DE_PIPE_IER[pipe]!, 0);
  regs.modify(DE_PIPE_IMR[pipe]!, WATCHED, 0);
  const had = describe(regs.quietly(() => take(card, pipe)));
  card.log.say(
    had === null
      ? "nothing went wrong with the firmware's picture so far"
      : `with the firmware's picture, or while it was set up: ${had}`,
  );
}

/** What happened since it was last asked, for people ("an underrun"), or null; and cleared. */
export function troubles(card: Card, pipe: number): string | null {
  return describe(card.regs.quietly(() => take(card, pipe)));
}
