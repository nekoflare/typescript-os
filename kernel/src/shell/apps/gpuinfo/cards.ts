// The machine's graphics cards, as PCI and their drivers describe them: for
// GPUInfo, which is told in its agent (apps.tsx's `told`), the tree of
// devices being the desktop's. Most of them don't draw for @/gfx, as there
// are few drivers for GPUs' engines (@/gpu), and more for showing pixels.
import { useDisplay } from "@/display";
import { eachDevice } from "@/hw/device";
import {
  CAP_PCIE,
  address,
  deviceName,
  findCapability,
  vendorName,
} from "@/hw/pci/pci";
import type { PciFunction } from "@/hw/pci/pci";

export type Card = {
  /** Its device's place in the tree, by which an adapter is known to be it. */
  path: string;
  name: string;
  vendor: string;
  vendorId: number;
  deviceId: number;
  subvendor: string | null;
  subsystemId: number;
  revision: number;
  /** "PCI 0000:01:00.0", "PCIe x16 4.0 @ x16 4.0". */
  bus: string;
  driver: string | null;
  /** The largest of its memory the CPU can reach (bytes). */
  aperture: number;
  mode: string;
};

const DISPLAY = 0x03;
/** A link's speed code to the PCI Express version that has it. */
const VERSIONS = ["?", "1.1", "2.0", "3.0", "4.0", "5.0", "6.0"];

/** What its slot can do, and what it does now. */
function busOf(f: PciFunction): string {
  const cap = findCapability(f, CAP_PCIE);
  if (cap === null) return `PCI ${address(f)}`;
  const link = (v: number): string | null => {
    const lanes = (v >> 4) & 0x3f;
    return lanes === 0 ? null : `x${lanes} ${VERSIONS[v & 0xf] ?? "?"}`;
  };
  // Link Capabilities, Link Status.
  const can = link(f.config.u32(cap.offset + 0x0c));
  const does = link(f.config.u16(cap.offset + 0x12));
  // (A device that's part of the root complex has no link.)
  if (can === null) return `PCIe ${address(f)}`;
  return does === null ? `PCIe ${can}` : `PCIe ${can} @ ${does}`;
}

export function graphicsCards(): Card[] {
  const { mode, adapter } = useDisplay.getState();
  const out: Card[] = [];
  eachDevice((d) => {
    const f = d.pci;
    if (f === null || f.classCode !== DISPLAY) return;
    out.push({
      path: d.path(),
      name: `${vendorName(f.vendorId)} ${deviceName(f)}`,
      vendor: vendorName(f.vendorId),
      vendorId: f.vendorId,
      deviceId: f.deviceId,
      subvendor:
        f.subsystemVendor === 0 || f.subsystemVendor === 0xffff
          ? null
          : vendorName(f.subsystemVendor),
      subsystemId: f.subsystemId,
      revision: f.revision,
      bus: busOf(f),
      driver: d.driver === null ? null : (adapter?.file ?? d.driver.name),
      aperture: f.bars.reduce(
        (n, b) => (b.kind === "memory" ? Math.max(n, b.size) : n),
        0,
      ),
      mode: `${mode.width} x ${mode.height}, ${mode.bpp} bit${mode.rate === undefined ? "" : `, ${Math.round(mode.rate)} Hz`}`,
    });
  });
  return out;
}
