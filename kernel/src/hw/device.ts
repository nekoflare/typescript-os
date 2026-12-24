// Devices and drivers, whatever found them. Every device is a node in one
// tree: the root, then the devices each source describes (enumerate.ts):
// the ACPI namespace's, PCI functions (under their host bridge or bridge,
// and merged with the namespace device that names them through _ADR, as
// Linux's "ACPI companions") and a device tree's nodes. There's no
// platform bus: what a firmware describes comes with an ACPI or device
// tree node, and drivers match on that. A device has the IDs drivers
// match on, its resources (resource.ts) and links back to what described
// it (`acpi`, `fdt`, `pci`), so a driver that needs more (a _DSM, a
// property) can ask.
//
// Drivers say what they match and get probed with each matching device;
// a probe returns an instance (the driver's state for that device) or
// null to decline. They use the device's resources through it:
//
//   registerDriver({
//     name: "i8042",
//     matches: [{ acpi: "PNP0303" }, { compatible: "intel,8042" }],
//     probe(dev) {
//       const data = dev.io(0), status = dev.io(1);
//       if (data === null || status === null) return null;
//       const line = dev.irq(0, "keyboard", () => service());
//       return { status: () => "keyboard" };
//     },
//   });
//
// Binding is first come: devices in tree order, each one's IDs in order
// (an ACPI _HID before its _CIDs, the first compatible string first), and
// drivers in the order they registered, but for PCI and USB, where one that
// says more of the device goes first (its own IDs, then its class).
import { print, timeNow } from "jsos:intrinsics";
import type { Node } from "./acpi/aml";
import type { FdtNode } from "./fdt";
import { inb, inl, inw, outb, outl, outw, Phys, hex } from "./io";
import { requestIrq } from "./irq/irq";
import type { Line } from "./irq/irq";
import {
  COMMAND_BUS_MASTER,
  COMMAND_INTX_DISABLE,
  COMMAND_IO,
  COMMAND_MEMORY,
  pciBar,
  pciCommand,
} from "./pci/pci";
import type { PciFunction } from "./pci/pci";
import type { UsbLink } from "@/usb/core";
import { describeResource } from "./resource";
import { waitFor } from "./wait";
import type { Fact, Sensor } from "./facts";
import type { Irq, Resource } from "./resource";

/** Where a device was found. */
export type Bus =
  | "root"
  | "acpi"
  | "pci"
  | "fdt"
  | "usb"
  | "ata"
  | "nvme"
  /** A display adapter's monitor (hw/display/edid.ts). */
  | "display";

export type PciMatch = {
  vendor?: number;
  device?: number;
  classCode?: number;
  subclass?: number;
  progIf?: number;
};

/** A USB interface's: its class, subclass and protocol, and its device's vendor and product IDs. */
export type UsbMatch = {
  class?: number;
  subclass?: number;
  protocol?: number;
  vendor?: number;
  product?: number;
};

/** What a driver handles: an ACPI _HID or _CID, a compatible string, a PCI ID or class, a USB interface. */
export type Match = (
  | { acpi: string }
  | { compatible: string }
  | { pci: PciMatch }
  | { usb: UsbMatch }
) & {
  /** What such a device is called, for the .inf of a driver that's a library. */
  name?: string;
};

/** What the .inf of a driver that's a file (kernel/libraries.json) says of it besides; for those of one file, the first says it, unless one has its own. */
export type DriverInfo = {
  /** The driver's own name, for people: "Intel PRO/1000 Ethernet". */
  title: string;
  manufacturer: string;
  /** Windows' name of the class of what it drives: "Net". */
  class: string;
  /** Files of firmware it may ask for (hw/firmware.ts), which are next to it (the .inf's Firmware=). */
  firmware?: string[];
};

export interface DriverInstance {
  /** A few words on how it's going, for the Devices app and lsdev. */
  status?(): string;
  /** What the device is, in names and values, as far as it's known by now (facts.ts). */
  facts?(): Fact[];
  /** What's measured of it, read now: asked for a few times a second at most, and only while somebody looks. */
  sensors?(): Sensor[];
  /** Lets go of the device (its interrupts are freed after). */
  remove?(): void;
  /**
   * The power goes, or the machine starts again: what the device does by
   * itself ends before this returns (agent 0 waits a second for it, once
   * everything's written to the disks). For one that writes to memory on its own.
   */
  powerDown?(): void;
  /**
   * A part of a device (a USB interface): the device was reset, which
   * another part's driver asked for, and is configured as it was. Sets this
   * part up again. A driver without this can't go on after that, and the
   * device is found anew.
   */
  reset?(): void;
  /**
   * For a driver that finishes starting asynchronously (resetting a
   * controller, enumerating what's behind it): settles when it's done.
   * The boot waits for these (settleDevices) before the desktop starts.
   */
  ready?: Promise<void>;
}

/** The file a driver is in: its name in lower case, whose it is, and whether it's from outside this repository (made with the SDK). */
export type DriverSource = { file: string; provider: string; outside: boolean };

export type Driver = {
  name: string;
  matches: Match[];
  about?: DriverInfo;
  /** It stands in for the driver of that name in a file (hw/driver-agent.ts), which takes its place once it's loaded. */
  standsIn?: boolean;
  /** Where it's from, if it's a file (loader/loader.ts). */
  from?: DriverSource;
  /** Takes the device, or declines with null. A throw declines too (printed, and kept as the device's problem). */
  probe(dev: Device): DriverInstance | null;
  /**
   * For devices whose IDs don't say enough (a virtio-mmio slot says what's
   * in it in a register): the driver's agent (driver-agent.ts) asks before
   * it probes one. False declines, and the next driver that matches may
   * have it.
   */
  accepts?(dev: Device): boolean;
};

/**
 * What a probe throws while its driver isn't there yet (its file is being
 * loaded: loader/loader.ts): the device waits, which its problem says, and
 * is probed again once `ready` settles.
 */
export class NotYet extends Error {
  constructor(
    message: string,
    readonly ready: Promise<unknown>,
  ) {
    super(message);
  }
}

/**
 * For drivers whose code may not be there yet: what a probe calls first,
 * with what the driver is called. Once `load` is done (it's called once,
 * when a device first matches) that does nothing; until then it throws
 * NotYet, and if `load` failed, why.
 */
export function needing(
  load: () => Promise<unknown>,
): (driver: string) => void {
  let state: "loading" | "there" | "failed" = "loading";
  let loaded: Promise<void> | null = null;
  let why = "";
  return (driver) => {
    if (state === "there") return;
    if (state === "failed") throw new Error(why);
    loaded ??= load().then(
      () => void (state = "there"),
      (e: unknown) => {
        state = "failed";
        why = e instanceof Error ? e.message : String(e);
      },
    );
    throw new NotYet(`Its driver, ${driver}, is being loaded.`, loaded);
  };
}

/** A port range a driver was given: offsets from its base, checked. */
export class IoPorts {
  constructor(
    readonly base: number,
    readonly size: number,
  ) {}
  private at(off: number, width: number): number {
    if (off < 0 || off + width > this.size)
      throw new Error(`port ${hex(this.base)}+${off} is outside the range`);
    return this.base + off;
  }
  in8(off = 0): number {
    return inb(this.at(off, 1));
  }
  in16(off = 0): number {
    return inw(this.at(off, 2));
  }
  in32(off = 0): number {
    return inl(this.at(off, 4));
  }
  out8(off: number, v: number): void {
    outb(this.at(off, 1), v);
  }
  out16(off: number, v: number): void {
    outw(this.at(off, 2), v);
  }
  out32(off: number, v: number): void {
    outl(this.at(off, 4), v);
  }
}

export class Device {
  readonly children: Device[] = [];
  parent: Device | null = null;
  /** What drivers match: the _HID then the _CIDs, or compatible strings. PCI matches on `pci`. */
  ids: string[] = [];
  resources: Resource[] = [];
  /** The ACPI namespace node that describes it. */
  acpi: Node | null = null;
  /** The device tree node that describes it. */
  fdt: FdtNode | null = null;
  pci: PciFunction | null = null;
  /** A USB device's or interface's node: the core's device (usb/core.ts), and the interface. */
  usb: UsbLink | null = null;
  driver: Driver | null = null;
  instance: DriverInstance | null = null;
  /** Why it has no driver though one matched, or why enumerating it went wrong. */
  problem: string | null = null;
  /** The interrupts its driver has: freed when it goes. */
  readonly lines: Line[] = [];
  /** A device a driver's agent found (hw/agent.ts), shown here: its drivers are that agent's, not bound here. */
  mirror = false;

  constructor(
    public bus: Bus,
    /** Unique among its siblings: "PCI0", "00:1f.0", "uart@9000000". */
    public name: string,
    /** What it is, for people: "PS/2 keyboard", "SATA controller: Intel ...". */
    public description: string,
  ) {}

  add(child: Device): Device {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  /** "/PCI0/00:1f.0/KBD_". */
  path(): string {
    if (this.parent === null) return "/";
    const up = this.parent.path();
    return (up === "/" ? "" : up) + "/" + this.name;
  }

  private nth(kind: Resource["kind"], i: number): Resource | null {
    let n = 0;
    for (const r of this.resources) {
      if (
        r.kind !== kind ||
        ((r.kind === "mem" || r.kind === "io") && r.window)
      )
        continue;
      if (n++ === i) return r;
    }
    return null;
  }

  /** Its `i`th I/O port range (not counting windows), or null. */
  io(i = 0): IoPorts | null {
    const r = this.nth("io", i);
    return r !== null && r.kind === "io" ? new IoPorts(r.base, r.size) : null;
  }

  /** Its `i`th memory range (not counting windows), mapped uncached, or null. */
  mem(i = 0): Phys | null {
    const r = this.nth("mem", i);
    return r !== null && r.kind === "mem"
      ? new Phys(r.base, r.size, true)
      : null;
  }

  /**
   * A PCI function's BAR number `index` (mem(i) and io(i) count resources
   * of their kind instead): its memory mapped uncached, or its ports.
   * Null if it isn't PCI or has nothing there.
   */
  bar(index: number): Phys | IoPorts | null {
    const b = this.pci === null ? null : pciBar(this.pci, index);
    if (b === null) return null;
    return b.kind === "io"
      ? new IoPorts(b.address, b.size)
      : new Phys(b.address, b.size, true);
  }

  /** A PCI function's memory BAR number `index`, mapped uncached; throws if it hasn't one. */
  memBar(index: number): Phys {
    const b = this.bar(index);
    if (!(b instanceof Phys))
      throw new Error(`${this.path()} has no memory BAR ${index}`);
    return b;
  }

  /**
   * Turns on what a PCI driver needs in the command register: decoding of
   * its memory and I/O BARs, bus mastering (DMA, and MSIs: they are memory
   * writes) if `busMaster`. INTx stays as it is (msi.ts turns it off).
   */
  pciEnable(busMaster: boolean): void {
    const f = this.pci;
    if (f === null) throw new Error(`${this.path()} isn't a PCI function`);
    let set = 0;
    for (const b of f.bars)
      set |= b.kind === "io" ? COMMAND_IO : COMMAND_MEMORY;
    pciCommand(f, set | (busMaster ? COMMAND_BUS_MASTER : 0));
  }

  /** A PCI function's legacy interrupt (INTx) off, or back on. */
  pciIntx(on: boolean): void {
    const f = this.pci;
    if (f === null) throw new Error(`${this.path()} isn't a PCI function`);
    if (on) pciCommand(f, 0, COMMAND_INTX_DISABLE);
    else pciCommand(f, COMMAND_INTX_DISABLE);
  }

  /** Its `i`th interrupt as the firmware described it, or null. */
  irqSpec(i = 0): Irq | null {
    const r = this.nth("irq", i);
    return r !== null && r.kind === "irq" ? r.irq : null;
  }

  /** Routes its `i`th interrupt to `handler` (from the event loop). Throws if it has none or it can't be routed. */
  irq(i: number, name: string, handler: () => void): Line {
    const spec = this.irqSpec(i);
    if (spec === null) throw new Error(`${this.path()} has no interrupt ${i}`);
    const line = requestIrq(
      spec,
      name,
      `${this.path()} ${describeResource({ kind: "irq", irq: spec })}`,
      handler,
    );
    this.lines.push(line);
    return line;
  }
}

// ---------------------------------------------------------------- the registry

export const root = new Device("root", "", "The machine");
const drivers: Driver[] = [];

/** In a driver's agent (hw/agent.ts): what's told of the devices its drivers add, bind and take away. */
export type TreeWatcher = {
  added(dev: Device): void;
  bound(dev: Device): void;
  removed(dev: Device): void;
};
let watcher: TreeWatcher | null = null;
export function watchTree(w: TreeWatcher): void {
  watcher = w;
}

function pciMatches(m: PciMatch, f: PciFunction): boolean {
  return (
    (m.vendor === undefined || m.vendor === f.vendorId) &&
    (m.device === undefined || m.device === f.deviceId) &&
    (m.classCode === undefined || m.classCode === f.classCode) &&
    (m.subclass === undefined || m.subclass === f.subclass) &&
    (m.progIf === undefined || m.progIf === f.progIf)
  );
}

// Interfaces only: a USB device's own node has no driver (the core configures it).
function usbMatches(m: UsbMatch, u: UsbLink): boolean {
  const i = u.interface;
  const d = u.device.descriptor;
  if (i === null || d === null) return false;
  return (
    (m.class === undefined || m.class === i.class) &&
    (m.subclass === undefined || m.subclass === i.subclass) &&
    (m.protocol === undefined || m.protocol === i.protocol) &&
    (m.vendor === undefined || m.vendor === d.vendor) &&
    (m.product === undefined || m.product === d.product)
  );
}

function matchesId(m: Match, dev: Device, id: string): boolean {
  if ("acpi" in m) return dev.acpi !== null && m.acpi === id;
  if ("compatible" in m) return dev.fdt !== null && m.compatible === id;
  return false;
}

/** How much a PCI or USB match says: one of a device's own IDs goes before one of its vendor's, that before one of its class. */
const says = (m: PciMatch & UsbMatch): number =>
  1 +
  (m.device !== undefined || m.product !== undefined ? 16 : 0) +
  (m.vendor !== undefined ? 8 : 0) +
  (m.classCode !== undefined || m.class !== undefined ? 4 : 0) +
  (m.subclass !== undefined ? 2 : 0) +
  (m.progIf !== undefined || m.protocol !== undefined ? 1 : 0);

/** The drivers that match a PCI function or a USB interface, whose match says most first; otherwise as they registered. */
function byMatch(matching: (m: Match) => number): Driver[] {
  return drivers
    .map((d) => ({ d, n: Math.max(0, ...d.matches.map(matching)) }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n)
    .map((x) => x.d);
}

/** The drivers that match `dev`, best first. */
function candidates(dev: Device): Driver[] {
  const out: Driver[] = [];
  for (const id of dev.ids) {
    for (const d of drivers)
      if (out.indexOf(d) < 0 && d.matches.some((m) => matchesId(m, dev, id)))
        out.push(d);
  }
  const f = dev.pci;
  if (f !== null)
    for (const d of byMatch((m) =>
      "pci" in m && pciMatches(m.pci, f) ? says(m.pci) : 0,
    ))
      if (out.indexOf(d) < 0) out.push(d);
  const u = dev.usb;
  if (u !== null)
    for (const d of byMatch((m) =>
      "usb" in m && usbMatches(m.usb, u) ? says(m.usb) : 0,
    ))
      if (out.indexOf(d) < 0) out.push(d);
  return out;
}

/** Whether a driver that matches `ms` would be one for `dev`. */
export function suits(dev: Device, ms: Match[]): boolean {
  return ms.some(
    (m) =>
      ("pci" in m && dev.pci !== null && pciMatches(m.pci, dev.pci)) ||
      ("usb" in m && dev.usb !== null && usbMatches(m.usb, dev.usb)) ||
      dev.ids.some((id) => matchesId(m, dev, id)),
  );
}

/** Whether any driver matches `dev`. */
export function hasDriverFor(dev: Device): boolean {
  return candidates(dev).length > 0;
}

/** What a device is held back for (its providers: hw/pwr/dt.ts), or null. */
let probeGate: ((dev: Device) => string | null) | null = null;
export function setProbeGate(f: (dev: Device) => string | null): void {
  probeGate = f;
}

/** Devices held back by the gate: their problem is what they wait for. */
const held = new Set<Device>();
export function isHeld(dev: Device): boolean {
  return held.has(dev);
}

/** Those waiting for their drivers to be loaded: until they've been probed again. */
const loading = new Map<Device, Promise<void>>();

const unbindHooks: ((dev: Device) => void)[] = [];
/** `f` runs after each device's driver lets it go. */
export function onUnbind(f: (dev: Device) => void): void {
  unbindHooks.push(f);
}

/** Finds `dev` a driver, among those that match it (`only` those of them). */
function tryBind(dev: Device, only?: Driver[]): boolean {
  if (dev.driver !== null) return true;
  if (dev.mirror) return false;
  let cands = candidates(dev);
  if (only !== undefined && !held.has(dev))
    cands = cands.filter((d) => only.includes(d));
  if (cands.length && probeGate !== null) {
    const why = probeGate(dev);
    if (why !== null) {
      held.add(dev);
      dev.problem = why;
      return false;
    }
    if (held.delete(dev)) dev.problem = null;
  }
  for (const d of cands) {
    let inst: DriverInstance | null = null;
    try {
      inst = d.accepts?.(dev) === false ? null : d.probe(dev);
    } catch (e) {
      if (e instanceof NotYet) {
        dev.problem = e.message;
        waitForDriver(dev, e.ready);
        watcher?.bound(dev);
        return false;
      }
      dev.problem = `${d.name}: ${e instanceof Error ? e.message : String(e)}`;
      print(`devices: ${d.name} failed on ${dev.path()}: ${dev.problem}`);
      for (const l of dev.lines.splice(0)) l.free();
      continue;
    }
    if (inst === null) {
      for (const l of dev.lines.splice(0)) l.free();
      continue;
    }
    dev.driver = d;
    dev.instance = inst;
    dev.problem = null;
    watcher?.bound(dev);
    return true;
  }
  if (dev.problem !== null) watcher?.bound(dev);
  return false;
}

function waitForDriver(dev: Device, ready: Promise<unknown>): void {
  if (loading.has(dev)) return;
  const again = (): void => {
    // (Unless it was unplugged meanwhile.)
    if (!loading.delete(dev)) return;
    dev.problem = null;
    tryBind(dev);
  };
  loading.set(dev, ready.then(again, again));
}

/** Visits `dev` and everything under it, parents first. */
export function eachDevice(
  visit: (d: Device, depth: number) => void,
  dev: Device = root,
  depth = 0,
): void {
  visit(dev, depth);
  for (const c of dev.children) eachDevice(visit, c, depth + 1);
}

let started = false;

/** Where a driver goes among those there are: to the end, but one from outside before the files that aren't, and before those from outside whose names come after. (Of drivers that match a device equally, the first has it: the one that somebody put there.) */
function placeOf(d: Driver): number {
  const mine = d.from;
  const i = !mine?.outside
    ? -1
    : drivers.findIndex(
        ({ from }) =>
          from !== undefined && (!from.outside || from.file > mine.file),
      );
  return i < 0 ? drivers.length : i;
}

/**
 * Adds drivers, and probes them with every unbound device they match (once
 * devices are bound at all). One takes the place of what stands in for it.
 */
export function registerDrivers(ds: Driver[]): void {
  for (const d of ds) {
    // (Of another file, it's another driver, whatever it's called.)
    const i = drivers.findIndex(
      (x) =>
        x.standsIn &&
        x.name === d.name &&
        (d.from === undefined || d.from.file === x.from?.file),
    );
    if (i >= 0) {
      d.from ??= drivers[i].from;
      drivers[i] = d;
    } else drivers.splice(placeOf(d), 0, d);
  }
  // (Those waiting for a driver to be loaded are probed once it is.)
  if (started)
    eachDevice((dev) => {
      if (!loading.has(dev)) tryBind(dev, ds);
    });
}
export function registerDriver(d: Driver): void {
  registerDrivers([d]);
}

/** Forgets the drivers of `file`, none of which has a device (its .inf says something else now). */
export function forgetDrivers(file: string): void {
  for (let i = drivers.length; i-- > 0;)
    if (drivers[i].from?.file === file) drivers.splice(i, 1);
}

/** What takeOver couldn't give a driver: devices it has after a restart, and those it never will. */
export type NotTaken = { later: Device[]; kept: Device[] };

/**
 * Gives the driver in `file`, which was just registered, the devices that
 * another has and it would have had, had it been there first. A display it
 * can only have after a restart (its driver can't let go of it); a device
 * that a driver of the kernel's own has, never: those are there before
 * /boot can be read, and what's running may be read from it.
 */
export function takeOver(file: string): NotTaken {
  const later: Device[] = [];
  const kept: Device[] = [];
  eachDevice((dev) => {
    if (dev.driver === null || dev.mirror) return;
    // (One that goes before it may have declined.)
    const all = candidates(dev);
    const mine = all.findIndex((d) => d.from?.file === file);
    const had = all.indexOf(dev.driver);
    if (mine < 0 || (had >= 0 && had < mine)) return;
    const now = dev.driver.from;
    if (now?.file === file) return;
    if (now === undefined) return void kept.push(dev);
    if (dev.pci?.classCode === 3) return void later.push(dev);
    try {
      unbind(dev);
    } catch (e) {
      print(
        `devices: ${dev.path()} stays ${dev.driver.name}'s: ${e instanceof Error ? e.message : String(e)}`,
      );
      return void later.push(dev);
    }
    tryBind(dev);
  });
  return { later, kept };
}

/** Adds `dev` under `parent` and, once binding has started, finds it a driver. */
export function addDevice(parent: Device, dev: Device): Device {
  addDevices(parent, [dev]);
  return dev;
}

/** Adds several at once: a driver that's probed with one of them finds the others there (a USB function's interfaces). */
export function addDevices(parent: Device, devs: Device[]): void {
  for (const dev of devs) parent.add(dev);
  for (const dev of devs)
    if (watcher !== null) eachDevice((x) => watcher!.added(x), dev);
  if (started) for (const dev of devs) eachDevice((x) => void tryBind(x), dev);
}

/** Binds every device to the first driver that takes it; from then on, new devices and drivers bind as they come. */
export function bindDrivers(): void {
  started = true;
  eachDevice((dev) => void tryBind(dev));
}

/** Tries the devices held back again (what they waited for may be there now). */
export function retryBinding(): void {
  if (!started) return;
  for (const dev of [...held]) tryBind(dev);
}

/**
 * A driver takes `dev` besides the device it was probed with, without
 * probing it (a CDC function's data interface, whose control interface it
 * has): false if another driver has it. unbind() lets go of it again.
 */
export function claim(
  dev: Device,
  driver: Driver,
  instance: DriverInstance,
): boolean {
  if (dev.driver !== null) return dev.driver === driver;
  dev.driver = driver;
  dev.instance = instance;
  dev.problem = null;
  watcher?.bound(dev);
  return true;
}

/** Unbinds `dev`'s driver (remove(), then its interrupts are freed). */
export function unbind(dev: Device): void {
  const inst = dev.instance;
  if (inst !== null && inst.remove) inst.remove();
  for (const l of dev.lines.splice(0)) l.free();
  const had = dev.driver !== null;
  dev.driver = null;
  dev.instance = null;
  if (had) for (const f of unbindHooks) f(dev);
}

/** The agent of `dev`'s driver has ended, and let go of nothing itself: what else matches may have it. */
export function driverEnded(dev: Device): void {
  dev.instance = null;
  unbind(dev);
  tryBind(dev);
}

/** What's still starting of `dev` and what's under it: drivers' `ready`, and those being loaded. */
export function starting(dev: Device = root): Promise<void>[] {
  const out: Promise<void>[] = [];
  eachDevice((d) => {
    const r = loading.get(d) ?? d.instance?.ready;
    if (r !== undefined) out.push(r);
  }, dev);
  return out;
}

/**
 * Waits (at boot: running interrupts and promise jobs, hw/wait.ts) until
 * every driver's `ready` has settled, those being loaded too, or `ms`
 * milliseconds. Whether they all did.
 */
export function settleDevices(ms: number): boolean {
  // Drivers that start while it waits (on devices a controller found) count too.
  const seen = new Set<Promise<void>>();
  const until = timeNow() + ms;
  for (;;) {
    const pending = starting().filter((r) => !seen.has(r));
    if (pending.length === 0) return true;
    for (const r of pending) seen.add(r);
    if (!waitFor(Promise.all(pending), Math.max(0, until - timeNow())))
      return false;
  }
}

/** Takes `dev` and everything under it out of the tree (unplugged), unbinding their drivers, deepest first. */
export function removeDevice(dev: Device): void {
  const visit = (d: Device): void => {
    for (const c of d.children) visit(c);
    held.delete(d);
    loading.delete(d);
    if (d.driver !== null) unbind(d);
  };
  visit(dev);
  const p = dev.parent;
  if (p !== null) {
    watcher?.removed(dev);
    const i = p.children.indexOf(dev);
    if (i >= 0) p.children.splice(i, 1);
    dev.parent = null;
  }
}

/** The device at `path` ("/PCI0/00:1f.0/KBD_"), or null. */
export function deviceAt(path: string): Device | null {
  let d: Device | null = root;
  for (const name of path.split("/")) {
    if (name === "" || d === null) continue;
    d = d.children.find((c) => c.name === name) ?? null;
  }
  return d;
}

/** Every device, in tree order. */
export function allDevices(): Device[] {
  const out: Device[] = [];
  eachDevice((d) => void out.push(d));
  return out;
}

/** The first device with ID `id` (a _HID/_CID or compatible string), or null. */
/** The PCI function one of whose memory BARs has physical `address` in it (a framebuffer's), or null (RAM's). */
export function memoryOwner(address: number): Device | null {
  let owner: Device | null = null;
  eachDevice((d) => {
    if (owner !== null || d.pci === null) return;
    for (const b of d.pci.bars)
      if (
        b.kind === "memory" &&
        address >= b.address &&
        address < b.address + b.size
      )
        owner = d;
  });
  return owner;
}

export function findDevice(id: string): Device | null {
  let found: Device | null = null;
  eachDevice((d) => {
    if (found === null && d.ids.indexOf(id) >= 0) found = d;
  });
  return found;
}
