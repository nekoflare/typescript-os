// Loongson's interrupt controllers (QEMU's loongarch64 virt; the 3A5000 and
// 3A6000 with a 7A bridge). The CPU's EIOINTC has 256 vectors, which are
// the vectors here; its registers are IOCSRs, so the platform's C drives
// it (platform/loongarch64/eiointc.c) and the CPU's timer is the
// scheduler's. Devices reach it through the bridge: their lines through a
// PCH-PIC (pchpic.ts), which gives each line a vector, PCI functions'
// messages through a PCH-MSI (pchmsi.ts), whose writes are vectors. A
// level-triggered line's vector is held off as it arrives (the entry
// disables it) until dispatch is done with it; a message's isn't.
import {
  eiointcEnable,
  eiointcInfo,
  eiointcLine,
  irqEnable,
} from "jsos:intrinsics";
import { fdt } from "@/hw/fdt";
import type { FdtNode } from "@/hw/fdt";
import type { Irq } from "@/hw/resource";
import {
  TIMER_VECTOR,
  claim,
  dispatch,
  entryAt,
  line,
  setController,
  share,
} from "@/hw/irq/irq";
import type { Line, MsiOps } from "@/hw/irq/irq";
import { pchPic } from "./pchpic";
import type { PchPic } from "./pchpic";
import { pchMsi } from "./pchmsi";
import type { PchMsi } from "./pchmsi";

/** The EIOINTC's vectors and node, once startEiointc ran. */
let eio: { vectors: number; node: FdtNode | null } | null = null;
const pics: PchPic[] = [];

/** Whether vector `v` is free. */
function free(v: number): boolean {
  return v !== TIMER_VECTOR && entryAt(v) === undefined;
}

/**
 * Vector `vector` for a PCH-PIC's line `n`: level-triggered lines are
 * held off as they arrive and can be shared; an edge's is cleared at the
 * PCH-PIC before its handler runs.
 */
export function onPicLine(
  pic: PchPic,
  n: number,
  level: boolean,
  name: string,
  source: string,
  handler: () => void,
): Line {
  if (__JSOS_ARCH__ !== "loongarch64" || eio === null)
    throw new Error("interrupts aren't running");
  const vector = pic.vector(n);
  const at = `${pic.name} line ${n}`;
  const had = entryAt(vector);
  if (had !== undefined) {
    if (!had.level || !level || had.at !== at)
      throw new Error(`vector ${vector} (${at}) is taken by ${had.name}`);
    return share(had, name, handler);
  }
  const run = level
    ? handler
    : () => {
        pic.clear(n);
        handler();
      };
  const e = claim(vector, name, source, run);
  e.at = at;
  e.level = level;
  e.eoi = level;
  e.mask = (masked) => pic.mask(n, masked);
  e.release = () => {
    pic.mask(n, true);
    eiointcEnable(vector, false);
  };
  pic.configure(n, level);
  eiointcLine(vector, level);
  pic.mask(n, false);
  return line(e, run);
}

/** Vector `vector` as a message's (a PCH-MSI's): an edge, never shared. */
export function onMsiVector(
  vector: number,
  name: string,
  source: string,
  ops: MsiOps,
  handler: () => void,
): Line {
  if (__JSOS_ARCH__ !== "loongarch64" || eio === null)
    throw new Error("interrupts aren't running");
  const had = entryAt(vector);
  if (had !== undefined)
    throw new Error(`vector ${vector} is taken by ${had.name}`);
  const e = claim(vector, name, source, handler);
  e.mask = ops.mask;
  e.release = () => {
    ops.release();
    eiointcEnable(vector, false);
  };
  eiointcLine(vector, false);
  return line(e, handler);
}

/** Whether vector `v` is one nobody has (a PCH-MSI's to give). */
export function vectorFree(v: number): boolean {
  return free(v);
}

/**
 * The platform's C has set up the EIOINTC (all its vectors to this CPU)
 * and the timer for the scheduler; this sets up the device tree's
 * PCH-PICs and turns interrupts on.
 */
export function startEiointc(): boolean {
  if (__JSOS_ARCH__ !== "loongarch64") return false;
  if (eio !== null) return true;
  const info = eiointcInfo();
  if (info === undefined) return false;
  const [vectors, phandle] = info;
  const t = fdt();
  eio = { vectors, node: t?.phandles.get(phandle) ?? null };
  const walk = (n: FdtNode): void => {
    const pic = pchPic(n);
    if (pic !== null) pics.push(pic);
    for (const c of n.children) walk(c);
  };
  if (t !== null) walk(t.root);
  claim(
    TIMER_VECTOR,
    "timer",
    "the CPU's timer, through the platform",
    () => {},
  );
  setController({ route, selfTest, describe, ignores: () => false });
  irqEnable(true);
  return true;
}

/** The device tree's interrupts whose controller is a PCH-PIC (cells: line, flags: 1 or 2 edge, 4 or 8 level). */
function route(
  irq: Irq,
  name: string,
  source: string,
  handler: () => void,
): Line {
  if (irq.type === "fdt") {
    const pic = pics.find((p) => p.path === irq.controller);
    if (pic === undefined)
      throw new Error(
        `no driver for the interrupt controller ${irq.controller}`,
      );
    if (irq.cells.length < 1 || irq.cells[0] >= pic.lines)
      throw new Error(`no such ${pic.name} line <${irq.cells.join(" ")}>`);
    const flags = irq.cells.length > 1 ? irq.cells[1] & 0xf : 4;
    return onPicLine(
      pic,
      irq.cells[0],
      flags === 4 || flags === 8,
      name,
      source,
      handler,
    );
  }
  if (irq.type === "none") throw new Error(irq.why);
  throw new Error(`no controller here for ${irq.type} interrupts`);
}

/** The first PCH-MSI in the device tree, if any. */
function firstMsi(): PchMsi | null {
  const t = fdt();
  if (t === null) return null;
  let found: PchMsi | null = null;
  const walk = (n: FdtNode): void => {
    if (found === null) found = pchMsi(n);
    for (const c of n.children) if (found === null) walk(c);
  };
  walk(t.root);
  return found;
}

/**
 * A message written to a PCH-MSI by the CPU, as a device would: the
 * controller makes it its vector, the entry records it, dispatch runs its
 * handler. Without a PCH-MSI, nothing to raise one with.
 */
function selfTest(): boolean {
  if (__JSOS_ARCH__ !== "loongarch64" || eio === null) return false;
  const msi = firstMsi();
  if (msi === null) return false;
  let ran = false;
  const m = msi.alloc(
    "self-test",
    "a message from the CPU",
    { mask: () => {}, release: () => {} },
    () => (ran = true),
  );
  msi.raise(m.data);
  for (let i = 0; i < 1000 && !ran; i++) dispatch();
  m.line.free();
  return ran;
}

function describe(): string[] {
  if (eio === null) return ["interrupts: no EIOINTC, so none"];
  return [
    `interrupts: EIOINTC ${eio.node?.path() ?? "(no device tree node)"}, ${eio.vectors} vectors, the CPU's timer`,
    ...pics.map((p) => `interrupts: ${p.describe()}`),
  ];
}
