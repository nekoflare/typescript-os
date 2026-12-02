// Interrupts, for TypeScript drivers: lines, each a vector and the handlers
// it runs, whatever routed them. The C entry (platform/x86_64/irq.c,
// platform/aarch64/gic.c) only records that a vector arrived: handlers run
// from the event loop (dispatch, in the Host's poll), as ordinary code,
// where they may allocate, throw and render.
//
// What routes them is the architecture's interrupt controller, in a folder
// of its own: x86_64/ (the local APIC and the IOAPICs: ISA IRQs, GSIs and
// MSIs), aarch64/ (the GIC: the device tree's interrupts, and a GICv2m's
// MSIs), loongarch64/ (the EIOINTC: a PCH-PIC's lines, a PCH-MSI's
// messages). Starting one (startInterrupts, startGic, startEiointc) makes it the controller
// here (setController), which requestIrq routes what firmware described
// through.
//
// In a driver's agent (hw/agent.ts) the controllers are agent 0's: it
// routes the agent's interrupts (an IrqRouter here asks it) and makes
// their vectors the agent's (irqOwner), whose own dispatch then runs them.
//
//   const line = requestIrq(irq, "keyboard", source, () => ps2.service());
//   line.mask(); line.unmask(); line.free();
import { irqDone, irqTake, print } from "jsos:intrinsics";
import type { Irq } from "@/hw/resource";

/** What irqTake returns when a deadline woke the CPU (platform/agent.h). */
export const TIMER_VECTOR =
  __JSOS_ARCH__ === "aarch64"
    ? 1020
    : __JSOS_ARCH__ === "loongarch64"
      ? 256
      : 0x40;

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

/** A vector with handlers: the controllers' (x86_64/, aarch64/) to set up. */
export type Entry = {
  vector: number;
  name: string;
  source: string;
  count: number;
  /** More than one when devices share the line (PCI INTx, level-triggered lines). */
  handlers: (() => void)[];
  /** Where the controller has it ("IOAPIC 0 pin 9", "INTID 40"), for lines that can be shared; else null. */
  at: string | null;
  level: boolean;
  /** Masks or unmasks it where it's raised: an IOAPIC pin, the GIC, the device (MSI). */
  mask: ((masked: boolean) => void) | null;
  /** Turns it off once its last handler is freed. */
  release: (() => void) | null;
  /** Whether dispatch says it's done with it (irqDone): the entry held it off as it arrived. */
  eoi: boolean;
  /** Whether a driver masked it (dispatch leaves it so). */
  masked: boolean;
  /** In a driver's agent: agent 0 routed it (and masks and frees it at the controller). */
  remote: boolean;
};

/** What a message-signalled interrupt's Line does at the device. */
export type MsiOps = { mask(masked: boolean): void; release(): void };

/** An architecture's interrupt controller, once it's running. */
export type Controller = {
  /** Routes an interrupt as a device's firmware described it, or throws. */
  route(irq: Irq, name: string, source: string, handler: () => void): Line;
  /** Checks the whole path: an interrupt raised, recorded by the entry, dispatched. */
  selfTest(): boolean;
  /** For the boot log. */
  describe(): string[];
  /** Vectors that arrive though nobody routed them, and are no news (the 8259s' spurious ones). */
  ignores(vector: number): boolean;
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
let controller: Controller | null = null;
const entries: (Entry | undefined)[] = [];
let unexpected = 0;

/** In a driver's agent: interrupts are routed through `r` from now on. */
export function setIrqRouter(r: IrqRouter): void {
  router = r;
}

/** Agent 0: `c` routes interrupts from now on (it's running). */
export function setController(c: Controller): void {
  controller = c;
}

/** Whether interrupts are running (a controller started, or agent 0's are, for a driver's agent). */
export function interruptsRunning(): boolean {
  return router !== null ? router.running : controller !== null;
}

/** What has vector `v`, if anything. */
export function entryAt(v: number): Entry | undefined {
  return entries[v];
}

/** What has the controller's `at` ("IOAPIC 0 pin 9"), if anything. */
export function entryOf(at: string): Entry | undefined {
  return entries.find((e) => e !== undefined && e.at === at);
}

/** Vector `vector`, for `handler`: an Entry for the controller to finish. */
export function claim(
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
    at: null,
    level: false,
    mask: null,
    release: null,
    eoi: false,
    masked: false,
    remote: false,
  };
  entries[vector] = e;
  return e;
}

/** Gives vector `v` up, without releasing it (a self-test's). */
export function unclaim(v: number): void {
  entries[v] = undefined;
}

/** `handler` on what `e` has already: a shared line. */
export function share(e: Entry, name: string, handler: () => void): Line {
  e.handlers.push(handler);
  e.name += ", " + name;
  return line(e, handler);
}

/** `handler`'s Line on `e`. */
export function line(e: Entry, handler: () => void): Line {
  return {
    vector: e.vector,
    name: e.name,
    source: e.source,
    count: () => e.count,
    mask: () => {
      if (e.mask) e.mask(true);
      e.masked = true;
    },
    unmask: () => {
      if (e.mask) e.mask(false);
      e.masked = false;
    },
    free: () => {
      const i = e.handlers.indexOf(handler);
      if (i >= 0) e.handlers.splice(i, 1);
      if (e.handlers.length) return;
      if (e.release) e.release();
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
  if (had !== undefined && had.remote && msi === null)
    return share(had, name, handler);
  const r = router!;
  const e = claim(vector, name, source, handler);
  e.remote = true;
  e.eoi = true;
  e.mask = (masked) => {
    if (msi) msi.mask(masked);
    else r.mask(vector, masked);
  };
  e.release = () => {
    if (msi) msi.release();
    r.free(vector);
  };
  return line(e, handler);
}

/**
 * Routes an interrupt as a device's firmware described it (device.ts's
 * resources), through the controller (or, in a driver's agent, agent 0's).
 * Throws for what there's no controller driver for.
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
  if (irq.type === "none") throw new Error(irq.why);
  if (controller !== null) return controller.route(irq, name, source, handler);
  if (irq.type === "fdt")
    throw new Error(`no driver for the interrupt controller ${irq.controller}`);
  throw new Error("interrupts aren't running");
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
      if (controller === null || !controller.ignores(v)) unexpected++;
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
    if (entries[v] === e && !e.masked && e.eoi) irqDone(v);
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

/** The controller's check of the whole path (false when there's none). */
export function selfTest(): boolean {
  return controller !== null && controller.selfTest();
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
  return controller === null
    ? ["interrupts: no controller, so none"]
    : controller.describe();
}
