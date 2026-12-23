// PCI message-signalled interrupts. Instead of asserting a pin that an
// IOAPIC turns into a vector, the device writes a message (data: the
// vector) to an address (the local APIC's), so each interrupt is a vector
// of its own, edge-triggered, never shared. Two capabilities say how:
//
// - MSI (05h): one address and data, the device asking for 1-32 vectors
//   (only one is used here); masking per vector is optional.
// - MSI-X (11h): a table in one of the device's BARs, an address, data and
//   a mask bit per entry, up to 2048 of them.
//
// pciVectors is what drivers call, after Linux's pci_alloc_irq_vectors:
// MSI-X if the device has it, else MSI, else its INTx pin (through _PRT,
// or its host's map).
//
// Where messages go is the host's MSI controller (PciHost.msi): x86's
// local APIC when the host doesn't say (irq/x86_64/apic.ts's onMsi), a GICv2m frame
// on aarch64 (irq/aarch64/gicv2m.ts); a host without one gets INTx.
//
//   const irq = pciVectors(dev, "xhci", (i) => service(i), { max: 1 });
//   irq.kind; // "msix", "msi" or "intx"
import type { Device } from "@/hw/device";
import { Phys, hex } from "@/hw/io";
import { onMsi } from "@/hw/irq/x86_64/apic";
import type { Line, MsiOps } from "@/hw/irq/irq";
import {
  CAP_MSI,
  CAP_MSIX,
  COMMAND_BUS_MASTER,
  COMMAND_MEMORY,
  findCapability,
  pciBar,
  pciCommand,
} from "./pci";
import type { PciFunction } from "./pci";
import { describeIrq } from "@/hw/resource";

export type PciIrqKind = "msix" | "msi" | "intx";

/** Something a PCI function's messages can be sent to: an interrupt each. */
export interface MsiController {
  readonly name: string;
  /** A new interrupt for `handler`: its line, and the address and data the device writes to raise it. Throws when out of them. */
  alloc(
    name: string,
    source: string,
    ops: MsiOps,
    handler: () => void,
  ): { line: Line; address: number; data: number };
}

/** x86's: the local APIC, a vector per message. */
const lapicMsi: MsiController = { name: "LAPIC", alloc: onMsi };

/** Where `f`'s messages go: its host's controller, x86's LAPIC if the host doesn't say, or null. */
export function controllerFor(f: PciFunction): MsiController | null {
  if (f.host.msi !== undefined) return f.host.msi;
  return __JSOS_ARCH__ === "x86_64" ? lapicMsi : null;
}

const TWO_32 = 4294967296;

export type PciVectors = {
  kind: PciIrqKind;
  /** Vector i's Line (INTx: one, maybe shared with other devices). */
  lines: Line[];
};

export type PciVectorOptions = {
  /** At most this many vectors (default 1). Fewer may come: MSI and INTx give one. */
  max?: number;
  /** The kinds to try, in order (default all three). */
  kinds?: PciIrqKind[];
};

// MSI's message control register.
const MSI_ENABLE = 0x0001;
const MSI_MULTIPLE_ENABLE = 0x0070;
const MSI_64BIT = 0x0080;
const MSI_MASKABLE = 0x0100;
// MSI-X's.
const MSIX_TABLE_SIZE = 0x07ff;
const MSIX_FUNCTION_MASK = 0x4000;
const MSIX_ENABLE = 0x8000;
const MSIX_ENTRY_MASKED = 1;

/** MSI-X: up to `count` table entries programmed and unmasked; null if the table isn't in a memory BAR. */
function msix(
  mc: MsiController,
  dev: Device,
  f: PciFunction,
  cap: number,
  count: number,
  name: string,
  handler: (i: number) => void,
): Line[] | null {
  const cfg = f.config;
  const control = cfg.u16(cap + 2);
  const size = (control & MSIX_TABLE_SIZE) + 1;
  const where = cfg.u32(cap + 4);
  const bar = pciBar(f, where & 7);
  if (bar === null || bar.kind !== "memory") return null;
  const table = new Phys(bar.address + (where & ~7), size * 16, true);
  pciCommand(f, COMMAND_MEMORY | COMMAND_BUS_MASTER);
  // Enabled with the whole function masked while the entries are written.
  cfg.w16(cap + 2, control | MSIX_ENABLE | MSIX_FUNCTION_MASK);
  for (let i = 0; i < size; i++) table.w32(i * 16 + 12, MSIX_ENTRY_MASKED);
  const n = Math.min(count, size);
  const off = (): void => cfg.w16(cap + 2, cfg.u16(cap + 2) & ~MSIX_ENABLE);
  let live = 0;
  const lines: Line[] = [];
  for (let i = 0; i < n; i++) {
    const ctl = i * 16 + 12;
    let m: ReturnType<MsiController["alloc"]>;
    try {
      m = mc.alloc(
        name,
        `${dev.path()} MSI-X ${i}`,
        {
          mask: (masked) => table.w32(ctl, masked ? MSIX_ENTRY_MASKED : 0),
          release: () => {
            table.w32(ctl, MSIX_ENTRY_MASKED);
            if (--live === 0) off();
          },
        },
        () => handler(i),
      );
    } catch (e) {
      // (There are no more of them: it has those it got.)
      if (i > 0) break;
      off();
      throw e;
    }
    live++;
    table.w32(i * 16, m.address % TWO_32);
    table.w32(i * 16 + 4, Math.floor(m.address / TWO_32));
    table.w32(i * 16 + 8, m.data);
    table.w32(ctl, 0);
    lines.push(m.line);
  }
  cfg.w16(cap + 2, (cfg.u16(cap + 2) | MSIX_ENABLE) & ~MSIX_FUNCTION_MASK);
  return lines;
}

/** MSI with one vector. */
function msi(
  mc: MsiController,
  dev: Device,
  f: PciFunction,
  cap: number,
  name: string,
  handler: (i: number) => void,
): Line {
  const cfg = f.config;
  const control = cfg.u16(cap + 2);
  const is64 = (control & MSI_64BIT) !== 0;
  const maskable = (control & MSI_MASKABLE) !== 0;
  const dataOff = cap + (is64 ? 0x0c : 0x08);
  const maskOff = cap + (is64 ? 0x10 : 0x0c);
  pciCommand(f, COMMAND_BUS_MASTER);
  const m = mc.alloc(
    name,
    `${dev.path()} MSI`,
    {
      // Without per-vector masking there's no way to hold it off at the
      // device short of disabling MSI, which would lose what comes meanwhile.
      mask: (masked) => {
        if (maskable) cfg.w32(maskOff, masked ? 1 : 0);
      },
      release: () => cfg.w16(cap + 2, cfg.u16(cap + 2) & ~MSI_ENABLE),
    },
    () => handler(0),
  );
  if (!is64 && m.address >= TWO_32) {
    m.line.free();
    throw new Error(
      `MSI: ${mc.name}'s address ${hex(m.address)} is beyond the device's 32 bits`,
    );
  }
  cfg.w32(cap + 4, m.address % TWO_32);
  if (is64) cfg.w32(cap + 8, Math.floor(m.address / TWO_32));
  cfg.w16(dataOff, m.data);
  if (maskable) cfg.w32(maskOff, 0);
  cfg.w16(cap + 2, (control & ~MSI_MULTIPLE_ENABLE) | MSI_ENABLE);
  return m.line;
}

/**
 * Interrupts for PCI function `dev`: up to `max` MSI-X vectors, else one MSI
 * vector, else its INTx line (level-triggered, maybe shared). handler(i) runs
 * from the event loop for vector i. With MSI or MSI-X, bus mastering is
 * turned on (messages are memory writes) and INTx off. The lines are the
 * device's (freed when its driver goes). Throws if none of the kinds asked
 * for works.
 */
export function pciVectors(
  dev: Device,
  name: string,
  handler: (i: number) => void,
  opts: PciVectorOptions = {},
): PciVectors {
  const f = dev.pci;
  if (f === null) throw new Error(`${dev.path()} isn't a PCI function`);
  const max = Math.max(1, opts.max ?? 1);
  const why: string[] = [];
  const mc = controllerFor(f);
  for (const kind of opts.kinds ?? ["msix", "msi", "intx"]) {
    if (kind !== "intx" && mc === null) {
      if (findCapability(f, kind === "msix" ? CAP_MSIX : CAP_MSI) !== null)
        why.push(
          `${kind === "msix" ? "MSI-X" : "MSI"}: no MSI controller for ${f.host.name}`,
        );
      continue;
    }
    if (kind === "msix") {
      const cap = findCapability(f, CAP_MSIX);
      if (cap === null) continue;
      let lines: Line[] | null;
      try {
        lines = msix(
          mc as MsiController,
          dev,
          f,
          cap.offset,
          max,
          name,
          handler,
        );
      } catch (e) {
        why.push(e instanceof Error ? e.message : String(e));
        continue;
      }
      if (lines === null) {
        why.push(
          `its MSI-X table isn't in a memory BAR (${hex(f.config.u32(cap.offset + 4))})`,
        );
        continue;
      }
      dev.pciIntx(false);
      dev.lines.push(...lines);
      return { kind, lines };
    }
    if (kind === "msi") {
      const cap = findCapability(f, CAP_MSI);
      if (cap === null) continue;
      let line: Line;
      try {
        line = msi(mc as MsiController, dev, f, cap.offset, name, handler);
      } catch (e) {
        why.push(e instanceof Error ? e.message : String(e));
        continue;
      }
      dev.pciIntx(false);
      dev.lines.push(line);
      return { kind, lines: [line] };
    }
    if (f.interruptPin === 0) continue;
    try {
      dev.pciIntx(true);
      return { kind, lines: [dev.irq(0, name, () => handler(0))] };
    } catch (e) {
      why.push(e instanceof Error ? e.message : String(e));
    }
  }
  throw new Error(
    `no interrupt${why.length ? `: ${why.join("; ")}` : " (no MSI-X, MSI or INTx pin)"}`,
  );
}

/** Has `f` send no more messages and reach no memory, whatever its driver had it do (one that ended, and turned nothing off). */
export function pciQuiet(f: PciFunction): void {
  pciCommand(f, 0, COMMAND_BUS_MASTER);
  for (const [id, enable] of [
    [CAP_MSIX, MSIX_ENABLE],
    [CAP_MSI, MSI_ENABLE],
  ]) {
    const at = findCapability(f, id)?.offset;
    if (at !== undefined) f.config.w16(at + 2, f.config.u16(at + 2) & ~enable);
  }
}

/** "MSI-X (2 vectors)", "MSI", "INTx (GSI 16 (level, active low, shared))": for drivers' status lines. */
export function describeVectors(dev: Device, v: PciVectors): string {
  if (v.kind === "msix")
    return `MSI-X${v.lines.length > 1 ? ` (${v.lines.length} vectors)` : ""}`;
  if (v.kind === "msi") return "MSI";
  const spec = dev.irqSpec(0);
  return spec === null ? "INTx" : `INTx (${describeIrq(spec)})`;
}
