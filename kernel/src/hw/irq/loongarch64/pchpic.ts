// Loongson's PCH-PIC (loongson,pch-pic-1.0: the 7A bridge's, QEMU's
// loongarch64 virt's): up to 64 device lines, each turned into an EIOINTC
// vector (HTMSI_VEC: the node's loongson,pic-base-vec plus the line), as
// level- or edge-triggered, active high, maskable. Linux's setup: every
// line routed and transformed, masked until a driver has it.
import type { FdtNode } from "@/hw/fdt";
import { fdtRegs } from "@/hw/fdt";
import { Phys, hex } from "@/hw/io";

const INT_ID = 0x00;
const INT_MASK = 0x20;
const HTMSI_EN = 0x40;
const INT_EDGE = 0x60;
const INT_CLEAR = 0x80;
const AUTO_CTRL0 = 0xc0;
const AUTO_CTRL1 = 0xe0;
const ROUTE_ENTRY = 0x100;
const HTMSI_VEC = 0x200;
const INT_POL = 0x3e0;

export class PchPic {
  readonly name: string;
  readonly path: string;
  readonly lines: number;
  private readonly regs: Phys;
  constructor(
    node: FdtNode,
    base: number,
    private readonly firstVector: number,
  ) {
    this.path = node.path();
    this.regs = new Phys(base, 0x400, true);
    this.lines = Math.min(64, ((this.regs.u32(INT_ID + 4) >>> 16) & 0xff) + 1);
    this.name = `PCH-PIC ${hex(base)}`;
    for (let i = 0; i < this.lines; i++) {
      this.regs.w8(HTMSI_VEC + i, firstVector + i);
      this.regs.w8(ROUTE_ENTRY + i, 1);
    }
    for (const w of [0, 4]) {
      this.regs.w32(INT_MASK + w, 0xffffffff);
      this.regs.w32(INT_EDGE + w, 0);
      this.regs.w32(INT_POL + w, 0);
      this.regs.w32(INT_CLEAR + w, 0xffffffff);
      this.regs.w32(AUTO_CTRL0 + w, 0);
      this.regs.w32(AUTO_CTRL1 + w, 0);
      this.regs.w32(HTMSI_EN + w, 0xffffffff);
    }
  }
  /** The EIOINTC vector line `n` raises. */
  vector(n: number): number {
    return this.firstVector + n;
  }
  private setBit(reg: number, n: number, on: boolean): void {
    const off = reg + (n >= 32 ? 4 : 0);
    const bit = 2 ** (n % 32);
    const v = this.regs.u32(off);
    const was = Math.floor(v / bit) % 2 === 1;
    if (was !== on) this.regs.w32(off, on ? v + bit : v - bit);
  }
  /** Line `n` level- or edge-triggered (active high). */
  configure(n: number, level: boolean): void {
    this.setBit(INT_EDGE, n, !level);
    this.setBit(INT_POL, n, false);
  }
  mask(n: number, masked: boolean): void {
    this.setBit(INT_MASK, n, masked);
  }
  /** An edge-triggered line's interrupt taken. */
  clear(n: number): void {
    this.regs.w32(INT_CLEAR + (n >= 32 ? 4 : 0), 2 ** (n % 32));
  }
  describe(): string {
    return `${this.name} ${this.path}, ${this.lines} lines as vectors ${this.firstVector}-${this.firstVector + this.lines - 1}`;
  }
}

const known = new Map<FdtNode, PchPic | null>();

/** The PCH-PIC a device tree node is (set up once), or null if it isn't one. */
export function pchPic(n: FdtNode): PchPic | null {
  const had = known.get(n);
  if (had !== undefined) return had;
  let pic: PchPic | null = null;
  const reg = fdtRegs(n)[0];
  if (
    __JSOS_ARCH__ === "loongarch64" &&
    n.strings("compatible").indexOf("loongson,pch-pic-1.0") >= 0 &&
    n.enabled() &&
    reg !== undefined &&
    reg.kind === "mem"
  )
    pic = new PchPic(n, reg.base, n.u32("loongson,pic-base-vec") ?? 0);
  known.set(n, pic);
  return pic;
}
