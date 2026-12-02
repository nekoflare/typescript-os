// Interrupts, for TypeScript drivers. Lines are routed here (ISA IRQs through
// the MADT's overrides to a GSI, then to the IOAPIC that has it) and given a
// vector and a handler. The C entry (platform/irq.c) only records that a
// vector arrived: handlers run from the event loop (dispatch, in the Host's
// poll), as ordinary code, where they may allocate, throw and render.
//
// PCI devices' message-signalled interrupts (MSI, MSI-X) get a vector of
// their own each (onMsi, through msi.ts), with no IOAPIC in between.
//
// On aarch64 the platform's C drives the GIC (platform/aarch64/gic.c) and
// vectors are its INTIDs: a device tree interrupt on it is routed by
// onGic. The C entry disables an interrupt as it records it; dispatch
// enables it again after the handlers (unless a driver masked it there).
//
// In a driver's agent (hw/agent.ts) the controllers are agent 0's: it
// routes the agent's interrupts (an IrqRouter here asks it) and makes
// their vectors the agent's (irqOwner), whose own dispatch then runs them.
//
//   const kbd = onIsaIrq(1, "keyboard", () => ps2.service());
//   kbd.mask(); kbd.unmask(); kbd.free();
import {
  gicEnable,
  gicInfo,
  gicLine,
  gicPend,
  irqController,
  irqDone,
  irqEnable,
  irqLevel,
  irqTake,
  print,
} from "jsos:intrinsics";
import { acpi } from "@/hw/acpi/acpi";
import { fdt } from "@/hw/fdt";
import type { Madt, Polarity, Trigger } from "@/hw/acpi/acpi";
import { hex } from "@/hw/io";
import { IoApicChip } from "./ioapic";
import { LocalApic } from "./lapic";
import { PIC_VECTORS, disablePics } from "./pic";
import type { Irq } from "@/hw/resource";

/** What irqTake returns when a deadline woke the CPU (platform/agent.h). */
export const TIMER_VECTOR = __JSOS_ARCH__ === "aarch64" ? 1020 : 0x40;
const ERROR_VECTOR = 0xfe;
const SPURIOUS_VECTOR = 0xff;
const FIRST_VECTOR = 0x41;
const LAST_VECTOR = 0xef;

export type Line = {
  readonly vector: number;
  readonly name: string;
  /** Where it comes from: "ISA IRQ 1 (GSI 1)", "LAPIC timer", ... */
  readonly source: string;
  /** How many times its handler has run. */
  count(): number;
  mask(): void;
  unmask(): void;
  free(): void;
};

type Entry = {
  vector: number;
  name: string;
  source: string;
  count: number;
  /** More than one when devices share the line (PCI INTx). */
  handlers: (() => void)[];
  /** For lines through an IOAPIC: the chip and pin (unmasked after a level-triggered line's handler). */
  chip: IoApicChip | null;
  pin: number;
  level: boolean;
  /** For message-signalled ones: masking is the device's (msi.ts), and so is turning it off when freed. */
  msi: MsiOps | null;
  /** aarch64: an INTID on the GIC (the vector), and whether a driver masked it (dispatch leaves it so). */
  gic: boolean;
  masked: boolean;
  /** In a driver's agent: agent 0 routed it (and masks and frees it at the controller). */
  remote: boolean;
};

/** A driver's agent's way to its interrupts: agent 0's (hw/agent.ts). */
export type IrqRouter = {
  /** Whether agent 0 has interrupts running. */
  running: boolean;
  /** Routes an interrupt as the firmware described it, for this agent: its vector. */
  route(irq: Irq, name: string, source: string): number;
  /** A message-signalled interrupt for PCI function `device` (a path), from its host's controller. */
  msi(
    device: string,
    name: string,
    source: string,
  ): { vector: number; address: number; data: number };
  mask(vector: number, masked: boolean): void;
  free(vector: number): void;
};
let router: IrqRouter | null = null;

/** In a driver's agent: interrupts are routed through `r` from now on. */
export function setIrqRouter(r: IrqRouter): void {
  router = r;
}

/** What a message-signalled interrupt's Line does at the device. */
export type MsiOps = { mask(masked: boolean): void; release(): void };

let lapic: LocalApic | null = null;
let madt: Madt | null = null;
let chips: IoApicChip[] = [];
const entries: (Entry | undefined)[] = [];
let unexpected = 0;

function line(e: Entry, handler: () => void): Line {
  if (e.remote) return remoteLine(e, handler);
  return {
    vector: e.vector,
    name: e.name,
    source: e.source,
    count: () => e.count,
    mask: () => {
      if (e.chip) e.chip.mask(e.pin, true);
      if (e.msi) e.msi.mask(true);
      if (__JSOS_ARCH__ === "aarch64" && e.gic) gicEnable(e.vector, false);
      e.masked = true;
    },
    unmask: () => {
      if (e.chip) e.chip.mask(e.pin, false);
      if (e.msi) e.msi.mask(false);
      if (__JSOS_ARCH__ === "aarch64" && e.gic) gicEnable(e.vector, true);
      e.masked = false;
    },
    free: () => {
      const i = e.handlers.indexOf(handler);
      if (i >= 0) e.handlers.splice(i, 1);
      if (e.handlers.length) return;
      if (e.chip) {
        e.chip.mask(e.pin, true);
        if (__JSOS_ARCH__ === "x86_64") irqLevel(e.vector, 0, 0);
      }
      if (e.msi) e.msi.release();
      if (__JSOS_ARCH__ === "aarch64" && e.gic) gicEnable(e.vector, false);
      entries[e.vector] = undefined;
    },
  };
}

function remoteLine(e: Entry, handler: () => void): Line {
  const r = router!;
  const mask = (masked: boolean): void => {
    if (e.msi) e.msi.mask(masked);
    else r.mask(e.vector, masked);
    e.masked = masked;
  };
  return {
    vector: e.vector,
    name: e.name,
    source: e.source,
    count: () => e.count,
    mask: () => mask(true),
    unmask: () => mask(false),
    free: () => {
      const i = e.handlers.indexOf(handler);
      if (i >= 0) e.handlers.splice(i, 1);
      if (e.handlers.length) return;
      if (e.msi) e.msi.release();
      r.free(e.vector);
      entries[e.vector] = undefined;
    },
  };
}

/** In a driver's agent: a vector agent 0 gave it, for `handler` (shared with what has it already). */
function remoteClaim(
  vector: number,
  name: string,
  source: string,
  msi: MsiOps | null,
  handler: () => void,
): Line {
  const had = entries[vector];
  if (had !== undefined && had.remote && msi === null) {
    had.handlers.push(handler);
    had.name += ", " + name;
    return line(had, handler);
  }
  const e = claim(vector, name, source, handler);
  e.remote = true;
  e.msi = msi;
  return line(e, handler);
}

function freeVector(): number {
  for (let v = FIRST_VECTOR; v <= LAST_VECTOR; v++)
    if (entries[v] === undefined) return v;
  throw new Error("out of interrupt vectors");
}

function claim(
  vector: number,
  name: string,
  source: string,
  handler: () => void,
): Entry {
  const e: Entry = {
    vector,
    name,
    source,
    count: 0,
    handlers: [handler],
    chip: null,
    pin: 0,
    level: false,
    msi: null,
    gic: false,
    masked: false,
    remote: false,
  };
  entries[vector] = e;
  return e;
}

/** aarch64: the GIC's version, INTIDs and node, once startGic ran. */
let gic: { version: number; lines: number; path: string | null } | null = null;

/** Whether interrupts are running (startInterrupts found an APIC, or startGic a GIC). */
export function interruptsRunning(): boolean {
  return router !== null ? router.running : lapic !== null || gic !== null;
}

/**
 * aarch64: the platform's C has set up the GIC and the generic timer
 * (platform/aarch64/gic.c) for the scheduler; this turns interrupts on.
 */
export function startGic(): boolean {
  if (__JSOS_ARCH__ !== "aarch64") return false;
  if (gic !== null) return true;
  const info = gicInfo();
  if (info === undefined) return false;
  const [version, lines, phandle] = info;
  const node = fdt()?.phandles.get(phandle);
  gic = { version, lines, path: node ? node.path() : null };
  claim(
    TIMER_VECTOR,
    "timer",
    "generic timer (virtual), through the platform",
    () => {},
  );
  irqEnable(true);
  return true;
}

/**
 * aarch64: routes a device tree interrupt on the GIC (cells: SPI 0 or PPI 1,
 * its number, flags: 1 or 2 edge, 4 or 8 level) to `handler`. Level lines
 * can be shared.
 */
function onGic(
  cells: number[],
  name: string,
  source: string,
  handler: () => void,
): Line {
  if (__JSOS_ARCH__ !== "aarch64" || gic === null)
    throw new Error("interrupts aren't running");
  if (cells.length < 3 || cells[0] > 1)
    throw new Error(`unsupported GIC interrupt <${cells.join(" ")}>`);
  const intid = cells[1] + (cells[0] === 0 ? 32 : 16);
  if (intid >= gic.lines)
    throw new Error(`INTID ${intid} is beyond the GIC's ${gic.lines}`);
  const level = (cells[2] & 0xf) === 4 || (cells[2] & 0xf) === 8;
  const shared = entries[intid];
  if (shared !== undefined) {
    if (!shared.level || !level || !shared.gic)
      throw new Error(`INTID ${intid} is taken by ${shared.name}`);
    shared.handlers.push(handler);
    shared.name += ", " + name;
    return line(shared, handler);
  }
  const e = claim(intid, name, source, handler);
  e.gic = true;
  e.level = level;
  gicLine(intid, !level);
  return line(e, handler);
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
  const shared = entries.find(
    (x) => x !== undefined && x.chip === chip && x.pin === gsi - chip.gsiBase,
  );
  if (shared !== undefined) {
    // Already routed: only a level-triggered line can be shared.
    if (!shared.level || trigger !== "level")
      throw new Error(`GSI ${gsi} is taken by ${shared.name}`);
    shared.handlers.push(handler);
    shared.name += ", " + name;
    return line(shared, handler);
  }
  const e = claim(freeVector(), name, source, handler);
  e.chip = chip;
  e.pin = gsi - chip.gsiBase;
  e.level = trigger === "level";
  if (__JSOS_ARCH__ === "x86_64")
    irqLevel(e.vector, e.level ? chip.address : 0, e.pin);
  chip.route(e.pin, e.vector, trigger, polarity, lapic.id(), false);
  return line(e, handler);
}

/**
 * A vector for a message-signalled interrupt (PCI MSI or MSI-X: msi.ts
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
  if (router !== null)
    throw new Error(
      "a driver's agent's MSIs are its device's host's (hw/agent.ts)",
    );
  const e = claim(freeVector(), name, source, handler);
  e.msi = ops;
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
 * Routes an interrupt as a device's firmware described it (device.ts's
 * resources): an ISA IRQ through the MADT's overrides (which win over the
 * descriptor's trigger and polarity, as they do in Linux), a GSI as it is.
 * Throws for what there's no controller driver for yet (device trees').
 */
export function requestIrq(
  irq: Irq,
  name: string,
  source: string,
  handler: () => void,
): Line {
  if (router !== null)
    return remoteClaim(
      router.route(irq, name, source),
      name,
      source,
      null,
      handler,
    );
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
  if (irq.type === "fdt") {
    if (
      __JSOS_ARCH__ === "aarch64" &&
      gic !== null &&
      irq.controller === gic.path
    )
      return onGic(irq.cells, name, source, handler);
    throw new Error(`no driver for the interrupt controller ${irq.controller}`);
  }
  throw new Error(irq.why);
}

/**
 * In a driver's agent: a message-signalled interrupt agent 0 routed for
 * PCI function `device` (a path), as its host's MsiController gives one.
 */
export function remoteMsi(
  device: string,
  name: string,
  source: string,
  ops: MsiOps,
  handler: () => void,
): { line: Line; address: number; data: number } {
  if (router === null) throw new Error("not in a driver's agent");
  const m = router.msi(device, name, source);
  return {
    line: remoteClaim(m.vector, name, source, ops, handler),
    address: m.address,
    data: m.data,
  };
}

/**
 * Runs the handlers of the interrupts that arrived (the event loop calls
 * it), this agent's: then a line the entry held off (a level-triggered
 * IOAPIC pin, a GIC interrupt) may interrupt again, unless a driver masked it.
 */
export function dispatch(): boolean {
  let any = false;
  for (let v = irqTake(); v >= 0; v = irqTake()) {
    any = true;
    const e = entries[v];
    if (e === undefined) {
      if (v < PIC_VECTORS || v >= PIC_VECTORS + 16) unexpected++;
      continue;
    }
    e.count++;
    for (const h of e.handlers) {
      try {
        h();
      } catch (err) {
        print(`interrupt handler ${e.name} threw: ${err}`);
      }
    }
    if (
      entries[v] === e &&
      !e.masked &&
      (e.remote || (e.level && e.chip) || e.gic)
    )
      irqDone(v);
  }
  return any;
}

/** Agent 0: how often a driver's agent ran vector `v`'s handlers (it says). */
export function setCount(v: number, count: number): void {
  const e = entries[v];
  if (e !== undefined) e.count = count;
}

/** In a driver's agent: [vector, how often its handlers ran] for each of its own. */
export function counts(): [number, number][] {
  const out: [number, number][] = [];
  for (const e of entries)
    if (e !== undefined && e.remote) out.push([e.vector, e.count]);
  return out;
}

/**
 * Checks the whole path: the local APIC interrupts itself on a fresh vector,
 * the entry records it, and dispatch runs its handler.
 */
export function selfTest(): boolean {
  if (__JSOS_ARCH__ === "aarch64") return gicSelfTest();
  if (lapic === null) return false;
  let ran = false;
  const e = claim(freeVector(), "self-test", "self-IPI", () => (ran = true));
  lapic.selfIpi(e.vector);
  dispatch();
  entries[e.vector] = undefined;
  return ran;
}

/**
 * aarch64: SPI `intid` as a message-signalled interrupt (a GICv2m frame
 * turns a device's write into it): edge-triggered, never shared.
 */
export function onGicMsi(
  intid: number,
  name: string,
  source: string,
  ops: MsiOps,
  handler: () => void,
): Line {
  if (__JSOS_ARCH__ !== "aarch64" || gic === null)
    throw new Error("interrupts aren't running");
  if (entries[intid] !== undefined)
    throw new Error(
      `INTID ${intid} is taken by ${(entries[intid] as Entry).name}`,
    );
  const e = claim(intid, name, source, handler);
  e.gic = true;
  e.msi = ops;
  gicLine(intid, true);
  return line(e, handler);
}

/**
 * aarch64: the GIC's last SPI (no device has one that high on the boards
 * so far) made pending as a device would raise it, edge-triggered: the
 * entry records it, dispatch runs its handler.
 */
function gicSelfTest(): boolean {
  if (__JSOS_ARCH__ !== "aarch64" || gic === null) return false;
  const intid = gic.lines - 1;
  if (entries[intid] !== undefined) return false;
  let ran = false;
  const e = claim(intid, "self-test", "GIC pending bit", () => (ran = true));
  e.gic = true;
  gicLine(intid, true);
  gicPend(intid);
  for (let i = 0; i < 1000 && !ran; i++) dispatch();
  gicEnable(intid, false);
  entries[intid] = undefined;
  return ran;
}

export type InterruptStat = {
  vector: number;
  name: string;
  source: string;
  count: number;
};

/** Every vector with a handler, and how often it ran. */
export function interruptStats(): InterruptStat[] {
  const out: InterruptStat[] = [];
  for (const e of entries)
    if (e !== undefined)
      out.push({
        vector: e.vector,
        name: e.name,
        source: e.source,
        count: e.count,
      });
  return out;
}

/** Interrupts on vectors nobody handles (not counting the 8259s' spurious ones). */
export function unexpectedInterrupts(): number {
  return unexpected;
}

/** For the boot log. */
export function describeInterrupts(): string[] {
  if (__JSOS_ARCH__ === "aarch64") {
    return gic === null
      ? ["interrupts: no GIC, so none"]
      : [
          `interrupts: GICv${gic.version} ${gic.path ?? "(no phandle)"}, ${gic.lines} INTIDs, generic timer (virtual)`,
        ];
  }
  if (lapic === null) return ["interrupts: no APIC, so none"];
  const io = chips.map((c) => `IOAPIC ${c.id} (${c.pins} pins)`).join(", ");
  return [
    `interrupts: LAPIC ${lapic.id()} (version ${hex(lapic.version())}), ${io}`,
  ];
}
