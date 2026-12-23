// The kernel's second stage: what's above the disks and the files. The first,
// main.ts, has what reading the root takes, and starts this once the root is
// there, as parts of it are DLLs on it (/System32: kernel/libraries.json), on
// x86-64; elsewhere it's in the kernel, and evaluated with it (later.ts).
//
// So main.ts and what it imports import nothing of this, nor of what's in a
// DLL: what the first stage needs of the second, this hands it (serveNetwork).
import { bootOption, print } from "jsos:intrinsics";
import { startAccounts } from "./accounts";
import { startBrowserSound } from "./aud/browser";
import { startAudio } from "./aud/mixer";
import { flushAudioLog } from "./aud/pcm";
import { flushDiskLog } from "./block/disk";
import { blockSelfTest } from "./block/selftest";
import { startConfig } from "./config";
import { startDeviceNodes } from "./devnodes";
import { displayAgentEnded, firmwareMonitor } from "./display";
import { drawingSelfTest } from "./drawing-selftest";
import { firstBoot } from "./firstboot";
import { hasUserland, serveNetwork } from "./fs/service";
import { onDriverEnded, powerDownDrivers } from "./hw/agent";
import { settleDevices } from "./hw/device";
import { startRamfb } from "./hw/display/ramfb";
import {
  driversAtIt,
  holdDriverLogs,
  logOption,
  startDriverLogs,
} from "./hw/driverlogs";
import { interruptsRunning } from "./hw/irq/irq";
import { onPowerOff } from "./hw/power";
import { waitFor } from "./hw/wait";
import { startDriverFiles } from "./loader/loader";
import { dhcpSettled, startDhcp } from "./net/dhcp";
import { settled6 } from "./net/ip6";
import { flushNetLog, startNet } from "./net/stack";
import { startTcp } from "./net/tcp";
import { NetService } from "./posix/netservice";
import { noteProblems } from "./shell/problems";

export { desktop } from "./shell";

/** The layers above the drivers: what's there already is theirs, and what comes. */
export function startLayers(): void {
  // The network stack takes every NIC its driver adds; DHCP configures them.
  // TCP is a protocol on it (sockets, net/socket.ts, are the apps' side).
  startNet();
  startTcp();
  startDhcp();
  // The audio stack takes every PCM output its driver adds (a mixer each;
  // streams, aud/stream.ts, are the apps' side).
  startAudio();
  if (__JSOS_ARCH__ === "web") startBrowserSound();
  serveNetwork((post) => new NetService(post));
}

/** What the files on the root say of the system and of who there is. */
export const readSystem = (): Promise<unknown> =>
  Promise.all([startAccounts(), startConfig(), startDeviceNodes()]);

/** The rest, before the desktop, which says what `problems` there are with the system's files. */
export function startSystem(problems: string[]): void {
  noteProblems(problems);
  if (interruptsRunning()) print(drawingSelfTest());
  // The drivers that are files, for the devices that have none yet.
  onPowerOff(powerDownDrivers);
  onDriverEnded(displayAgentEnded);
  if (__JSOS_ARCH__ === "x86_64") {
    startDriverLogs();
    waitFor(startDriverFiles(), 5000);
    // (Those that keep a log may be at something that the desktop mustn't
    // come into the middle of: a picture that's tried for 10 s.)
    if (!settleDevices(10000) && !(driversAtIt() && settleDevices(170000)))
      print("devices: some drivers are still being loaded or starting");
  }
  // A system's first boot has its packages configured, while the desktop starts. (Not on
  // the web: what that writes is mostly on /usr, which can't be written there. With log=,
  // it's once that's over, as it keeps the disk busy.)
  const configure = __JSOS_ARCH__ !== "web" && hasUserland();
  const held = __JSOS_ARCH__ === "x86_64" && logOption() !== null;
  if (configure && !held) void firstBoot();
  // And the network has its addresses (or the first try gave up).
  waitFor(dhcpSettled(), 5000);
  // IPv6's come a second or two later, while the desktop starts; the scripted
  // session, whose log is compared, has them first.
  if (bootOption("script") !== undefined) waitFor(settled6(), 5000);
  flushNetLog();
  flushAudioLog();
  flushDiskLog();
  let blockLines: string[] = ["block: the self-test didn't finish"];
  waitFor(
    blockSelfTest().then((lines) => (blockLines = lines)),
    2000,
  );
  for (const line of blockLines) print(line);
  // QEMU's ramfb, when nothing gave a framebuffer (aarch64 virt by the Linux
  // protocol); limine.conf's size.
  const ramfb = startRamfb(1280, 800);
  if (ramfb !== null) print(ramfb);
  // The monitor, as the firmware saw it, where no display driver read it.
  const monitor = firmwareMonitor();
  if (monitor !== null) print(monitor);
  // What drivers said is on the screen, for as long as log= says.
  if (__JSOS_ARCH__ === "x86_64") holdDriverLogs();
  if (configure && held) void firstBoot();
}
