// Building device.ts's tree from what the machine says it has:
//
// 1. The ACPI namespace: every present Device (and Processor) under \_SB,
//    nested as it is there, with its _HID/_CIDs and its _CRS decoded (acpi.js's decodeResources).
// 2. PCI functions (pci.ts), each under its host bridge (the namespace's
//    PNP0A03/PNP0A08 with that _SEG and _BBN) or the bridge in front of
//    it. A namespace device whose _ADR names a function becomes that
//    function's device (its ACPI companion), so what the namespace hangs
//    under it (an LPC bridge's keyboard, RTC, ...) stays there; ones that
//    name nothing (empty hotplug slots) go. BARs become resources, and the
//    interrupt pin is routed through _PRT (interrupt link devices' current
//    _CRS; the pin swizzled across bridges without one).
// 3. A device tree's nodes, when there's no ACPI (the way arm64 Linux
//    picks): those with compatible strings and status okay.
import { print } from "jsos:intrinsics";
import { acpi } from "./acpi/acpi";
import { aml, deviceStatus, evaluateNode, hardwareId } from "./acpi/aml";
import type { Node } from "./acpi/aml";
import {
  BUFFER,
  Buffer,
  DEVICE,
  INTEGER,
  Integer,
  PACKAGE,
  PROCESSOR,
  Package,
  REFERENCE,
  Ref,
  STRING,
  Str,
  decodeResourceChoices,
  decodeResources,
  eject,
  irqTemplate,
  ejectDependents,
  ost,
  u64ToNumber,
} from "acpi.js";
import type { Irq as AcpiIrq, Obj, Resource as AcpiResource } from "acpi.js";
import {
  Device,
  addDevice,
  allDevices,
  bindDrivers,
  removeDevice,
  root,
} from "./device";
import { fdt, fdtInterrupts, fdtRegs } from "./fdt";
import type { Fdt, FdtNode } from "./fdt";
import {
  address,
  className,
  deviceName,
  enumerateHost,
  hostIntx,
  pciDevices,
  vendorName,
} from "./pci/pci";
import type { PciFunction, PciHost } from "./pci/pci";
import type { Irq, Resource } from "./resource";

/** What the common ACPI/PNP IDs are. */
const ACPI_NAMES: Record<string, string> = {
  PNP0A03: "PCI host bridge",
  PNP0A08: "PCI Express host bridge",
  PNP0A05: "Generic container",
  PNP0A06: "Generic container",
  PNP0C02: "Motherboard resources",
  PNP0C01: "System board",
  PNP0C0F: "PCI interrupt link",
  PNP0303: "PS/2 keyboard",
  PNP030B: "PS/2 keyboard",
  PNP0F03: "PS/2 mouse",
  PNP0F13: "PS/2 mouse",
  PNP0B00: "CMOS real-time clock",
  PNP0103: "HPET timer",
  PNP0100: "Programmable interval timer",
  PNP0200: "DMA controller",
  PNP0000: "Interrupt controller (8259)",
  PNP0800: "PC speaker",
  PNP0C04: "Math coprocessor",
  PNP0501: "16550A serial port",
  PNP0400: "Parallel port",
  PNP0401: "ECP parallel port",
  PNP0700: "Floppy controller",
  PNP0C09: "Embedded controller",
  PNP0C0A: "Battery",
  PNP0C0C: "Power button",
  PNP0C0D: "Lid switch",
  PNP0C0E: "Sleep button",
  PNP0C14: "WMI",
  PNP0C80: "Memory device",
  PNP0A60: "Memory hotplug",
  ACPI0003: "AC adapter",
  ACPI0004: "Module device",
  ACPI0006: "GPE block device",
  ACPI0007: "Processor",
  ACPI0010: "Processor container",
  ACPI0013: "Generic event device",
  QEMU0002: "QEMU firmware configuration",
  QEMUVGID: "QEMU VM generation ID",
  VMGENCTR: "VM generation counter",
};

export function acpiIdName(id: string): string | null {
  return ACPI_NAMES[id] ?? null;
}

// ---------------------------------------------------------------- ACPI

function integerOf(o: Obj | null): number | null {
  return o !== null && o.type === INTEGER
    ? u64ToNumber((o as Integer).v)
    : null;
}

function evalChild(n: Node, name: string): Obj | null {
  const c = n.child(name);
  return c === undefined ? null : evaluateNode(c);
}

/** _HID, then each _CID. */
function acpiIds(n: Node): string[] {
  const ids: string[] = [];
  const hid = evalChild(n, "_HID");
  if (hid !== null && hardwareId(hid)) ids.push(hardwareId(hid));
  const cid = evalChild(n, "_CID");
  if (cid !== null) {
    for (const x of cid.type === PACKAGE ? (cid as Package).items : [cid]) {
      const id = hardwareId(x);
      if (id && ids.indexOf(id) < 0) ids.push(id);
    }
  }
  return ids;
}

/** A device's current resources (_CRS), or [] (a failure is printed by evaluate). */
function currentResources(n: Node): Resource[] {
  const v = evalChild(n, "_CRS");
  if (v === null || v.type !== BUFFER) return [];
  try {
    return decodeResources((v as Buffer).data).map(fromAcpi);
  } catch (e) {
    return [
      {
        kind: "irq",
        irq: {
          type: "none",
          why: `${n.path()}._CRS: ${e instanceof Error ? e.message : String(e)}`,
        },
      },
    ];
  }
}

/** acpi.js's resource as ours: an IRQ's fields are the resource's there, an Irq's here. */
function fromAcpi(r: AcpiResource): Resource {
  if (r.kind !== "irq") return r;
  const irq: Irq =
    r.type === "isa"
      ? {
          type: "isa",
          irq: r.irq,
          trigger: r.trigger,
          polarity: r.polarity,
          shared: r.shared,
        }
      : {
          type: "gsi",
          gsi: r.gsi,
          trigger: r.trigger,
          polarity: r.polarity,
          shared: r.shared,
        };
  return { kind: "irq", irq };
}

function acpiName(n: Node): string {
  let s = n.name;
  while (s.length > 1 && s[s.length - 1] === "_") s = s.slice(0, -1);
  return s;
}

/** Namespace devices that only had an _ADR: placeholders for a function on their parent's bus. */
const addressed = new Map<Device, { adr: number; dev: Device }[]>();

function addAcpiDevices(
  parent: Device,
  scope: Node,
  add: (parent: Device, dev: Device) => void = (p, d) => void p.add(d),
): number {
  let count = 0;
  // Copied: evaluating may add names.
  for (const n of Array.from(scope.children.values())) {
    // Processor objects (ACPI 1-6.3's way of declaring CPUs) are processor devices.
    if (n.obj.type !== DEVICE && n.obj.type !== PROCESSOR) continue;
    count += addAcpiDevice(parent, n, add);
  }
  return count;
}

/** One namespace device (and what's under it), if it's present. How many were added. */
function addAcpiDevice(
  parent: Device,
  n: Node,
  add: (parent: Device, dev: Device) => void,
): number {
  const sta = deviceStatus(n);
  if ((sta & 1) === 0) {
    // Not present, but its children may be if it's functioning.
    return (sta & 8) !== 0 ? addAcpiDevices(parent, n, add) : 0;
  }
  const ids = acpiIds(n);
  if (n.obj.type === PROCESSOR && ids.length === 0) ids.push("ACPI0007");
  const adr = ids.length ? null : integerOf(evalChild(n, "_ADR"));
  const dev = new Device(
    "acpi",
    acpiName(n),
    ids.length ? (acpiIdName(ids[0]) ?? ids[0]) : `${n.path()}`,
  );
  dev.acpi = n;
  dev.ids = ids;
  if (ids.length) dev.resources = currentResources(n);
  add(parent, dev);
  if (adr !== null) {
    const list = addressed.get(parent) ?? [];
    list.push({ adr, dev });
    addressed.set(parent, list);
  }
  return 1 + addAcpiDevices(dev, n, add);
}

// ---------------------------------------------------------------- ACPI hotplug
//
// What a namespace device's Notify says changed, as Linux's ACPI scan
// takes it: a bus check (0) rescans what's under the device, a device
// check (1) the device, and an eject request (3) takes it (and what its
// _EJD says depends on it) out of the tree, its drivers unbound, then
// ejects it (_LCK, _EJ0); each is told to the firmware with _OST. Only
// devices under \_SB with a _HID come and go: one with only an _ADR (a PCI
// slot) is its bus's, and isn't rescanned (that's PCI hotplug's).

const BUS_CHECK = 0;
const DEVICE_CHECK = 1;
const EJECT_REQUEST = 3;
const OST_SUCCESS = 0;
const OST_FAILURE = 1;
const OST_EJECT_NOT_SUPPORTED = 0x80;
const OST_EJECT_IN_PROGRESS = 0x84;

/** \_SB is the tree's root (its devices are the root's), and only what's under it is enumerated. */
function isSb(n: Node): boolean {
  return n.parent !== null && n.parent.parent === null && n.name === "_SB_";
}

function underSb(n: Node): boolean {
  for (let p: Node | null = n; p !== null; p = p.parent)
    if (isSb(p)) return true;
  return false;
}

function deviceOf(n: Node): Device | null {
  if (isSb(n)) return root;
  return allDevices().find((d) => d.acpi === n) ?? null;
}

/** The tree's device for the nearest of `n`'s ancestors it has, else the root. */
function parentOf(n: Node): Device {
  for (let p = n.parent; p !== null; p = p.parent) {
    const d = deviceOf(p);
    if (d !== null) return d;
  }
  return root;
}

/** Brings `n` (and with `subtree`, what's under it) in line with _STA: added if it's come, removed if it's gone. */
function rescan(n: Node, subtree: boolean): void {
  const dev = deviceOf(n);
  const present = (deviceStatus(n) & 1) !== 0;
  if (dev === null) {
    if (present) {
      const added = addAcpiDevice(
        parentOf(n),
        n,
        (p, d) => void addDevice(p, d),
      );
      if (added)
        print(
          `acpi: ${n.path()} came (${added} device${added === 1 ? "" : "s"})`,
        );
    } else if (subtree) {
      for (const c of Array.from(n.children.values()))
        if (c.obj.type === DEVICE || c.obj.type === PROCESSOR) rescan(c, true);
    }
    return;
  }
  if (!present && dev !== root && dev.bus === "acpi") {
    removeDevice(dev);
    print(`acpi: ${n.path()} went`);
    return;
  }
  if (subtree)
    for (const c of Array.from(n.children.values()))
      if (c.obj.type === DEVICE || c.obj.type === PROCESSOR) rescan(c, true);
}

function ejectRequest(n: Node): number {
  const it = aml();
  if (it === null) return OST_FAILURE;
  if (n.child("_EJ0") === undefined) return OST_EJECT_NOT_SUPPORTED;
  ost(it, n, EJECT_REQUEST, OST_EJECT_IN_PROGRESS);
  for (const d of [...ejectDependents(it, n), n]) {
    const dev = deviceOf(d);
    if (dev !== null) removeDevice(dev);
  }
  const r = eject(it, n);
  print(`acpi: ${n.path()} ejected: ${r}`);
  return r === "ejected" ? OST_SUCCESS : OST_FAILURE;
}

/** A namespace device's bus check, device check or eject request: true if it was one (and it's been handled). */
export function acpiHotplug(n: Node, value: number): boolean {
  if (value !== BUS_CHECK && value !== DEVICE_CHECK && value !== EJECT_REQUEST)
    return false;
  if (n.obj.type !== DEVICE && n.obj.type !== PROCESSOR) return false;
  if (!underSb(n)) return false;
  // One with an _ADR and no _HID is its bus's (a PCI slot's): PCI hotplug's.
  if (n.child("_HID") === undefined && n.child("_ADR") !== undefined)
    return false;
  const it = aml();
  if (it === null) return false;
  let status = OST_SUCCESS;
  if (value === EJECT_REQUEST) status = ejectRequest(n);
  else rescan(n, value === BUS_CHECK);
  ost(it, n, value, status);
  return true;
}

// ---------------------------------------------------------------- PCI

function isHostBridge(d: Device): boolean {
  return (
    d.acpi !== null &&
    (d.ids.indexOf("PNP0A08") >= 0 || d.ids.indexOf("PNP0A03") >= 0)
  );
}

/** The namespace's host bridge for root bus `bus` of `segment`. */
function hostBridge(segment: number, bus: number): Device | null {
  let found: Device | null = null;
  for (const d of allDevices()) {
    if (found !== null || !isHostBridge(d)) continue;
    const n = d.acpi as Node;
    const seg = integerOf(evalChild(n, "_SEG")) ?? 0;
    const bbn = integerOf(evalChild(n, "_BBN")) ?? 0;
    const busRange = d.resources.find((r) => r.kind === "bus");
    const covers =
      busRange !== undefined && busRange.kind === "bus"
        ? bus >= busRange.base && bus < busRange.base + busRange.size
        : bus === bbn;
    if (seg === segment && covers) found = d;
  }
  return found;
}

const prtCache = new Map<Node, Obj[] | null>();

function prtOf(n: Node): Obj[] | null {
  if (prtCache.has(n)) return prtCache.get(n) ?? null;
  const c = n.child("_PRT");
  const v = c === undefined ? null : evaluateNode(c);
  const entries =
    v !== null && v.type === PACKAGE ? (v as Package).items : null;
  prtCache.set(n, entries);
  return entries;
}

/** A _PRT entry's source: the link device it names, or null for a hardwired GSI. */
function linkNode(o: Obj, scope: Node): Node | null | undefined {
  const it = aml();
  if (it === null) return undefined;
  if (o.type === INTEGER) return null;
  if (o.type === REFERENCE) return (o as Ref).node ?? undefined;
  if (o.type === STRING)
    return it.find((o as Str).s, (o as Str).scope ?? scope) ?? undefined;
  return undefined;
}

/** A link's current IRQ (its _CRS's `index`th, else its first), or null if it's disabled or has IRQ 0. */
function linkIrq(link: Node, index: number): Irq | null {
  const irqs = currentResources(link).filter((r) => r.kind === "irq");
  const r = irqs[index] ?? irqs[0];
  if (r === undefined || r.kind !== "irq") return null;
  const i = r.irq;
  if (i.type === "none") return null;
  if ((i.type === "isa" && i.irq === 0) || (i.type === "gsi" && i.gsi === 0))
    return null;
  return i;
}

// PCI interrupt links (PNP0C0F) firmware left disabled are set up as
// Linux's pci_link.c sets them: one of the IRQs their _PRS offers, set with
// _SRS, and _CRS read again to see it took. The one chosen is the one
// fewest other links have (the SCI counting as one), avoiding the ISA IRQs
// legacy devices have (0, 1, 2, 8 and 13 always, 3, 4, 6, 7, 12, 14 and 15
// where it can); the first offered of those that are as good.
const ISA_ALWAYS = [0, 1, 2, 8, 13];
const ISA_TYPICAL = [3, 4, 6, 7, 12, 14, 15];

let links: Node[] | null = null;

/** The namespace's interrupt links. */
function allLinks(): Node[] {
  if (links !== null) return links;
  const found: Node[] = [];
  const it = aml();
  if (it !== null)
    walkNodes(it.root, (n) => {
      if (n.obj.type === DEVICE && acpiIds(n).indexOf("PNP0C0F") >= 0)
        found.push(n);
    });
  links = found;
  return found;
}

function walkNodes(n: Node, f: (n: Node) => void): void {
  f(n);
  for (const c of Array.from(n.children.values())) walkNodes(c, f);
}

/** The IRQ (or GSI) as a number, for counting who has it. */
function irqNumber(i: AcpiIrq): number {
  return i.type === "isa" ? i.irq : i.gsi;
}

/** Sets a disabled link to an IRQ of its _PRS's: null if it's done, else why not. */
function enableLink(link: Node): string | null {
  const it = aml();
  if (it === null) return "can't be set (no namespace)";
  const prs = evalChild(link, "_PRS");
  if (prs === null || prs.type !== BUFFER)
    return "is disabled, and has no _PRS";
  if (link.child("_SRS") === undefined) return "is disabled, and has no _SRS";
  let offered: AcpiIrq[];
  try {
    const c = decodeResourceChoices((prs as Buffer).data);
    offered = [c.common, ...c.alternatives.map((a) => a.resources)]
      .flat()
      .filter((r): r is AcpiIrq => r.kind === "irq");
  } catch (e) {
    return `has a _PRS that can't be read (${e instanceof Error ? e.message : String(e)})`;
  }
  offered = offered.filter((i) => irqNumber(i) !== 0);
  if (offered.length === 0) return "is disabled, and its _PRS offers no IRQ";
  // Who has what.
  const users = new Map<number, number>();
  const use = (n: number) => users.set(n, (users.get(n) ?? 0) + 1);
  for (const l of allLinks()) {
    if (l === link) continue;
    const i = linkIrq(l, 0);
    if (i !== null && i.type === "isa") use(i.irq);
    else if (i !== null && i.type === "gsi") use(i.gsi);
  }
  const f = acpi()?.fadt;
  if (f) use(f.sciIrq);
  const penalty = (i: AcpiIrq): number => {
    const n = irqNumber(i);
    const isa = i.type === "isa" || n < 16;
    let p = users.get(n) ?? 0;
    if (isa && ISA_ALWAYS.indexOf(n) >= 0) p += 1e6;
    else if (isa && ISA_TYPICAL.indexOf(n) >= 0) p += 1000;
    return p;
  };
  let best = offered[0];
  for (const i of offered) if (penalty(i) < penalty(best)) best = i;
  const srs = link.child("_SRS")!;
  if (evaluateNode(srs, [new Buffer(irqTemplate(best))]) === null)
    return `is disabled, and its _SRS failed (IRQ ${irqNumber(best)})`;
  print(
    `acpi: ${link.path()} was disabled: ${best.type === "isa" ? "IRQ" : "GSI"} ${irqNumber(best)} set`,
  );
  return null;
}

// The interrupt `pin` (0-3: INTA#-INTD#) of device `dev` on the bus behind
// `bridge`, by the first _PRT up the way.
function routeIntx(bridge: Device, dev: number, pin: number): Irq {
  for (let b: Device | null = bridge; b !== null; b = b.parent) {
    const prt = b.acpi !== null ? prtOf(b.acpi) : null;
    if (prt !== null) {
      for (const e of prt) {
        if (e.type !== PACKAGE) continue;
        const [addr, epin, source, index] = (e as Package).items;
        const a = integerOf(addr ?? null);
        if (
          a === null ||
          Math.floor(a / 65536) !== dev ||
          integerOf(epin ?? null) !== pin
        )
          continue;
        const idx = integerOf(index ?? null) ?? 0;
        const link =
          source === undefined ? undefined : linkNode(source, b.acpi as Node);
        if (link === undefined)
          return {
            type: "none",
            why: `${(b.acpi as Node).path()}._PRT: a source that isn't a device`,
          };
        // Hardwired: the index is the GSI, level-triggered, active low, shareable.
        if (link === null)
          return {
            type: "gsi",
            gsi: idx,
            trigger: "level",
            polarity: "low",
            shared: true,
          };
        let r = linkIrq(link, idx);
        if (r === null) {
          const why = enableLink(link);
          if (why !== null)
            return { type: "none", why: `${link.path()} (a link) ${why}` };
          r = linkIrq(link, idx);
          if (r === null)
            return {
              type: "none",
              why: `${link.path()} (a link) didn't take the IRQ _SRS set`,
            };
        }
        return r;
      }
      return {
        type: "none",
        why: `no _PRT entry for device ${dev} INT${"ABCD"[pin]}#`,
      };
    }
    // No _PRT here: through a PCI-to-PCI bridge, the pin swizzles by device number.
    const f = b.pci;
    if (f === null) break;
    pin = (pin + dev) % 4;
    dev = f.device;
  }
  return { type: "none", why: "no _PRT" };
}

function pciResources(f: PciFunction, parent: Device): Resource[] {
  const out: Resource[] = [];
  for (const b of f.bars) {
    if (b.kind === "io")
      out.push({ kind: "io", base: b.address, size: b.size, window: false });
    else
      out.push({
        kind: "mem",
        base: b.address,
        size: b.size,
        prefetchable: b.prefetchable,
        window: false,
      });
  }
  if (f.interruptPin >= 1 && f.interruptPin <= 4)
    out.push({
      kind: "irq",
      irq:
        hostIntx(f, f.interruptPin) ??
        routeIntx(parent, f.device, f.interruptPin - 1),
    });
  return out;
}

// Devices for `fns`, each under its bridge's device, or under rootOf(f) on
// a root bus (and the namespace's device for it, when it has one).
function addPciFunctions(
  fns: PciFunction[],
  rootOf: (f: PciFunction) => Device,
): number {
  const behind = new Map<string, Device>(); // "segment:bus" -> the device the bus is behind
  const key = (seg: number, bus: number) => `${seg}:${bus}`;
  let count = 0;
  for (const f of fns) {
    let parent = behind.get(key(f.segment, f.bus)) ?? null;
    if (parent === null) {
      parent = rootOf(f);
      behind.set(key(f.segment, f.bus), parent);
    }
    // The namespace device for it, if there's one.
    const list = addressed.get(parent) ?? [];
    const i = list.findIndex(
      (x) =>
        Math.floor(x.adr / 65536) === f.device &&
        ((x.adr & 0xffff) === f.fn || (x.adr & 0xffff) === 0xffff),
    );
    let dev: Device;
    if (i >= 0) {
      dev = list[i].dev;
      list.splice(i, 1);
      dev.bus = "pci";
    } else {
      dev = new Device("pci", "", "");
    }
    dev.name = address(f).slice(5);
    dev.description = `${className(f)}: ${vendorName(f.vendorId)} ${deviceName(f)}`;
    dev.pci = f;
    dev.resources = pciResources(f, parent);
    if (i < 0) addDevice(parent, dev);
    if (f.secondaryBus !== null)
      behind.set(key(f.segment, f.secondaryBus), dev);
    count++;
  }
  return count;
}

/**
 * A host bridge a driver brought up (pcihost.ts; a SoC's controller once
 * its link is up): its functions enumerated (and, if it has windows, their
 * BARs assigned), added under `parent` and bound to drivers. How many.
 */
export function addPciHost(host: PciHost, parent: Device): number {
  return addPciFunctions(enumerateHost(host), () => parent);
}

function addPciDevices(): number {
  const count = addPciFunctions(pciDevices(), (f) => {
    const parent = hostBridge(f.segment, f.bus);
    if (parent !== null) return parent;
    // No namespace to say: a host bridge of our own.
    const own = new Device(
      "pci",
      `pci${f.segment}:${f.bus}`,
      "PCI host bridge",
    );
    root.add(own);
    return own;
  });
  // Namespace placeholders that named no function, and have nothing under them.
  const prune = (d: Device): boolean => {
    for (let i = d.children.length - 1; i >= 0; i--)
      if (prune(d.children[i])) d.children.splice(i, 1);
    return (
      d.bus === "acpi" &&
      d.ids.length === 0 &&
      d.children.length === 0 &&
      d.pci === null
    );
  };
  prune(root);
  return count;
}

// ---------------------------------------------------------------- device trees

const FDT_SKIP = [
  "chosen",
  "aliases",
  "memory",
  "reserved-memory",
  "__symbols__",
];

function addFdtDevices(t: Fdt, parent: Device, n: FdtNode): number {
  let count = 0;
  for (const c of n.children) {
    if (FDT_SKIP.indexOf(c.name.split("@")[0]) >= 0 || !c.enabled()) continue;
    const compatible = c.strings("compatible");
    if (compatible.length === 0) {
      count += addFdtDevices(t, parent, c);
      continue;
    }
    const dev = new Device("fdt", c.name, compatible[0]);
    dev.fdt = c;
    dev.ids = compatible;
    dev.resources = fdtRegs(c).concat(fdtInterrupts(t, c));
    parent.add(dev);
    count++;
    count += addFdtDevices(t, dev, c);
  }
  return count;
}

// ---------------------------------------------------------------- all of it

export type DeviceSummary = {
  acpi: number;
  pci: number;
  fdt: number;
  fdtNodes: number | null;
};
let summary: DeviceSummary | null = null;

/** Builds the tree (once; ACPI's namespace must be loaded first if there is one) and binds the drivers registered so far. Lines for the boot log. */
export function startDevices(): string[] {
  if (summary !== null) return [];
  const s: DeviceSummary = { acpi: 0, pci: 0, fdt: 0, fdtNodes: null };
  const it = aml();
  const sb = it !== null ? it.find("\\_SB_") : null;
  if (sb !== null) s.acpi = addAcpiDevices(root, sb);
  s.pci = addPciDevices();
  const t = fdt();
  if (t !== null) {
    s.fdtNodes = t.nodes;
    if (acpi() === null) s.fdt = addFdtDevices(t, root, t.root);
  }
  summary = s;
  bindDrivers();
  return describeDevices();
}

export function deviceSummary(): DeviceSummary | null {
  return summary;
}

/** For the boot log: what was found, and which drivers took what. */
export function describeDevices(): string[] {
  const s = summary;
  if (s === null) return ["devices: not enumerated"];
  const lines = [
    `devices: ${s.acpi} from ACPI, ${allDevices().filter((d) => d.pci !== null).length} PCI, ${s.fdt} from the device tree; device tree: ${s.fdtNodes === null ? "none" : `${s.fdtNodes} nodes`}`,
  ];
  for (const d of allDevices()) {
    if (d.driver === null) continue;
    const st = d.instance && d.instance.status ? d.instance.status() : "";
    lines.push(
      `devices: ${d.path()} (${d.ids[0] ?? d.description}): ${d.driver.name}${st ? ", " + st : ""}`,
    );
  }
  return lines;
}
