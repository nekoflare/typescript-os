// Arm's GIC. The platform's C drives it (platform/aarch64/gic.c) and sets
// it up with the generic timer for the scheduler; vectors are its INTIDs.
// A device tree interrupt on it is routed by onGic, a GICv2m frame's
// messages by onGicMsi (gicv2m.ts). The C entry disables an interrupt as it
// records it; dispatch enables it again after the handlers (unless a
// driver masked it there).
import {
  gicEnable,
  gicInfo,
  gicLine,
  gicPend,
  irqEnable,
} from "jsos:intrinsics";
import { fdt } from "@/hw/fdt";
import type { Irq } from "@/hw/resource";
import {
  TIMER_VECTOR,
  claim,
  dispatch,
  entryAt,
  line,
  setController,
  share,
  unclaim,
} from "@/hw/irq/irq";
import type { Entry, Line, MsiOps } from "@/hw/irq/irq";

/** The GIC's version, INTIDs and node, once startGic ran. */
let gic: { version: number; lines: number; path: string | null } | null = null;

/** An INTID's entry, which the GIC masks. */
function onGicLine(e: Entry, level: boolean, msi: MsiOps | null): void {
  if (__JSOS_ARCH__ !== "aarch64") return;
  e.at = `INTID ${e.vector}`;
  e.level = level;
  e.eoi = true;
  e.mask = (masked) => {
    if (msi) msi.mask(masked);
    gicEnable(e.vector, !masked);
  };
  e.release = () => {
    if (msi) msi.release();
    gicEnable(e.vector, false);
  };
  gicLine(e.vector, !level);
}

/**
 * The platform's C has set up the GIC and the generic timer
 * (platform/aarch64/gic.c) for the scheduler; this turns interrupts on.
 */
export function startGic(): boolean {
  if (__JSOS_ARCH__ !== "aarch64") return false;
  if (gic !== null) return true;
  const info = gicInfo();
  if (info === undefined) return false;
  const [version, lines, phandle] = info;
  const node = fdt()?.phandles.get(phandle);
  gic = { version, lines, path: node ? node.path() : null };
  claim(
    TIMER_VECTOR,
    "timer",
    "generic timer (virtual), through the platform",
    () => {},
  );
  setController({ route, selfTest, describe, ignores: () => false });
  irqEnable(true);
  return true;
}

/**
 * Routes a device tree interrupt on the GIC (cells: SPI 0 or PPI 1, its
 * number, flags: 1 or 2 edge, 4 or 8 level) to `handler`. Level lines can
 * be shared.
 */
function onGic(
  cells: number[],
  name: string,
  source: string,
  handler: () => void,
): Line {
  if (__JSOS_ARCH__ !== "aarch64" || gic === null)
    throw new Error("interrupts aren't running");
  if (cells.length < 3 || cells[0] > 1)
    throw new Error(`unsupported GIC interrupt <${cells.join(" ")}>`);
  const intid = cells[1] + (cells[0] === 0 ? 32 : 16);
  if (intid >= gic.lines)
    throw new Error(`INTID ${intid} is beyond the GIC's ${gic.lines}`);
  const level = (cells[2] & 0xf) === 4 || (cells[2] & 0xf) === 8;
  const shared = entryAt(intid);
  if (shared !== undefined) {
    if (!shared.level || !level || shared.at === null)
      throw new Error(`INTID ${intid} is taken by ${shared.name}`);
    return share(shared, name, handler);
  }
  const e = claim(intid, name, source, handler);
  onGicLine(e, level, null);
  return line(e, handler);
}

/**
 * SPI `intid` as a message-signalled interrupt (a GICv2m frame turns a
 * device's write into it): edge-triggered, never shared.
 */
export function onGicMsi(
  intid: number,
  name: string,
  source: string,
  ops: MsiOps,
  handler: () => void,
): Line {
  if (__JSOS_ARCH__ !== "aarch64" || gic === null)
    throw new Error("interrupts aren't running");
  const had = entryAt(intid);
  if (had !== undefined)
    throw new Error(`INTID ${intid} is taken by ${had.name}`);
  const e = claim(intid, name, source, handler);
  onGicLine(e, false, ops);
  return line(e, handler);
}

/** The device tree's interrupts whose controller is the GIC. */
function route(
  irq: Irq,
  name: string,
  source: string,
  handler: () => void,
): Line {
  if (irq.type === "fdt") {
    if (gic !== null && irq.controller === gic.path)
      return onGic(irq.cells, name, source, handler);
    throw new Error(`no driver for the interrupt controller ${irq.controller}`);
  }
  if (irq.type === "none") throw new Error(irq.why);
  throw new Error(`no controller here for ${irq.type} interrupts`);
}

/**
 * The GIC's last SPI (no device has one that high on the boards so far)
 * made pending as a device would raise it, edge-triggered: the entry
 * records it, dispatch runs its handler.
 */
function selfTest(): boolean {
  if (__JSOS_ARCH__ !== "aarch64" || gic === null) return false;
  const intid = gic.lines - 1;
  if (entryAt(intid) !== undefined) return false;
  let ran = false;
  const e = claim(intid, "self-test", "GIC pending bit", () => (ran = true));
  e.eoi = true;
  gicLine(intid, true);
  gicPend(intid);
  for (let i = 0; i < 1000 && !ran; i++) dispatch();
  gicEnable(intid, false);
  unclaim(intid);
  return ran;
}

function describe(): string[] {
  return gic === null
    ? ["interrupts: no GIC, so none"]
    : [
        `interrupts: GICv${gic.version} ${gic.path ?? "(no phandle)"}, ${gic.lines} INTIDs, generic timer (virtual)`,
      ];
}
