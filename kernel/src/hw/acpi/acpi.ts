// ACPI tables: from the RSDP (Limine finds it) through the XSDT (or RSDT)
// to the tables the kernel uses: the MADT (interrupt controllers and how ISA
// IRQs map onto them), MCFG (where PCI configuration space is), FADT (power
// management and event registers, the DSDT) and HPET, which acpi.js's
// parsers read, put in the forms the kernel uses. The DSDT and SSDTs are
// AML, which acpi.js runs (src/hw/acpi/aml.ts).
import { acpiRsdp } from "jsos:intrinsics";
import {
  SPACE_IO,
  SPACE_MEMORY,
  parseFadt,
  parseHpet,
  parseMadt,
  parseMcfg,
  parseRsdp,
  rootTables,
} from "acpi.js";
import type { IntiFlags, Madt as AcpiMadt, Register } from "acpi.js";
import { Phys, hex } from "@/hw/io";

/** Every table's common header. */
export type TableHeader = {
  signature: string;
  address: number;
  length: number;
  revision: number;
  oem: string;
  oemTable: string;
  oemRevision: number;
  /** The tool that made it (ASL compiler's ID and revision). */
  creator: string;
  creatorRevision: number;
  /** The bytes sum to 0 mod 256, as they must. */
  checksumOk: boolean;
};

export type LocalApic = {
  uid: number;
  apicId: number;
  enabled: boolean;
  onlineCapable: boolean;
};
export type IoApic = { id: number; address: number; gsiBase: number };
export type Polarity = "high" | "low";
export type Trigger = "edge" | "level";
/** An Interrupt Source Override: ISA IRQ `source` arrives on `gsi`, not on the GSI of the same number. */
export type Override = {
  source: number;
  gsi: number;
  polarity: Polarity;
  trigger: Trigger;
};
export type NmiSource = { gsi: number; polarity: Polarity; trigger: Trigger };
/** Which LINT pin of which LAPIC (uid 0xff: all of them) is wired to NMI. */
export type LapicNmi = {
  uid: number;
  lint: number;
  polarity: Polarity;
  trigger: Trigger;
};

export type Madt = {
  lapicAddress: number;
  /** The machine has 8259 PICs too (they need masking before using the IOAPIC). */
  pcatCompat: boolean;
  cpus: LocalApic[];
  ioApics: IoApic[];
  overrides: Override[];
  nmiSources: NmiSource[];
  lapicNmis: LapicNmi[];
};

/** PCI Express enhanced configuration space for buses startBus..endBus of a segment. */
export type EcamRange = {
  base: number;
  segment: number;
  startBus: number;
  endBus: number;
};

/** An ACPI Generic Address Structure: a register in memory or I/O space. */
export type Gas = {
  space: "memory" | "io" | number;
  bitWidth: number;
  address: number;
};

export type Fadt = {
  sciIrq: number;
  smiCommand: number;
  acpiEnable: number;
  /** PM1 event blocks: status registers, then enable registers, each eventLength / 2 bytes. */
  pm1aEvent: Gas | null;
  pm1bEvent: Gas | null;
  pm1EventLength: number;
  pm1aControl: Gas | null;
  pm1bControl: Gas | null;
  /** General-purpose event blocks: status bytes, then as many enable bytes. GPE1's numbers start at gpe1Base. */
  gpe0: Gas | null;
  gpe0Length: number;
  gpe1: Gas | null;
  gpe1Length: number;
  gpe1Base: number;
  /** The power and sleep buttons are devices (PNP0C0C, PNP0C0E) that Notify, not fixed events. */
  powerButtonDevice: boolean;
  sleepButtonDevice: boolean;
  /** No PM1/GPE hardware at all (ACPI 5's hardware-reduced mode). */
  hardwareReduced: boolean;
  /** A hardware-reduced machine's sleep control and status registers (8 bits each). */
  sleepControl: Gas | null;
  sleepStatus: Gas | null;
  pmTimer: number;
  /** IAPC_BOOT_ARCH: legacy devices (ISA), an 8042 keyboard controller. */
  legacyDevices: boolean;
  has8042: boolean;
  century: number;
  resetRegister: Gas | null;
  resetValue: number;
  dsdt: number;
  /** The FACS's address (the 32-bit one if there are both, as uACPI takes it), or 0. */
  facs: number;
};

/** The FACS, which has no common header: its length and version. */
export type Facs = { address: number; length: number; version: number };

export type Acpi = {
  rsdp: number;
  revision: number;
  oem: string;
  /** "XSDT" or "RSDT": where the table list came from. */
  root: string;
  rootHeader: TableHeader;
  tables: TableHeader[];
  facs: Facs | null;
  madt: Madt | null;
  ecam: EcamRange[];
  fadt: Fadt | null;
  hpet: number | null;
};

/** The longest a table is taken to be: past it, its length is garbage. */
const MAX_TABLE = 16 << 20;

function header(address: number): TableHeader {
  const head = new Phys(address, 36);
  const length = head.u32(4);
  const signature = head.ascii(0, 4);
  // A length that can't be is a table that isn't one (a bad pointer):
  // only its header is mapped.
  const ids = {
    revision: head.u8(8),
    oem: head.ascii(10, 6),
    oemTable: head.ascii(16, 8),
    oemRevision: head.u32(24),
    creator: head.ascii(28, 4),
    creatorRevision: head.u32(32),
  };
  if (length < 36 || length > MAX_TABLE)
    return { signature, address, length: 36, ...ids, checksumOk: false };
  const t = new Phys(address, length);
  return {
    signature,
    address,
    length,
    ...ids,
    checksumOk: t.sum(0, length) === 0,
  };
}

/** A table's bytes, copied. */
export function tableBytes(h: TableHeader): Uint8Array {
  const p = new Phys(h.address, h.length);
  const bytes = new Uint8Array(h.length);
  for (let i = 0; i < h.length; i++) bytes[i] = p.u8(i);
  return bytes;
}

// An MPS INTI flags field's "conforms to the bus" is ISA's: active high,
// edge.
function polarity(p: IntiFlags["polarity"]): Polarity {
  return p === "low" ? "low" : "high";
}
function trigger(t: IntiFlags["trigger"]): Trigger {
  return t === "level" ? "level" : "edge";
}

function madtOf(m: AcpiMadt): Madt {
  return {
    lapicAddress: m.localApicAddress,
    pcatCompat: m.pcatCompat,
    cpus: m.cpus.map((c) => ({
      uid: c.uid,
      apicId: c.id,
      enabled: c.enabled,
      onlineCapable: c.onlineCapable,
    })),
    ioApics: m.ioApics,
    overrides: m.overrides.map((o) => ({
      source: o.source,
      gsi: o.gsi,
      polarity: polarity(o.polarity),
      trigger: trigger(o.trigger),
    })),
    nmiSources: m.nmiSources.map((n) => ({
      gsi: n.gsi,
      polarity: polarity(n.polarity),
      trigger: trigger(n.trigger),
    })),
    // An x2APIC's NMI entry says "all" with 0xFFFFFFFF.
    lapicNmis: m.localNmis.map((n) => ({
      uid: n.uid === 0xffffffff ? 0xff : n.uid,
      lint: n.lint,
      polarity: polarity(n.polarity),
      trigger: trigger(n.trigger),
    })),
  };
}

function gas(r: Register | null): Gas | null {
  if (r === null) return null;
  return {
    space:
      r.space === SPACE_MEMORY
        ? "memory"
        : r.space === SPACE_IO
          ? "io"
          : r.space,
    bitWidth: r.bitWidth,
    address: r.address,
  };
}

/**
 * acpi.js's FADT (which takes the X_ registers or the 32-bit ports as
 * uACPI does, and ignores IAPC_BOOT_ARCH where it's reserved), with the
 * block lengths as the FADT gives them: GPE blocks' are the 32-bit
 * fields' always, as Linux and uACPI take them.
 */
function fadtOf(bytes: Uint8Array): Fadt {
  const f = parseFadt(bytes);
  const u8 = (o: number) => (o < bytes.length ? bytes[o] : 0);
  const gpe0Length = u8(92);
  const gpe1Length = u8(93);
  return {
    sciIrq: f.sciInterrupt,
    smiCommand: f.smiCommand,
    acpiEnable: f.acpiEnable,
    pm1aEvent: gas(f.pm1aEvent),
    pm1bEvent: gas(f.pm1bEvent),
    pm1EventLength: u8(88),
    pm1aControl: gas(f.pm1aControl),
    pm1bControl: gas(f.pm1bControl),
    gpe0: gpe0Length ? gas(f.gpe0) : null,
    gpe0Length,
    gpe1: gpe1Length ? gas(f.gpe1) : null,
    gpe1Length,
    gpe1Base: f.gpe1Base,
    powerButtonDevice: f.powerButtonDevice,
    sleepButtonDevice: f.sleepButtonDevice,
    hardwareReduced: f.hardwareReduced,
    sleepControl: gas(f.sleepControl),
    sleepStatus: gas(f.sleepStatus),
    pmTimer: f.pmTimer === null ? 0 : f.pmTimer.address,
    legacyDevices: f.legacyDevices,
    has8042: f.has8042,
    century: f.century,
    resetRegister: gas(f.resetRegister),
    resetValue: f.resetValue,
    dsdt: f.dsdt,
    facs: f.facs,
  };
}

let cached: Acpi | null | undefined;

/** The machine's ACPI tables (parsed once, by acpi.js), or null without ACPI. */
export function acpi(): Acpi | null {
  if (cached !== undefined) return cached;
  cached = null;
  const rsdpAddr = acpiRsdp();
  if (rsdpAddr === 0) return null;
  const p = new Phys(rsdpAddr, 36);
  const raw = new Uint8Array(36);
  for (let i = 0; i < 36; i++) raw[i] = p.u8(i);
  const rsdp = parseRsdp(raw);
  if (rsdp === null || !rsdp.checksumOk) return null;
  const root = header(rsdp.xsdt !== 0 ? rsdp.xsdt : rsdp.rsdt);
  const tables = root.checksumOk
    ? rootTables(tableBytes(root)).map(header)
    : [];
  const find = (sig: string): TableHeader | null => {
    for (const t of tables) if (t.signature === sig && t.checksumOk) return t;
    return null;
  };
  const madt = find("APIC");
  const mcfg = find("MCFG");
  const facp = find("FACP");
  const hpet = find("HPET");
  const fadt = facp ? fadtOf(tableBytes(facp)) : null;
  if (fadt && fadt.dsdt !== 0) tables.push(header(fadt.dsdt));
  const hpetBase = hpet ? parseHpet(tableBytes(hpet)).base : null;
  let facs: Facs | null = null;
  if (fadt && fadt.facs !== 0) {
    const f = new Phys(fadt.facs, 33);
    if (f.ascii(0, 4) === "FACS")
      facs = { address: fadt.facs, length: f.u32(4), version: f.u8(32) };
  }
  cached = {
    rsdp: rsdpAddr,
    revision: rsdp.revision,
    oem: rsdp.oemId.trimEnd(),
    root: root.signature,
    rootHeader: root,
    tables,
    facs,
    madt: madt ? madtOf(parseMadt(tableBytes(madt))) : null,
    ecam: mcfg ? parseMcfg(tableBytes(mcfg)) : [],
    fadt,
    hpet: hpetBase === null ? null : hpetBase.address,
  };
  return cached;
}

function pad(s: string, n: number): string {
  while (s.length < n) s += " ";
  return s;
}

/** A hex number of `n` digits, upper case, without 0x (as Linux prints tables). */
function hexDigits(v: number, n: number): string {
  return hex(v, n).slice(2).toUpperCase();
}

/** A table as Linux lists it: signature, address, length, and who made it. */
function tableLine(t: TableHeader): string {
  return `ACPI: ${pad(t.signature, 4)} 0x${hexDigits(t.address, 16)} ${hexDigits(t.length, 6)} (v${hexDigits(t.revision, 2)} ${pad(t.oem, 6)} ${pad(t.oemTable, 8)} ${hexDigits(t.oemRevision, 8)} ${pad(t.creator, 4)} ${hexDigits(t.creatorRevision, 8)})${t.checksumOk ? "" : " bad checksum"}`;
}

function gasText(g: Gas | null): string {
  return g === null
    ? "none"
    : `${typeof g.space === "number" ? `space ${g.space}` : g.space} ${hex(g.address)}`;
}

/** What ACPI says, a line per thing, for the boot log. */
export function describeAcpi(a: Acpi): string[] {
  const lines = [
    `ACPI ${a.revision >= 2 ? "2+" : "1"} (${a.oem}), ${a.root}: ${a.tables.map((t) => t.signature + (t.checksumOk ? "" : "!")).join(" ")}`,
    `ACPI: RSDP 0x${hexDigits(a.rsdp, 16)} ${hexDigits(a.revision >= 2 ? 36 : 20, 6)} (v${hexDigits(a.revision, 2)} ${a.oem})`,
    tableLine(a.rootHeader),
  ];
  for (const t of a.tables) {
    lines.push(tableLine(t));
    if (t.signature === "FACP" && a.facs !== null)
      lines.push(
        `ACPI: FACS 0x${hexDigits(a.facs.address, 16)} ${hexDigits(a.facs.length, 6)} (v${hexDigits(a.facs.version, 2)})`,
      );
  }
  const m = a.madt;
  if (m) {
    const cpus = m.cpus.filter((c) => c.enabled).map((c) => c.apicId);
    const hotplug = m.cpus.filter((c) => !c.enabled && c.onlineCapable).length;
    lines.push(
      `MADT: LAPIC at ${hex(m.lapicAddress)}, CPUs (APIC IDs) ${cpus.join(", ")}${hotplug ? ` (${hotplug} more can be brought online)` : ""}${m.pcatCompat ? ", 8259 PICs" : ""}`,
    );
    for (const io of m.ioApics)
      lines.push(
        `MADT: IOAPIC ${io.id} at ${hex(io.address)}, GSIs from ${io.gsiBase}`,
      );
    const isos = m.overrides.map(
      (o) =>
        `IRQ ${o.source} -> GSI ${o.gsi}${o.polarity === "low" || o.trigger === "level" ? ` (${o.polarity}, ${o.trigger})` : ""}`,
    );
    if (isos.length) lines.push(`MADT: overrides ${isos.join(", ")}`);
    const nmis = m.lapicNmis.map(
      (n) =>
        `LINT${n.lint} of ${n.uid === 0xff ? "every CPU" : "CPU " + n.uid}`,
    );
    if (nmis.length) lines.push(`MADT: NMI on ${nmis.join(", ")}`);
  }
  for (const e of a.ecam)
    lines.push(
      `MCFG: ECAM at ${hex(e.base)}, segment ${e.segment}, buses ${e.startBus}-${e.endBus}`,
    );
  const f = a.fadt;
  if (f) {
    const pm1 = f.pm1aControl
      ? `${f.pm1aControl.space} ${hex(f.pm1aControl.address)}`
      : "none";
    const gpes =
      (f.gpe0 ? f.gpe0Length * 4 : 0) + (f.gpe1 ? f.gpe1Length * 4 : 0);
    lines.push(
      `FADT: SCI IRQ ${f.sciIrq}, PM1a control ${pm1}, ${gpes} GPEs${f.has8042 ? ", 8042" : ""}${f.resetRegister ? ", reset register" : ""}`,
    );
    if (f.hardwareReduced)
      lines.push(
        `FADT: hardware-reduced, sleep control ${gasText(f.sleepControl)}, status ${gasText(f.sleepStatus)}`,
      );
    else {
      const blocks = [`PM1a event ${gasText(f.pm1aEvent)}`];
      if (f.pm1bEvent) blocks.push(`PM1b event ${gasText(f.pm1bEvent)}`);
      if (f.pm1bControl) blocks.push(`PM1b control ${gasText(f.pm1bControl)}`);
      if (f.gpe0)
        blocks.push(`GPE0 ${gasText(f.gpe0)} (${f.gpe0Length} bytes)`);
      if (f.gpe1)
        blocks.push(
          `GPE1 ${gasText(f.gpe1)} (${f.gpe1Length} bytes, from ${f.gpe1Base})`,
        );
      if (f.pmTimer) blocks.push(`PM timer ${hex(f.pmTimer)}`);
      lines.push(`FADT: ${blocks.join(", ")}`);
    }
    const more: string[] = [];
    if (f.smiCommand)
      more.push(
        `SMI command ${hex(f.smiCommand)} (enable ${hex(f.acpiEnable)})`,
      );
    more.push(
      `power button ${f.powerButtonDevice ? "a device" : "fixed"}, sleep button ${f.sleepButtonDevice ? "a device" : "fixed"}`,
    );
    if (f.resetRegister)
      more.push(`reset ${gasText(f.resetRegister)} <- ${hex(f.resetValue)}`);
    if (f.century) more.push(`RTC century at CMOS ${hex(f.century)}`);
    if (f.legacyDevices) more.push("legacy devices");
    lines.push(`FADT: ${more.join(", ")}`);
  }
  if (a.hpet !== null) lines.push(`HPET at ${hex(a.hpet)}`);
  return lines;
}
