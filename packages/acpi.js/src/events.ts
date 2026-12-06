// What an OS runs for ACPI's events (ACPI 6.5, 5.6): a GPE's method
// (_Lxx, _Exx), the devices a GPE wakes (_PRW), a Generic Event Device's
// interrupts (ACPI0013) and a GPIO controller's event pins (_AEI): the
// events of hardware-reduced machines, and arming a device to wake the
// system (_DSW, _PSW).
import { wakeInfo } from "./devices.js";
import { errorText, type Interpreter } from "./interpreter.js";
import { evaluateNode, integer } from "./namespace.js";
import { BUFFER, DEVICE, METHOD, Node, walk } from "./objects.js";
import { decodeConnections, decodeResources } from "./resources.js";
import type { Connection, Irq } from "./resources.js";

/** A GPE's method. */
export type GpeMethod = {
  gpe: number;
  /** _Exx: edge-triggered (its status is cleared before it runs); _Lxx: level (after). */
  edge: boolean;
  method: Node;
};

/** Two upper case hex digits' value, or -1. */
function hex2(s: string): number {
  return /^[0-9A-F]{2}$/.test(s) ? parseInt(s, 16) : -1;
}

/**
 * The GPE methods of `scope` (\_GPE by default, or a GPE block device):
 * its _Lxx and _Exx methods, by GPE number, in order. If a GPE has both,
 * the first made is taken (as ACPICA takes it) and the other left out.
 */
export function gpeMethods(aml: Interpreter, scope?: Node): GpeMethod[] {
  const s = scope ?? aml.find("\\_GPE");
  if (s === null) return [];
  const byGpe = new Map<number, GpeMethod>();
  for (let c = s.first; c !== null; c = c.next) {
    const name = c.name;
    if (name[0] !== "_" || (name[1] !== "L" && name[1] !== "E")) continue;
    if (c.obj.type !== METHOD) continue;
    const gpe = hex2(name.slice(2));
    if (gpe < 0 || byGpe.has(gpe)) continue;
    byGpe.set(gpe, { gpe, edge: name[1] === "E", method: c });
  }
  return Array.from(byGpe.values()).sort((a, b) => a.gpe - b.gpe);
}

/** A device a GPE wakes, by its _PRW. */
export type WakeDevice = {
  device: Node;
  gpe: number;
  /** Its GPE block device, or null for the FADT's blocks. */
  block: Node | null;
  /** The deepest sleep state it can wake the system from. */
  sleepState: number;
};

/**
 * The devices with a _PRW that names a GPE: when one of those GPEs has no
 * method, an OS notifies its devices (Notify (device, 2), device wake), as
 * Linux and ACPICA do (implicit notify).
 */
export function wakeDevices(aml: Interpreter): WakeDevice[] {
  const out: WakeDevice[] = [];
  walk(aml.root, (n) => {
    if (n.obj.type === DEVICE && n.child("_PRW") !== undefined) {
      const w = wakeInfo(aml, n);
      if (w !== null) {
        out.push({
          device: n,
          gpe: w.gpe,
          block: w.gpeDevice,
          sleepState: w.sleepState,
        });
      }
    }
    return true;
  });
  return out;
}

/**
 * Arms (or disarms) `device` to wake the system from sleep state
 * `sleepState` (0 for wake from S0, runtime), leaving it in device state
 * `deviceState` (0-3): _DSW (enable, sleepState, deviceState), or _PSW
 * (enable) without one, as Linux calls them. True if one ran, false if
 * it failed; null if the device has neither. (_PRW's power resources are
 * the caller's to turn on: DevicePower.)
 */
export function setWake(
  aml: Interpreter,
  device: Node,
  enable: boolean,
  sleepState: number,
  deviceState: number,
): boolean | null {
  const on = enable ? 1 : 0;
  const dsw = device.child("_DSW");
  if (dsw !== undefined) {
    return (
      evaluateNode(aml, dsw, [
        integer(on),
        integer(sleepState),
        integer(deviceState),
      ]) !== null
    );
  }
  const psw = device.child("_PSW");
  if (psw !== undefined) {
    return evaluateNode(aml, psw, [integer(on)]) !== null;
  }
  return null;
}

/** A Generic Event Device's interrupt, and the method its events run. */
export type GedInterrupt = {
  irq: Irq;
  /** The GSI (or the ISA IRQ) its events are for. */
  gsi: number;
  /** The GED's _Exx or _Lxx for it (a GSI up to 255), else its _EVT; null if it has neither. */
  method: Node | null;
  /** The method is _EVT, which takes the GSI. */
  evt: boolean;
};

/**
 * A Generic Event Device's (ACPI0013) interrupts, from its _CRS, each with
 * the method its events run, as Linux finds it. Null if it has no _CRS,
 * or it failed or is malformed.
 */
export function gedInterrupts(
  aml: Interpreter,
  ged: Node,
): GedInterrupt[] | null {
  const c = ged.child("_CRS");
  if (c === undefined) return null;
  const crs = evaluateNode(aml, c);
  if (crs === null || crs.type !== BUFFER) return null;
  const evtNode = ged.child("_EVT");
  const evt =
    evtNode !== undefined && evtNode.obj.type === METHOD ? evtNode : null;
  const out: GedInterrupt[] = [];
  const resources = decoded(aml, c, () => decodeResources(crs.data));
  if (resources === null) return null;
  for (const r of resources) {
    if (r.kind !== "irq") continue;
    const gsi = r.type === "gsi" ? r.gsi : r.irq;
    out.push({
      irq: r,
      gsi,
      ...eventMethod(ged, r.trigger === "edge", gsi, evt),
    });
  }
  return out;
}

/** A resource template `node` gave, decoded; null if it's malformed (logged, as a failed evaluation is). */
function decoded<T>(aml: Interpreter, node: Node, decode: () => T): T | null {
  try {
    return decode();
  } catch (e) {
    aml.log(`${node.path()}: ${errorText(e)}`);
    return null;
  }
}

/** Runs what a GED's interrupt is for: its _Exx or _Lxx, or _EVT (gsi). False if it failed, or there's nothing to run. */
export function gedEvent(aml: Interpreter, interrupt: GedInterrupt): boolean {
  if (interrupt.method === null) return false;
  const args = interrupt.evt ? [integer(interrupt.gsi)] : [];
  return evaluateNode(aml, interrupt.method, args) !== null;
}

/** One of a GPIO controller's event pins (_AEI), and the method its events run. */
export type GpioEvent = {
  /** The GpioInt that it is. */
  connection: Extract<Connection, { kind: "gpio-int" }>;
  pin: number;
  /** The controller's _Exx or _Lxx for it (a pin up to 255), else its _EVT; null if it has neither. */
  method: Node | null;
  /** The method is _EVT, which takes the pin. */
  evt: boolean;
};

/**
 * A GPIO controller's event pins: each pin of its _AEI's GpioInts, with
 * the method its events run, as Linux's acpi_gpiochip_request_interrupts
 * finds it. Null if it has no _AEI, or it failed or is malformed.
 */
export function gpioEvents(
  aml: Interpreter,
  controller: Node,
): GpioEvent[] | null {
  const c = controller.child("_AEI");
  if (c === undefined) return null;
  const aei = evaluateNode(aml, c);
  if (aei === null || aei.type !== BUFFER) return null;
  const evtNode = controller.child("_EVT");
  const evt =
    evtNode !== undefined && evtNode.obj.type === METHOD ? evtNode : null;
  const out: GpioEvent[] = [];
  const connections = decoded(aml, c, () => decodeConnections(aei.data));
  if (connections === null) return null;
  for (const conn of connections) {
    if (conn.kind !== "gpio-int") continue;
    for (const pin of conn.pins) {
      const found = eventMethod(controller, conn.trigger === "edge", pin, evt);
      out.push({ connection: conn, pin, ...found });
    }
  }
  return out;
}

/** Runs what a GPIO event pin is for: its _Exx or _Lxx, or _EVT (pin). False if it failed, or there's nothing to run. */
export function gpioEvent(aml: Interpreter, event: GpioEvent): boolean {
  if (event.method === null) return false;
  const args = event.evt ? [integer(event.pin)] : [];
  return evaluateNode(aml, event.method, args) !== null;
}

/** `scope`'s _Exx or _Lxx for `n` (up to 255), else `evt`. */
function eventMethod(
  scope: Node,
  edge: boolean,
  n: number,
  evt: Node | null,
): { method: Node | null; evt: boolean } {
  if (n <= 255) {
    const name =
      (edge ? "_E" : "_L") + n.toString(16).toUpperCase().padStart(2, "0");
    const m = scope.child(name);
    if (m !== undefined && m.obj.type === METHOD) {
      return { method: m, evt: false };
    }
  }
  return { method: evt, evt: evt !== null };
}
