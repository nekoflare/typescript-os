// ACPI tables: from the RSDP (Limine finds it) through the XSDT (or RSDT)
// to the tables the kernel uses: the MADT (interrupt controllers and how ISA
// IRQs map onto them), MCFG (where PCI configuration space is), FADT (power
// management registers, the DSDT) and HPET. No AML interpreter: the one
// thing wanted from the DSDT, \_S5's sleep type (to power off), comes from a
// byte scan, as most hobby kernels do it.
import { acpiRsdp } from "jsos:intrinsics";
import { Phys, bit, hex } from "./io";

/** Every table's common header. */
export type TableHeader = {
  signature: string;
  address: number;
  length: number;
  revision: number;
  oem: string;
  oemTable: string;
  /** The bytes sum to 0 mod 256, as they must. */
  checksumOk: boolean;
};

export type LocalApic = { uid: number; apicId: number; enabled: boolean; onlineCapable: boolean };
export type IoApic = { id: number; address: number; gsiBase: number };
export type Polarity = "high" | "low";
export type Trigger = "edge" | "level";
/** An Interrupt Source Override: ISA IRQ `source` arrives on `gsi`, not on the GSI of the same number. */
export type Override = { source: number; gsi: number; polarity: Polarity; trigger: Trigger };
export type NmiSource = { gsi: number; polarity: Polarity; trigger: Trigger };
/** Which LINT pin of which LAPIC (uid 0xff: all of them) is wired to NMI. */
export type LapicNmi = { uid: number; lint: number; polarity: Polarity; trigger: Trigger };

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
export type EcamRange = { base: number; segment: number; startBus: number; endBus: number };

/** An ACPI Generic Address Structure: a register in memory or I/O space. */
export type Gas = { space: "memory" | "io" | number; bitWidth: number; address: number };

export type Fadt = {
  sciIrq: number;
  smiCommand: number;
  acpiEnable: number;
  pm1aControl: Gas | null;
  pm1bControl: Gas | null;
  pmTimer: number;
  /** IAPC_BOOT_ARCH: legacy devices (ISA), an 8042 keyboard controller. */
  legacyDevices: boolean;
  has8042: boolean;
  century: number;
  resetRegister: Gas | null;
  resetValue: number;
  dsdt: number;
};

export type Acpi = {
  revision: number;
  oem: string;
  /** "XSDT" or "RSDT": where the table list came from. */
  root: string;
  tables: TableHeader[];
  madt: Madt | null;
  ecam: EcamRange[];
  fadt: Fadt | null;
  hpet: number | null;
  /** \_S5's SLP_TYPa and SLP_TYPb, for PM1 control. */
  s5: [number, number] | null;
};

function header(address: number): TableHeader {
  const head = new Phys(address, 36);
  const length = head.u32(4);
  const t = new Phys(address, length);
  return {
    signature: t.ascii(0, 4),
    address,
    length,
    revision: t.u8(8),
    oem: t.ascii(10, 6),
    oemTable: t.ascii(16, 8),
    checksumOk: t.sum(0, length) === 0,
  };
}

// MPS INTI flags (ISOs, NMI entries): 2 bits polarity, 2 bits trigger; 0
// "conforms to the bus", which for ISA is active high, edge.
function polarity(flags: number): Polarity {
  return (flags & 3) === 3 ? "low" : "high";
}
function trigger(flags: number): Trigger {
  return ((flags >> 2) & 3) === 3 ? "level" : "edge";
}

function parseMadt(h: TableHeader): Madt {
  const t = new Phys(h.address, h.length);
  const madt: Madt = {
    lapicAddress: t.u32(36),
    pcatCompat: bit(t.u32(40), 0),
    cpus: [],
    ioApics: [],
    overrides: [],
    nmiSources: [],
    lapicNmis: [],
  };
  for (let off = 44; off + 2 <= h.length; ) {
    const type = t.u8(off);
    const len = t.u8(off + 1);
    if (len < 2) break;
    switch (type) {
      case 0: {
        const flags = t.u32(off + 4);
        madt.cpus.push({ uid: t.u8(off + 2), apicId: t.u8(off + 3), enabled: bit(flags, 0), onlineCapable: bit(flags, 1) });
        break;
      }
      case 1:
        madt.ioApics.push({ id: t.u8(off + 2), address: t.u32(off + 4), gsiBase: t.u32(off + 8) });
        break;
      case 2: {
        const flags = t.u16(off + 8);
        madt.overrides.push({ source: t.u8(off + 3), gsi: t.u32(off + 4), polarity: polarity(flags), trigger: trigger(flags) });
        break;
      }
      case 3: {
        const flags = t.u16(off + 2);
        madt.nmiSources.push({ gsi: t.u32(off + 4), polarity: polarity(flags), trigger: trigger(flags) });
        break;
      }
      case 4: {
        const flags = t.u16(off + 3);
        madt.lapicNmis.push({ uid: t.u8(off + 2), lint: t.u8(off + 5), polarity: polarity(flags), trigger: trigger(flags) });
        break;
      }
      case 5:
        madt.lapicAddress = t.u64(off + 4);
        break;
      case 9: {
        const flags = t.u32(off + 8);
        madt.cpus.push({ uid: t.u32(off + 12), apicId: t.u32(off + 4), enabled: bit(flags, 0), onlineCapable: bit(flags, 1) });
        break;
      }
    }
    off += len;
  }
  return madt;
}

function parseMcfg(h: TableHeader): EcamRange[] {
  const t = new Phys(h.address, h.length);
  const ranges: EcamRange[] = [];
  for (let off = 44; off + 16 <= h.length; off += 16) {
    ranges.push({ base: t.u64(off), segment: t.u16(off + 8), startBus: t.u8(off + 10), endBus: t.u8(off + 11) });
  }
  return ranges;
}

function gas(t: Phys, off: number): Gas | null {
  const address = t.u64(off + 4);
  if (address === 0) return null;
  const id = t.u8(off);
  return { space: id === 0 ? "memory" : id === 1 ? "io" : id, bitWidth: t.u8(off + 1), address };
}

function parseFadt(h: TableHeader): Fadt {
  const t = new Phys(h.address, h.length);
  const has = (off: number, n: number) => off + n <= h.length;
  const ioBlock = (off: number): Gas | null => {
    const port = t.u32(off);
    return port === 0 ? null : { space: "io", bitWidth: 16, address: port };
  };
  // The 64-bit X_ fields (ACPI 2+) win over the 32-bit ones when present.
  const pick = (xoff: number, off: number): Gas | null => (has(xoff, 12) ? gas(t, xoff) : null) ?? ioBlock(off);
  const bootArch = has(109, 2) ? t.u16(109) : 0;
  const xdsdt = has(140, 8) ? t.u64(140) : 0;
  return {
    sciIrq: t.u16(46),
    smiCommand: t.u32(48),
    acpiEnable: t.u8(52),
    pm1aControl: pick(172, 64),
    pm1bControl: pick(184, 68),
    pmTimer: t.u32(76),
    legacyDevices: bit(bootArch, 0),
    has8042: bit(bootArch, 1),
    century: t.u8(108),
    resetRegister: has(116, 12) && bit(t.u32(112), 10) ? gas(t, 116) : null,
    resetValue: has(128, 1) ? t.u8(128) : 0,
    dsdt: xdsdt !== 0 ? xdsdt : t.u32(40),
  };
}

// An AML integer constant at `off`: ZeroOp, OneOp, or BytePrefix and a byte.
function amlByte(t: Phys, off: number): [number, number] {
  const op = t.u8(off);
  if (op === 0x0a) return [t.u8(off + 1), off + 2];
  return [op === 0x01 ? 1 : op === 0xff ? 0xff : op, off + 1];
}

/**
 * \_S5's SLP_TYPa/b from the DSDT: finds `Name (_S5, Package () {a, b, ...})`
 * (NameOp, "_S5_", PackageOp, PkgLength, NumElements, the integers).
 */
function findS5(dsdt: TableHeader): [number, number] | null {
  const t = new Phys(dsdt.address, dsdt.length);
  for (let i = 36; i + 8 < dsdt.length; i++) {
    if (t.u8(i) !== 0x5f || t.ascii(i, 4) !== "_S5_") continue;
    const before = t.u8(i - 1);
    if (before !== 0x08 && !(before === 0x5c && t.u8(i - 2) === 0x08)) continue; // NameOp [\]
    if (t.u8(i + 4) !== 0x12) continue; // PackageOp
    let off = i + 5;
    off += 1 + (t.u8(off) >> 6); // PkgLength: the lead byte says how many follow
    off += 1; // NumElements
    const [a, next] = amlByte(t, off);
    const [b] = amlByte(t, next);
    return [a, b];
  }
  return null;
}

let cached: Acpi | null | undefined;

/** The machine's ACPI tables (parsed once), or null without ACPI. */
export function acpi(): Acpi | null {
  if (cached !== undefined) return cached;
  cached = null;
  const rsdpAddr = acpiRsdp();
  if (rsdpAddr === 0) return null;
  const rsdp = new Phys(rsdpAddr, 36);
  if (rsdp.ascii(0, 8) !== "RSD PTR" || rsdp.sum(0, 20) !== 0) return null;
  const revision = rsdp.u8(15);
  const xsdt = revision >= 2 ? rsdp.u64(24) : 0;
  const root = header(xsdt !== 0 ? xsdt : rsdp.u32(16));
  const entrySize = xsdt !== 0 ? 8 : 4;
  const list = new Phys(root.address, root.length);
  const tables: TableHeader[] = [];
  for (let off = 36; off + entrySize <= root.length; off += entrySize) {
    tables.push(header(entrySize === 8 ? list.u64(off) : list.u32(off)));
  }
  const find = (sig: string): TableHeader | null => {
    for (const t of tables) if (t.signature === sig && t.checksumOk) return t;
    return null;
  };
  const madt = find("APIC");
  const mcfg = find("MCFG");
  const facp = find("FACP");
  const hpet = find("HPET");
  const fadt = facp ? parseFadt(facp) : null;
  let s5: [number, number] | null = null;
  if (fadt && fadt.dsdt !== 0) {
    const dsdt = header(fadt.dsdt);
    tables.push(dsdt);
    if (dsdt.checksumOk) s5 = findS5(dsdt);
  }
  cached = {
    revision,
    oem: rsdp.ascii(9, 6),
    root: root.signature,
    tables,
    madt: madt ? parseMadt(madt) : null,
    ecam: mcfg ? parseMcfg(mcfg) : [],
    fadt,
    hpet: hpet ? new Phys(hpet.address, hpet.length).u64(44) : null,
    s5,
  };
  return cached;
}

/** What ACPI says, a line per thing, for the boot log. */
export function describeAcpi(a: Acpi): string[] {
  const lines = [`ACPI ${a.revision >= 2 ? "2+" : "1"} (${a.oem}), ${a.root}: ${a.tables.map((t) => t.signature + (t.checksumOk ? "" : "!")).join(" ")}`];
  const m = a.madt;
  if (m) {
    const cpus = m.cpus.filter((c) => c.enabled).map((c) => c.apicId);
    lines.push(`MADT: LAPIC at ${hex(m.lapicAddress)}, CPUs (APIC IDs) ${cpus.join(", ")}${m.pcatCompat ? ", 8259 PICs" : ""}`);
    for (const io of m.ioApics) lines.push(`MADT: IOAPIC ${io.id} at ${hex(io.address)}, GSIs from ${io.gsiBase}`);
    const isos = m.overrides.map((o) => `IRQ ${o.source} -> GSI ${o.gsi}${o.polarity === "low" || o.trigger === "level" ? ` (${o.polarity}, ${o.trigger})` : ""}`);
    if (isos.length) lines.push(`MADT: overrides ${isos.join(", ")}`);
    const nmis = m.lapicNmis.map((n) => `LINT${n.lint} of ${n.uid === 0xff ? "every CPU" : "CPU " + n.uid}`);
    if (nmis.length) lines.push(`MADT: NMI on ${nmis.join(", ")}`);
  }
  for (const e of a.ecam) lines.push(`MCFG: ECAM at ${hex(e.base)}, segment ${e.segment}, buses ${e.startBus}-${e.endBus}`);
  const f = a.fadt;
  if (f) {
    const pm1 = f.pm1aControl ? `${f.pm1aControl.space} ${hex(f.pm1aControl.address)}` : "none";
    const s5 = a.s5 ? `, S5 sleep type ${a.s5[0]}` : "";
    lines.push(`FADT: SCI IRQ ${f.sciIrq}, PM1a control ${pm1}${s5}${f.has8042 ? ", 8042" : ""}${f.resetRegister ? ", reset register" : ""}`);
  }
  if (a.hpet !== null) lines.push(`HPET at ${hex(a.hpet)}`);
  return lines;
}
