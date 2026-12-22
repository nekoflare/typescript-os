// What's behind character devices' nodes: memory (fs/devices.ts), the console, the
// terminals (tty.ts), sound (oss.ts), GPUs (drm.ts) and serial ports (serial.ts).
import {
  CONSOLE,
  DRM,
  MASTER,
  MEMORY,
  PTS,
  SOUND,
  TTY,
  major,
  minor,
  readMemory,
  serialName,
  writeMemory,
} from "@/fs/devices";
import { ENOSPC, ENXIO, fail } from "./errno";
import type { Kernel, Thread } from "./process";
import { openControlling, openSlave } from "./tty";
import type { Ptys } from "./tty";
import { OpenFile } from "./vfs";
import type { Inode } from "./vfs";

class DeviceOpen extends OpenFile {
  constructor(
    inode: Inode,
    flags: number,
    private readonly onRead: (out: Uint8Array) => number,
    private readonly onWrite: (data: Uint8Array) => number,
  ) {
    super(inode, flags);
  }
  override get seekable(): boolean {
    return true;
  }
  read(_t: Thread, out: Uint8Array): number {
    return this.onRead(out);
  }
  write(_t: Thread, data: Uint8Array): number {
    return this.onWrite(data);
  }
  override readAt(out: Uint8Array): number {
    return this.onRead(out);
  }
  override writeAt(data: Uint8Array): number {
    return this.onWrite(data);
  }
}

export type OpenDevice = (
  node: Inode & { rdev: number },
  t: Thread | null,
  flags: number,
) => OpenFile;

/** Opens devices by their numbers. */
export function devices(k: Kernel, ptys: Ptys): OpenDevice {
  const nothing = (): number => 0;
  const random = (out: Uint8Array): void => k.host.random(out);
  const log = (d: Uint8Array): number => {
    let s = "";
    for (let i = 0; i < d.length; i++) s += String.fromCharCode(d[i]);
    k.host.log(s.replace(/\n$/, ""));
    return d.length;
  };
  return (node, t, flags) => {
    const { rdev } = node;
    switch (rdev) {
      case CONSOLE:
        return new DeviceOpen(node, flags, nothing, log);
      case TTY:
        return openControlling(t, flags, ptys);
      case MASTER:
        return t === null ? fail(ENXIO) : ptys.openMaster(t, flags);
    }
    if (major(rdev) === SOUND) return k.sound.open(node, t, flags, minor(rdev));
    if (major(rdev) === DRM) return k.drm.open(node, t, flags, minor(rdev));
    const port = serialName(rdev);
    if (port !== null) return k.serial.openPort(node, t, flags, port);
    if (major(rdev) === MEMORY)
      return new DeviceOpen(
        node,
        flags,
        (out) => readMemory(rdev, out, random) ?? fail(ENXIO),
        (d) => {
          const took = writeMemory(rdev, d) ?? fail(ENXIO);
          return took < 0 ? fail(ENOSPC) : took;
        },
      );
    const tty = major(rdev) === PTS ? ptys.ttys.get(minor(rdev)) : undefined;
    return tty === undefined ? fail(ENXIO) : openSlave(node, t, flags, tty);
  };
}
