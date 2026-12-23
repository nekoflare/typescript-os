// QEMU's firmware configuration device, memory-mapped (aarch64 virt: the
// device tree's qemu,fw-cfg-mmio): named files the VM was started with,
// read through the data register, and written by DMA (ramfb's
// configuration). x86's is at I/O ports; the platform's C reads boot
// options from either (bootOption).
//
// Registers: data at +0 (read a byte at a time), the selector at +8 (16
// bits, big-endian), the DMA address at +16 (64 bits, big-endian; writing
// its low half starts the transfer, which QEMU completes before the write
// returns). A DMA descriptor is {control, length, address}, big-endian.
import { type Device, type Driver, type DriverInstance } from "@/hw/device";
import { dmaBarrier, dmaChunk, type DmaBuffer } from "@/hw/dma";
import type { Phys } from "@/hw/io";

const DATA = 0;
const SELECTOR = 8;
const DMA_ADDRESS = 16;
const SIGNATURE = 0x0000;
const FEATURES = 0x0001;
const FEATURE_DMA = 1 << 1;
const FILE_DIR = 0x0019;
const DMA_ERROR = 0x01;
const DMA_SELECT = 0x08;
const DMA_WRITE = 0x10;

const TWO_32 = 4294967296;
const bswap32 = (v: number): number =>
  (((v & 0xff) << 24) |
    ((v & 0xff00) << 8) |
    ((v >>> 8) & 0xff00) |
    (v >>> 24)) >>>
  0;

export type FwCfgFile = { name: string; size: number; select: number };

export class FwCfg {
  readonly files: FwCfgFile[] = [];
  readonly dma: boolean;
  private desc: DmaBuffer | null = null;

  constructor(private regs: Phys) {
    this.select(SIGNATURE);
    let sig = "";
    for (let i = 0; i < 4; i++) sig += String.fromCharCode(this.byte());
    if (sig !== "QEMU")
      throw new Error(`fw_cfg: bad signature ${JSON.stringify(sig)}`);
    this.select(FEATURES);
    this.dma = (this.byte() & FEATURE_DMA) !== 0;
    this.select(FILE_DIR);
    const count = this.be32();
    for (let i = 0; i < count; i++) {
      const size = this.be32();
      const select = (this.byte() << 8) | this.byte();
      (this.byte(), this.byte());
      let name = "";
      for (let k = 0; k < 56; k++) {
        const c = this.byte();
        if (c !== 0 && name.length === k) name += String.fromCharCode(c);
      }
      this.files.push({ name, size, select });
    }
  }

  file(name: string): FwCfgFile | null {
    return this.files.find((f) => f.name === name) ?? null;
  }

  /** The file's bytes, through the data register. */
  read(f: FwCfgFile): Uint8Array {
    const out = new Uint8Array(f.size);
    this.select(f.select);
    for (let i = 0; i < f.size; i++) out[i] = this.byte();
    return out;
  }

  /** Writes `data` (in DMA memory) over the start of the file: needs DMA, as writes through the data register are gone since QEMU 2.4. */
  write(f: FwCfgFile, data: DmaBuffer, length = data.size): void {
    if (!this.dma) throw new Error("fw_cfg: no DMA interface, so no writes");
    const d = (this.desc ??= dmaChunk(16, 16));
    d.w32(0, bswap32(((f.select << 16) | DMA_SELECT | DMA_WRITE) >>> 0));
    d.w32(4, bswap32(length));
    d.w32(8, bswap32(Math.floor(data.phys / TWO_32)));
    d.w32(12, bswap32(data.phys % TWO_32));
    dmaBarrier();
    this.regs.w32(DMA_ADDRESS, bswap32(Math.floor(d.phys / TWO_32)));
    this.regs.w32(DMA_ADDRESS + 4, bswap32(d.phys % TWO_32));
    for (let i = 0; i < 1000000; i++) {
      dmaBarrier();
      const control = bswap32(d.r32(0));
      if (control & DMA_ERROR)
        throw new Error(`fw_cfg: DMA write to ${f.name} failed`);
      if (control === 0) return;
    }
    throw new Error(`fw_cfg: DMA write to ${f.name} never finished`);
  }

  private select(item: number): void {
    this.regs.w16(SELECTOR, ((item & 0xff) << 8) | (item >>> 8));
  }
  private byte(): number {
    return this.regs.u8(DATA);
  }
  private be32(): number {
    let v = 0;
    for (let i = 0; i < 4; i++) v = v * 256 + this.byte();
    return v;
  }
}

let device: FwCfg | null = null;

/** The fw_cfg device a driver bound, or null (not QEMU, or not yet: startDevices). */
export function fwCfg(): FwCfg | null {
  return device;
}

export const fwCfgDriver: Driver = {
  name: "fw_cfg",
  matches: [{ compatible: "qemu,fw-cfg-mmio" }],
  about: {
    title: "QEMU Firmware Configuration Device",
    manufacturer: "QEMU",
    class: "System",
  },
  probe(dev: Device): DriverInstance | null {
    const regs = dev.mem(0);
    if (regs === null) return null;
    const f = new FwCfg(regs);
    device = f;
    return {
      status: () => `${f.files.length} files${f.dma ? ", DMA" : ""}`,
      remove: () => {
        if (device === f) device = null;
      },
    };
  },
};
