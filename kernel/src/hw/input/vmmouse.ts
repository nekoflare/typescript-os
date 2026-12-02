// QEMU's VMware-compatible absolute pointer (vmmouse), through the VMware
// backdoor: the pointer follows the host's without grabbing it. Its data
// is read when the PS/2 mouse interrupts, which QEMU uses to say there's
// some.
import { vmwareBackdoor } from "jsos:intrinsics";

// The backdoor is an x86 port: elsewhere there's no vmmouse (src/arch.d.ts).
const backdoor = (cmd: number, arg: number): number[] =>
  __JSOS_ARCH__ === "x86_64" ? vmwareBackdoor(cmd, arg) : [0, 0, 0, 0];

const MAGIC = 0x564d5868;
const GETVERSION = 10;
const DATA = 39;
const STATUS = 40;
const COMMAND = 41;
const ENABLE = 0x45414552;
const REQUEST_ABSOLUTE = 0x53424152;
const VERSION_ID = 0x3442554a;

/** Where the pointer is, as fractions of the screen in [0, 1). */
export type AbsolutePointer = {
  x: number;
  y: number;
  buttons: number;
  wheel: number;
};

let active = false;

/** Turns it on; false if there's none. */
export function vmmouseInit(): boolean {
  active = false;
  if (backdoor(GETVERSION, 0)[1] !== MAGIC) return false;
  backdoor(COMMAND, ENABLE);
  if ((backdoor(STATUS, 0)[0] & 0xffff) === 0) return false;
  if (backdoor(DATA, 1)[0] !== VERSION_ID) return false;
  backdoor(COMMAND, REQUEST_ABSOLUTE);
  active = true;
  return true;
}

export function vmmouseActive(): boolean {
  return active;
}

/** What it has queued. */
export function vmmouseRead(): AbsolutePointer[] {
  const out: AbsolutePointer[] = [];
  while (active) {
    const status = backdoor(STATUS, 0)[0];
    if ((status & 0xffff0000) >>> 0 === 0xffff0000) {
      vmmouseInit(); // an error: start again
      break;
    }
    if ((status & 0xffff) < 4) break;
    const [flags, x, y, z] = backdoor(DATA, 4);
    out.push({
      x: (x & 0xffff) / 0x10000,
      y: (y & 0xffff) / 0x10000,
      buttons:
        (flags & 0x20 ? 1 : 0) |
        (flags & 0x10 ? 2 : 0) |
        (flags & 0x08 ? 4 : 0),
      wheel: (z << 24) >> 24, // a signed byte
    });
  }
  return out;
}
