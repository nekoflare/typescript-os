// Loongson's PCH-MSI (loongson,pch-msi-1.0: the 7A bridge's, QEMU's
// loongarch64 virt's): a PCI function's message, written to its register,
// is the EIOINTC vector its data names, one of the node's range
// (loongson,msi-base-vec, loongson,msi-num-vecs). An edge, never shared.
import { physWrite } from "jsos:intrinsics";
import type { FdtNode } from "@/hw/fdt";
import { fdtRegs } from "@/hw/fdt";
import { hex, mapPhysRegister } from "@/hw/io";
import type { MsiOps } from "@/hw/irq/irq";
import type { MsiController } from "@/hw/pci/msi";
import { onMsiVector, vectorFree } from "./eiointc";

export class PchMsi implements MsiController {
  readonly name: string;
  constructor(
    private readonly address: number,
    private readonly first: number,
    private readonly count: number,
  ) {
    this.name = `PCH-MSI ${hex(address)} (vectors ${first}-${first + count - 1})`;
  }
  alloc(name: string, source: string, ops: MsiOps, handler: () => void) {
    let v = -1;
    for (let i = this.first + this.count - 1; i >= this.first && v < 0; i--)
      if (vectorFree(i)) v = i;
    if (v < 0) throw new Error(`${this.name}: out of vectors`);
    const line = onMsiVector(v, name, `${source} (${this.name})`, ops, handler);
    return { line, address: this.address, data: v };
  }
  /** Writes message `data` as a device would (the self-test). */
  raise(data: number): void {
    mapPhysRegister(this.address, 8);
    physWrite(this.address, 32, data);
  }
}

const known = new Map<FdtNode, PchMsi | null>();

/** The MSI controller a device tree node is, if it's a PCH-MSI (made once); null otherwise. */
export function pchMsi(n: FdtNode): PchMsi | null {
  const had = known.get(n);
  if (had !== undefined) return had;
  let c: PchMsi | null = null;
  const reg = fdtRegs(n)[0];
  const first = n.u32("loongson,msi-base-vec");
  const count = n.u32("loongson,msi-num-vecs");
  if (
    __JSOS_ARCH__ === "loongarch64" &&
    n.strings("compatible").indexOf("loongson,pch-msi-1.0") >= 0 &&
    n.enabled() &&
    reg !== undefined &&
    reg.kind === "mem" &&
    first !== null &&
    count !== null &&
    count > 0
  )
    c = new PchMsi(reg.base, first, Math.min(count, 256 - first));
  known.set(n, c);
  return c;
}
