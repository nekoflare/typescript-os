// The standard objects of devices that every OS reads the same way (ACPI
// 6.5): a PCI bridge's interrupt routing (_PRT), how a device wakes the
// system (_PRW), a battery's information and status (_BIX or _BIF, _BST),
// a thermal zone's temperatures (_TMP and its trip points).
import { evaluateNode } from "./namespace.js";
import {
  BUFFER,
  INTEGER,
  Node,
  PACKAGE,
  REFERENCE,
  REF_NAMED,
  STRING,
} from "./objects.js";
import type { Interpreter } from "./interpreter.js";
import type { Obj } from "./objects.js";
import { num } from "./u64.js";

/** `node`'s child `name` evaluated, or null if it has none or it failed. */
function child(aml: Interpreter, node: Node, name: string): Obj | null {
  const c = node.child(name);
  return c === undefined ? null : evaluateNode(aml, c);
}

/** An Integer's value (exact below 2^53), or null. */
function intOf(o: Obj | undefined | null): number | null {
  return o != null && o.type === INTEGER ? num(o) : null;
}

/** A String's text, or a Buffer's up to its first 0 (firmware uses both); "" for anything else. */
function textOf(o: Obj | undefined): string {
  if (o === undefined) return "";
  if (o.type === STRING) return o.s;
  if (o.type === BUFFER) {
    let s = "";
    for (const c of o.data) {
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    return s;
  }
  return "";
}

/** The node an element refers to: a reference, or a name (a String with its scope, or relative to `scope`). */
function nodeOf(
  aml: Interpreter,
  o: Obj | undefined,
  scope: Node,
): Node | null {
  if (o === undefined) return null;
  if (o.type === REFERENCE) return o.kind === REF_NAMED ? o.node : null;
  if (o.type === STRING) {
    try {
      return aml.find(o.s, o.scope ?? scope);
    } catch {
      return null;
    }
  }
  return null;
}

/** One of a _PRT's entries: where a PCI device's interrupt pin goes. */
export type RouteEntry = {
  /** The device's number on the bus (the function is any). */
  device: number;
  /** 0-3: INTA# to INTD#. */
  pin: number;
  /**
   * The interrupt link device (PNP0C0F) it's wired to, whose _CRS says
   * which interrupt it's set to; null if it's wired to a GSI.
   */
  link: Node | null;
  /** The link's interrupt that it is (its index in the link's _CRS), or the GSI. */
  index: number;
};

/**
 * A PCI bridge's (or root bridge's) _PRT, as entries: null if it has none
 * or it failed. An entry that isn't one (not a Package of an address, a
 * pin, a source and an index, or whose source isn't a device that's
 * there) is left out.
 */
export function routingTable(
  aml: Interpreter,
  bridge: Node,
): RouteEntry[] | null {
  const v = child(aml, bridge, "_PRT");
  if (v === null || v.type !== PACKAGE) return null;
  const out: RouteEntry[] = [];
  for (const e of v.items) {
    if (e.type !== PACKAGE || e.items.length < 4) continue;
    const [addr, pin, source, index] = e.items;
    const a = intOf(addr);
    const p = intOf(pin);
    const i = intOf(index);
    if (a === null || p === null || p > 3 || i === null) continue;
    let link: Node | null = null;
    if (!(source.type === INTEGER && num(source) === 0)) {
      link = nodeOf(aml, source, bridge);
      if (link === null) continue;
    }
    out.push({
      device: Math.floor(a / 65536) & 0xffff,
      pin: p,
      link,
      index: i,
    });
  }
  return out;
}

/** How a device wakes the system (_PRW). */
export type WakeInfo = {
  /** The GPE its wake event is. */
  gpe: number;
  /** The GPE block device that has it, or null for the FADT's GPE blocks. */
  gpeDevice: Node | null;
  /** The deepest sleep state (1-5) it can wake the system from. */
  sleepState: number;
  /** The power resources it needs on to wake it. */
  powerResources: Node[];
};

/** A device's _PRW, read: null if it has none, or it failed or isn't one. */
export function wakeInfo(aml: Interpreter, device: Node): WakeInfo | null {
  const v = child(aml, device, "_PRW");
  if (v === null || v.type !== PACKAGE || v.items.length < 2) return null;
  const [event, state, ...resources] = v.items;
  let gpe: number | null;
  let gpeDevice: Node | null = null;
  if (event.type === PACKAGE) {
    // A GPE block device and the GPE's index in it.
    gpeDevice = nodeOf(aml, event.items[0], device);
    gpe = intOf(event.items[1]);
    if (gpeDevice === null) return null;
  } else {
    gpe = intOf(event);
  }
  const sleepState = intOf(state);
  if (gpe === null || sleepState === null) return null;
  const powerResources: Node[] = [];
  for (const r of resources) {
    const n = nodeOf(aml, r, device);
    if (n !== null) powerResources.push(n);
  }
  return { gpe, gpeDevice, sleepState, powerResources };
}

/**
 * A battery's information (_BIX, or _BIF if it has none). Capacities are
 * in mWh, or mAh if `unit` is "mA"; rates in mW or mA; voltages in mV.
 * What the battery doesn't know is null.
 */
export type BatteryInfo = {
  unit: "mW" | "mA";
  designCapacity: number | null;
  lastFullCapacity: number | null;
  /** It's rechargeable. */
  rechargeable: boolean;
  designVoltage: number | null;
  /** The capacities the OS warns at and is told the battery is low at. */
  warningCapacity: number | null;
  lowCapacity: number | null;
  /** _BIX only: charge cycles so far (null if unknown or from _BIF). */
  cycleCount: number | null;
  model: string;
  serial: string;
  type: string;
  oem: string;
};

/** A battery's status (_BST). */
export type BatteryStatus = {
  discharging: boolean;
  charging: boolean;
  critical: boolean;
  /** Its charge is being limited (ACPI 6.4's bit 3). */
  limited: boolean;
  /** mW or mA (as BatteryInfo's unit), or null if unknown. */
  rate: number | null;
  /** mWh or mAh, or null if unknown. */
  remaining: number | null;
  /** mV, or null if unknown. */
  voltage: number | null;
};

const UNKNOWN = 0xffffffff;

/**
 * A battery's value, a DWord: its low 32 bits, as Linux keeps them (a
 * 64-bit table's Ones is "unknown" too); null for "unknown" (all ones),
 * or not an Integer.
 */
function known(o: Obj | undefined): number | null {
  if (o === undefined || o.type !== INTEGER) return null;
  const n = o.lo;
  return n === UNKNOWN ? null : n;
}

/** A battery's _BIX (or _BIF), read: null if it has neither, or they failed or aren't one. */
export function batteryInfo(
  aml: Interpreter,
  battery: Node,
): BatteryInfo | null {
  const bix = child(aml, battery, "_BIX");
  if (bix !== null && bix.type === PACKAGE && bix.items.length >= 20) {
    const x = bix.items;
    return {
      unit: intOf(x[1]) === 1 ? "mA" : "mW",
      designCapacity: known(x[2]),
      lastFullCapacity: known(x[3]),
      rechargeable: intOf(x[4]) === 1,
      designVoltage: known(x[5]),
      warningCapacity: known(x[6]),
      lowCapacity: known(x[7]),
      cycleCount: known(x[8]),
      model: textOf(x[16]),
      serial: textOf(x[17]),
      type: textOf(x[18]),
      oem: textOf(x[19]),
    };
  }
  const bif = child(aml, battery, "_BIF");
  if (bif === null || bif.type !== PACKAGE || bif.items.length < 13)
    return null;
  const x = bif.items;
  return {
    unit: intOf(x[0]) === 1 ? "mA" : "mW",
    designCapacity: known(x[1]),
    lastFullCapacity: known(x[2]),
    rechargeable: intOf(x[3]) === 1,
    designVoltage: known(x[4]),
    warningCapacity: known(x[5]),
    lowCapacity: known(x[6]),
    cycleCount: null,
    model: textOf(x[9]),
    serial: textOf(x[10]),
    type: textOf(x[11]),
    oem: textOf(x[12]),
  };
}

/** A battery's _BST, read: null if it has none, or it failed or isn't one. */
export function batteryStatus(
  aml: Interpreter,
  battery: Node,
): BatteryStatus | null {
  const v = child(aml, battery, "_BST");
  if (v === null || v.type !== PACKAGE || v.items.length < 4) return null;
  const x = v.items;
  const state = intOf(x[0]) ?? 0;
  return {
    discharging: (state & 1) !== 0,
    charging: (state & 2) !== 0,
    critical: (state & 4) !== 0,
    limited: (state & 8) !== 0,
    rate: known(x[1]),
    remaining: known(x[2]),
    voltage: known(x[3]),
  };
}

/** A thermal zone's temperatures, in degrees Celsius (null: it has none, or it failed). */
export type ThermalZone = {
  /** _TMP: what it is now. */
  temperature: number | null;
  /** _CRT: the system shuts down at it. */
  critical: number | null;
  /** _HOT: the system sleeps (S4) at it. */
  hot: number | null;
  /** _PSV: passive cooling (slowing the processors) starts at it. */
  passive: number | null;
  /** _AC0, _AC1, ...: each active cooling level (fans) starts at its, hottest first. */
  active: number[];
};

/** Tenths of a kelvin, as a thermal zone gives them, in degrees Celsius. */
function celsius(o: Obj | null): number | null {
  const n = intOf(o);
  return n === null ? null : (n - 2732) / 10;
}

/** A thermal zone's temperature and trip points, each evaluated. */
export function thermalZone(aml: Interpreter, zone: Node): ThermalZone {
  const active: number[] = [];
  for (let i = 0; i < 10; i++) {
    if (zone.child(`_AC${i}`) === undefined) break;
    const t = celsius(child(aml, zone, `_AC${i}`));
    if (t === null) break;
    active.push(t);
  }
  return {
    temperature: celsius(child(aml, zone, "_TMP")),
    critical: celsius(child(aml, zone, "_CRT")),
    hot: celsius(child(aml, zone, "_HOT")),
    passive: celsius(child(aml, zone, "_PSV")),
    active,
  };
}
