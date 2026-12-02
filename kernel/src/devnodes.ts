// What this agent has that programs open by a name in /dev: sound's outputs, as dsp0, dsp1
// and so on, dsp being the first. (Disks are devfs's own: fs/devfs.ts.)
import { print } from "jsos:intrinsics";
import { allMixers } from "./aud/mixer";
import { onPcm } from "./aud/pcm";
import { Files, FsError } from "./fs/client";
import { SOUND, device } from "./fs/devices";
import { ROOT, S_IFCHR } from "./fs/vnode";
import { setTimeout } from "./globals";

const system = new Files(ROOT);
/** How many of them are there. */
let outputs = 0;
let working: Promise<void> = Promise.resolve();

async function make(
  name: string,
  f: (path: string) => Promise<void>,
): Promise<void> {
  try {
    await f(`/dev/${name}`);
  } catch (e) {
    if (!(e instanceof FsError)) throw e;
    if (e.code !== "EEXIST" && e.code !== "ENOENT")
      print(`/dev/${name}: ${e.message}`);
  }
}
/** Has a node for each output there is. */
async function update(): Promise<void> {
  const now = allMixers().length;
  for (; outputs < now; outputs++) {
    const n = outputs;
    await make(`dsp${n}`, (p) =>
      system.mknod(p, S_IFCHR | 0o666, device(SOUND, n)),
    );
    if (n === 0) await make("dsp", (p) => system.symlink("dsp0", p));
  }
  for (; outputs > now; outputs--) {
    await make(`dsp${outputs - 1}`, (p) => system.unlink(p));
    if (outputs === 1) await make("dsp", (p) => system.unlink(p));
  }
}
function changed(): void {
  working = working.then(update, update);
}

/** (Once there's a filesystem.) Settles when what's there at first has its nodes. */
export function startDeviceNodes(): Promise<void> {
  // (Mixers come and go with their outputs.)
  onPcm(changed, () => void setTimeout(changed, 0));
  changed();
  return working;
}
