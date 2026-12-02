// The first boot of a system the ports made: what its packages do when they're
// installed (XBPS's INSTALL scripts, which didn't run where its image was made)
// is done then, by root's `tsos-first-boot` (base-files), which leaves DONE.
import { print } from "jsos:intrinsics";
import { Files, FsError } from "./fs/client";
import { ROOT } from "./fs/vnode";
import { runForSystem } from "./posix/service";
import { rootUser } from "./session";

const PROGRAM = "/usr/bin/tsos-first-boot";
const DONE = "/var/db/tsos-first-boot/done";

export async function firstBoot(): Promise<void> {
  const files = new Files(ROOT);
  try {
    if (
      (await files.find(DONE)) !== null ||
      (await files.find(PROGRAM)) === null
    )
      return;
  } catch (e) {
    if (!(e instanceof FsError)) throw e;
    print(`first boot: ${e.message}`);
    return;
  }
  runForSystem(PROGRAM, [], rootUser());
}
