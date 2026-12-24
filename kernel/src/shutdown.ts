// The system's end: whoever is logged on is logged off, their programs (and all others)
// end, what they mounted is unmounted, everything's written to the disks, and then the
// power goes, or comes again.
import { print } from "jsos:intrinsics";
import { unmounted } from "./drives";
import { sharesUnmounted } from "./shares";
import { Files } from "./fs/client";
import { ROOT } from "./fs/vnode";
import { endKernelLog } from "./hw/driverlogs";
import { powerOff, reboot } from "./hw/power";
import { stopPrograms } from "./posix/service";
import { currentUser, logOff } from "./session";

/** How long each step has (ms), and writing to the disks: after that, the next one comes all the same. */
const PATIENCE = 5000;
const WRITING = 60000;

let ending = false;
/** Everything that's only in memory goes to the disks, which can't be written any more then. */
export async function endFiles(): Promise<void> {
  try {
    for (const line of await new Files(ROOT).end())
      print(`not written: ${line}`);
  } catch (e) {
    print(`not written: ${e instanceof Error ? e.message : String(e)}`);
  }
}
async function settled(
  what: string,
  p: Promise<unknown>,
  patience = PATIENCE,
): Promise<void> {
  const late = new Promise<string>((resolve) =>
    setTimeout(() => resolve("late"), patience),
  );
  try {
    if ((await Promise.race([p, late])) === "late")
      print(`shutdown: ${what} takes too long`);
  } catch (e) {
    print(`shutdown: ${what}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
/** Ends it: the power goes, or comes again (restart). */
export function shutDown(restart: boolean): void {
  if (ending) return;
  ending = true;
  void (async () => {
    if (currentUser() !== null) await settled("logging off", logOff());
    await settled("ending programs", stopPrograms());
    await settled("unmounting", Promise.all([unmounted(), sharesUnmounted()]));
    await settled("writing the log", endKernelLog());
    await settled("writing to the disks", endFiles(), WRITING);
    if (restart) reboot();
    powerOff();
  })();
}
