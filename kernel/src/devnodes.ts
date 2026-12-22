// What this agent has that programs open by a name in /dev: sound's outputs, as dsp0, dsp1
// and so on, dsp being the first; and serial ports, as ttyUSB0, ttyACM0 and so on, by
// their names (serial.ts), as they come and go; and GPUs, which the POSIX agent has, as
// dri/card0 and dri/renderD128 and so on. (Disks are devfs's own: fs/devfs.ts.)
import { print } from "jsos:intrinsics";
import { allMixers } from "./aud/mixer";
import { onPcm } from "./aud/pcm";
import { Files, FsError } from "./fs/client";
import { DRM, SOUND, device, serialNumber } from "./fs/devices";
import { ROOT, S_IFCHR } from "./fs/vnode";
import { setTimeout } from "./globals";
import { onSerial } from "./serial";
import type { SerialPort } from "./serial";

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
/** Runs `f` after what's to be done before it. */
function then(f: () => Promise<void>): void {
  working = working.then(f, f);
}
function changed(): void {
  then(update);
}
/** A serial port's node, made when it comes (there) or taken away when it goes. */
function serialNode(port: SerialPort, there: boolean): void {
  const rdev = serialNumber(port.name);
  if (rdev === null) return;
  then(() =>
    make(port.name, (p) =>
      there ? system.mknod(p, S_IFCHR | 0o666, rdev) : system.unlink(p),
    ),
  );
}

/** GPUs' nodes (posix/drm.ts): there are `count`. Who sits at the machine draws, as they play sound. */
export function cardNodes(count: number): void {
  then(async () => {
    await make("dri", (p) => system.mkdir(p));
    for (let n = 0; n < count; n++)
      for (const [name, minor] of [
        [`card${n}`, n],
        [`renderD${128 + n}`, 128 + n],
      ] as const)
        await make(`dri/${name}`, (p) =>
          system.mknod(p, S_IFCHR | 0o666, device(DRM, minor)),
        );
  });
}

/** (Once there's a filesystem.) Settles when what's there at first has its nodes. */
export function startDeviceNodes(): Promise<void> {
  // (Mixers come and go with their outputs.)
  onPcm(changed, () => void setTimeout(changed, 0));
  changed();
  onSerial(
    (p) => serialNode(p, true),
    (p) => serialNode(p, false),
  );
  return working;
}
