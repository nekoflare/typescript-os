// The standard objects of devices that every OS reads the same way (ACPI
// 6.5): a PCI bridge's interrupt routing (_PRT), how a device wakes the
// system (_PRW), a battery's information and status (_BIX or _BIF, _BST),
// a thermal zone's temperatures (_TMP and its trip points), devices'
// power states (_PSx, and the power resources _PRx lists), processors'
// performance, throttling and idle states and their dependency domains
// (_PSS, _PPC, _PCT, _TSS, _TPC, _PTC, _CST, _CPC, _PSD, _TSD, _CSD), a
// display adapter's outputs (_DOD, _DOS) and an output's brightness (_BCL,
// _BCM, _BQC), an AC adapter's _PSR and a lid's _LID, and where a device
// is and what it needs (_UPC, _PLD, _DEP, _STR, _SUN), and taking it out
// (_RMV, _LCK, _EJ0, _EJD, _OST, _DCK).
import {
  STA_ENABLED,
  deviceStatus,
  evaluateNode,
  integer,
} from "./namespace.js";
import {
  BUFFER,
  Buffer,
  DEVICE,
  INTEGER,
  Node,
  PACKAGE,
  POWER_RESOURCE,
  PROCESSOR,
  Package,
  REFERENCE,
  REF_NAMED,
  STRING,
  THERMAL_ZONE,
  walk,
} from "./objects.js";
import type { Interpreter } from "./interpreter.js";
import { parseMadtEntries, type MadtEntries } from "./tables.js";
import type { Obj } from "./objects.js";
import { num } from "./u64.js";

/**
 * `node`'s child `name` evaluated, or null if it has none or it failed. A
 * Package comes as a copy (two levels deep) whose elements that name an
 * Integer are that Integer: `Package () { 5, 0, 0, 0xFC, TCNT }` has
 * TCNT's value. A field isn't read (that's the hardware), and other
 * references (to devices, power resources) are left as they are.
 */
function child(aml: Interpreter, node: Node, name: string): Obj | null {
  const c = node.child(name);
  if (c === undefined) return null;
  const v = evaluateNode(aml, c);
  return v !== null && v.type === PACKAGE ? resolved(v, 2) : v;
}

function resolved(p: Package, depth: number): Package {
  let items: Obj[] | null = null;
  for (let i = 0; i < p.items.length; i++) {
    const e = p.items[i];
    let r: Obj = e;
    if (e.type === REFERENCE && e.kind === REF_NAMED && e.node !== null) {
      if (e.node.obj.type === INTEGER) r = e.node.obj;
    } else if (e.type === PACKAGE && depth > 1) {
      r = resolved(e, depth - 1);
    }
    if (r !== e) {
      items ??= p.items.slice();
      items[i] = r;
    }
  }
  return items === null ? p : new Package(items);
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

/** The node a Device, Processor, ThermalZone or PowerResource object is, found in the namespace; null if it's none of those or nothing has it. */
function scopedNode(aml: Interpreter, o: Obj): Node | null {
  if (
    o.type !== DEVICE &&
    o.type !== PROCESSOR &&
    o.type !== THERMAL_ZONE &&
    o.type !== POWER_RESOURCE
  ) {
    return null;
  }
  let found: Node | null = null;
  walk(aml.root, (n) => {
    if (found !== null) return false;
    if (n.obj === o) found = n;
    return found === null;
  });
  return found;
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

/** An ambient light sensor's (ACPI0008's) reading and response curve. */
export type AmbientLight = {
  /** _ALI: the light, in lux; null if there's no _ALI, it failed, or isn't an Integer. */
  illuminance: number | null;
  /**
   * _ALR: how much the display's brightness is to change (a percentage of
   * its normal, 100) at each light level (lux), as the platform wants
   * it; null if there's none. Entries that aren't two Integers are left
   * out.
   */
  response: { adjustment: number; illuminance: number }[] | null;
};

/** An ambient light sensor's _ALI and _ALR, read. */
export function ambientLight(aml: Interpreter, sensor: Node): AmbientLight {
  const alr = child(aml, sensor, "_ALR");
  let response: AmbientLight["response"] = null;
  if (alr !== null && alr.type === PACKAGE) {
    response = [];
    for (const e of alr.items) {
      if (e.type !== PACKAGE || e.items.length < 2) continue;
      const adjustment = intOf(e.items[0]);
      const illuminance = intOf(e.items[1]);
      if (adjustment !== null && illuminance !== null) {
        response.push({ adjustment, illuminance });
      }
    }
  }
  return { illuminance: intOf(child(aml, sensor, "_ALI")), response };
}

/**
 * Sets a battery's trip point (_BTP): the firmware notifies the battery
 * (0x80) when its remaining capacity crosses `capacity`, in _BIF's or
 * _BIX's units (mWh or mAh); 0 clears it, as Linux's battery driver
 * sets its alarm. True if it ran, false if it has no _BTP or it failed.
 */
export function setBatteryTrip(
  aml: Interpreter,
  battery: Node,
  capacity: number,
): boolean {
  const m = battery.child("_BTP");
  return m !== undefined && evaluateNode(aml, m, [integer(capacity)]) !== null;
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
  /** _AL0, _AL1, ...: the devices (fans) each active level turns on, as `active`; null for a level without its _ALx. */
  activeDevices: (Node[] | null)[];
  /** _CR3: the system wakes from S3 to shut down at it. */
  criticalSleeping: number | null;
  /** _PSL: the processors (and other devices) passive cooling slows. */
  passiveDevices: Node[] | null;
  /** _TC1 and _TC2: passive cooling's constants. */
  tc1: number | null;
  tc2: number | null;
  /** _TSP: how often passive cooling looks at the temperature (ms). */
  passiveSamplingMs: number | null;
  /** _TZP: how often to poll the temperature (ms); 0: it notifies, no polling. */
  pollingMs: number | null;
  /** _TZD: the devices whose temperature it is. */
  devices: Node[] | null;
};

/**
 * The nodes a package `node`'s `name` gives refers to (each once, those
 * that aren't left out), or null if it has none, or it isn't a package.
 */
function nodeList(aml: Interpreter, node: Node, name: string): Node[] | null {
  const v = child(aml, node, name);
  if (v === null) return null;
  if (v.type !== PACKAGE) {
    // A method that returns a device itself (Return (\_SB)): a list of it,
    // as ACPICA wraps one object where a Package is due.
    const n = nodeOf(aml, v, node) ?? scopedNode(aml, v);
    return n === null ? null : [n];
  }
  const out: Node[] = [];
  for (const e of v.items) {
    const n = nodeOf(aml, e, node);
    if (n !== null && out.indexOf(n) < 0) out.push(n);
  }
  return out;
}

/** Tenths of a kelvin, as a thermal zone gives them, in degrees Celsius. */
function celsius(o: Obj | null): number | null {
  const n = intOf(o);
  return n === null ? null : (n - 2732) / 10;
}

/**
 * A processor's or an I/O APIC's MADT entries (_MAT), read as the MADT's
 * are: what it says it is where the MADT can't say it yet (it's
 * hot-added); Linux takes the first. Null if it has no _MAT, it failed,
 * or it isn't a Buffer of an entry's header at least.
 */
export function madtEntries(
  aml: Interpreter,
  device: Node,
): MadtEntries | null {
  const v = child(aml, device, "_MAT");
  if (v === null || v.type !== BUFFER || v.data.length < 2) return null;
  return parseMadtEntries(v.data);
}

/** What a hot-plugged PCI function's configuration is to be (_HPP). */
export type HotPlugParameters = {
  /** In dwords (PCI's Cache Line Size register). */
  cacheLineSize: number;
  latencyTimer: number;
  enableSerr: boolean;
  enablePerr: boolean;
};

/**
 * The hot-plug parameters (_HPP) for what's below a PCI bridge, as Linux
 * finds them: the bridge's own, else its parents', up to the root bridge
 * (PNP0A03 or PNP0A08), passing over one that fails or isn't four
 * Integers; null if there's none.
 */
export function hotPlugParameters(
  aml: Interpreter,
  bridge: Node,
): HotPlugParameters | null {
  for (let n: Node | null = bridge; n !== null; n = n.parent) {
    const v = n.child("_HPP") === undefined ? null : child(aml, n, "_HPP");
    const x =
      v !== null && v.type === PACKAGE && v.items.length === 4
        ? integersOf(v, 4)
        : null;
    if (x !== null) {
      return {
        cacheLineSize: x[0],
        latencyTimer: x[1],
        enableSerr: x[2] !== 0,
        enablePerr: x[3] !== 0,
      };
    }
    if (aml.isDevice(n, ["PNP0A03", "PNP0A08"])) break;
  }
  return null;
}

/** An ACPI 4.0 fan's capabilities (_FIF). */
export type FanInfo = {
  revision: number;
  /** _FSL takes a percentage (0-100), in steps of `stepSize`; else one of _FPS's controls. */
  fineGrainControl: boolean;
  /** 1-9 (Linux makes 0 1, and more than 9 9). */
  stepSize: number;
  /** It notifies (0x80) when it's slower than it should be. */
  lowSpeedNotification: boolean;
};

/** One of an ACPI 4.0 fan's performance states (_FPS); null where it says 0xFFFFFFFF (not given). */
export type FanPerformanceState = {
  /** What _FSL takes for it. */
  control: number | null;
  /** The active cooling trip point (_ACx's x) it's for. */
  tripPoint: number | null;
  /** RPM. */
  speed: number | null;
  noiseLevel: number | null;
  /** mW. */
  power: number | null;
};

/** An Integer, null if it's 0xFFFFFFFF (not given). */
const given = (n: number): number | null => (n === 0xffffffff ? null : n);

/** Integers, all of them, or null. */
function integersOf(o: Obj | undefined, n: number): number[] | null {
  if (o === undefined || o.type !== PACKAGE || o.items.length < n) return null;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const v = o.items[i];
    if (v.type !== INTEGER) return null;
    out.push(num(v));
  }
  return out;
}

/** A fan's _FIF, as Linux reads it: null if it has none, or it isn't four Integers. */
export function fanInfo(aml: Interpreter, fan: Node): FanInfo | null {
  const x = integersOf(child(aml, fan, "_FIF") ?? undefined, 4);
  if (x === null) return null;
  return {
    revision: x[0],
    fineGrainControl: x[1] !== 0,
    stepSize: x[2] === 0 ? 1 : Math.min(x[2], 9),
    lowSpeedNotification: x[3] !== 0,
  };
}

/**
 * A fan's performance states (_FPS), as they're listed: null if it has
 * none, or any isn't five Integers (Linux takes none then).
 */
export function fanPerformanceStates(
  aml: Interpreter,
  fan: Node,
): FanPerformanceState[] | null {
  const v = child(aml, fan, "_FPS");
  if (v === null || v.type !== PACKAGE || v.items.length < 2) return null;
  const out: FanPerformanceState[] = [];
  // The revision, then the states.
  for (const e of v.items.slice(1)) {
    const x = integersOf(e, 5);
    if (x === null) return null;
    out.push({
      control: given(x[0]),
      tripPoint: given(x[1]),
      speed: given(x[2]),
      noiseLevel: given(x[3]),
      power: given(x[4]),
    });
  }
  return out;
}

/** A fan's status (_FST): its control (as _FSL took it) and speed (RPM, null if not given); null if it has no _FST, or it isn't three Integers. */
export function fanStatus(
  aml: Interpreter,
  fan: Node,
): { control: number; speed: number | null } | null {
  const v = child(aml, fan, "_FST");
  if (v === null || v.type !== PACKAGE || v.items.length !== 3) return null;
  const x = integersOf(v, 3);
  if (x === null) return null;
  return { control: x[1], speed: given(x[2]) };
}

/** Sets a fan's speed (_FSL): a percentage if its _FIF says fine grain control, else one of _FPS's controls. True if it ran, false if it has no _FSL or it failed. */
export function setFanLevel(
  aml: Interpreter,
  fan: Node,
  control: number,
): boolean {
  const m = fan.child("_FSL");
  return m !== undefined && evaluateNode(aml, m, [integer(control)]) !== null;
}

/**
 * A display output's EDID (_DDC), as Linux's video driver asks for it:
 * 512 bytes (_DDC (4)), then 384, 256 and 128, and the first Buffer that
 * isn't empty (or a Package of one, as some firmware gives it); null if
 * it has no _DDC or none was one.
 */
export function edid(aml: Interpreter, output: Node): Uint8Array | null {
  const m = output.child("_DDC");
  if (m === undefined) return null;
  for (let blocks = 4; blocks > 0; blocks--) {
    let v = evaluateNode(aml, m, [integer(blocks)]);
    if (v !== null && v.type === PACKAGE && v.items.length === 1) {
      v = v.items[0];
    }
    if (v !== null && v.type === BUFFER && v.data.length > 0) {
      return v.data.slice();
    }
  }
  return null;
}

/**
 * `length` bytes of a display adapter's ROM (its video BIOS) from
 * `offset`, by _ROM (offset, length), asked for 4 KiB at a time, as ACPI
 * has it and as Linux's nouveau reads it where asking for more fails:
 * what it gave, fewer bytes if a piece came back short; null if it has
 * no _ROM, or the first piece failed or wasn't a Buffer.
 */
export function readRom(
  aml: Interpreter,
  device: Node,
  offset: number,
  length: number,
): Uint8Array | null {
  const m = device.child("_ROM");
  if (m === undefined) return null;
  const out = new Uint8Array(length);
  let got = 0;
  while (got < length) {
    const want = Math.min(ROM_PIECE, length - got);
    const v = evaluateNode(aml, m, [integer(offset + got), integer(want)]);
    if (v === null || v.type !== BUFFER) {
      if (got === 0) return null;
      break;
    }
    const n = Math.min(want, v.data.length);
    out.set(v.data.subarray(0, n), got);
    got += n;
    if (n < want) break;
  }
  return out.slice(0, got);
}

/** The most _ROM is asked for at once. */
const ROM_PIECE = 0x1000;

/**
 * How many degrees a device's temperature moves before the platform is
 * told it again (_NTT; _DTI tells it), or null if the device has no _NTT,
 * or it failed. Firmware gives it in tenths of a kelvin either as the
 * change itself (50: 5 degrees) or, as most do, as 0 °C plus the change
 * (2782: 5 degrees); both are read.
 */
export function notificationThreshold(
  aml: Interpreter,
  device: Node,
): number | null {
  const n = intOf(child(aml, device, "_NTT"));
  if (n === null) return null;
  return (n >= 2732 ? n - 2732 : n) / 10;
}

/**
 * Tells the platform a device's temperature (_DTI), in degrees Celsius
 * (given to it in tenths of a kelvin). True if it ran, false if the device
 * has no _DTI or it failed.
 */
export function indicateTemperature(
  aml: Interpreter,
  device: Node,
  celsius: number,
): boolean {
  const m = device.child("_DTI");
  return (
    m !== undefined &&
    evaluateNode(aml, m, [integer(Math.round(celsius * 10) + 2732)]) !== null
  );
}

/** A thermal zone's temperature and trip points, each evaluated. */
export function thermalZone(aml: Interpreter, zone: Node): ThermalZone {
  const active: number[] = [];
  const activeDevices: (Node[] | null)[] = [];
  for (let i = 0; i < 10; i++) {
    if (zone.child(`_AC${i}`) === undefined) break;
    const t = celsius(child(aml, zone, `_AC${i}`));
    if (t === null) break;
    active.push(t);
    activeDevices.push(nodeList(aml, zone, `_AL${i}`));
  }
  // Tenths of a second, in milliseconds.
  const ms = (name: string): number | null => {
    const n = intOf(child(aml, zone, name));
    return n === null ? null : n * 100;
  };
  return {
    temperature: celsius(child(aml, zone, "_TMP")),
    critical: celsius(child(aml, zone, "_CRT")),
    hot: celsius(child(aml, zone, "_HOT")),
    passive: celsius(child(aml, zone, "_PSV")),
    active,
    activeDevices,
    criticalSleeping: celsius(child(aml, zone, "_CR3")),
    passiveDevices: nodeList(aml, zone, "_PSL"),
    tc1: intOf(child(aml, zone, "_TC1")),
    tc2: intOf(child(aml, zone, "_TC2")),
    passiveSamplingMs: ms("_TSP"),
    pollingMs: ms("_TZP"),
    devices: nodeList(aml, zone, "_TZD"),
  };
}

export const COOLING_ACTIVE = 0;
export const COOLING_PASSIVE = 1;

/**
 * Tells a thermal zone which cooling the OS prefers (_SCP: COOLING_ACTIVE,
 * fans first, or COOLING_PASSIVE, slowing first), as Linux's thermal
 * driver does; its trip points may change. True if _SCP ran, false if it
 * failed, null if the zone has none.
 */
export function setCoolingPolicy(
  aml: Interpreter,
  zone: Node,
  mode: number,
): boolean | null {
  const m = zone.child("_SCP");
  if (m === undefined) return null;
  return evaluateNode(aml, m, [integer(mode)]) !== null;
}

/** What a device's D-state may be while the system is in a sleep state (sleepStateLimits()). */
export type SleepStateLimits = {
  /** _SxD: the shallowest D-state it may be in (0-4, 4 being D3cold, as AMD's USB4 ports give for S3); null if it doesn't say (D0). */
  shallowest: number | null;
  /** _SxW: the deepest D-state from which it can wake the system (0-4, 4 being D3cold); null if it doesn't say. */
  deepestWake: number | null;
};

/**
 * The D-states `device` may be in while the system is in sleep state
 * `state` (0, S0 when idle, to 4): its _SxD and _SxW (S0 has only _S0W),
 * as Linux's acpi_dev_pm_get_state reads them. An OS puts it in a state
 * no shallower than `shallowest`, and, if it's to wake the system, no
 * deeper than `deepestWake`. A value out of range is left out (null).
 */
export function sleepStateLimits(
  aml: Interpreter,
  device: Node,
  state: number,
): SleepStateLimits {
  if (!Number.isInteger(state) || state < 0 || state > 4) {
    throw new RangeError(`S${state}: S0 to S4 only`);
  }
  const d = state === 0 ? null : intOf(child(aml, device, `_S${state}D`));
  const w = intOf(child(aml, device, `_S${state}W`));
  return {
    shallowest: d !== null && d <= 4 ? d : null,
    deepestWake: w !== null && w <= 4 ? w : null,
  };
}

/**
 * Devices' power states (D0 to D3), as an OS keeps them (ACPI 6.5, 7.3):
 * a device goes to a state by its _PSx, and the power resources its _PRx
 * lists are kept on while any device in a state that needs them uses
 * them. Going to D0, the resources are turned on first, then _PS0 runs;
 * going to D1-D3, _PSx runs first, then the resources the new state needs
 * are turned on and those only the old one needed off (Linux's order).
 * D3 is D3hot (what _PR3 lists stays on) unless it's `cold`, when all of
 * the device's are let go.
 */
export class DevicePower {
  /** The devices that hold each power resource on. */
  private readonly users = new Map<Node, Set<Node>>();
  /** What each device holds, and the state it was put in. */
  private readonly held = new Map<Node, Node[]>();
  private readonly states = new Map<Node, number>();

  constructor(private readonly aml: Interpreter) {}

  /** The power resources `device` needs in state `d` (its _PRd), as nodes. */
  resources(device: Node, d: number): Node[] {
    return nodeList(this.aml, device, `_PR${d}`) ?? [];
  }

  /** The state `device` was last put in here, or null. */
  state(device: Node): number | null {
    return this.states.get(device) ?? null;
  }

  /**
   * The state `device` is in, as the firmware says, whoever put it there
   * (Linux's acpi_device_get_power): 0-3, or 4 for D3cold. If it has power
   * resources (a _PR0), it's the shallowest state whose resources (a
   * _PRx that lists some) are all on, D3cold if none's are (D3hot
   * without a _PR3); then its _PSC, where it says
   * a deeper one (resources other devices share can be on though it's
   * off). Null if it has neither, or they failed.
   */
  current(device: Node): number | null {
    let d: number | null = null;
    if (device.child("_PR0") !== undefined) {
      // None's on: D3cold if it has a _PR3 (it can be), else D3hot.
      d = device.child("_PR3") !== undefined ? 4 : 3;
      for (let i = 0; i <= 3; i++) {
        const rs = this.resources(device, i);
        if (rs.length === 0) continue;
        let on = true;
        for (const r of rs) {
          const sta = intOf(child(this.aml, r, "_STA"));
          if (sta === null) return null;
          if ((sta & 1) === 0) on = false;
        }
        if (on) {
          d = i;
          break;
        }
      }
    }
    const psc = intOf(child(this.aml, device, "_PSC"));
    if (psc !== null && psc <= 3 && (d === null || psc > d)) d = psc;
    return d;
  }

  /**
   * Puts `device` in state `d` (0-3): false if a method failed (it's
   * logged), which stops it there.
   */
  setState(device: Node, d: number, cold = false): boolean {
    if (!Number.isInteger(d) || d < 0 || d > 3) {
      throw new RangeError(`D${d}: D0 to D3 only`);
    }
    const need = d === 3 && cold ? [] : this.resources(device, d);
    const ps = device.child(`_PS${d}`);
    if (d === 0) {
      if (!this.hold(device, need)) return false;
      if (ps !== undefined && evaluateNode(this.aml, ps) === null) return false;
    } else {
      if (ps !== undefined && evaluateNode(this.aml, ps) === null) return false;
      if (!this.hold(device, need)) return false;
    }
    this.states.set(device, d);
    return true;
  }

  /** Makes what `device` holds `need`: those turned on first, then the rest let go. */
  private hold(device: Node, need: Node[]): boolean {
    const had = this.held.get(device) ?? [];
    for (const r of need) {
      if (had.indexOf(r) >= 0) continue;
      let users = this.users.get(r);
      if (users === undefined) {
        users = new Set();
        this.users.set(r, users);
      }
      if (users.size === 0 && !this.turn(r, true)) return false;
      users.add(device);
      had.push(r);
      this.held.set(device, had);
    }
    for (let i = had.length - 1; i >= 0; i--) {
      const r = had[i];
      if (need.indexOf(r) >= 0) continue;
      const users = this.users.get(r)!;
      users.delete(device);
      had.splice(i, 1);
      if (users.size === 0 && !this.turn(r, false)) return false;
    }
    return true;
  }

  /** A power resource's _ON or _OFF, unless its _STA says it's so already. */
  private turn(r: Node, on: boolean): boolean {
    const sta = intOf(child(this.aml, r, "_STA"));
    if (sta !== null && (sta & 1) === (on ? 1 : 0)) return true;
    const m = r.child(on ? "_ON_" : "_OFF");
    return m === undefined || evaluateNode(this.aml, m) !== null;
  }
}

/** A Generic Register descriptor's register (a GAS). */
export type Register = {
  /** Its address space (SPACE_IO, SPACE_MEMORY, SPACE_FFIXEDHW, ...). */
  space: number;
  bitWidth: number;
  bitOffset: number;
  /** 0: undefined (legacy), 1-4: byte, word, dword, qword. */
  accessSize: number;
  /** Exact below 2^53. */
  address: number;
};

/**
 * The register a Buffer's first descriptor (a Generic Register, as _CST
 * and _PCT give them) describes, or null if it isn't one.
 */
function registerOf(o: Obj | undefined): Register | null {
  if (o === undefined || o.type !== BUFFER) return null;
  const b = o.data;
  if (b.length < 15 || b[0] !== 0x82 || (b[1] | (b[2] << 8)) < 12) return null;
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < 4; i++) {
    lo += b[7 + i] * 2 ** (8 * i);
    hi += b[11 + i] * 2 ** (8 * i);
  }
  return {
    space: b[3],
    bitWidth: b[4],
    bitOffset: b[5],
    accessSize: b[6],
    address: hi * 2 ** 32 + lo,
  };
}

/** One of a processor's performance states (_PSS). */
export type PerformanceState = {
  /** MHz. */
  frequency: number;
  /** mW. */
  power: number;
  /** µs: the transition's, and how long bus masters are kept off then. */
  latency: number;
  busMasterLatency: number;
  /** What's written to _PCT's control register to go to it, and read from its status register there. */
  control: number;
  status: number;
};

/** A processor's performance control (_PSS, _PPC, _PCT). */
export type Performance = {
  /** Fastest first. */
  states: PerformanceState[];
  /** _PPC: the fastest of them the platform lets it use now (an index; 0 if there's no _PPC). */
  limit: number;
  /** _PDL: the slowest of them it may use (an index), or null if there's no _PDL (any). */
  depthLimit: number | null;
  /** _PCT's control and status registers, or null (no _PCT, or not a register). */
  control: Register | null;
  status: Register | null;
};

/** _PDL's or _TDL's index, no further than the last of `count` states; null if there's none. */
function depthLimit(
  aml: Interpreter,
  cpu: Node,
  name: string,
  count: number,
): number | null {
  const v = intOf(child(aml, cpu, name));
  return v === null ? null : Math.min(v, count - 1);
}

/**
 * A processor's (a Processor or an ACPI0007 device's) performance states:
 * null if it has no _PSS, or it failed or has none. Entries that aren't
 * six Integers are left out.
 */
export function performance(aml: Interpreter, cpu: Node): Performance | null {
  const pss = child(aml, cpu, "_PSS");
  if (pss === null || pss.type !== PACKAGE) return null;
  const states: PerformanceState[] = [];
  for (const e of pss.items) {
    if (e.type !== PACKAGE || e.items.length < 6) continue;
    const x = e.items.slice(0, 6).map(intOf);
    if (x.some((n) => n === null)) continue;
    const [frequency, power, latency, busMasterLatency, control, status] =
      x as number[];
    states.push({
      frequency,
      power,
      latency,
      busMasterLatency,
      control,
      status,
    });
  }
  if (states.length === 0) return null;
  const ppc = intOf(child(aml, cpu, "_PPC")) ?? 0;
  const pct = child(aml, cpu, "_PCT");
  const regs = pct !== null && pct.type === PACKAGE ? pct.items : [];
  return {
    states,
    limit: Math.min(ppc, states.length - 1),
    depthLimit: depthLimit(aml, cpu, "_PDL", states.length),
    control: registerOf(regs[0]),
    status: registerOf(regs[1]),
  };
}

/** One of a processor's idle states (_CST). */
export type IdleState = {
  /** How it's entered: an I/O port read, or FFixedHW (MWAIT's hint, on x86), ... */
  register: Register;
  /** 1-3: C1 to C3. */
  type: number;
  /** µs to come out of it. */
  latency: number;
  /** mW in it. */
  power: number;
};

/**
 * A processor's idle states (_CST), shallowest first as they're listed:
 * null if it has no _CST, or it failed. Entries that aren't a register
 * and three Integers (type 1-3) are left out.
 */
export function idleStates(aml: Interpreter, cpu: Node): IdleState[] | null {
  const cst = child(aml, cpu, "_CST");
  if (cst === null || cst.type !== PACKAGE) return null;
  const out: IdleState[] = [];
  // The count, then the states.
  for (const e of cst.items.slice(1)) {
    if (e.type !== PACKAGE || e.items.length < 4) continue;
    const register = registerOf(e.items[0]);
    const type = intOf(e.items[1]);
    const latency = intOf(e.items[2]);
    const power = intOf(e.items[3]);
    if (register === null || type === null || type < 1 || type > 3) continue;
    if (latency === null || power === null) continue;
    out.push({ register, type, latency, power });
  }
  return out;
}

/** One of a processor's or a processor container's low power idle states (_LPI). */
export type LpiState = {
  /** µs it's worth entering for. */
  minResidency: number;
  /** µs to come out of it. */
  wakeLatency: number;
  /** Flags bit 0: the state can be used. */
  enabled: boolean;
  /** The flags, all of them. */
  flags: number;
  /** What's lost in it, as the architecture says (on Arm, PSCI's context). */
  archFlags: number;
  /** The residency counter's frequency (Hz). */
  residencyCounterFrequency: number;
  /** The parent level's deepest state (an index, from 1; 0: none) this one lets it enter. */
  enabledParentState: number;
  /**
   * How it's entered: a register (FFixedHW: on Arm, PSCI's power state; on
   * x86, MWAIT's hint), or an Integer, which a parent level's states give,
   * to be combined with what's entered below it.
   */
  entry: Register | number;
  /** Its residency and usage counters; null where there's none (a register of zeros). */
  residencyCounter: Register | null;
  usageCounter: Register | null;
  /** Its name, if it has one. */
  name: string | null;
};

/** What a processor's or a processor container's _LPI gives. */
export type LowPowerIdle = {
  revision: number;
  /** The level's ID, which states below say they let it enter by. */
  levelId: number;
  /** In _LPI's order (each's index is its place, from 1). */
  states: LpiState[];
};

/** A counter's register: null if it's missing or all zeros. */
function counterOf(o: Obj | undefined): Register | null {
  const r = registerOf(o);
  if (r === null) return null;
  return r.space === 0 && r.address === 0 && r.bitWidth === 0 ? null : r;
}

/**
 * A processor's or a processor container's (ACPI0010) low power idle
 * states (_LPI), as Linux reads them: null if it has none, it failed, or
 * it isn't three Integers and as many states as the third says. States
 * that aren't a Package of at least seven elements, or whose entry isn't
 * a register or an Integer, are left out; a minimum residency or wake
 * latency that isn't an Integer is 10 µs, a residency counter frequency
 * 1, the other Integers 0.
 */
export function lowPowerIdle(
  aml: Interpreter,
  node: Node,
): LowPowerIdle | null {
  const v = child(aml, node, "_LPI");
  if (v === null || v.type !== PACKAGE || v.items.length < 4) return null;
  const revision = intOf(v.items[0]);
  const levelId = intOf(v.items[1]);
  const count = intOf(v.items[2]);
  if (revision === null || levelId === null || count === null) return null;
  if (count === 0 || count !== v.items.length - 3) return null;
  const states: LpiState[] = [];
  for (const e of v.items.slice(3)) {
    if (e.type !== PACKAGE || e.items.length < 7) continue;
    const x = e.items;
    const entry = x[6].type === INTEGER ? intOf(x[6]) : registerOf(x[6]);
    if (entry === null) continue;
    const flags = intOf(x[2]) ?? 0;
    states.push({
      minResidency: intOf(x[0]) ?? 10,
      wakeLatency: intOf(x[1]) ?? 10,
      enabled: (flags & 1) !== 0,
      flags,
      archFlags: intOf(x[3]) ?? 0,
      residencyCounterFrequency: intOf(x[4]) ?? 1,
      enabledParentState: intOf(x[5]) ?? 0,
      entry,
      residencyCounter: counterOf(x[7]),
      usageCounter: counterOf(x[8]),
      name: x.length > 9 && x[9].type === STRING ? x[9].s : null,
    });
  }
  return { revision, levelId, states };
}

/** An AC adapter's _PSR: whether it's online; null if there's none, or it failed. */
export function powerSourceOnline(
  aml: Interpreter,
  adapter: Node,
): boolean | null {
  const n = intOf(child(aml, adapter, "_PSR"));
  return n === null ? null : n !== 0;
}

/** A lid's _LID: whether it's open; null if there's none, or it failed. */
export function lidOpen(aml: Interpreter, lid: Node): boolean | null {
  const n = intOf(child(aml, lid, "_LID"));
  return n === null ? null : n !== 0;
}

/** _CPC's entries, in their order (ACPI 6.5, 8.4.6.1; revision 3 has all, 2 all but the frequencies). */
const CPC_NAMES = [
  "highestPerformance",
  "nominalPerformance",
  "lowestNonlinearPerformance",
  "lowestPerformance",
  "guaranteedPerformance",
  "desiredPerformance",
  "minimumPerformance",
  "maximumPerformance",
  "performanceReductionTolerance",
  "timeWindow",
  "counterWraparoundTime",
  "referencePerformanceCounter",
  "deliveredPerformanceCounter",
  "performanceLimited",
  "cppcEnable",
  "autonomousSelectionEnable",
  "autonomousActivityWindow",
  "energyPerformancePreference",
  "referencePerformance",
  "lowestFrequency",
  "nominalFrequency",
] as const;

/**
 * A processor's _CPC (Collaborative Processor Performance Control): each
 * entry an Integer's value or the register it's in, by its name; null for
 * one the processor's revision doesn't have, or that's neither. (A
 * SystemMemory register at address 0 is one it doesn't support.)
 * Frequencies are in MHz.
 */
export type Cppc = {
  revision: number;
} & { [K in (typeof CPC_NAMES)[number]]: number | Register | null };

/** A processor's _CPC, read: null if it has none, or it failed or isn't one. */
export function cppc(aml: Interpreter, cpu: Node): Cppc | null {
  const v = child(aml, cpu, "_CPC");
  if (v === null || v.type !== PACKAGE || v.items.length < 3) return null;
  const revision = intOf(v.items[1]);
  if (revision === null) return null;
  const out = { revision } as Cppc;
  for (let i = 0; i < CPC_NAMES.length; i++) {
    const e = v.items[2 + i];
    out[CPC_NAMES[i]] = intOf(e) ?? registerOf(e);
  }
  return out;
}

/** A display output's brightness levels (_BCL), in percent. */
export type BrightnessLevels = {
  /** The level it's set to on AC power, and on battery. */
  ac: number;
  battery: number;
  /** The levels it can be set to, ascending, each once. */
  levels: number[];
};

/** A display output's _BCL, read: null if it has none, or it failed or has no levels. */
export function brightnessLevels(
  aml: Interpreter,
  output: Node,
): BrightnessLevels | null {
  const v = child(aml, output, "_BCL");
  if (v === null || v.type !== PACKAGE || v.items.length < 3) return null;
  const ac = intOf(v.items[0]);
  const battery = intOf(v.items[1]);
  if (ac === null || battery === null) return null;
  const levels: number[] = [];
  for (const e of v.items.slice(2)) {
    const n = intOf(e);
    if (n !== null && n <= 100 && levels.indexOf(n) < 0) levels.push(n);
  }
  if (levels.length === 0) return null;
  levels.sort((a, b) => a - b);
  return { ac, battery, levels };
}

/** A display output's brightness now (_BQC), in percent; null if it has no _BQC, or it failed. */
export function brightness(aml: Interpreter, output: Node): number | null {
  return intOf(child(aml, output, "_BQC"));
}

/** Sets a display output's brightness (_BCM) to `level` percent, one of _BCL's: false if it has no _BCM, or it failed. */
export function setBrightness(
  aml: Interpreter,
  output: Node,
  level: number,
): boolean {
  const m = output.child("_BCM");
  return m !== undefined && evaluateNode(aml, m, [integer(level)]) !== null;
}

/** How processors in a dependency domain coordinate a change of state. */
export type Coordination = "sw-all" | "sw-any" | "hw-all";

const COORDINATION: { [n: number]: Coordination } = {
  0xfc: "sw-all",
  0xfd: "sw-any",
  0xfe: "hw-all",
};

/** A dependency domain (_PSD, _TSD, or one of _CSD's): the processors whose states change together. */
export type Dependency = {
  domain: number;
  coordination: Coordination;
  /** How many processors are in the domain. */
  processors: number;
};

/**
 * The first dependency of `cpu`'s `name` (_PSD or _TSD), or null if it
 * has none, or it failed or isn't one (a Package of a Package of five
 * Integers, revision 0, with a coordination type that's one).
 */
function dependencyOf(
  aml: Interpreter,
  cpu: Node,
  name: string,
): Dependency | null {
  const v = child(aml, cpu, name);
  if (v === null || v.type !== PACKAGE) return null;
  const e = v.items[0];
  if (e === undefined || e.type !== PACKAGE || e.items.length < 5) return null;
  const x = e.items.slice(0, 5).map(intOf);
  if (x[0] === null || x[0] < 5 || x[1] !== 0) return null;
  const coordination = COORDINATION[x[3] ?? -1];
  if (x[2] === null || coordination === undefined || x[4] === null) return null;
  return { domain: x[2], coordination, processors: x[4] };
}

/** A processor's _PSD: the domain its performance states change in. */
export function performanceDependency(
  aml: Interpreter,
  cpu: Node,
): Dependency | null {
  return dependencyOf(aml, cpu, "_PSD");
}

/** A processor's _TSD: the domain its throttling states change in. */
export function throttlingDependency(
  aml: Interpreter,
  cpu: Node,
): Dependency | null {
  return dependencyOf(aml, cpu, "_TSD");
}

/**
 * A processor's _CSD: the domains its idle states are in, each with the
 * index (in _CST, from 1) of the state it's about. Null if it has none, or
 * it failed; entries that aren't one are left out.
 */
export function idleDependencies(
  aml: Interpreter,
  cpu: Node,
): (Dependency & { index: number })[] | null {
  const v = child(aml, cpu, "_CSD");
  if (v === null || v.type !== PACKAGE) return null;
  const out: (Dependency & { index: number })[] = [];
  for (const e of v.items) {
    if (e.type !== PACKAGE || e.items.length < 6) continue;
    const x = e.items.slice(0, 6).map(intOf);
    if (x[0] === null || x[0] < 6 || x[1] !== 0) continue;
    const coordination = COORDINATION[x[3] ?? -1];
    if (x[2] === null || coordination === undefined) continue;
    if (x[4] === null || x[5] === null) continue;
    out.push({ domain: x[2], coordination, processors: x[4], index: x[5] });
  }
  return out;
}

/** One of a processor's throttling states (_TSS). */
export type ThrottlingState = {
  /** The share of the clock it runs at, in percent. */
  percent: number;
  /** mW. */
  power: number;
  /** µs. */
  latency: number;
  /** What's written to _PTC's control register to go to it, and read from its status register then. */
  control: number;
  status: number;
};

/** A processor's throttling control (_TSS, _TPC, _PTC). */
export type Throttling = {
  /** Fastest (100%) first. */
  states: ThrottlingState[];
  /** _TPC: the fastest of them the platform lets it use now (an index; 0 if there's no _TPC). */
  limit: number;
  /** _TDL: the slowest of them it may use (an index), or null if there's no _TDL (any). */
  depthLimit: number | null;
  /** _PTC's registers, or null (none: the FADT's P_BLK has them). */
  control: Register | null;
  status: Register | null;
};

/** A processor's throttling states: null if it has no _TSS, or it failed or has none. */
export function throttling(aml: Interpreter, cpu: Node): Throttling | null {
  const tss = child(aml, cpu, "_TSS");
  if (tss === null || tss.type !== PACKAGE) return null;
  const states: ThrottlingState[] = [];
  for (const e of tss.items) {
    if (e.type !== PACKAGE || e.items.length < 5) continue;
    const x = e.items.slice(0, 5).map(intOf);
    if (x.some((n) => n === null)) continue;
    const [percent, power, latency, control, status] = x as number[];
    states.push({ percent, power, latency, control, status });
  }
  if (states.length === 0) return null;
  const tpc = intOf(child(aml, cpu, "_TPC")) ?? 0;
  const ptc = child(aml, cpu, "_PTC");
  const regs = ptc !== null && ptc.type === PACKAGE ? ptc.items : [];
  return {
    states,
    limit: Math.min(tpc, states.length - 1),
    depthLimit: depthLimit(aml, cpu, "_TDL", states.length),
    control: registerOf(regs[0]),
    status: registerOf(regs[1]),
  };
}

/**
 * What a display output is: by its _DOD ID's bits 8-11 (ACPI 6.5, B.4.2)
 * if bit 31 says it's that scheme, else by the IDs of ACPI 2.0's
 * (0x100 a monitor, 0x110 a panel, 0x200 a TV), as Linux reads them.
 */
export type OutputType =
  "other" | "vga" | "tv" | "external-digital" | "internal-panel" | "unknown";

const OUTPUT_TYPES: OutputType[] = [
  "other",
  "vga",
  "tv",
  "external-digital",
  "internal-panel",
];

function outputType(id: number): OutputType {
  if (id >= 0x80000000) return OUTPUT_TYPES[(id >>> 8) & 0xf] ?? "other";
  switch (id) {
    case 0x100:
      return "vga";
    case 0x110:
      return "internal-panel";
    case 0x200:
      return "tv";
  }
  return "unknown";
}

/** One of a display adapter's outputs, as its _DOD lists it. */
export type VideoOutput = {
  /** _DOD's ID for it. */
  id: number;
  /** "unknown" for an ID of neither scheme. */
  type: OutputType;
  /** The output device whose _ADR is the ID (its low 12 bits, as Linux compares them), or null. */
  node: Node | null;
};

/**
 * A display adapter's outputs (_DOD): null if it has none, or it failed.
 * IDs that aren't Integers are left out.
 */
export function videoOutputs(
  aml: Interpreter,
  adapter: Node,
): VideoOutput[] | null {
  const v = child(aml, adapter, "_DOD");
  if (v === null || v.type !== PACKAGE) return null;
  // The adapter's children by their _ADR's low 12 bits.
  const byAdr = new Map<number, Node>();
  for (const c of adapter.children.values()) {
    if (c.child("_ADR") === undefined) continue;
    const adr = intOf(child(aml, c, "_ADR"));
    if (adr !== null && !byAdr.has(adr & 0xfff)) byAdr.set(adr & 0xfff, c);
  }
  const out: VideoOutput[] = [];
  for (const e of v.items) {
    const id = intOf(e);
    if (id === null) continue;
    const type = outputType(id);
    out.push({ id, type, node: byAdr.get(id & 0xfff) ?? null });
  }
  return out;
}

/**
 * Sets a display adapter's _DOS: what the firmware does itself when the
 * output switch hotkey is pressed (`switching`, bits 0-1: 0 switches
 * outputs itself, 1 leaves it to the OS and notifies it, 2 locks them),
 * and whether it changes the brightness itself when the power source
 * changes (`autoBrightness` false sets bit 2, the OS's to do). False if
 * it has no _DOS, or it failed.
 */
export function setOutputSwitching(
  aml: Interpreter,
  adapter: Node,
  switching: 0 | 1 | 2,
  autoBrightness = true,
): boolean {
  const m = adapter.child("_DOS");
  const arg = switching | (autoBrightness ? 0 : 4);
  return m !== undefined && evaluateNode(aml, m, [integer(arg)]) !== null;
}

/** A display output's state (_DCS and _DGS, the video extensions' objects). */
export type OutputState = {
  /** _DCS's bits: null if it has no _DCS or it failed. */
  status: {
    /** Bit 0: the output's connector exists. */
    exists: boolean;
    /** Bit 1: it's active (showing something). */
    active: boolean;
    /** Bit 2: it's ready to switch. */
    ready: boolean;
    /** Bit 3: it isn't defective. */
    functional: boolean;
    /** Bit 4: a display is attached. */
    attached: boolean;
  } | null;
  /** _DGS: whether the firmware wants it active after the next switch (a hotkey's); null if it has no _DGS. */
  desired: boolean | null;
};

/** An output device's state (_DCS, _DGS), as Linux's video driver reads them. */
export function outputState(aml: Interpreter, output: Node): OutputState {
  const dcs = intOf(child(aml, output, "_DCS"));
  const dgs = intOf(child(aml, output, "_DGS"));
  return {
    status:
      dcs === null
        ? null
        : {
            exists: (dcs & 1) !== 0,
            active: (dcs & 2) !== 0,
            ready: (dcs & 4) !== 0,
            functional: (dcs & 8) !== 0,
            attached: (dcs & 16) !== 0,
          },
    desired: dgs === null ? null : (dgs & 1) !== 0,
  };
}

/**
 * Sets an output active or not (_DSS). A switch of several outputs is a
 * call for each, `commit` on the last, when the firmware switches them
 * all; `defer` (bit 30) has it not switch even then, as the OS switches
 * them itself. True if it ran, false if it has no _DSS or it failed.
 */
export function setOutputState(
  aml: Interpreter,
  output: Node,
  active: boolean,
  commit = true,
  defer = false,
): boolean {
  const m = output.child("_DSS");
  if (m === undefined) return false;
  const v =
    (active ? 1 : 0) + (defer ? 0x40000000 : 0) + (commit ? 0x80000000 : 0);
  return evaluateNode(aml, m, [integer(v)]) !== null;
}

/** A USB port's capabilities (_UPC). */
export type UsbPort = {
  /** Something can be plugged into it. */
  connectable: boolean;
  /**
   * Its connector: 0 Type A, 1 Mini-AB, 2 ExpressCard, 3-7 USB 3's
   * Standard-A, Standard-B, Micro-B, Micro-AB and Power-B, 8 Type-C USB 2
   * only, 9 Type-C with a switch, 0xA Type-C without one, 0xFF one of the
   * machine's own (not visible, for a device built in).
   */
  type: number;
};

/** A USB port's _UPC, read: null if it has none, or it failed or isn't one. */
export function usbPort(aml: Interpreter, port: Node): UsbPort | null {
  const v = child(aml, port, "_UPC");
  if (v === null || v.type !== PACKAGE || v.items.length < 2) return null;
  const c = intOf(v.items[0]);
  const t = intOf(v.items[1]);
  if (c === null || t === null) return null;
  return { connectable: c !== 0, type: t & 0xff };
}

/** Where a device (or its connector) is, physically (_PLD, as Linux's ACPI_PLD_GET_* read it). */
export type PhysicalLocation = {
  revision: number;
  /** Its color, unless it's to be ignored (null). */
  color: { red: number; green: number; blue: number } | null;
  /** In millimetres (0: not given). */
  width: number;
  height: number;
  userVisible: boolean;
  /** It's on a dock, or on the lid. */
  dock: boolean;
  lid: boolean;
  panel: "top" | "bottom" | "left" | "right" | "front" | "back" | "unknown";
  vertical: "upper" | "center" | "lower";
  horizontal: "left" | "center" | "right";
  /** 0 round, 1 oval, 2 square, 3 and 4 vertical and horizontal rectangles, 5 and 6 vertical and horizontal trapezoids, 7 unknown, 8 chamfered. */
  shape: number;
  /** Its group: devices whose connectors are together, in order. */
  groupOrientation: boolean;
  groupToken: number;
  groupPosition: number;
  bay: boolean;
  ejectable: boolean;
  /** The OS must be asked before it's ejected. */
  ospmEjectRequired: boolean;
  cabinet: number;
  cardCage: number;
  reference: boolean;
  /** Degrees, clockwise: 0 to 315, by 45. */
  rotation: number;
  order: number;
  /** Revision 2: its offsets from the panel's origin, in millimetres (null before). */
  verticalOffset: number | null;
  horizontalOffset: number | null;
};

const PANELS = ["top", "bottom", "left", "right", "front", "back"] as const;

/**
 * _PLD's bytes: its Package's first Buffer; or a Buffer alone, which
 * ACPICA wraps in a Package; or a Package of a byte each (an Integer up to
 * 255), as some firmware writes it.
 */
function pldBytes(v: Obj | null): Uint8Array | null {
  if (v === null) return null;
  if (v.type === BUFFER) return v.data;
  if (v.type !== PACKAGE || v.items.length === 0) return null;
  const first = v.items[0];
  if (first.type === BUFFER) return first.data;
  const bytes = new Uint8Array(v.items.length);
  for (let i = 0; i < v.items.length; i++) {
    const n = intOf(v.items[i]);
    if (n === null || n > 0xff) return null;
    bytes[i] = n;
  }
  return bytes;
}

/**
 * A device's _PLD, read: null if it has none, or it failed or is shorter
 * than revision 1's 16 bytes.
 */
export function physicalLocation(
  aml: Interpreter,
  device: Node,
): PhysicalLocation | null {
  const d = pldBytes(child(aml, device, "_PLD"));
  if (d === null || d.length < 16) return null;
  const dw = (i: number): number =>
    (d[4 * i] |
      (d[4 * i + 1] << 8) |
      (d[4 * i + 2] << 16) |
      (d[4 * i + 3] << 24)) >>>
    0;
  const bits = (x: number, at: number, n: number): number =>
    (x >>> at) & ((1 << n) - 1);
  const [d0, d1, d2, d3] = [dw(0), dw(1), dw(2), dw(3)];
  const revision = bits(d0, 0, 7);
  const two = revision >= 2 && d.length >= 20;
  const d4 = two ? dw(4) : 0;
  return {
    revision,
    color: bits(d0, 7, 1)
      ? null
      : { red: bits(d0, 8, 8), green: bits(d0, 16, 8), blue: d0 >>> 24 },
    width: bits(d1, 0, 16),
    height: bits(d1, 16, 16),
    userVisible: bits(d2, 0, 1) !== 0,
    dock: bits(d2, 1, 1) !== 0,
    lid: bits(d2, 2, 1) !== 0,
    panel: PANELS[bits(d2, 3, 3)] ?? "unknown",
    vertical:
      (["upper", "center", "lower"] as const)[bits(d2, 6, 2)] ?? "center",
    horizontal:
      (["left", "center", "right"] as const)[bits(d2, 8, 2)] ?? "center",
    shape: bits(d2, 10, 4),
    groupOrientation: bits(d2, 14, 1) !== 0,
    groupToken: bits(d2, 15, 8),
    groupPosition: bits(d2, 23, 8),
    bay: bits(d2, 31, 1) !== 0,
    ejectable: bits(d3, 0, 1) !== 0,
    ospmEjectRequired: bits(d3, 1, 1) !== 0,
    cabinet: bits(d3, 2, 8),
    cardCage: bits(d3, 10, 8),
    reference: bits(d3, 18, 1) !== 0,
    rotation: bits(d3, 19, 4) * 45,
    order: bits(d3, 23, 5),
    verticalOffset: two ? bits(d4, 0, 16) : null,
    horizontalOffset: two ? bits(d4, 16, 16) : null,
  };
}

/** One of _TRT's entries: how much a device heats a thermal sensor's zone. */
export type ThermalRelationship = {
  /** The device that makes the heat (a processor, say). */
  source: Node;
  /** The thermal zone or sensor device it reaches. */
  target: Node;
  /** How much (relative to the table's others). */
  influence: number;
  /** How often to sample the target, as the table gives it. */
  samplingPeriod: number;
};

/** One of _ART's entries: a fan, and how fast it's to run as a zone heats. */
export type ActiveRelationship = {
  /** The fan (or other active cooling device). */
  source: Node;
  /** The zone it cools. */
  target: Node;
  /** How much it cools it (relative to the table's others). */
  weight: number;
  /** Its speed, in percent, at each of the zone's active trip points (_AC0-_AC9); null where there's none (0xFFFFFFFFFFFFFFFF). */
  speeds: (number | null)[];
};

/** The references a table's entry starts with, as nodes; null if they aren't. */
function entryNodes(
  aml: Interpreter,
  e: Obj,
  scope: Node,
  count: number,
): { nodes: Node[]; ints: (number | null)[] } | null {
  if (e.type !== PACKAGE) return null;
  const nodes: Node[] = [];
  for (let i = 0; i < count; i++) {
    const n = nodeOf(aml, e.items[i], scope);
    if (n === null) return null;
    nodes.push(n);
  }
  return { nodes, ints: e.items.slice(count).map(intOf) };
}

/**
 * A platform's thermal relationship table (_TRT, Intel's DPTF, as
 * Linux's int340x driver reads it: 8 elements an entry): null if it has
 * none, or it failed. Entries that aren't two references and Integers
 * are left out.
 */
export function thermalRelationships(
  aml: Interpreter,
  node: Node,
): ThermalRelationship[] | null {
  const v = child(aml, node, "_TRT");
  if (v === null || v.type !== PACKAGE) return null;
  const out: ThermalRelationship[] = [];
  for (const item of v.items) {
    const e = entryNodes(aml, item, node, 2);
    if (e === null || e.ints.length < 2) continue;
    const [influence, samplingPeriod] = e.ints;
    if (influence === null || samplingPeriod === null) continue;
    out.push({
      source: e.nodes[0],
      target: e.nodes[1],
      influence,
      samplingPeriod,
    });
  }
  return out;
}

/**
 * A platform's active relationship table (_ART: its revision, then
 * entries of two references, a weight and ten speeds, as Linux's int340x
 * driver reads it): null if it has none, or it failed. Entries that
 * aren't are left out.
 */
export function activeRelationships(
  aml: Interpreter,
  node: Node,
): { revision: number; entries: ActiveRelationship[] } | null {
  const v = child(aml, node, "_ART");
  if (v === null || v.type !== PACKAGE) return null;
  const revision = intOf(v.items[0]);
  if (revision === null) return null;
  const entries: ActiveRelationship[] = [];
  for (const item of v.items.slice(1)) {
    const e = entryNodes(aml, item, node, 2);
    if (e === null || e.ints.length < 11 || e.ints[0] === null) continue;
    const raw = item.type === PACKAGE ? item.items.slice(3, 13) : [];
    entries.push({
      source: e.nodes[0],
      target: e.nodes[1],
      weight: e.ints[0],
      speeds: raw.map((o) =>
        o.type === INTEGER && !(o.lo === 0xffffffff && o.hi === 0xffffffff)
          ? num(o)
          : null,
      ),
    });
  }
  return { revision, entries };
}

/** The devices a power source (an AC adapter, a battery) powers (_PCL; often \_SB, everything), or null if it has none, or it failed; names of nothing are left out. */
export function powerConsumers(aml: Interpreter, source: Node): Node[] | null {
  return nodeList(aml, source, "_PCL");
}

/** The devices `device` depends on (_DEP): what's to be probed first. Null if it has none, or it failed; names of nothing are left out. */
export function dependencies(aml: Interpreter, device: Node): Node[] | null {
  return nodeList(aml, device, "_DEP");
}

/** A Buffer's UTF-16LE text to its first 0, or a String's; null for anything else. */
function utf16Of(v: Obj | null | undefined): string | null {
  if (v == null) return null;
  if (v.type === STRING) return v.s;
  if (v.type !== BUFFER) return null;
  let s = "";
  for (let i = 0; i + 1 < v.data.length; i += 2) {
    const c = v.data[i] | (v.data[i + 1] << 8);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

/** A device's description (_STR: UTF-16LE to its first 0), or null if it has none, or it failed. */
export function description(aml: Interpreter, device: Node): string | null {
  return utf16Of(child(aml, device, "_STR"));
}

/**
 * A device's descriptions in each language (_MLS: Packages of a
 * language's ISO 639 code, "en" say, and the text, UTF-16LE), or null if
 * it has none, or it failed. Entries that aren't are left out.
 */
export function descriptions(
  aml: Interpreter,
  device: Node,
): { language: string; text: string }[] | null {
  const v = child(aml, device, "_MLS");
  if (v === null || v.type !== PACKAGE) return null;
  const out: { language: string; text: string }[] = [];
  for (const e of v.items) {
    if (e.type !== PACKAGE || e.items.length < 2) continue;
    const language = e.items[0].type === STRING ? e.items[0].s : null;
    const text = utf16Of(e.items[1]);
    if (language !== null && text !== null) out.push({ language, text });
  }
  return out;
}

/** A device's DOS device name (_DDN: "COM1", "LPT1", or, as firmware uses it too, any name; "" is common), or null if it has none, it failed, or it isn't a String. */
export function dosName(aml: Interpreter, device: Node): string | null {
  const v = child(aml, device, "_DDN");
  return v !== null && v.type === STRING ? v.s : null;
}

/**
 * Disables a device (_DIS): it stops decoding its resources, as an OS
 * does to an interrupt link it's about to route, or to a device whose
 * resources it takes back. True if it ran, false if it has no _DIS or
 * it failed.
 */
export function disableDevice(aml: Interpreter, device: Node): boolean {
  const m = device.child("_DIS");
  return m !== undefined && evaluateNode(aml, m) !== null;
}

/** The power resource whose _RST resets `device` (_PRR), or null if it has none, it failed, or it doesn't name one. */
export function resetPowerResource(
  aml: Interpreter,
  device: Node,
): Node | null {
  const r = nodeList(aml, device, "_PRR");
  return r !== null && r.length > 0 ? r[0] : null;
}

/**
 * Resets a device: by its own _RST (a function-level reset, of it
 * alone) if it has one, else by the _RST of its _PRR's power resource
 * (a platform-level reset, of every device that shares it): "device" or
 * "power resource" for which it did, null if it can't be reset or the
 * reset failed. Everything that shares a power resource has to be
 * quiesced before it's reset.
 */
export function resetDevice(
  aml: Interpreter,
  device: Node,
): "device" | "power resource" | null {
  const own = device.child("_RST");
  if (own !== undefined) {
    return evaluateNode(aml, own) !== null ? "device" : null;
  }
  const pr = resetPowerResource(aml, device);
  const rst = pr?.child("_RST");
  if (rst === undefined) return null;
  return evaluateNode(aml, rst) !== null ? "power resource" : null;
}

/**
 * How many processors the processor aggregator device (ACPI000C) asks
 * the OS to idle (_PUR: revision 1, then the count), as Linux's
 * acpi_pad reads it after a Notify (0x80); null if it has no _PUR, it
 * failed, or isn't that. The OS answers with _OST (ost()), with the
 * count it idled.
 */
export function processorsToIdle(
  aml: Interpreter,
  aggregator: Node,
): number | null {
  const v = child(aml, aggregator, "_PUR");
  if (v === null || v.type !== PACKAGE || v.items.length < 2) return null;
  if (intOf(v.items[0]) !== 1) return null;
  return intOf(v.items[1]);
}

/**
 * Gives a SATA drive's firmware its IDENTIFY DEVICE data (_SDD, 512
 * bytes), before its _GTF is read, as Linux's libata does: the commands
 * _GTF gives may depend on it. True if it ran, false if it has no _SDD or
 * it failed.
 */
export function setDriveData(
  aml: Interpreter,
  drive: Node,
  identify: Uint8Array,
): boolean {
  const m = drive.child("_SDD");
  if (m === undefined) return false;
  const b = new Uint8Array(512);
  b.set(identify.subarray(0, 512));
  return evaluateNode(aml, m, [new Buffer(b)]) !== null;
}

/** An IDE channel's timing (_GTM, and what _STM takes). */
export type IdeTiming = {
  /** Each drive's (master, slave) PIO cycle time, in nanoseconds; 0xFFFFFFFF if it isn't supported. */
  pio: [number, number];
  /** Each drive's DMA cycle time, in nanoseconds; 0xFFFFFFFF if it isn't supported. */
  dma: [number, number];
  /** Bit 0 drive 0 uses UDMA, 1 drive 0's IORDY, 2 drive 1 UDMA, 3 drive 1's IORDY, 4 the channel's timing is independent. */
  flags: number;
};

const dwordAt = (b: Uint8Array, o: number): number =>
  (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

/** An IDE channel's timing (_GTM: 5 DWords), as Linux's pata_acpi reads it; null if it has none, it failed, or gave fewer than 20 bytes. */
export function ideTiming(aml: Interpreter, channel: Node): IdeTiming | null {
  const v = child(aml, channel, "_GTM");
  if (v === null || v.type !== BUFFER || v.data.length < 20) return null;
  const b = v.data;
  return {
    pio: [dwordAt(b, 0), dwordAt(b, 8)],
    dma: [dwordAt(b, 4), dwordAt(b, 12)],
    flags: dwordAt(b, 16),
  };
}

/**
 * Sets an IDE channel's timing (_STM), with each drive's IDENTIFY DEVICE
 * data (512 bytes, or null for no drive there; the firmware reads what
 * it supports from it): true if it ran, false if it has no _STM or it
 * failed.
 */
export function setIdeTiming(
  aml: Interpreter,
  channel: Node,
  t: IdeTiming,
  identify: [Uint8Array | null, Uint8Array | null],
): boolean {
  const m = channel.child("_STM");
  if (m === undefined) return false;
  const b = new Uint8Array(20);
  const view = new DataView(b.buffer);
  view.setUint32(0, t.pio[0] >>> 0, true);
  view.setUint32(4, t.dma[0] >>> 0, true);
  view.setUint32(8, t.pio[1] >>> 0, true);
  view.setUint32(12, t.dma[1] >>> 0, true);
  view.setUint32(16, t.flags >>> 0, true);
  const id = (d: Uint8Array | null): Buffer => {
    const out = new Uint8Array(512);
    if (d !== null) out.set(d.subarray(0, 512));
    return new Buffer(out);
  };
  return (
    evaluateNode(aml, m, [new Buffer(b), id(identify[0]), id(identify[1])]) !==
    null
  );
}

/** An ATA command _GTF has the OS send a drive: its taskfile registers, in the order _GTF has them. */
export type AtaTaskFile = {
  features: number;
  sectorCount: number;
  lbaLow: number;
  lbaMid: number;
  lbaHigh: number;
  device: number;
  command: number;
};

/**
 * The ATA commands firmware wants sent to a drive after it's reset or
 * resumed (_GTF: 7 bytes each), as Linux's libata sends them; null if it
 * has no _GTF, it failed, or it isn't a Buffer. Bytes past the last
 * whole command are left out.
 */
export function ataTaskFiles(
  aml: Interpreter,
  drive: Node,
): AtaTaskFile[] | null {
  const v = child(aml, drive, "_GTF");
  if (v === null || v.type !== BUFFER) return null;
  const b = v.data;
  const out: AtaTaskFile[] = [];
  for (let o = 0; o + 7 <= b.length; o += 7) {
    out.push({
      features: b[o],
      sectorCount: b[o + 1],
      lbaLow: b[o + 2],
      lbaMid: b[o + 3],
      lbaHigh: b[o + 4],
      device: b[o + 5],
      command: b[o + 6],
    });
  }
  return out;
}

/** A slot's user-visible number (_SUN), or null. */
export function slotNumber(aml: Interpreter, device: Node): number | null {
  return intOf(child(aml, device, "_SUN"));
}

/**
 * The proximity domain a device is in (_PXM, which the SRAT's and SLIT's
 * domains are): its own, or its nearest ancestor's, as Linux's
 * acpi_get_pxm finds it; null if none has one.
 */
export function proximity(aml: Interpreter, device: Node): number | null {
  for (let n: Node | null = device; n !== null; n = n.parent) {
    if (n.child("_PXM") === undefined) continue;
    const v = intOf(child(aml, n, "_PXM"));
    if (v !== null) return v;
  }
  return null;
}

/** A device's hardware revision (_HRV), or null. */
export function hardwareRevision(
  aml: Interpreter,
  device: Node,
): number | null {
  return intOf(child(aml, device, "_HRV"));
}

/** A device's subsystem ID (_SUB: a String, its vendor's 4 characters and 4 hex digits), or null. */
export function subsystemId(aml: Interpreter, device: Node): string | null {
  const v = child(aml, device, "_SUB");
  return v !== null && v.type === STRING ? v.s : null;
}

/** A device can be taken out (_RMV says so, or it has an _EJ0); null if neither says. */
export function removable(aml: Interpreter, device: Node): boolean | null {
  const rmv = intOf(child(aml, device, "_RMV"));
  if (rmv !== null) return rmv !== 0;
  return device.child("_EJ0") !== undefined ? true : null;
}

/** What eject() did. */
export type EjectResult = "ejected" | "incomplete" | "failed" | "not-ejectable";

/**
 * Ejects `device` as Linux does (acpi_scan_hot_remove): _LCK (0) to unlock
 * it if it has one, then _EJ0 (1); "ejected" if its _STA says it isn't
 * enabled after, "incomplete" if it still is, "failed" if _EJ0 failed,
 * "not-ejectable" without one. What depends on it (ejectDependents) is the
 * caller's to take away first.
 */
export function eject(aml: Interpreter, device: Node): EjectResult {
  const ej0 = device.child("_EJ0");
  if (ej0 === undefined) return "not-ejectable";
  const lck = device.child("_LCK");
  if (lck !== undefined) evaluateNode(aml, lck, [integer(0)]);
  if (evaluateNode(aml, ej0, [integer(1)]) === null) return "failed";
  return (deviceStatus(aml, device) & STA_ENABLED) !== 0
    ? "incomplete"
    : "ejected";
}

/**
 * The devices ejected with `device` (_EDL), as it lists them: null if it
 * has no _EDL, or it failed. References that name nothing are left out.
 */
export function ejectionList(aml: Interpreter, device: Node): Node[] | null {
  return nodeList(aml, device, "_EDL");
}

/** The devices whose _EJD names `device`: they go when it's ejected. */
export function ejectDependents(aml: Interpreter, device: Node): Node[] {
  const out: Node[] = [];
  walk(aml.root, (n) => {
    if (n.child("_EJD") !== undefined) {
      const v = child(aml, n, "_EJD");
      if (v !== null && v.type === STRING && nodeOf(aml, v, n) === device) {
        out.push(n);
      }
    }
    return true;
  });
  return out;
}

/**
 * Tells the firmware how a notify (`source`: its value, or 0x100-0x1FF for
 * an OS-initiated request) was handled: _OST (source, status, info), status
 * 0 success, 1 a failure, 2 unrecognised, 0x80-0x83 the ejection's states.
 * True if it ran, false if it failed; null without an _OST.
 */
export function ost(
  aml: Interpreter,
  device: Node,
  source: number,
  status: number,
  info: Uint8Array = new Uint8Array(0),
): boolean | null {
  const m = device.child("_OST");
  if (m === undefined) return null;
  return (
    evaluateNode(aml, m, [
      integer(source),
      integer(status),
      new Buffer(info),
    ]) !== null
  );
}

/** Docks (or undocks) a dock station (_DCK): true if it says it did; null without one. */
export function dock(
  aml: Interpreter,
  station: Node,
  docked: boolean,
): boolean | null {
  const m = station.child("_DCK");
  if (m === undefined) return null;
  const v = evaluateNode(aml, m, [integer(docked ? 1 : 0)]);
  return v !== null && v.type === INTEGER && num(v) !== 0;
}
