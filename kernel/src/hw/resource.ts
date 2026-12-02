// What a device occupies, whichever firmware described it: register ranges
// in memory or I/O space, interrupts, DMA channels. ACPI's _CRS (acpi.js's
// decodeResources), a device tree's reg/interrupts (fdt.ts) and PCI's BARs
// and interrupt pins (pci.ts, through _PRT) all become these, so drivers
// (device.ts) ask for "my first I/O range" or "my interrupt" without caring
// which.
import type { Polarity, Trigger } from "./acpi/acpi";
import { hex } from "./io";

/**
 * An interrupt, as far as the firmware said:
 * - isa: an ISA IRQ, which the MADT's overrides may move to another GSI or
 *   give another trigger and polarity (an ACPI IRQ descriptor);
 * - gsi: a global system interrupt, an IOAPIC pin (ACPI's Extended
 *   Interrupt descriptor, _PRT);
 * - fdt: a device tree's interrupt specifier, cells only the controller at
 *   `controller` (a node path) knows how to read;
 * - none: there should be one but it can't be routed (`why`).
 */
export type Irq =
  | {
      type: "isa";
      irq: number;
      trigger: Trigger;
      polarity: Polarity;
      shared: boolean;
    }
  | {
      type: "gsi";
      gsi: number;
      trigger: Trigger;
      polarity: Polarity;
      shared: boolean;
    }
  | { type: "fdt"; controller: string; cells: number[] }
  | { type: "none"; why: string };

/**
 * One resource. `window` ranges are a bridge's: what it forwards to the
 * devices behind it, not registers of its own.
 */
export type Resource =
  | {
      kind: "mem";
      base: number;
      size: number;
      prefetchable: boolean;
      window: boolean;
    }
  | { kind: "io"; base: number; size: number; window: boolean }
  | { kind: "bus"; base: number; size: number }
  | { kind: "irq"; irq: Irq }
  | { kind: "dma"; channel: number };

function size(n: number): string {
  if (n >= 1048576 && n % 1048576 === 0) return `${n / 1048576} MiB`;
  if (n >= 1024 && n % 1024 === 0) return `${n / 1024} KiB`;
  return String(n);
}

export function describeIrq(i: Irq): string {
  switch (i.type) {
    case "isa":
      return `IRQ ${i.irq} (${i.trigger}, active ${i.polarity}${i.shared ? ", shared" : ""})`;
    case "gsi":
      return `GSI ${i.gsi} (${i.trigger}, active ${i.polarity}${i.shared ? ", shared" : ""})`;
    case "fdt":
      return `interrupt <${i.cells.map((c) => hex(c)).join(" ")}> of ${i.controller}`;
    case "none":
      return `interrupt: ${i.why}`;
  }
}

/** "mem 0xfebd0000 (4 KiB)", "io 0x60 (1)", "IRQ 1 (edge, active high)". */
export function describeResource(r: Resource): string {
  switch (r.kind) {
    case "mem":
      return `${r.window ? "window " : ""}mem ${hex(r.base)} (${size(r.size)}${r.prefetchable ? ", prefetchable" : ""})`;
    case "io":
      return `${r.window ? "window " : ""}io ${hex(r.base)} (${size(r.size)})`;
    case "bus":
      return `buses ${r.base}-${r.base + r.size - 1}`;
    case "irq":
      return describeIrq(r.irq);
    case "dma":
      return `DMA ${r.channel}`;
  }
}
