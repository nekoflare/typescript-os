// Logs of drivers that are tried on machines without a serial port, where
// nobody but the screen and the disk hears what they say (drivers/arc). A
// driver's lines are printed, and agent 0 besides shows the last of them on
// the screen until the desktop starts, and keeps them all in
// /var/log/NAME.log (driverlogs.ts).
//
//   const log = driverLog("arc");
//   log.line("arc: 05 proof");
//   if (!(await log.kept())) ...;   // it's on the disk, or not
//
// Not where agent 0 waits for the driver (a probe, a mode being set:
// askNow): the filesystem's answer isn't heard then, so nothing would be
// kept until that's over.
import { print } from "jsos:intrinsics";
import { ask, tell } from "./link";
import { timer } from "./wait";

export type DriverLog = {
  /** Printed at once, and on its way to the file. */
  line(s: string): void;
  /** Whether everything until now is on the disk (written and synced), after `ms` at most (5000). */
  kept(ms?: number): Promise<boolean>;
};

/** News for agent 0: a line. And what it's asked: whether all there was before is on the disk. */
export const LINE = "driverlog.line";
export const KEPT = "driverlog.kept";

/** In a driver's agent. `name` is its file's: lower case letters, digits and -. */
export function driverLog(name: string): DriverLog {
  return {
    line(s) {
      print(s);
      tell(0, LINE, name, s);
    },
    async kept(ms = 5000) {
      const late = timer(ms);
      try {
        return await Promise.race([
          ask(0, KEPT, name).then(
            (v) => v === true,
            () => false,
          ),
          late.done.then(() => false),
        ]);
      } finally {
        late.cancel();
      }
    },
  };
}
