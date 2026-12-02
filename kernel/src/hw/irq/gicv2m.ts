// Arm's GICv2m: MSIs for a GICv2 (QEMU virt's, Arm's GIC-400 based SoCs).
// A frame (arm,gic-v2m-frame, under the GIC's node) owns a range of SPIs;
// a device raises one by writing its INTID to the frame's SETSPI register,
// so a message is an edge on an SPI. The range is MSI_TYPER's, unless the
// node overrides it (arm,msi-base-spi, arm,msi-num-spis).
import type { FdtNode } from "@/hw/fdt";
import { fdtRegs } from "@/hw/fdt";
import { Phys, hex } from "@/hw/io";
import { onGicMsi } from "./irq";
import type { MsiController } from "@/hw/pci/msi";

const MSI_TYPER = 0x008;
const MSI_SETSPI_NS = 0x040;

class GicV2m implements MsiController {
  readonly name: string;
  private readonly used = new Set<number>();
  constructor(
    private readonly base: number,
    private readonly first: number,
    private readonly count: number,
  ) {
    this.name = `GICv2m ${hex(base)} (SPIs ${first}-${first + count - 1})`;
  }
  alloc(
    name: string,
    source: string,
    ops: { mask(masked: boolean): void; release(): void },
    handler: () => void,
  ) {
    let intid = -1;
    for (let i = this.first; i < this.first + this.count && intid < 0; i++)
      if (!this.used.has(i)) intid = i;
    if (intid < 0) throw new Error(`${this.name}: out of SPIs`);
    this.used.add(intid);
    const line = onGicMsi(
      intid,
      name,
      `${source} (${this.name})`,
      {
        mask: ops.mask,
        release: () => {
          ops.release();
          this.used.delete(intid);
        },
      },
      handler,
    );
    return { line, address: this.base + MSI_SETSPI_NS, data: intid };
  }
}

const frames = new Map<FdtNode, MsiController | null>();

/** The MSI controller a device tree node is, if it's a GICv2m frame (made once); null otherwise. */
export function gicV2mFrame(n: FdtNode): MsiController | null {
  const known = frames.get(n);
  if (known !== undefined) return known;
  let c: MsiController | null = null;
  const reg = fdtRegs(n)[0];
  if (
    n.strings("compatible").indexOf("arm,gic-v2m-frame") >= 0 &&
    n.enabled() &&
    reg !== undefined &&
    reg.kind === "mem"
  ) {
    const regs = new Phys(reg.base, 0x1000, true);
    const typer = regs.u32(MSI_TYPER);
    const first = n.u32("arm,msi-base-spi") ?? (typer >>> 16) & 0x3ff;
    const count = n.u32("arm,msi-num-spis") ?? typer & 0x3ff;
    if (count > 0) c = new GicV2m(reg.base, first, count);
  }
  frames.set(n, c);
  return c;
}
