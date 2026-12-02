// The two 8259 PICs, which the IOAPIC replaces: remapped to vectors
// 0x20-0x2f (so a spurious IRQ can't look like a CPU exception), then every
// line masked.
import { outb } from "@/hw/io";

export const PIC_VECTORS = 0x20;

export function disablePics(): void {
  outb(0x20, 0x11); // ICW1: initialize, ICW4 follows
  outb(0xa0, 0x11);
  outb(0x21, PIC_VECTORS); // ICW2: vector offsets
  outb(0xa1, PIC_VECTORS + 8);
  outb(0x21, 0x04); // ICW3: the second PIC is on IRQ 2
  outb(0xa1, 0x02);
  outb(0x21, 0x01); // ICW4: 8086 mode
  outb(0xa1, 0x01);
  outb(0x21, 0xff); // everything masked
  outb(0xa1, 0xff);
}
