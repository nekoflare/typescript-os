// ACPI events: the SCI, the interrupt the chipset raises when a fixed event
// (the power button, ...) or a general-purpose event (GPE: hotplug, lids,
// thermal trips, whatever the firmware wires up) has its status and enable
// bits set. Like uACPI's event.c: ACPI mode is switched on (SMI_CMD), every
// event is disabled and cleared, then the power button and the GPEs that
// have a handler method (\_GPE._Lxx for level-triggered GPE xx, _Exx for
// edge) are enabled, but for those that only wake the machine from sleep,
// and the embedded controller's, which runs its query
// events' _Qxx instead. The SCI's handler runs from the event loop
// (src/hw/irq/irq.ts): for a fixed event it clears the status bit and acts, for
// a GPE it runs the method (an edge's status is cleared first, a level's
// after, so it doesn't fire again at once). Methods may Notify devices; a
// power button device (PNP0C0C) notified with 0x80 counts as a press too.
import { physRead, physWrite, print } from "jsos:intrinsics";
import { wakeDevices } from "acpi.js";
import type { Interpreter } from "acpi.js";
import { acpi } from "./acpi";
import type { Fadt, Gas } from "./acpi";
import { aml, embeddedController, evaluateNode, hardwareId } from "./aml";
import type { Node } from "./aml";
import { powerSupplyNotify } from "./battery";
import { thermalNotify } from "./thermal";
import { acpiHotplug } from "@/hw/enumerate";
import { inb, inw, mapPhysRegister, outb, outw } from "@/hw/io";
import { interruptsRunning } from "@/hw/irq/irq";
import { onGsi } from "@/hw/irq/x86_64/apic";
import type { Line } from "@/hw/irq/irq";
import { handle, isDriverAgent, tell } from "@/hw/link";
import { powerOff } from "@/hw/power";

// PM1 status/enable bits.
const TMR = 1 << 0;
const GBL = 1 << 5;
const PWRBTN = 1 << 8;
const SLPBTN = 1 << 9;
const RTC = 1 << 10;
const WAK = 1 << 15;
const ALL_FIXED = TMR | GBL | PWRBTN | SLPBTN | RTC;
const SCI_EN = 1;

function read(g: Gas, off: number, bits: 8 | 16): number {
  const a = g.address + off;
  if (g.space === "io") return bits === 8 ? inb(a) : inw(a);
  if (g.space === "memory") return physRead(a, bits);
  return 0;
}
function write(g: Gas, off: number, bits: 8 | 16, v: number): void {
  const a = g.address + off;
  if (g.space === "io") {
    if (bits === 8) outb(a, v);
    else outw(a, v);
  } else if (g.space === "memory") physWrite(a, bits, v);
}

type Gpe = {
  number: number;
  method: Node | null;
  /** What runs instead of a method: the EC's query events. */
  run?: () => void;
  edge: boolean;
  count: number;
};
// A block's register pair i holds GPEs base + 8i .. base + 8i + 7.
type GpeBlock = { regs: Gas; base: number; count: number };

let fadt: Fadt | null = null;
let blocks: GpeBlock[] = [];
const gpes = new Map<number, Gpe>();
let sci: Line | null = null;
let powerButtonHandler: (() => void) | null = null;
let presses = 0;
let otherNotify: ((node: Node, value: number) => void) | null = null;

/** Hands power management from the firmware (SMM) to the OS, if it still has it. */
export function enableAcpiMode(f: Fadt): void {
  const pm1a = f.pm1aControl;
  if (pm1a === null || f.hardwareReduced) return;
  const cnt = () => read(pm1a, 0, 16);
  if ((cnt() & SCI_EN) !== 0 || f.smiCommand === 0 || f.acpiEnable === 0)
    return;
  outb(f.smiCommand, f.acpiEnable);
  for (let i = 0; i < 1000000 && (cnt() & SCI_EN) === 0; i++) inb(0x80);
}

function pm1Regs(f: Fadt): Gas[] {
  const r: Gas[] = [];
  if (f.pm1aEvent) r.push(f.pm1aEvent);
  if (f.pm1bEvent) r.push(f.pm1bEvent);
  return r;
}

// PM1 status is at the block's start, enable right after (each half the length).
function pm1Status(f: Fadt): number {
  let v = 0;
  for (const g of pm1Regs(f)) v |= read(g, 0, 16);
  return v;
}
function clearPm1(f: Fadt, bits: number): void {
  for (const g of pm1Regs(f)) write(g, 0, 16, bits);
}
function setPm1Enable(f: Fadt, bits: number): void {
  for (const g of pm1Regs(f)) write(g, f.pm1EventLength / 2, 16, bits);
}
function pm1Enable(f: Fadt): number {
  const g = f.pm1aEvent;
  return g ? read(g, f.pm1EventLength / 2, 16) : 0;
}

function mapRegs(g: Gas | null, length: number): void {
  if (g !== null && g.space === "memory") mapPhysRegister(g.address, length);
}

/** Every GPE off and its status cleared (before sleeping, and at start). */
export function disableAllEvents(): void {
  const f = fadt;
  if (f === null) return;
  for (const b of blocks) {
    for (let i = 0; i < b.count; i++) {
      write(b.regs, b.count + i, 8, 0);
      write(b.regs, i, 8, 0xff);
    }
  }
  setPm1Enable(f, 0);
  clearPm1(f, ALL_FIXED | WAK);
}

/** Clears WAK_STS (written before entering a sleep state). */
export function clearWakeStatus(): void {
  if (fadt !== null) clearPm1(fadt, WAK);
}

function setGpeEnable(n: number, on: boolean): void {
  for (const b of blocks) {
    if (n < b.base || n >= b.base + b.count * 8) continue;
    const reg = (n - b.base) >>> 3;
    const bit = 1 << ((n - b.base) & 7);
    const v = read(b.regs, b.count + reg, 8);
    write(b.regs, b.count + reg, 8, on ? v | bit : v & ~bit);
  }
}

/** Says what to do when the power button is pressed (the default: power off). */
export function onPowerButton(handler: (() => void) | null): void {
  powerButtonHandler = handler;
}

/** Notifies that aren't the power button's: devices to check, ejects, thermal changes. */
export function onNotify(
  handler: ((node: Node, value: number) => void) | null,
): void {
  otherNotify = handler;
}

/** The power button was pressed (`how`: which event said so): the handler, or power off. Also gpio-keys' KEY_POWER (drivers/gpio/gpio.ts). */
export function powerButton(how: string): void {
  // (A driver's agent's button: gpio-keys.)
  if (isDriverAgent()) return void tell(0, "power.button", how);
  presses++;
  print(`power button pressed (${how})`);
  const h = powerButtonHandler;
  if (h !== null) h();
  else powerOff();
}

handle("power.button", (_from, how: string) => powerButton(how));

function notify(node: Node, value: number): void {
  const hid = hardwareIdOf(node);
  print(
    `acpi: Notify(${node.path()}${hid ? " " + hid : ""}, 0x${value.toString(16)})`,
  );
  if (value === 0x80 && hid === "PNP0C0C")
    return powerButton(`Notify(${node.path()})`);
  if (thermalNotify(node, value) || powerSupplyNotify(node, value)) return;
  if (acpiHotplug(node, value)) return;
  if (otherNotify !== null) otherNotify(node, value);
}

function hardwareIdOf(node: Node): string {
  const h = node.child("_HID");
  if (h === undefined) return "";
  const v = evaluateNode(h);
  return v === null ? "" : hardwareId(v);
}

function runGpe(g: Gpe): void {
  g.count++;
  if (g.run !== undefined) {
    try {
      g.run();
    } catch (e) {
      print(
        `acpi: GPE ${g.number}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  } else if (g.method !== null) evaluateNode(g.method);
}

// The SCI: every enabled event whose status is set.
function service(): void {
  const f = fadt;
  if (f === null) return;
  const fixed = pm1Status(f) & pm1Enable(f) & ALL_FIXED;
  if (fixed !== 0) {
    clearPm1(f, fixed);
    if (fixed & PWRBTN) powerButton("fixed event");
    if (fixed & SLPBTN) print("acpi: sleep button pressed");
    if (fixed & RTC) print("acpi: RTC alarm");
  }
  for (const b of blocks) {
    for (let i = 0; i < b.count; i++) {
      const pending = read(b.regs, i, 8) & read(b.regs, b.count + i, 8);
      if (pending === 0) continue;
      for (let bit = 0; bit < 8; bit++) {
        if ((pending & (1 << bit)) === 0) continue;
        const n = b.base + i * 8 + bit;
        const g = gpes.get(n);
        if (g === undefined) {
          // Enabled without a method: shouldn't happen; turn it off.
          setGpeEnable(n, false);
          write(b.regs, i, 8, 1 << bit);
          continue;
        }
        if (g.edge) write(b.regs, i, 8, 1 << bit);
        runGpe(g);
        if (!g.edge) write(b.regs, i, 8, 1 << bit);
      }
    }
  }
}

/** Buttons and lids: what they wake the machine with says they were pressed, too. */
const BUTTONS = ["PNP0C0C", "PNP0C0D", "PNP0C0E"];

/**
 * The GPEs that are for waking the machine from sleep: those that devices'
 * _PRWs name (but buttons'). They stay off while it's awake, as ACPICA and
 * uACPI leave them: their methods only say which device it was, and don't
 * clear what raised them, so that a level one would come again at once.
 */
function wakeGpes(it: Interpreter): Set<number> {
  const out = new Set<number>();
  const buttons = new Set<number>();
  for (const w of wakeDevices(it))
    if (w.block === null)
      (BUTTONS.includes(hardwareIdOf(w.device)) ? buttons : out).add(w.gpe);
  for (const n of buttons) out.delete(n);
  return out;
}

/**
 * Takes the events from the firmware: ACPI mode, everything off and
 * cleared, then the power button and the GPEs with methods on, and the
 * SCI routed. Lines for the boot log.
 */
export function startEvents(): string[] {
  const a = acpi();
  const f = a ? a.fadt : null;
  const it = aml();
  if (a === null || f === null || it === null)
    return ["acpi events: no FADT or namespace"];
  if (f.hardwareReduced || f.pm1aEvent === null)
    return ["acpi events: hardware-reduced ACPI (no SCI events here yet)"];
  if (!interruptsRunning()) return ["acpi events: interrupts aren't running"];
  fadt = f;
  mapRegs(f.pm1aEvent, f.pm1EventLength);
  mapRegs(f.pm1bEvent, f.pm1EventLength);
  mapRegs(f.pm1aControl, 2);
  mapRegs(f.pm1bControl, 2);
  blocks = [];
  if (f.gpe0) blocks.push({ regs: f.gpe0, base: 0, count: f.gpe0Length / 2 });
  if (f.gpe1)
    blocks.push({ regs: f.gpe1, base: f.gpe1Base, count: f.gpe1Length / 2 });
  for (const b of blocks) mapRegs(b.regs, b.count * 2);
  enableAcpiMode(f);
  disableAllEvents();
  it.notify = notify;
  // \_GPE's _Lxx and _Exx methods.
  const scope = it.find("\\_GPE");
  if (scope !== null) {
    const wake = wakeGpes(it);
    for (const [name, node] of scope.children) {
      if ((name[1] !== "L" && name[1] !== "E") || name[0] !== "_") continue;
      const n = parseInt(name.slice(2), 16);
      if (!(n >= 0) || name.slice(2).toUpperCase() !== name.slice(2)) continue;
      if (wake.has(n)) continue;
      gpes.set(n, { number: n, method: node, edge: name[1] === "E", count: 0 });
    }
  }
  // The EC's GPE is its query events', instead of a method (as ACPICA's
  // handler replaces one), and edge-triggered: its status is cleared
  // before they're asked for.
  const e = embeddedController();
  if (e !== null && e.gpe !== null) {
    const ec = e.ec;
    gpes.set(e.gpe, {
      number: e.gpe,
      method: null,
      run: () => {
        for (const q of ec.handleEvents())
          print(`acpi: EC query 0x${q.toString(16)}`);
      },
      edge: true,
      count: 0,
    });
  }
  const madt = a.madt;
  const o = madt
    ? madt.overrides.find((x) => x.source === f.sciIrq)
    : undefined;
  // The SCI is shareable, level-triggered, active low unless an override says otherwise.
  sci = onGsi(
    o ? o.gsi : f.sciIrq,
    o ? o.trigger : "level",
    o ? o.polarity : "low",
    "ACPI SCI",
    `ISA IRQ ${f.sciIrq} (GSI ${o ? o.gsi : f.sciIrq})`,
    service,
  );
  let enable = 0;
  if (!f.powerButtonDevice) enable |= PWRBTN;
  setPm1Enable(f, enable);
  const enabled: string[] = [];
  for (const g of gpes.values()) {
    setGpeEnable(g.number, true);
    enabled.push(
      g.run !== undefined
        ? `EC(${g.number})`
        : `${g.edge ? "_E" : "_L"}${g.number < 16 ? "0" : ""}${g.number.toString(16).toUpperCase()}`,
    );
  }
  // Anything that came before the line was routed.
  service();
  return [
    `acpi events: SCI on ${sci.source}, ${f.powerButtonDevice ? "power button device" : "fixed power button"}, GPEs ${enabled.length ? enabled.join(" ") : "none"}`,
  ];
}

export type EventStats = {
  powerButton: number;
  gpes: { number: number; edge: boolean; count: number }[];
};

export function eventStats(): EventStats {
  return {
    powerButton: presses,
    gpes: Array.from(gpes.values()).map((g) => ({
      number: g.number,
      edge: g.edge,
      count: g.count,
    })),
  };
}
