// IOAPICs: each takes a range of global system interrupts (GSIs, from its
// base in the MADT) and sends each pin's to a vector on a CPU, by its
// redirection table. Registers are reached through a window: write the
// register's number to IOREGSEL, then read or write IOWIN.
import type { IoApic, Polarity, Trigger } from "@/hw/acpi/acpi";
import { Phys } from "@/hw/io";

const IOREGSEL = 0x00;
const IOWIN = 0x10;
const MASKED = 1 << 16;

export class IoApicChip {
  readonly regs: Phys;
  readonly pins: number;
  readonly id: number;
  readonly address: number;
  readonly gsiBase: number;

  constructor(info: IoApic) {
    this.id = info.id;
    this.address = info.address;
    this.gsiBase = info.gsiBase;
    this.regs = new Phys(info.address, 4096, true);
    this.pins = ((this.read(1) >>> 16) & 0xff) + 1;
  }
  read(reg: number): number {
    this.regs.w32(IOREGSEL, reg);
    return this.regs.u32(IOWIN);
  }
  write(reg: number, v: number): void {
    this.regs.w32(IOREGSEL, reg);
    this.regs.w32(IOWIN, v);
  }
  handles(gsi: number): boolean {
    return gsi >= this.gsiBase && gsi < this.gsiBase + this.pins;
  }

  /** Sends `pin` to `vector` on the CPU with APIC ID `cpu`, masked or not. */
  route(
    pin: number,
    vector: number,
    trigger: Trigger,
    polarity: Polarity,
    cpu: number,
    masked: boolean,
  ): void {
    const low =
      vector |
      (polarity === "low" ? 1 << 13 : 0) |
      (trigger === "level" ? 1 << 15 : 0) |
      (masked ? MASKED : 0);
    this.write(0x10 + 2 * pin + 1, cpu << 24);
    this.write(0x10 + 2 * pin, low >>> 0);
  }
  mask(pin: number, masked: boolean): void {
    const low = this.read(0x10 + 2 * pin);
    this.write(0x10 + 2 * pin, (masked ? low | MASKED : low & ~MASKED) >>> 0);
  }
  maskAll(): void {
    for (let pin = 0; pin < this.pins; pin++)
      this.write(0x10 + 2 * pin, MASKED);
  }
}
