// The static tables (ACPI 6.5, chapter 5): the RSDP, the RSDT or XSDT, the
// FADT (as uACPI reads it, with its fixes for firmware's), the FACS, the
// MADT (x86's APICs and Arm's GIC), MCFG, HPET and ECDT. Each parser takes
// a table's bytes, which aren't trusted: what's past the end of a table
// reads as 0, and an entry whose length is wrong ends the list.
import type { Register } from "./devices.js";

/** Reads a table's bytes: little-endian, 0 past `length`. */
class Bytes {
  readonly length: number;
  constructor(
    readonly b: Uint8Array,
    length = b.length,
  ) {
    this.length = Math.min(length, b.length);
  }
  u8(o: number): number {
    return o < this.length ? this.b[o] : 0;
  }
  u16(o: number): number {
    return this.u8(o) | (this.u8(o + 1) << 8);
  }
  u32(o: number): number {
    return (this.u16(o) | (this.u16(o + 2) << 16)) >>> 0;
  }
  /** Exact below 2^53. */
  u64(o: number): number {
    return this.u32(o + 4) * 2 ** 32 + this.u32(o);
  }
  text(o: number, n: number): string {
    let s = "";
    for (let i = 0; i < n; i++) {
      const c = this.u8(o + i);
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    return s;
  }
  /** The bytes from `o` to `o + n` sum to 0, mod 256. */
  sums(o: number, n: number): boolean {
    let s = 0;
    for (let i = 0; i < n; i++) s += this.u8(o + i);
    return (s & 0xff) === 0;
  }
  /** A Generic Address Structure at `o`; null if its address is 0. */
  gas(o: number): Register | null {
    const address = this.u64(o + 4);
    if (address === 0) return null;
    return {
      space: this.u8(o),
      bitWidth: this.u8(o + 1),
      bitOffset: this.u8(o + 2),
      accessSize: this.u8(o + 3),
      address,
    };
  }
}

/** Every table's header but the FACS's. */
export type TableHeader = {
  signature: string;
  /** What the header says: the table's bytes may be fewer. */
  length: number;
  revision: number;
  /** The table's bytes sum to 0, as they must. */
  checksumOk: boolean;
  oemId: string;
  oemTableId: string;
  oemRevision: number;
  creatorId: string;
  creatorRevision: number;
};

/** A table's header. Throws a RangeError if there are fewer than its 36 bytes. */
export function tableHeader(table: Uint8Array): TableHeader {
  if (table.length < 36) {
    throw new RangeError(`a table of ${table.length} bytes has no header`);
  }
  const t = new Bytes(table);
  const length = t.u32(4);
  return {
    signature: t.text(0, 4),
    length,
    revision: t.u8(8),
    checksumOk: length <= table.length && t.sums(0, length),
    oemId: t.text(10, 6),
    oemTableId: t.text(16, 8),
    oemRevision: t.u32(24),
    creatorId: t.text(28, 4),
    creatorRevision: t.u32(32),
  };
}

/** A table's bytes, to its header's length (or as many as there are). */
function body(table: Uint8Array): Bytes {
  const h = tableHeader(table);
  return new Bytes(table, h.length);
}

/** The RSDP: where the RSDT and XSDT are. */
export type Rsdp = {
  /** 0 for ACPI 1.0's (no XSDT), 2 for later ones. */
  revision: number;
  oemId: string;
  rsdt: number;
  /** 0 if there's none. */
  xsdt: number;
  /** Its first 20 bytes sum to 0, and (revision 2) all of them. */
  checksumOk: boolean;
};

/** The RSDP's bytes, read: null if they don't start with "RSD PTR ". */
export function parseRsdp(rsdp: Uint8Array): Rsdp | null {
  const t = new Bytes(rsdp);
  if (t.text(0, 8) !== "RSD PTR ") return null;
  const revision = t.u8(15);
  const length = revision >= 2 ? t.u32(20) : 20;
  return {
    revision,
    oemId: t.text(9, 6),
    rsdt: t.u32(16),
    xsdt: revision >= 2 ? t.u64(24) : 0,
    checksumOk:
      t.sums(0, 20) &&
      (revision < 2 || (length <= rsdp.length && t.sums(0, length))),
  };
}

/** The tables' addresses an RSDT (4 bytes each) or an XSDT (8) lists. */
export function rootTables(table: Uint8Array): number[] {
  const t = body(table);
  const sig = t.text(0, 4);
  const size = sig === "XSDT" ? 8 : 4;
  const out: number[] = [];
  for (let o = 36; o + size <= t.length; o += size) {
    const a = size === 8 ? t.u64(o) : t.u32(o);
    if (a !== 0) out.push(a);
  }
  return out;
}

/** The FADT, as uACPI reads it. */
export type Fadt = {
  /** Corrected by its length, as uACPI does: firmware's revision is sometimes wrong. */
  revision: number;
  minorVersion: number;
  /** The FACS's address: the 32-bit field's if it's set (the 64-bit one is broken on some firmware), else X_FIRMWARE_CTRL's. */
  facs: number;
  /** X_DSDT's, or DSDT's if it's 0. */
  dsdt: number;
  /** 0 unspecified, 1 desktop, 2 mobile, 3 workstation, 4 enterprise server, 5 SOHO server, 6 appliance, 7 performance server, 8 tablet. */
  preferredPmProfile: number;
  sciInterrupt: number;
  smiCommand: number;
  acpiEnable: number;
  acpiDisable: number;
  s4biosRequest: number;
  pstateControl: number;
  cstControl: number;
  /**
   * The fixed hardware's registers: the X_ field's, or else (not on a
   * hardware-reduced machine) the 32-bit port's, as wide as its length.
   * Null if there's neither. An event block is its status register, then
   * its enable register, each half of it.
   */
  pm1aEvent: Register | null;
  pm1bEvent: Register | null;
  pm1aControl: Register | null;
  pm1bControl: Register | null;
  pm2Control: Register | null;
  pmTimer: Register | null;
  gpe0: Register | null;
  gpe1: Register | null;
  /** The number of GPE1's first GPE. */
  gpe1Base: number;
  /** µs; above 100 (C2) or 1000 (C3), the state isn't supported. */
  c2Latency: number;
  c3Latency: number;
  dutyOffset: number;
  dutyWidth: number;
  /** The RTC's CMOS indices of its day and month alarms and its century (0: none). */
  dayAlarm: number;
  monthAlarm: number;
  century: number;
  /** IAPC_BOOT_ARCH (x86). */
  legacyDevices: boolean;
  has8042: boolean;
  vgaNotPresent: boolean;
  msiNotSupported: boolean;
  pcieAspmControls: boolean;
  cmosRtcNotPresent: boolean;
  /** ARM_BOOT_ARCH. */
  psciCompliant: boolean;
  psciUseHvc: boolean;
  /** The Fixed Feature Flags, as they are; the most used of them follow. */
  flags: number;
  /** The power and sleep buttons are devices (PNP0C0C, PNP0C0E), not fixed events. */
  powerButtonDevice: boolean;
  sleepButtonDevice: boolean;
  /** The PM timer is 32 bits wide, not 24. */
  timer32: boolean;
  hardwareReduced: boolean;
  lowPowerS0Idle: boolean;
  /** The reset register and what's written to it (null: there's none, or the flag says it isn't supported). */
  resetRegister: Register | null;
  resetValue: number;
  /** Hardware-reduced machines' sleep control and status registers. */
  sleepControl: Register | null;
  sleepStatus: Register | null;
  hypervisorVendor: number;
};

/** The size of each revision's FADT (uACPI's fadt_version_sizes). */
const FADT_SIZES = [116, 132, 244, 244, 268, 276];

/** A FADT's bytes, read. */
export function parseFadt(table: Uint8Array): Fadt {
  const t = body(table);
  // The revision its length says, unless a 3 says 4 (as uACPI has it).
  let revision = t.u8(8);
  let r = 0;
  while (r < FADT_SIZES.length && t.length > FADT_SIZES[r]) r++;
  if (r === FADT_SIZES.length) revision = r;
  else if (revision !== r + 1 && !(r + 1 === 3 && revision === 4)) {
    revision = r + 1;
  }
  const flags = t.u32(112);
  const hardwareReduced = (flags & (1 << 20)) !== 0;
  // Reserved before revision 3: firmware sometimes leaves garbage there.
  const old = revision <= 2;
  const bootArch = old ? 0 : t.u16(109);
  const armBootArch = t.u16(129);
  const reg = (xoff: number, off: number, lenOff: number): Register | null => {
    const x = t.gas(xoff);
    if (x !== null || hardwareReduced) return x;
    const port = t.u32(off);
    if (port === 0) return null;
    return {
      space: 1,
      bitWidth: Math.min(255, t.u8(lenOff) * 8),
      bitOffset: 0,
      accessSize: 0,
      address: port,
    };
  };
  const firmwareCtrl = t.u32(36);
  const xdsdt = t.u64(140);
  return {
    revision,
    minorVersion: t.u8(131),
    facs: firmwareCtrl !== 0 ? firmwareCtrl : t.u64(132),
    dsdt: xdsdt !== 0 ? xdsdt : t.u32(40),
    preferredPmProfile: old ? 0 : t.u8(45),
    sciInterrupt: t.u16(46),
    smiCommand: t.u32(48),
    acpiEnable: t.u8(52),
    acpiDisable: t.u8(53),
    s4biosRequest: t.u8(54),
    pstateControl: old ? 0 : t.u8(55),
    cstControl: old ? 0 : t.u8(95),
    pm1aEvent: reg(148, 56, 88),
    pm1bEvent: reg(160, 60, 88),
    pm1aControl: reg(172, 64, 89),
    pm1bControl: reg(184, 68, 89),
    pm2Control: reg(196, 72, 90),
    pmTimer: reg(208, 76, 91),
    gpe0: reg(220, 80, 92),
    gpe1: reg(232, 84, 93),
    gpe1Base: t.u8(94),
    c2Latency: t.u16(96),
    c3Latency: t.u16(98),
    dutyOffset: t.u8(104),
    dutyWidth: t.u8(105),
    dayAlarm: t.u8(106),
    monthAlarm: t.u8(107),
    century: t.u8(108),
    legacyDevices: (bootArch & 1) !== 0,
    has8042: (bootArch & 2) !== 0,
    vgaNotPresent: (bootArch & 4) !== 0,
    msiNotSupported: (bootArch & 8) !== 0,
    pcieAspmControls: (bootArch & 0x10) !== 0,
    cmosRtcNotPresent: (bootArch & 0x20) !== 0,
    psciCompliant: (armBootArch & 1) !== 0,
    psciUseHvc: (armBootArch & 2) !== 0,
    flags,
    powerButtonDevice: (flags & (1 << 4)) !== 0,
    sleepButtonDevice: (flags & (1 << 5)) !== 0,
    timer32: (flags & (1 << 8)) !== 0,
    hardwareReduced,
    lowPowerS0Idle: (flags & (1 << 21)) !== 0,
    resetRegister: (flags & (1 << 10)) !== 0 ? t.gas(116) : null,
    resetValue: t.u8(128),
    sleepControl: t.gas(244),
    sleepStatus: t.gas(256),
    hypervisorVendor: t.u64(268),
  };
}

/** The FACS (which has no table header). */
export type Facs = {
  length: number;
  /** Changes when the hardware does: an OS doesn't resume from S4 if it has. */
  hardwareSignature: number;
  wakingVector: number;
  xWakingVector: number;
  /** Where the Global Lock is: this offset in the FACS. */
  globalLockOffset: 16;
  /** S4BIOS_REQ is supported; a 64-bit waking vector is. */
  s4bios: boolean;
  wake64: boolean;
  version: number;
};

/** A FACS's bytes, read: null if they don't start with "FACS". */
export function parseFacs(facs: Uint8Array): Facs | null {
  const t = new Bytes(facs);
  if (t.text(0, 4) !== "FACS") return null;
  const flags = t.u32(20);
  return {
    length: t.u32(4),
    hardwareSignature: t.u32(8),
    wakingVector: t.u32(12),
    xWakingVector: t.u64(24),
    globalLockOffset: 16,
    s4bios: (flags & 1) !== 0,
    wake64: (flags & 2) !== 0,
    version: t.u8(32),
  };
}

/**
 * An MPS INTI flags field's polarity and trigger: "bus" where it conforms
 * to the bus's (ISA's: active high, edge), and for the reserved value.
 */
export type IntiFlags = {
  polarity: "bus" | "high" | "low";
  trigger: "bus" | "edge" | "level";
};

function inti(flags: number): IntiFlags {
  const p = flags & 3;
  const tr = (flags >> 2) & 3;
  return {
    polarity: p === 1 ? "high" : p === 3 ? "low" : "bus",
    trigger: tr === 1 ? "edge" : tr === 3 ? "level" : "bus",
  };
}

/** A processor's local APIC (or x2APIC), or GIC CPU interface. */
export type MadtCpu = {
  /** Its _UID, which the processor's object in the namespace has. */
  uid: number;
  /** Its APIC ID (x86), or its MPIDR (Arm). */
  id: number;
  enabled: boolean;
  /** It isn't enabled, but can be (hot-added). */
  onlineCapable: boolean;
};

/** An Arm GIC CPU interface's more. */
export type Gicc = MadtCpu & {
  cpuInterface: number;
  /** The performance monitoring interrupt's GSIV, and the VGIC maintenance interrupt's. */
  performanceInterrupt: number;
  vgicMaintenanceInterrupt: number;
  parkedAddress: number;
  physicalBase: number;
  gicv: number;
  gich: number;
  /** Its redistributor's base (0: the GICR entries say). */
  gicrBase: number;
  efficiencyClass: number;
};

/** The MADT. */
export type Madt = {
  /** The local APICs' address (x86), as its override has it if there is one. */
  localApicAddress: number;
  /** There are 8259s too (to mask before using the I/O APICs). */
  pcatCompat: boolean;
  cpus: MadtCpu[];
  ioApics: { id: number; address: number; gsiBase: number }[];
  /** ISA IRQ `source` arrives on `gsi`, not on the GSI of its number. */
  overrides: ({ bus: number; source: number; gsi: number } & IntiFlags)[];
  nmiSources: ({ gsi: number } & IntiFlags)[];
  /** Which LINT pin of which processor (uid 0xFF, or 0xFFFFFFFF for an x2APIC's: all) is NMI. */
  localNmis: ({ uid: number; lint: number } & IntiFlags)[];
  gicc: Gicc[];
  gicd: {
    id: number;
    base: number;
    systemVectorBase: number;
    version: number;
  }[];
  gicMsiFrames: {
    id: number;
    base: number;
    spiCount: number;
    spiBase: number;
    /** The SPI count and base are the frame's own, not its registers'. */
    spiSelect: boolean;
  }[];
  gicr: { base: number; length: number }[];
  gicIts: { id: number; base: number }[];
  /** The types of the entries that aren't read here, in their order. */
  other: number[];
};

/** A MADT's bytes, read. */
export function parseMadt(table: Uint8Array): Madt {
  const t = body(table);
  const madt: Madt = {
    localApicAddress: t.u32(36),
    pcatCompat: (t.u32(40) & 1) !== 0,
    cpus: [],
    ioApics: [],
    overrides: [],
    nmiSources: [],
    localNmis: [],
    gicc: [],
    gicd: [],
    gicMsiFrames: [],
    gicr: [],
    gicIts: [],
    other: [],
  };
  // The least each entry it reads takes (GICC: ACPI 5.1's).
  const MIN = [8, 12, 10, 8, 6, 12, 0, 0, 0, 16, 12, 76, 24, 24, 16, 20];
  for (let o = 44; o + 2 <= t.length;) {
    const type = t.u8(o);
    const len = t.u8(o + 1);
    if (len < 2 || o + len > t.length) break;
    if (type >= MIN.length || MIN[type] === 0 || len < MIN[type]) {
      madt.other.push(type);
      o += len;
      continue;
    }
    switch (type) {
      case 0: {
        const flags = t.u32(o + 4);
        madt.cpus.push({
          uid: t.u8(o + 2),
          id: t.u8(o + 3),
          enabled: (flags & 1) !== 0,
          onlineCapable: (flags & 2) !== 0,
        });
        break;
      }
      case 1:
        madt.ioApics.push({
          id: t.u8(o + 2),
          address: t.u32(o + 4),
          gsiBase: t.u32(o + 8),
        });
        break;
      case 2:
        madt.overrides.push({
          bus: t.u8(o + 2),
          source: t.u8(o + 3),
          gsi: t.u32(o + 4),
          ...inti(t.u16(o + 8)),
        });
        break;
      case 3:
        madt.nmiSources.push({ gsi: t.u32(o + 4), ...inti(t.u16(o + 2)) });
        break;
      case 4:
        madt.localNmis.push({
          uid: t.u8(o + 2),
          lint: t.u8(o + 5),
          ...inti(t.u16(o + 3)),
        });
        break;
      case 5:
        madt.localApicAddress = t.u64(o + 4);
        break;
      case 9: {
        const flags = t.u32(o + 8);
        madt.cpus.push({
          uid: t.u32(o + 12),
          id: t.u32(o + 4),
          enabled: (flags & 1) !== 0,
          onlineCapable: (flags & 2) !== 0,
        });
        break;
      }
      case 10:
        madt.localNmis.push({
          uid: t.u32(o + 4),
          lint: t.u8(o + 8),
          ...inti(t.u16(o + 2)),
        });
        break;
      case 11: {
        const flags = t.u32(o + 12);
        madt.gicc.push({
          uid: t.u32(o + 8),
          id: t.u64(o + 68),
          enabled: (flags & 1) !== 0,
          onlineCapable: (flags & 8) !== 0,
          cpuInterface: t.u32(o + 4),
          performanceInterrupt: t.u32(o + 20),
          vgicMaintenanceInterrupt: t.u32(o + 56),
          parkedAddress: t.u64(o + 24),
          physicalBase: t.u64(o + 32),
          gicv: t.u64(o + 40),
          gich: t.u64(o + 48),
          gicrBase: t.u64(o + 60),
          efficiencyClass: len > 76 ? t.u8(o + 76) : 0,
        });
        break;
      }
      case 12:
        madt.gicd.push({
          id: t.u32(o + 4),
          base: t.u64(o + 8),
          systemVectorBase: t.u32(o + 16),
          version: t.u8(o + 20),
        });
        break;
      case 13:
        madt.gicMsiFrames.push({
          id: t.u32(o + 4),
          base: t.u64(o + 8),
          spiSelect: (t.u32(o + 16) & 1) !== 0,
          spiCount: t.u16(o + 20),
          spiBase: t.u16(o + 22),
        });
        break;
      case 14:
        madt.gicr.push({ base: t.u64(o + 4), length: t.u32(o + 12) });
        break;
      case 15:
        madt.gicIts.push({ id: t.u32(o + 4), base: t.u64(o + 8) });
        break;
    }
    o += len;
  }
  return madt;
}

/** PCI Express's configuration space (ECAM) for buses `startBus` to `endBus` of a segment. */
export type EcamRange = {
  base: number;
  segment: number;
  startBus: number;
  endBus: number;
};

/** An MCFG's bytes, read. */
export function parseMcfg(table: Uint8Array): EcamRange[] {
  const t = body(table);
  const out: EcamRange[] = [];
  for (let o = 44; o + 16 <= t.length; o += 16) {
    out.push({
      base: t.u64(o),
      segment: t.u16(o + 8),
      startBus: t.u8(o + 10),
      endBus: t.u8(o + 11),
    });
  }
  return out;
}

/** The HPET table. */
export type Hpet = {
  /** Its registers (null if the address is 0). */
  base: Register | null;
  /** Which HPET this is (0 the first). */
  number: number;
  hardwareRevision: number;
  /** How many comparators (timers) it has. */
  comparators: number;
  /** Its main counter is 64 bits wide. */
  counter64: boolean;
  /** It can be routed as the 8254's IRQ 0 and the RTC's IRQ 8. */
  legacyReplacement: boolean;
  vendorId: number;
  /** The fewest ticks a periodic timer may be set to. */
  minimumTick: number;
  /** 0: none, 1: 4 KiB, 2: 64 KiB are its own (nothing else's) for protection. */
  pageProtection: number;
};

/** An HPET's bytes, read. */
export function parseHpet(table: Uint8Array): Hpet {
  const t = body(table);
  const id = t.u32(36);
  return {
    base: t.gas(40),
    number: t.u8(52),
    hardwareRevision: id & 0xff,
    comparators: ((id >>> 8) & 0x1f) + 1,
    counter64: (id & (1 << 13)) !== 0,
    legacyReplacement: (id & (1 << 15)) !== 0,
    vendorId: id >>> 16,
    minimumTick: t.u16(53),
    pageProtection: t.u8(55) & 0xf,
  };
}

/** The ECDT: the embedded controller, before the namespace is there to say. */
export type Ecdt = {
  /** Its command/status register and its data register. */
  control: Register | null;
  data: Register | null;
  /** Its _UID, and the GPE its SCI is. */
  uid: number;
  gpe: number;
  /** The path of its device in the namespace. */
  path: string;
};

/** An ECDT's bytes, read. */
export function parseEcdt(table: Uint8Array): Ecdt {
  const t = body(table);
  return {
    control: t.gas(36),
    data: t.gas(48),
    uid: t.u32(60),
    gpe: t.u8(64),
    path: t.text(65, t.length - 65),
  };
}
