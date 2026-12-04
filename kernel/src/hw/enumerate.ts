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
  decodeResources,
  u64ToNumber,
} from "acpi.js";
import type { Obj, Resource as AcpiResource } from "acpi.js";
import { Device, addDevice, allDevices, bindDrivers, root } from "./device";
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

function addAcpiDevices(parent: Device, scope: Node): number {
  let count = 0;
  // Copied: evaluating may add names.
  for (const n of Array.from(scope.children.values())) {
    // Processor objects (ACPI 1-6.3's way of declaring CPUs) are processor devices.
    if (n.obj.type !== DEVICE && n.obj.type !== PROCESSOR) continue;
    const sta = deviceStatus(n);
    if ((sta & 1) === 0) {
      // Not present, but its children may be if it's functioning.
      if ((sta & 8) !== 0) count += addAcpiDevices(parent, n);
      continue;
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
    parent.add(dev);
    count++;
    if (adr !== null) {
      const list = addressed.get(parent) ?? [];
      list.push({ adr, dev });
      addressed.set(parent, list);
    }
    count += addAcpiDevices(dev, n);
  }
  return count;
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
        const irqs = currentResources(link).filter((r) => r.kind === "irq");
        const r = irqs[idx] ?? irqs[0];
        if (r === undefined || r.kind !== "irq")
          return { type: "none", why: `${link.path()} (a link) is disabled` };
        if (
          (r.irq.type === "isa" && r.irq.irq === 0) ||
          (r.irq.type === "gsi" && r.irq.gsi === 0)
        )
          return { type: "none", why: `${link.path()} (a link) has no IRQ` };
        return r.irq;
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
