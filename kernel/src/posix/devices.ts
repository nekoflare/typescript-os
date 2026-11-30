// What's behind device nodes: memory's, the console, the terminals (tty.ts). The nodes are
// the filesystem's (fs/devices.ts).
import { CONSOLE, NULL, PTS, RANDOM, TTY, URANDOM, ZERO, major, minor } from "../fs/devices";
import { ENXIO, fail } from "./errno";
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

export type OpenDevice = (node: Inode & { rdev: number }, t: Thread | null, flags: number) => OpenFile;

/** Opens devices by their numbers. */
export function devices(k: Kernel, ptys: Ptys): OpenDevice {
  const zero = (out: Uint8Array): number => {
    out.fill(0);
    return out.length;
  };
  const random = (out: Uint8Array): number => {
    k.host.random(out);
    return out.length;
  };
  const nothing = (): number => 0;
  const all = (d: Uint8Array): number => d.length;
  const log = (d: Uint8Array): number => {
    let s = "";
    for (let i = 0; i < d.length; i++) s += String.fromCharCode(d[i]);
    k.host.log(s.replace(/\n$/, ""));
    return d.length;
  };
  return (node, t, flags) => {
    const { rdev } = node;
    switch (rdev) {
      case NULL:
        return new DeviceOpen(node, flags, nothing, all);
      case ZERO:
        return new DeviceOpen(node, flags, zero, all);
      case RANDOM:
      case URANDOM:
        return new DeviceOpen(node, flags, random, all);
      case CONSOLE:
        return new DeviceOpen(node, flags, nothing, log);
      case TTY:
        return openControlling(t, flags, ptys);
    }
    const tty = major(rdev) === PTS ? ptys.ttys.get(minor(rdev)) : undefined;
    return tty === undefined ? fail(ENXIO) : openSlave(node, t, flags, tty);
  };
}
