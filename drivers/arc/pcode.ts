// The mailbox of PCODE, the card's power controller. One harmless command
// is known here, "is initialization done?" (0x7e, xe/xe_pcode.c:298), which
// Linux asks before anything else; regs/core.ts lets no other be written.
// None that sets a clock, a voltage, a limit or a fan will ever be here.
import { timeNow } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
import {
  PCODE_DATA0,
  PCODE_DATA1,
  PCODE_MAILBOX,
  PCODE_STATUS_COMMAND,
} from "./regs";
import { ArcError } from "./types";
import type { Card } from "./types";

/** Its bit 31: a command is there, and not done. */
const BUSY = 0x80000000;
/** How long it may take, all in all: Linux waits 3 minutes, but a card that has drawn the firmware's picture has long been there. */
const READY_MS = 5000;
/** One command: 1 ms in Linux (pcode_try_request). */
const COMMAND_MS = 5;
/** Its error codes, 7:0 (xe/xe_pcode_api.h:18). */
const ERRORS: Readonly<Record<number, string>> = {
  0x1: "illegal command",
  0x2: "timed out",
  0x3: "illegal data",
  0x4: "illegal subcommand",
  0x6: "locked",
  0x10: "ratio out of range",
  0x11: "rejected",
};

/** Step `pcode`: asks until it says it is, 5 s at most. The mailbox is idle before each time, and what's asked is always 0. */
export async function pcodeReady(card: Card): Promise<void> {
  const { regs, log } = card;
  /** One question: null if it's ready, or why not. */
  const ask = async (): Promise<string | null> => {
    try {
      // Somebody else's command (the card's own firmware's) may be under way.
      await regs.wait(PCODE_MAILBOX, BUSY, 0, COMMAND_MS);
      regs.write(PCODE_DATA0, 0);
      regs.write(PCODE_DATA1, 0);
      regs.write(PCODE_MAILBOX, PCODE_STATUS_COMMAND);
      const answer = await regs.wait(PCODE_MAILBOX, BUSY, 0, COMMAND_MS);
      const error = answer & 0xff;
      const data = regs.read(PCODE_DATA0);
      if (error !== 0)
        return `${ERRORS[error] ?? "an error"} (0x${error.toString(16)})`;
      return (data & 1) === 1 ? null : "it isn't done yet";
    } catch (e) {
      if (e instanceof ArcError && !e.gone) return e.message;
      throw e;
    }
  };
  const start = timeNow();
  for (let pause = 1; ; pause = Math.min(500, pause * 2)) {
    const why = await ask();
    if (why === null) {
      log.say("the power controller is ready");
      return;
    }
    if (timeNow() - start + pause > READY_MS)
      throw new ArcError(`the power controller isn't ready after 5 s: ${why}`);
    log.say(`not ready: ${why}; again in ${pause} ms`);
    await sleep(pause);
  }
}
