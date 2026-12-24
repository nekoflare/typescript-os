// PCI: host bridges, and the functions behind them. A host (PciHost) says
// how to reach a function's configuration space (PciConfig), which buses
// are its, and, when no firmware did it, the windows of CPU address space
// to give BARs from. The buses are walked from the host's first through the
// bridges; each function's BARs are sized and its capability list read.
//
// Hosts:
// - ECAM (PCI Express's enhanced configuration access): each function's
//   4 KiB of configuration space is memory at base + bus << 20 | device <<
//   15 | function << 12. From ACPI's MCFG table (firmware assigned the
//   BARs; _PRT routes INTx: enumerate.ts), or a device tree's
//   pci-host-ecam-generic node (pcihost.ts: nothing assigned them, so this
//   does from its `ranges`; `interrupt-map` routes INTx).
// - Others implement PciConfig themselves: a controller with one config
//   window that an index register points at a function (Broadcom's on the
//   Raspberry Pi 4 and 5) returns objects that select before each access,
//   and registers its host from its driver once the link is up.
import { print } from "jsos:intrinsics";
import { acpi } from "@/hw/acpi/acpi";
import { Phys, bit, hex } from "@/hw/io";
import type { MsiController } from "./msi";
import type { Irq } from "@/hw/resource";

export type Bar = {
  index: number;
  kind: "memory" | "io";
  address: number;
  size: number;
  is64: boolean;
  prefetchable: boolean;
};

export type Capability = { id: number; offset: number; name: string };

export type PciFunction = {
  segment: number;
  bus: number;
  device: number;
  fn: number;
  vendorId: number;
  deviceId: number;
  classCode: number;
  subclass: number;
  progIf: number;
  revision: number;
  headerType: number;
  subsystemVendor: number;
  subsystemId: number;
  bars: Bar[];
  capabilities: Capability[];
  /** INTA#-INTD# (1-4), or 0 for none. */
  interruptPin: number;
  /** What the firmware put in Interrupt Line (a PIC IRQ, or 0xff). */
  interruptLine: number;
  /** For bridges: the buses behind it. */
  secondaryBus: number | null;
  subordinateBus: number | null;
  /** Configuration space. */
  config: PciConfig;
  /** The host bridge it's behind, and the PCI-to-PCI bridge its bus is behind (null on a root bus). */
  host: PciHost;
  upstream: PciFunction | null;
};

/** A function's configuration space: reads and writes at byte offsets. */
export interface PciConfig {
  u8(off: number): number;
  u16(off: number): number;
  u32(off: number): number;
  w8(off: number, v: number): void;
  w16(off: number, v: number): void;
  w32(off: number, v: number): void;
}

/** A range of CPU address space a host forwards to PCI: `size` bytes at cpuBase are PCI's pciBase onwards. */
export type PciWindow = {
  kind: "io" | "mem32" | "mem64";
  prefetchable: boolean;
  cpuBase: number;
  pciBase: number;
  size: number;
};

/** A host bridge: a PCI segment (domain) and how to reach what's behind it. */
export interface PciHost {
  readonly name: string;
  readonly segment: number;
  readonly busStart: number;
  readonly busEnd: number;
  /** A function's configuration space, or null if nothing answers there. */
  config(bus: number, device: number, fn: number): PciConfig | null;
  /**
   * Where BARs and bridge windows go when this assigns them (no firmware
   * did): empty to keep what the firmware put there.
   */
  readonly windows: PciWindow[];
  /** INTx pin 0-3 (INTA#-INTD#) of root-bus slot `device`, after swizzling through bridges; absent: the firmware's tables say (ACPI _PRT). */
  intx?(device: number, pin: number): Irq;
  /** What message-signalled interrupts go to; null: none (drivers use INTx). Absent: the CPU's own (x86's LAPIC). */
  readonly msi?: MsiController | null;
}

const VENDORS: Record<number, string> = {
  0x8086: "Intel",
  0x1234: "QEMU",
  0x1af4: "Red Hat (virtio)",
  0x1b36: "Red Hat (QEMU)",
  0x15ad: "VMware",
  0x10de: "NVIDIA",
  0x1002: "AMD",
  0x1022: "AMD",
  0x10ec: "Realtek",
  0x14e4: "Broadcom",
  0x144d: "Samsung",
  0x1b4b: "Marvell",
  0x80ee: "VirtualBox",
  // Who makes graphics cards of others' chips (their subsystem's vendor).
  0x1043: "ASUS",
  0x1458: "Gigabyte",
  0x1462: "MSI",
  0x172f: "Sparkle",
  0x1849: "ASRock",
  0x1da2: "Sapphire",
  0x1eae: "XFX",
  0x1ef7: "Gunnir",
};

const DEVICES: Record<string, string> = {
  "8086:29c0": "82G33/G31/P35/P31 DRAM controller (Q35 host bridge)",
  "8086:2918": "82801IB (ICH9) LPC interface",
  "8086:2922": "82801IR/IO/IH (ICH9R) SATA AHCI controller",
  "8086:2930": "82801I (ICH9) SMBus controller",
  "8086:10d3": "82574L Gigabit Ethernet (e1000e)",
  "8086:100e": "82540EM Gigabit Ethernet (e1000)",
  "8086:7010": "82371SB PIIX3 IDE",
  "8086:7000": "82371SB PIIX3 ISA",
  "8086:7113": "82371AB/EB/MB PIIX4 ACPI",
  "8086:1237": "440FX - 82441FX PMC",
  "8086:293e": "82801I (ICH9) HD Audio",
  "8086:2934": "82801I (ICH9) USB UHCI #1",
  "8086:293a": "82801I (ICH9) USB2 EHCI #1",
  "8086:e20b": "Arc B580 (Battlemage G21)",
  "1234:1111": "Standard VGA (Bochs display)",
  "1b36:000d": "QEMU XHCI host controller",
  "1b36:0010": "QEMU NVM Express controller",
  "1b36:000c": "QEMU PCIe root port",
  "1af4:1000": "virtio network (transitional)",
  "1af4:1001": "virtio block (transitional)",
  "1af4:1041": "virtio network",
  "1af4:1042": "virtio block",
  "1af4:1050": "virtio GPU",
  "1af4:1052": "virtio input",
  "15ad:0405": "SVGA II adapter",
};

const CLASSES: Record<number, string> = {
  0x00: "Unclassified",
  0x01: "Mass storage controller",
  0x02: "Network controller",
  0x03: "Display controller",
  0x04: "Multimedia controller",
  0x05: "Memory controller",
  0x06: "Bridge",
  0x07: "Communication controller",
  0x08: "System peripheral",
  0x09: "Input device controller",
  0x0c: "Serial bus controller",
  0x0d: "Wireless controller",
  0x10: "Encryption controller",
  0x11: "Signal processing controller",
  0x12: "Processing accelerator",
};

const SUBCLASSES: Record<string, string> = {
  "01:00": "SCSI controller",
  "01:01": "IDE controller",
  "01:06": "SATA controller",
  "01:08": "NVM controller",
  "02:00": "Ethernet controller",
  "03:00": "VGA compatible controller",
  "04:01": "Audio device",
  "04:03": "Audio device",
  "06:00": "Host bridge",
  "06:01": "ISA bridge",
  "06:04": "PCI bridge",
  "06:80": "Bridge",
  "07:00": "Serial controller",
  "08:80": "System peripheral",
  "0c:03": "USB controller",
  "0c:05": "SMBus",
};

const CAPABILITIES: Record<number, string> = {
  0x01: "Power Management",
  0x05: "MSI",
  0x09: "Vendor Specific",
  0x0d: "Bridge subsystem vendor",
  0x10: "PCI Express",
  0x11: "MSI-X",
  0x12: "SATA",
  0x13: "Advanced Features",
};

const hex2 = (v: number) => hex(v, 2).slice(2);
const hex4 = (v: number) => hex(v, 4).slice(2);

export function vendorName(id: number): string {
  return VENDORS[id] ?? `vendor ${hex4(id)}`;
}
export function deviceName(f: PciFunction): string {
  return (
    DEVICES[`${hex4(f.vendorId)}:${hex4(f.deviceId)}`] ??
    `device ${hex4(f.deviceId)}`
  );
}
export function className(f: PciFunction): string {
  return (
    SUBCLASSES[`${hex2(f.classCode)}:${hex2(f.subclass)}`] ??
    CLASSES[f.classCode] ??
    `class ${hex2(f.classCode)}`
  );
}
/** 0000:00:1f.2 */
export function address(f: PciFunction): string {
  return `${hex4(f.segment)}:${hex2(f.bus)}:${hex2(f.device)}.${f.fn}`;
}

/** ECAM: configuration space as memory, a 4 KiB page per function. */
export class EcamHost implements PciHost {
  constructor(
    readonly name: string,
    /** The CPU address of bus 0's (not busStart's) space. */
    readonly base: number,
    readonly segment: number,
    readonly busStart: number,
    readonly busEnd: number,
    readonly windows: PciWindow[] = [],
    readonly msi?: MsiController | null,
    private readonly route?: (device: number, pin: number) => Irq,
  ) {
    if (route !== undefined) this.intx = route;
  }
  intx?: (device: number, pin: number) => Irq;
  config(bus: number, device: number, fn: number): PciConfig | null {
    if (bus < this.busStart || bus > this.busEnd) return null;
    const cfg = new Phys(
      this.base + bus * 1048576 + device * 32768 + fn * 4096,
      4096,
      true,
    );
    return cfg.u16(0) === 0xffff ? null : cfg;
  }
}

// Writes all ones to a BAR to learn its size (decoding off meanwhile), then
// puts it back.
function sizeBar(cfg: PciConfig, off: number, mask: number): number {
  const old = cfg.u32(off);
  cfg.w32(off, 0xffffffff);
  const probe = cfg.u32(off);
  cfg.w32(off, old);
  return probe & mask;
}

function readBars(cfg: PciConfig, count: number): Bar[] {
  const bars: Bar[] = [];
  const command = cfg.u16(4);
  cfg.w16(4, command & ~3); // I/O and memory decoding off while sizing
  for (let i = 0; i < count; i++) {
    const off = 0x10 + i * 4;
    const raw = cfg.u32(off);
    if (bit(raw, 0)) {
      const probe = sizeBar(cfg, off, 0xfffffffc) & 0xffff;
      if (probe !== 0)
        bars.push({
          index: i,
          kind: "io",
          address: (raw & 0xfffc) >>> 0,
          size: (~probe & 0xffff) + 1,
          is64: false,
          prefetchable: false,
        });
      continue;
    }
    const is64 = ((raw >>> 1) & 3) === 2;
    const prefetchable = bit(raw, 3);
    const lo = sizeBar(cfg, off, 0xfffffff0) >>> 0;
    let address = (raw & 0xfffffff0) >>> 0;
    let size = 0;
    if (is64 && i + 1 < count) {
      const hiAddr = cfg.u32(off + 4);
      const hi = sizeBar(cfg, off + 4, 0xffffffff) >>> 0;
      address += hiAddr * 4294967296;
      // The size is the lowest set bit of the 64-bit mask.
      if (lo !== 0) size = (~lo >>> 0) + 1;
      else if (hi !== 0) size = ((~hi >>> 0) + 1) * 4294967296;
      i++;
    } else if (lo !== 0) {
      size = (~lo >>> 0) + 1;
    }
    if (size !== 0)
      bars.push({
        index: is64 ? i - 1 : i,
        kind: "memory",
        address,
        size,
        is64,
        prefetchable,
      });
  }
  cfg.w16(4, command);
  return bars;
}

function readCapabilities(cfg: PciConfig): Capability[] {
  const caps: Capability[] = [];
  if (!bit(cfg.u16(6), 4)) return caps; // status: no capability list
  let off = cfg.u8(0x34) & 0xfc;
  for (let guard = 0; off !== 0 && guard < 48; guard++) {
    const id = cfg.u8(off);
    caps.push({
      id,
      offset: off,
      name: CAPABILITIES[id] ?? `capability ${hex2(id)}`,
    });
    off = cfg.u8(off + 1) & 0xfc;
  }
  return caps;
}

function readFunction(
  cfg: PciConfig,
  host: PciHost,
  upstream: PciFunction | null,
  bus: number,
  device: number,
  fn: number,
): PciFunction {
  const headerType = cfg.u8(0x0e) & 0x7f;
  const bridge = headerType === 1;
  return {
    segment: host.segment,
    bus,
    device,
    fn,
    vendorId: cfg.u16(0),
    deviceId: cfg.u16(2),
    classCode: cfg.u8(0x0b),
    subclass: cfg.u8(0x0a),
    progIf: cfg.u8(0x09),
    revision: cfg.u8(0x08),
    headerType,
    subsystemVendor: headerType === 0 ? cfg.u16(0x2c) : 0,
    subsystemId: headerType === 0 ? cfg.u16(0x2e) : 0,
    bars: headerType === 2 ? [] : readBars(cfg, bridge ? 2 : 6),
    capabilities: readCapabilities(cfg),
    interruptPin: cfg.u8(0x3d),
    interruptLine: cfg.u8(0x3c),
    secondaryBus: bridge ? cfg.u8(0x19) : null,
    subordinateBus: bridge ? cfg.u8(0x1a) : null,
    config: cfg,
    host,
    upstream,
  };
}

// The command register's bits drivers set.
export const COMMAND_IO = 0x1;
export const COMMAND_MEMORY = 0x2;
export const COMMAND_BUS_MASTER = 0x4;
export const COMMAND_INTX_DISABLE = 0x400;

/** Sets then clears bits of `f`'s command register; what it was before. Nothing is written if that changes nothing. */
export function pciCommand(f: PciFunction, set: number, clear = 0): number {
  const old = f.config.u16(4);
  const now = (old | set) & ~clear & 0xffff;
  if (now !== old) f.config.w16(4, now);
  return old;
}

/** `f`'s first capability with ID `id` (CAP_MSI, CAP_MSIX, ...), or null. */
export function findCapability(f: PciFunction, id: number): Capability | null {
  return f.capabilities.find((c) => c.id === id) ?? null;
}

export const CAP_MSI = 0x05;
export const CAP_PCIE = 0x10;
export const CAP_MSIX = 0x11;

/** BAR number `index` of `f` (a 64-bit BAR has its lower number), or null if it has none there. */
export function pciBar(f: PciFunction, index: number): Bar | null {
  return f.bars.find((b) => b.index === index) ?? null;
}

// ---------------------------------------------------------------- enumeration

const all: PciFunction[] = [];
let acpiDone = false;

/**
 * Every function behind `host`, buses walked from its first. When it has
 * windows, bridges get bus numbers and everything its BARs and windows
 * (assign) as they're found; otherwise what the firmware set stays.
 */
export function enumerateHost(host: PciHost): PciFunction[] {
  const list: PciFunction[] = [];
  const assigning = host.windows.length > 0;
  let lastBus = host.busStart;
  const seen = new Set<number>();
  const scanBus = (bus: number, upstream: PciFunction | null): void => {
    if (seen.has(bus) || bus > host.busEnd) return;
    seen.add(bus);
    for (let dev = 0; dev < 32; dev++) {
      const first = host.config(bus, dev, 0);
      if (first === null) continue;
      const fns = bit(first.u8(0x0e), 7) ? 8 : 1; // multi-function
      for (let fn = 0; fn < fns; fn++) {
        const cfg = fn === 0 ? first : host.config(bus, dev, fn);
        if (cfg === null) continue;
        if (assigning && (cfg.u8(0x0e) & 0x7f) === 1) {
          // A bridge: the next bus number, everything up to the end behind it while its subtree is walked.
          lastBus++;
          cfg.w8(0x18, bus);
          cfg.w8(0x19, lastBus);
          cfg.w8(0x1a, host.busEnd);
        }
        const f = readFunction(cfg, host, upstream, bus, dev, fn);
        list.push(f);
        if (f.secondaryBus !== null && f.secondaryBus > bus) {
          scanBus(f.secondaryBus, f);
          if (assigning) {
            cfg.w8(0x1a, lastBus);
            f.subordinateBus = lastBus;
          }
        }
      }
    }
  };
  scanBus(host.busStart, null);
  if (assigning) assign(host, list);
  all.push(...list);
  return list;
}

/** ACPI's hosts: one ECAM host per MCFG range (firmware assigned their BARs). */
export function acpiHosts(): PciHost[] {
  const a = acpi();
  return (a ? a.ecam : []).map(
    (r) =>
      new EcamHost(
        `ECAM ${hex(r.base)}`,
        r.base,
        r.segment,
        r.startBus,
        r.endBus,
      ),
  );
}

/** Every PCI function found so far: ACPI's hosts' (enumerated on first call), then those host drivers added. */
export function pciDevices(): PciFunction[] {
  if (!acpiDone) {
    acpiDone = true;
    for (const h of acpiHosts()) enumerateHost(h);
  }
  return all;
}

/**
 * INTx pin `pin` (1-4) of `f` as its host routes it: swizzled through the
 * bridges up to the root bus (pin + device, mod 4, at each), then the
 * host's map. Null if the host leaves it to the firmware's tables.
 */
export function hostIntx(f: PciFunction, pin: number): Irq | null {
  if (f.host.intx === undefined) return null;
  let p = pin - 1;
  let dev = f.device;
  for (let up = f.upstream; up !== null; up = up.upstream) {
    p = (p + dev) % 4;
    dev = up.device;
  }
  return f.host.intx(dev, p);
}

// ---------------------------------------------------------------- assigning BARs and windows
//
// For hosts no firmware set up: each bus's needs are summed bottom-up (a
// bridge's memory window in 1 MiB units, its I/O window in 4 KiB), then
// handed out top-down, biggest alignment first. Memory goes in the 32-bit
// window (a prefetchable BAR may sit in a non-prefetchable window); a
// 64-bit BAR on the root bus that doesn't fit there goes in the 64-bit
// one. Bridges forward memory and I/O, and master; endpoints are their
// drivers' to enable (pciEnable, before touching their BARs).

const MB = 1048576;
const alignUp = (v: number, a: number): number => Math.ceil(v / a) * a;

type Need = {
  size: number;
  align: number;
  place: (busAddr: number) => void;
  is64: boolean;
};

function needs(
  fns: PciFunction[],
  bus: number,
  kind: "memory" | "io",
  place: (f: PciFunction, b: Bar | null, busAddr: number) => void,
): Need[] {
  const out: Need[] = [];
  for (const f of fns) {
    if (f.bus !== bus) continue;
    for (const b of f.bars)
      if (b.kind === kind)
        out.push({
          size: b.size,
          align: b.size,
          is64: b.is64,
          place: (a) => place(f, b, a),
        });
    if (f.secondaryBus !== null) {
      const unit = kind === "memory" ? MB : 4096;
      const inner = needs(fns, f.secondaryBus, kind, place);
      const size = alignUp(packed(inner), unit);
      if (size > 0) {
        out.push({
          size,
          // As aligned as the most aligned thing behind it, so they pack the same inside.
          align: Math.max(unit, inner.length ? inner[0].align : 0),
          is64: false,
          place: (a) => {
            place(f, null, a);
            pack(inner, a);
            setWindow(f, kind, a, size);
          },
        });
      } else setWindow(f, kind, 0, 0);
    }
  }
  return out.sort((x, y) => y.align - x.align);
}

// The space `list` takes packed in order from `base` (each aligned).
function packed(list: Need[], base = 0): number {
  let at = base;
  for (const n of list) at = alignUp(at, n.align) + n.size;
  return at - base;
}
function pack(list: Need[], base: number): void {
  let at = base;
  for (const n of list) {
    at = alignUp(at, n.align);
    n.place(at);
    at += n.size;
  }
}

function setWindow(
  f: PciFunction,
  kind: "memory" | "io",
  base: number,
  size: number,
): void {
  const c = f.config;
  if (kind === "memory") {
    // Base > limit: closed. The prefetchable window stays closed.
    if (size === 0) {
      c.w16(0x20, 0xfff0);
      c.w16(0x22, 0);
    } else {
      c.w16(0x20, Math.floor(base / MB) << 4);
      c.w16(0x22, Math.floor((base + size - 1) / MB) << 4);
    }
    c.w16(0x24, 0xfff0);
    c.w16(0x26, 0);
    c.w32(0x28, 0);
    c.w32(0x2c, 0);
  } else if (size === 0) {
    c.w8(0x1c, 0xf0);
    c.w8(0x1d, 0);
  } else {
    c.w8(0x1c, (base >>> 8) & 0xf0);
    c.w8(0x1d, ((base + size - 1) >>> 8) & 0xf0);
    c.w16(0x30, base >>> 16);
    c.w16(0x32, (base + size - 1) >>> 16);
  }
  c.w16(4, c.u16(4) | 0x7); // I/O, memory, bus master: forward and pass DMA up
}

function assign(host: PciHost, fns: PciFunction[]): void {
  const problems: string[] = [];
  const toCpu = (w: PciWindow, busAddr: number): number =>
    w.cpuBase + (busAddr - w.pciBase);
  for (const kind of ["memory", "io"] as const) {
    const windows = host.windows.filter((w) =>
      kind === "io" ? w.kind === "io" : w.kind !== "io",
    );
    let window: PciWindow | null = null;
    const place = (f: PciFunction, b: Bar | null, busAddr: number): void => {
      if (b === null || window === null) return;
      const c = f.config;
      const off = 0x10 + b.index * 4;
      c.w32(
        off,
        (c.u32(off) & (kind === "io" ? 0x3 : 0xf)) | (busAddr % 4294967296),
      );
      if (b.is64) c.w32(off + 4, Math.floor(busAddr / 4294967296));
      // Drivers map the CPU's address; an I/O BAR keeps its port number.
      b.address = kind === "io" ? busAddr : toCpu(window, busAddr);
    };
    const list = needs(fns, host.busStart, kind, place);
    const w32 = windows.find((w) => w.kind !== "mem64") ?? null;
    const w64 = windows.find((w) => w.kind === "mem64") ?? null;
    const low: Need[] = [];
    const high: Need[] = [];
    for (const n of list) {
      if (w32 !== null && packed(low.concat([n]), w32.pciBase) <= w32.size)
        low.push(n);
      else if (
        n.is64 &&
        w64 !== null &&
        packed(high.concat([n]), w64.pciBase) <= w64.size
      )
        high.push(n);
      else
        problems.push(
          `${kind === "io" ? "I/O" : "memory"} of ${n.size} bytes doesn't fit`,
        );
    }
    if (w32 !== null) {
      window = w32;
      pack(low, w32.pciBase);
    }
    if (w64 !== null) {
      window = w64;
      pack(high, w64.pciBase);
    }
  }
  for (const p of problems) print(`pci ${host.name}: ${p}`);
}

/** A line per function, lspci style. */
export function describePci(f: PciFunction): string {
  return `${address(f).slice(5)} ${className(f)}: ${vendorName(f.vendorId)} ${deviceName(f)}`;
}

/** BARs, briefly: "mem 0xfebd0000 (4 KiB), io 0xc000 (32)". */
export function describeBars(f: PciFunction): string {
  return f.bars
    .map((b) => {
      const size =
        b.size >= 1048576
          ? `${b.size / 1048576} MiB`
          : b.size >= 1024
            ? `${b.size / 1024} KiB`
            : `${b.size}`;
      return `${b.kind === "io" ? "io" : b.is64 ? "mem64" : "mem"} ${hex(b.address)} (${size}${b.prefetchable ? ", prefetchable" : ""})`;
    })
    .join(", ");
}
