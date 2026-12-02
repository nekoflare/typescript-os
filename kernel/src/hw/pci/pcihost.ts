// The device tree's generic PCI Express host (pci-host-ecam-generic: QEMU's
// virt, and SoCs whose firmware sets the controller up as ECAM): config
// space from `reg` (bus-range's first bus at its start), windows from
// `ranges`, INTx through `interrupt-map`, MSIs to what msi-map or
// msi-parent names (a GICv2m frame, a PCH-MSI; an ITS has no driver yet,
// so INTx).
// Nothing assigned BARs (no firmware ran, or it left them to the OS as
// Linux expects), so enumeration does, unless /chosen says
// linux,pci-probe-only.
//
// A controller that needs bringing up first (link training, its own config
// access: Broadcom's on the Raspberry Pi 5) is a driver like this one that
// builds its own PciHost and calls addPciHost once it's ready.
import {
  type Device,
  type Driver,
  type DriverInstance,
  registerDriver,
} from "@/hw/device";
import { addPciHost } from "@/hw/enumerate";
import {
  type FdtNode,
  addressCells,
  fdt,
  fdtInterruptMap,
  fdtRegs,
  fdtTranslate,
  sizeCells,
} from "@/hw/fdt";
import { gicV2mFrame } from "@/hw/irq/aarch64/gicv2m";
import { pchMsi } from "@/hw/irq/loongarch64/pchmsi";
import { hex } from "@/hw/io";
import type { MsiController } from "./msi";
import { EcamHost, type PciWindow } from "./pci";

const TWO_32 = 4294967296;

/** `ranges` of a PCI bus node: 3-cell PCI addresses (space in phys.hi bits 24-25, prefetchable bit 30) to the parent's. */
export function pciWindows(n: FdtNode): PciWindow[] {
  const r = n.cells("ranges");
  const pac = addressCells(n.parent);
  const sc = sizeCells(n);
  const step = 3 + pac + sc;
  const out: PciWindow[] = [];
  for (let i = 0; i + step <= r.length; i += step) {
    const space = (r[i] >>> 24) & 3;
    const pciBase = r[i + 1] * TWO_32 + r[i + 2];
    let parent = 0;
    for (let k = 0; k < pac; k++) parent = parent * TWO_32 + r[i + 3 + k];
    let size = 0;
    for (let k = 0; k < sc; k++) size = size * TWO_32 + r[i + 3 + pac + k];
    const cpuBase = n.parent === null ? parent : fdtTranslate(n.parent, parent);
    if (cpuBase === null || size === 0 || space === 0) continue;
    out.push({
      kind: space === 1 ? "io" : space === 2 ? "mem32" : "mem64",
      prefetchable: ((r[i] >>> 30) & 1) === 1,
      cpuBase,
      pciBase,
      size,
    });
  }
  return out;
}

/** The MSI controller msi-map (its first entry's) or msi-parent names, if there's a driver for it. */
function msiController(n: FdtNode): MsiController | null {
  const t = fdt();
  if (t === null) return null;
  const map = n.cells("msi-map");
  const ph = map.length >= 4 ? map[1] : n.u32("msi-parent");
  const target = ph === null ? undefined : t.phandles.get(ph);
  if (target === undefined) return null;
  return __JSOS_ARCH__ === "loongarch64"
    ? pchMsi(target)
    : __JSOS_ARCH__ === "aarch64"
      ? gicV2mFrame(target)
      : null;
}

const ecamDriver: Driver = {
  name: "pci-host-ecam",
  matches: [{ compatible: "pci-host-ecam-generic" }],
  probe(dev: Device): DriverInstance | null {
    const n = dev.fdt;
    const t = fdt();
    const reg = n === null ? undefined : fdtRegs(n)[0];
    if (n === null || t === null || reg === undefined || reg.kind !== "mem")
      return null;
    const range = n.cells("bus-range");
    const busStart = range.length >= 2 ? range[0] : 0;
    const busEnd = Math.min(
      range.length >= 2 ? range[1] : 255,
      busStart + Math.floor(reg.size / 1048576) - 1,
    );
    const probeOnly =
      t.root.child("chosen")?.has("linux,pci-probe-only") ?? false;
    const windows = probeOnly ? [] : pciWindows(n);
    const msi = msiController(n);
    const host = new EcamHost(
      `${n.name}`,
      reg.base - busStart * 1048576,
      n.u32("linux,pci-domain") ?? 0,
      busStart,
      busEnd,
      windows,
      msi,
      (device, pin) =>
        fdtInterruptMap(
          t,
          n,
          [(busStart << 16) | (device << 11), 0, 0],
          [pin + 1],
        ),
    );
    const count = addPciHost(host, dev);
    const ecam = `ECAM ${hex(reg.base)}, buses ${busStart}-${busEnd}`;
    return {
      status: () =>
        `${count} functions, ${ecam}${probeOnly ? ", probe only" : ""}, MSI ${msi === null ? "none (INTx)" : msi.name}`,
    };
  },
};

export function registerPciHosts(): void {
  registerDriver(ecamDriver);
}
