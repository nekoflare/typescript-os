// x86's interrupt controllers: the local APIC and the IOAPICs, which the
// 8259 PICs give way to. Lines are routed here (ISA IRQs through the MADT's
// overrides to a GSI, then to the IOAPIC that has it) and given a vector;
// PCI devices' message-signalled interrupts (MSI, MSI-X) get a vector of
// their own each (onMsi, through pci/msi.ts), with no IOAPIC in between.
//
//   const kbd = onIsaIrq(1, "keyboard", () => ps2.service());
//   kbd.mask(); kbd.unmask(); kbd.free();
import { irqController, irqEnable, irqLevel, print } from "jsos:intrinsics";
import { acpi } from "@/hw/acpi/acpi";
import type { Madt, Polarity, Trigger } from "@/hw/acpi/acpi";
import { hex } from "@/hw/io";
import type { Irq } from "@/hw/resource";
import {
  TIMER_VECTOR,
  claim,
  dispatch,
  entryAt,
  entryOf,
  line,
  setController,
  share,
  unclaim,
} from "@/hw/irq/irq";
import type { Line, MsiOps } from "@/hw/irq/irq";
import { IoApicChip } from "./ioapic";
import { LocalApic } from "./lapic";
import { PIC_VECTORS, disablePics } from "./pic";

const ERROR_VECTOR = 0xfe;
const SPURIOUS_VECTOR = 0xff;
const FIRST_VECTOR = 0x41;
const LAST_VECTOR = 0xef;

let lapic: LocalApic | null = null;
let madt: Madt | null = null;
let chips: IoApicChip[] = [];

function freeVector(): number {
  for (let v = FIRST_VECTOR; v <= LAST_VECTOR; v++)
    if (entryAt(v) === undefined) return v;
  throw new Error("out of interrupt vectors");
}

/**
 * Takes the machine from the 8259s to the APICs: masks the PICs, turns on
 * the local APIC (with its timer on TIMER_VECTOR), masks every IOAPIC pin,
 * and enables interrupts. False (and nothing done) without a MADT.
 */
export function startInterrupts(): boolean {
  const a = acpi();
  if (lapic !== null) return true;
  if (!a || !a.madt || !a.madt.ioApics.length) return false;
  madt = a.madt;
  if (madt.pcatCompat) disablePics();
  chips = madt.ioApics.map((info) => new IoApicChip(info));
  for (const c of chips) c.maskAll();
  const l = new LocalApic(madt.lapicAddress);
  const me = madt.cpus.find((c) => c.apicId === l.id());
  claim(TIMER_VECTOR, "timer", "LAPIC timer", () => {});
  claim(ERROR_VECTOR, "APIC error", "LAPIC", () =>
    print(`APIC error ${hex(l.errors())}`),
  );
  l.enable(
    SPURIOUS_VECTOR,
    ERROR_VECTOR,
    TIMER_VECTOR,
    madt.lapicNmis,
    me ? me.uid : 0,
  );
  if (__JSOS_ARCH__ === "x86_64") irqController(l.address);
  lapic = l;
  setController({ route, selfTest, describe, ignores });
  irqEnable(true);
  return true;
}

/**
 * Routes GSI `gsi` to a new vector whose handler is `handler`. A
 * level-triggered line is masked when it arrives and unmasked after its
 * handler returns.
 */
export function onGsi(
  gsi: number,
  trigger: Trigger,
  polarity: Polarity,
  name: string,
  source: string,
  handler: () => void,
): Line {
  if (lapic === null) throw new Error("interrupts aren't running");
  const chip = chips.find((c) => c.handles(gsi));
  if (chip === undefined) throw new Error(`no IOAPIC has GSI ${gsi}`);
  const pin = gsi - chip.gsiBase;
  const at = `IOAPIC ${chip.id} pin ${pin}`;
  const shared = entryOf(at);
  if (shared !== undefined) {
    // Already routed: only a level-triggered line can be shared.
    if (!shared.level || trigger !== "level")
      throw new Error(`GSI ${gsi} is taken by ${shared.name}`);
    return share(shared, name, handler);
  }
  const e = claim(freeVector(), name, source, handler);
  e.at = at;
  e.level = trigger === "level";
  e.eoi = e.level;
  e.mask = (masked) => chip.mask(pin, masked);
  e.release = () => {
    chip.mask(pin, true);
    if (__JSOS_ARCH__ === "x86_64") irqLevel(e.vector, 0, 0);
  };
  if (__JSOS_ARCH__ === "x86_64")
    irqLevel(e.vector, e.level ? chip.address : 0, pin);
  chip.route(pin, e.vector, trigger, polarity, lapic.id(), false);
  return line(e, handler);
}

/**
 * A vector for a message-signalled interrupt (PCI MSI or MSI-X: pci/msi.ts
 * programs the device): the device raises it by writing `data` to
 * `address`. Edge-triggered and fixed delivery, to this CPU's local APIC;
 * the Line masks and frees through `ops`, at the device.
 */
export function onMsi(
  name: string,
  source: string,
  ops: MsiOps,
  handler: () => void,
): { line: Line; address: number; data: number } {
  if (lapic === null) throw new Error("interrupts aren't running");
  const e = claim(freeVector(), name, source, handler);
  e.mask = ops.mask;
  e.release = ops.release;
  // Destination ID in bits 19:12, physical mode, no redirection hint.
  return {
    line: line(e, handler),
    address: 0xfee00000 + lapic.id() * 4096,
    data: e.vector,
  };
}

/** Routes ISA IRQ `irq` (through the MADT's overrides) to `handler`. */
export function onIsaIrq(irq: number, name: string, handler: () => void): Line {
  const o = madt ? madt.overrides.find((x) => x.source === irq) : undefined;
  const gsi = o ? o.gsi : irq;
  return onGsi(
    gsi,
    o ? o.trigger : "edge",
    o ? o.polarity : "high",
    name,
    `ISA IRQ ${irq} (GSI ${gsi})`,
    handler,
  );
}

/**
 * An ISA IRQ through the MADT's overrides (which win over the descriptor's
 * trigger and polarity, as they do in Linux), a GSI as it is.
 */
function route(
  irq: Irq,
  name: string,
  source: string,
  handler: () => void,
): Line {
  if (irq.type === "isa") {
    const o = madt
      ? madt.overrides.find((x) => x.source === irq.irq)
      : undefined;
    const gsi = o ? o.gsi : irq.irq;
    return onGsi(
      gsi,
      o ? o.trigger : irq.trigger,
      o ? o.polarity : irq.polarity,
      name,
      source,
      handler,
    );
  }
  if (irq.type === "gsi")
    return onGsi(irq.gsi, irq.trigger, irq.polarity, name, source, handler);
  if (irq.type === "fdt")
    throw new Error(`no driver for the interrupt controller ${irq.controller}`);
  throw new Error(irq.why);
}

/**
 * The local APIC interrupts itself on a fresh vector, the entry records
 * it, and dispatch runs its handler.
 */
function selfTest(): boolean {
  if (lapic === null) return false;
  let ran = false;
  const e = claim(freeVector(), "self-test", "self-IPI", () => (ran = true));
  lapic.selfIpi(e.vector);
  dispatch();
  unclaim(e.vector);
  return ran;
}

function describe(): string[] {
  if (lapic === null) return ["interrupts: no APIC, so none"];
  const io = chips.map((c) => `IOAPIC ${c.id} (${c.pins} pins)`).join(", ");
  return [
    `interrupts: LAPIC ${lapic.id()} (version ${hex(lapic.version())}), ${io}`,
  ];
}

function ignores(v: number): boolean {
  return v >= PIC_VECTORS && v < PIC_VECTORS + 16;
}
