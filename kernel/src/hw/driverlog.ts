// Logs of drivers that are tried on machines without a serial port, where
// nobody but the screen and the disk hears what they say (drivers/arc). A
// driver's lines are printed, and agent 0 besides shows them on the screen
// until the desktop starts, and keeps them all, each with its time, in
// /var/log/NAME.log (driverlogs.ts).
//
//   const log = driverLog("arc");
//   log.line("arc: 05 proof");
//   if (!(await log.kept())) ...;   // it's on the disk, or not: log.lost says why
//   log.over("look: done");         // nothing more is to come before the desktop
//
// Not where agent 0 waits for the driver (a probe, a mode being set:
// askNow): the filesystem's answer isn't heard then, so nothing would be
// kept until that's over.
import { print, timeNow } from "jsos:intrinsics";
import { ask, tell } from "./link";
import { timer } from "./wait";

export type DriverLog = {
  /** Printed at once, and on its way to the file. */
  line(s: string): void;
  /** Whether everything until now is on the disk (written and synced), after `ms` at most (5000). */
  kept(ms?: number): Promise<boolean>;
  /** Why the last kept() said no. */
  readonly lost: string;
  /** What the driver had to do is done, or as far as it goes: what came of it, for people. */
  over(result: string): void;
};

/** News for agent 0: a line, and what came of it all. And what it's asked: whether all there was before is on the disk (true, or why not). */
export const LINE = "driverlog.line";
export const OVER = "driverlog.over";
export const KEPT = "driverlog.kept";

/** In a driver's agent. `name` is its file's: lower case letters, digits and -. */
export function driverLog(name: string): DriverLog {
  let lost = "";
  return {
    line(s) {
      print(s);
      tell(0, LINE, name, s, timeNow());
    },
    async kept(ms = 5000) {
      const late = timer(ms);
      try {
        const v = await Promise.race([
          ask(0, KEPT, name).then(
            (v) => v,
            (e: unknown) => (e instanceof Error ? e.message : e),
          ),
          late.done.then(() => `the disk took over ${ms / 1000} s`),
        ]);
        if (v === true) return true;
        lost = String(v);
        return false;
      } finally {
        late.cancel();
      }
    },
    get lost() {
      return lost;
    },
    over(result) {
      print(`${name}: ${result}`);
      tell(0, OVER, name, result);
    },
  };
}
