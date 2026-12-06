// The static tables (ACPI 6.5, chapter 5): the RSDP, the RSDT or XSDT, the
// FADT (as uACPI reads it, with its fixes for firmware's), the FACS, the
// MADT (x86's APICs and Arm's GIC), MCFG, HPET, ECDT, BGRT, SRAT and
// SLIT (NUMA), SPCR and DBG2 (consoles and debug ports), LPIT, DMAR and
// IVRS (Intel's and AMD's IOMMUs), GTDT, IORT and PPTT (Arm's timers,
// I/O topology and processors' topology), PCCT, CEDT (CXL) and HMAT
// (memory's latency and bandwidth). Each parser takes a table's bytes,
// which aren't trusted: what's past the end of a table reads as 0, and an
// entry whose length is wrong ends the list.
import type { Register } from "./devices.js";
import { uuidText } from "./properties.js";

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
  return {
    revision,
    oemId: t.text(9, 6),
    rsdt: t.u32(16),
    xsdt: revision >= 2 ? t.u64(24) : 0,
    checksumOk:
      t.sums(0, 20) &&
      // Revision 2's is over its 36 bytes, whatever its length says, as
      // ACPICA's AcpiTbValidateRsdp sums it (ACPI_RSDP_XCHECKSUM_LENGTH).
      (revision < 2 || (rsdp.length >= 36 && t.sums(0, 36))),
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
  /** The hypervisor's vendor identity, as its two halves (all 64 bits are its). */
  hypervisorVendor: { lo: number; hi: number };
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
    hypervisorVendor: { lo: t.u32(268), hi: t.u32(272) },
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

/** A LoongArch core's interrupt controller (CORE_PIC): one per CPU. */
export type CorePic = {
  version: number;
  /** Its _UID, which the processor's object in the namespace has. */
  uid: number;
  /** Its physical core ID. */
  id: number;
  enabled: boolean;
  /** The entry's flags as they are (bit 0 is `enabled`). */
  flags: number;
};

/** A RISC-V hart's interrupt controller (RINTC): one per hart. */
export type Rintc = {
  version: number;
  /** Its _UID, which the processor's object in the namespace has. */
  uid: number;
  /** Its hart ID. */
  id: number;
  enabled: boolean;
  /** The entry's flags as they are (bit 0 is `enabled`). */
  flags: number;
  /**
   * Which PLIC's or APLIC's context it takes interrupts from, and its
   * IMSIC's interrupt files (0 where there's none); null in an entry
   * too short to have them.
   */
  externalInterruptController: number | null;
  imsicAddress: number | null;
  imsicSize: number | null;
};

/** The MADT. */
export type Madt = MadtEntries & {
  /** The local APICs' address (x86), as its override has it if there is one. */
  localApicAddress: number;
  /** There are 8259s too (to mask before using the I/O APICs). */
  pcatCompat: boolean;
};

/** MADT entries, read: the MADT's, or a _MAT's. */
export type MadtEntries = {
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
  /** LoongArch's: each core's controller, and the legacy I/O, HyperTransport, extended I/O, MSI, bridge I/O and LPC ones. */
  corePic: CorePic[];
  lioPic: {
    version: number;
    address: number;
    size: number;
    /** The core interrupts its two outputs cascade to, and which of its inputs go to each. */
    cascade: [number, number];
    cascadeMap: [number, number];
  }[];
  htPic: {
    version: number;
    address: number;
    size: number;
    cascade: number[];
  }[];
  eioPic: {
    version: number;
    cascade: number;
    /** The node it's on, and the nodes it routes to. */
    node: number;
    nodeMap: Mask;
  }[];
  msiPic: {
    version: number;
    /** Where MSIs are written, and the vectors (`start`, `count` of them) they may raise. */
    address: number;
    start: number;
    count: number;
  }[];
  bioPic: {
    version: number;
    address: number;
    size: number;
    id: number;
    gsiBase: number;
  }[];
  lpcPic: {
    version: number;
    address: number;
    size: number;
    cascade: number;
  }[];
  /** RISC-V's: each hart's controller, and the IMSICs, APLICs and PLICs. */
  rintc: Rintc[];
  imsic: {
    version: number;
    flags: number;
    /** How many interrupt identities a supervisor's and a guest's interrupt files have. */
    interruptIds: number;
    guestInterruptIds: number;
    /** How an IMSIC's address is made of its guest, hart and group indices. */
    guestIndexBits: number;
    hartIndexBits: number;
    groupIndexBits: number;
    groupIndexShift: number;
  }[];
  aplic: {
    version: number;
    id: number;
    flags: number;
    /** Its _HID-like hardware ID ("" where it's zeros). */
    hardwareId: string;
    /** How many interrupt delivery controls (0: it delivers by MSI) and sources it has. */
    idcs: number;
    sources: number;
    gsiBase: number;
    address: number;
    size: number;
  }[];
  plic: {
    version: number;
    id: number;
    hardwareId: string;
    sources: number;
    maxPriority: number;
    flags: number;
    size: number;
    address: number;
    gsiBase: number;
  }[];
  /** The types of the entries that aren't read here, in their order. */
  other: number[];
  /** A Local APIC Address Override's address (type 5), if there's one. */
  localApicOverride?: number;
};

/** A MADT's bytes, read. */
export function parseMadt(table: Uint8Array): Madt {
  const t = body(table);
  const e = madtEntries(t, 44);
  const { localApicOverride, ...rest } = e;
  return {
    localApicAddress: localApicOverride ?? t.u32(36),
    pcatCompat: (t.u32(40) & 1) !== 0,
    ...rest,
  };
}

/**
 * MADT entries (as the MADT has them from offset 44, and _MAT gives them),
 * read; what follows one that's too short or runs past the end isn't.
 */
export function parseMadtEntries(bytes: Uint8Array): MadtEntries {
  return madtEntries(new Bytes(bytes), 0);
}

function madtEntries(t: Bytes, from: number): MadtEntries {
  const madt: MadtEntries = {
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
    corePic: [],
    lioPic: [],
    htPic: [],
    eioPic: [],
    msiPic: [],
    bioPic: [],
    lpcPic: [],
    rintc: [],
    imsic: [],
    aplic: [],
    plic: [],
    other: [],
  };
  // The least each entry it reads takes (GICC: ACPI 5.1's; RINTC: without
  // its external controller and IMSIC).
  const MIN = [
    8, 12, 10, 8, 6, 12, 0, 0, 0, 16, 12, 76, 24, 24, 16, 20, 0, 15, 23, 21, 13,
    19, 17, 14, 20, 16, 36, 36,
  ];
  const hwId = (o: number) => t.text(o, 8);
  for (let o = from; o + 2 <= t.length;) {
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
        madt.localApicOverride = t.u64(o + 4);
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
      case 17: {
        const flags = t.u32(o + 11);
        madt.corePic.push({
          version: t.u8(o + 2),
          uid: t.u32(o + 3),
          id: t.u32(o + 7),
          enabled: (flags & 1) !== 0,
          flags,
        });
        break;
      }
      case 18:
        madt.lioPic.push({
          version: t.u8(o + 2),
          address: t.u64(o + 3),
          size: t.u16(o + 11),
          cascade: [t.u8(o + 13), t.u8(o + 14)],
          cascadeMap: [t.u32(o + 15), t.u32(o + 19)],
        });
        break;
      case 19:
        madt.htPic.push({
          version: t.u8(o + 2),
          address: t.u64(o + 3),
          size: t.u16(o + 11),
          cascade: Array.from({ length: 8 }, (_, i) => t.u8(o + 13 + i)),
        });
        break;
      case 20:
        madt.eioPic.push({
          version: t.u8(o + 2),
          cascade: t.u8(o + 3),
          node: t.u8(o + 4),
          nodeMap: { lo: t.u32(o + 5), hi: t.u32(o + 9) },
        });
        break;
      case 21:
        madt.msiPic.push({
          version: t.u8(o + 2),
          address: t.u64(o + 3),
          start: t.u32(o + 11),
          count: t.u32(o + 15),
        });
        break;
      case 22:
        madt.bioPic.push({
          version: t.u8(o + 2),
          address: t.u64(o + 3),
          size: t.u16(o + 11),
          id: t.u16(o + 13),
          gsiBase: t.u16(o + 15),
        });
        break;
      case 23:
        madt.lpcPic.push({
          version: t.u8(o + 2),
          address: t.u64(o + 3),
          size: t.u16(o + 11),
          cascade: t.u8(o + 13),
        });
        break;
      case 24: {
        const flags = t.u32(o + 4);
        const full = len >= 36;
        madt.rintc.push({
          version: t.u8(o + 2),
          uid: t.u32(o + 16),
          id: t.u64(o + 8),
          enabled: (flags & 1) !== 0,
          flags,
          externalInterruptController: full ? t.u32(o + 20) : null,
          imsicAddress: full ? t.u64(o + 24) : null,
          imsicSize: full ? t.u32(o + 32) : null,
        });
        break;
      }
      case 25:
        madt.imsic.push({
          version: t.u8(o + 2),
          flags: t.u32(o + 4),
          interruptIds: t.u16(o + 8),
          guestInterruptIds: t.u16(o + 10),
          guestIndexBits: t.u8(o + 12),
          hartIndexBits: t.u8(o + 13),
          groupIndexBits: t.u8(o + 14),
          groupIndexShift: t.u8(o + 15),
        });
        break;
      case 26:
        madt.aplic.push({
          version: t.u8(o + 2),
          id: t.u8(o + 3),
          flags: t.u32(o + 4),
          hardwareId: hwId(o + 8),
          idcs: t.u16(o + 16),
          sources: t.u16(o + 18),
          gsiBase: t.u32(o + 20),
          address: t.u64(o + 24),
          size: t.u32(o + 32),
        });
        break;
      case 27:
        madt.plic.push({
          version: t.u8(o + 2),
          id: t.u8(o + 3),
          hardwareId: hwId(o + 4),
          sources: t.u16(o + 12),
          maxPriority: t.u16(o + 14),
          flags: t.u32(o + 16),
          size: t.u32(o + 20),
          address: t.u64(o + 24),
          gsiBase: t.u32(o + 32),
        });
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

/** The BGRT: the image the firmware showed while booting (its logo), and where. */
export type Bgrt = {
  version: number;
  /** It's on the screen now. */
  displayed: boolean;
  /** How far it's turned clockwise from how it's stored: 0, 90, 180 or 270 degrees. */
  orientation: number;
  /** 0: a BMP. */
  imageType: number;
  /** Where the image's file is in memory. */
  imageAddress: number;
  /** Where its top left corner is on the screen. */
  x: number;
  y: number;
};

/** A BGRT's bytes, read. */
export function parseBgrt(table: Uint8Array): Bgrt {
  const t = body(table);
  const status = t.u8(38);
  return {
    version: t.u16(36),
    displayed: (status & 1) !== 0,
    orientation: ((status >> 1) & 3) * 90,
    imageType: t.u8(39),
    imageAddress: t.u64(40),
    x: t.u32(48),
    y: t.u32(52),
  };
}

/** The SRAT: which proximity domain (NUMA node) each processor and range of memory is in. */
export type Srat = {
  /** Local APICs' and x2APICs' (x86), by APIC ID; GICCs' (Arm), by _UID. */
  processors: {
    kind: "apic" | "x2apic" | "gicc";
    id: number;
    domain: number;
    clockDomain: number;
  }[];
  memory: {
    base: number;
    length: number;
    domain: number;
    hotPluggable: boolean;
    nonVolatile: boolean;
  }[];
  /** GIC ITSs' (Arm). */
  its: { id: number; domain: number }[];
  /** The types of the entries that aren't read here, in their order. */
  other: number[];
};

/** A SRAT's bytes, read. Entries that aren't enabled are left out. */
export function parseSrat(table: Uint8Array): Srat {
  const t = body(table);
  const out: Srat = { processors: [], memory: [], its: [], other: [] };
  const MIN = [16, 40, 24, 18, 12];
  for (let o = 48; o + 2 <= t.length;) {
    const type = t.u8(o);
    const len = t.u8(o + 1);
    if (len < 2 || o + len > t.length) break;
    if (type >= MIN.length || len < MIN[type]) {
      out.other.push(type);
      o += len;
      continue;
    }
    switch (type) {
      case 0:
        if (t.u32(o + 4) & 1) {
          out.processors.push({
            kind: "apic",
            id: t.u8(o + 3),
            // Bits 0-7 here, 8-31 in the three bytes at 9.
            domain:
              (t.u8(o + 2) |
                (t.u8(o + 9) << 8) |
                (t.u8(o + 10) << 16) |
                (t.u8(o + 11) << 24)) >>>
              0,
            clockDomain: t.u32(o + 12),
          });
        }
        break;
      case 1: {
        const flags = t.u32(o + 28);
        if (flags & 1) {
          out.memory.push({
            base: t.u64(o + 8),
            length: t.u64(o + 16),
            domain: t.u32(o + 2),
            hotPluggable: (flags & 2) !== 0,
            nonVolatile: (flags & 4) !== 0,
          });
        }
        break;
      }
      case 2:
        if (t.u32(o + 12) & 1) {
          out.processors.push({
            kind: "x2apic",
            id: t.u32(o + 8),
            domain: t.u32(o + 4),
            clockDomain: t.u32(o + 16),
          });
        }
        break;
      case 3:
        if (t.u32(o + 10) & 1) {
          out.processors.push({
            kind: "gicc",
            id: t.u32(o + 6),
            domain: t.u32(o + 2),
            clockDomain: t.u32(o + 14),
          });
        }
        break;
      case 4:
        out.its.push({ id: t.u32(o + 8), domain: t.u32(o + 2) });
        break;
    }
    o += len;
  }
  return out;
}

/**
 * A SLIT's bytes, read: the relative distances between proximity
 * domains, `[from][to]` (10 is a domain's to itself; 255, unreachable).
 * Rows the table is too short for are left out.
 */
export function parseSlit(table: Uint8Array): number[][] {
  const t = body(table);
  const n = t.u64(36);
  const out: number[][] = [];
  for (let i = 0; i < n && 44 + (i + 1) * n <= t.length; i++) {
    const row: number[] = [];
    for (let j = 0; j < n; j++) row.push(t.u8(44 + i * n + j));
    out.push(row);
  }
  return out;
}

/** The SPCR: the serial port the firmware used as its console. */
export type Spcr = {
  /** The DBG2 serial subtype: 0 a 16550, 3 Arm's PL011, 0xE Arm's SBSA generic UART, ... */
  interfaceType: number;
  base: Register | null;
  /** Bit 0: an 8259's IRQ; 1: an I/O APIC's GSI; 2: an I/O SAPIC's; 3: a GIC's; 4: a PLIC's or APLIC's. */
  interruptType: number;
  irq: number;
  gsi: number;
  /** Bits per second; 0 as the firmware left it. */
  baudRate: number;
  parity: number;
  stopBits: number;
  /** DCD, RTS/CTS, XON/XOFF. */
  dcd: boolean;
  rtsCts: boolean;
  xonXoff: boolean;
  /** 0 VT100, 1 VT100+, 2 VT-UTF8, 3 ANSI. */
  terminalType: number;
  /** A PCI device's, if it is one (vendor 0xFFFF: it isn't). */
  pci: {
    vendor: number;
    device: number;
    segment: number;
    bus: number;
    slot: number;
    function: number;
  };
  /** Revision 3 on: the UART's input clock in Hz (0: unknown). */
  uartClock: number;
};

const SPCR_BAUD: { [n: number]: number } = {
  3: 9600,
  4: 19200,
  6: 57600,
  7: 115200,
};

/** A SPCR's bytes, read. */
export function parseSpcr(table: Uint8Array): Spcr {
  const t = body(table);
  const revision = t.u8(8);
  const flow = t.u8(61);
  // Revision 4's precise rate, where it's set, else the code's.
  const precise = revision >= 4 ? t.u32(80) : 0;
  return {
    interfaceType: t.u8(36),
    base: t.gas(40),
    interruptType: t.u8(52),
    irq: t.u8(53),
    gsi: t.u32(54),
    baudRate: precise !== 0 ? precise : (SPCR_BAUD[t.u8(58)] ?? 0),
    parity: t.u8(59),
    stopBits: t.u8(60),
    dcd: (flow & 1) !== 0,
    rtsCts: (flow & 2) !== 0,
    xonXoff: (flow & 4) !== 0,
    terminalType: t.u8(62),
    pci: {
      device: t.u16(64),
      vendor: t.u16(66),
      bus: t.u8(68),
      slot: t.u8(69),
      function: t.u8(70),
      segment: t.u8(75),
    },
    uartClock: revision >= 3 ? t.u32(76) : 0,
  };
}

/** One of the DBG2's debug ports. */
export type DebugPort = {
  /** 0x8000 serial, 0x8001 IEEE 1394, 0x8002 USB, 0x8003 network. */
  type: number;
  /** For a serial port, as SPCR's interface type; for USB, 0 XHCI, 1 EHCI. */
  subtype: number;
  /** Its registers. */
  registers: Register[];
  /** How many bytes each of them spans. */
  sizes: number[];
  /** Its device in the namespace ("." if it has none). */
  path: string;
};

/** A DBG2's bytes, read. A port whose parts aren't in the table is left out. */
export function parseDbg2(table: Uint8Array): DebugPort[] {
  const t = body(table);
  const out: DebugPort[] = [];
  let o = t.u32(36);
  const count = t.u32(40);
  for (let i = 0; i < count && o + 22 <= t.length; i++) {
    const len = t.u16(o + 1);
    if (len < 22 || o + len > t.length) break;
    const n = t.u8(o + 3);
    const pathLen = t.u16(o + 4);
    const pathAt = o + t.u16(o + 6);
    const regsAt = o + t.u16(o + 18);
    const sizesAt = o + t.u16(o + 20);
    const end = o + len;
    if (
      pathAt + pathLen > end ||
      regsAt + 12 * n > end ||
      sizesAt + 4 * n > end
    ) {
      o += len;
      continue;
    }
    const registers: Register[] = [];
    const sizes: number[] = [];
    for (let k = 0; k < n; k++) {
      const r = t.gas(regsAt + 12 * k);
      if (r !== null) {
        registers.push(r);
        sizes.push(t.u32(sizesAt + 4 * k));
      }
    }
    out.push({
      type: t.u16(o + 12),
      subtype: t.u16(o + 14),
      registers,
      sizes,
      path: t.text(pathAt, pathLen),
    });
    o += len;
  }
  return out;
}

/** One of the LPIT's low-power idle states (of the whole platform, S0ix). */
export type LowPowerIdleState = {
  id: number;
  /** Its residency counter can't be read. */
  counterUnavailable: boolean;
  /** What's written to enter it (FFixedHW: MWAIT's hint), the least time in it that's worth it (µs), and its exit latency (µs). */
  trigger: Register | null;
  minimumResidency: number;
  latency: number;
  /** Counts the time in it, at `counterFrequency` Hz (0: the TSC's). */
  residencyCounter: Register | null;
  counterFrequency: number;
};

/** An LPIT's bytes, read. States marked disabled, and entries of other types, are left out. */
export function parseLpit(table: Uint8Array): LowPowerIdleState[] {
  const t = body(table);
  const out: LowPowerIdleState[] = [];
  for (let o = 36; o + 8 <= t.length;) {
    const type = t.u32(o);
    const len = t.u32(o + 4);
    if (len < 8 || o + len > t.length) break;
    const flags = t.u32(o + 12);
    if (type === 0 && len >= 56 && (flags & 1) === 0) {
      out.push({
        id: t.u16(o + 8),
        counterUnavailable: (flags & 2) !== 0,
        trigger: t.gas(o + 16),
        minimumResidency: t.u32(o + 28),
        latency: t.u32(o + 32),
        residencyCounter: t.gas(o + 36),
        counterFrequency: t.u64(o + 48),
      });
    }
    o += len;
  }
  return out;
}

/** A DMAR device scope: a device a remapping structure is about. */
export type DeviceScope = {
  /** A PCI endpoint, a PCI bridge (and what's below it), an I/O APIC, an HPET, or an ACPI device (ANDD's number). */
  type: "endpoint" | "bridge" | "ioapic" | "hpet" | "namespace" | number;
  /** The I/O APIC's or HPET's ID, or the ANDD's device number. */
  enumerationId: number;
  /** The bus the path starts on. */
  bus: number;
  /** Each (device, function) down from it through bridges. */
  path: [number, number][];
};

/** Scope types 1 to 5. */
const SCOPE_TYPES = [
  "endpoint",
  "bridge",
  "ioapic",
  "hpet",
  "namespace",
] as const;

function deviceScopes(t: Bytes, from: number, end: number): DeviceScope[] {
  const out: DeviceScope[] = [];
  for (let o = from; o + 6 <= end;) {
    const len = t.u8(o + 1);
    if (len < 6 || o + len > end) break;
    const type = t.u8(o);
    const path: [number, number][] = [];
    for (let p = o + 6; p + 2 <= o + len; p += 2) {
      path.push([t.u8(p), t.u8(p + 1)]);
    }
    out.push({
      type: type >= 1 && type <= 5 ? SCOPE_TYPES[type - 1] : type,
      enumerationId: t.u8(o + 4),
      bus: t.u8(o + 5),
      path,
    });
    o += len;
  }
  return out;
}

/** The DMAR: Intel's IOMMUs (VT-d). */
export type Dmar = {
  /** How many bits of address DMA can use. */
  hostAddressWidth: number;
  interruptRemapping: boolean;
  /** The firmware asks that x2APIC mode not be used. */
  x2apicOptOut: boolean;
  dmaControlOptIn: boolean;
  /** DRHDs: each remapping unit, its registers and what it covers (all the segment's devices that no other unit has, if `includeAll`). */
  units: {
    segment: number;
    base: number;
    includeAll: boolean;
    scopes: DeviceScope[];
  }[];
  /** RMRRs: memory the scopes' devices use, to map one to one. */
  reserved: {
    segment: number;
    base: number;
    /** Its last byte's address. */
    limit: number;
    scopes: DeviceScope[];
  }[];
  /** ATSRs: root ports that may use ATS (all of the segment's, if `allPorts`). */
  ats: { segment: number; allPorts: boolean; scopes: DeviceScope[] }[];
  /** RHSAs: each unit's proximity domain. */
  affinity: { base: number; domain: number }[];
  /** ANDDs: the ACPI devices namespace scopes number. */
  namespaceDevices: { number: number; path: string }[];
  /** The types of the structures that aren't read here, in their order. */
  other: number[];
};

/** A DMAR's bytes, read. */
export function parseDmar(table: Uint8Array): Dmar {
  const t = body(table);
  const flags = t.u8(37);
  const out: Dmar = {
    hostAddressWidth: t.u8(36) + 1,
    interruptRemapping: (flags & 1) !== 0,
    x2apicOptOut: (flags & 2) !== 0,
    dmaControlOptIn: (flags & 4) !== 0,
    units: [],
    reserved: [],
    ats: [],
    affinity: [],
    namespaceDevices: [],
    other: [],
  };
  const MIN = [16, 24, 8, 20, 8];
  for (let o = 48; o + 4 <= t.length;) {
    const type = t.u16(o);
    const len = t.u16(o + 2);
    if (len < 4 || o + len > t.length) break;
    const end = o + len;
    if (type >= MIN.length || len < MIN[type]) {
      out.other.push(type);
      o = end;
      continue;
    }
    switch (type) {
      case 0:
        out.units.push({
          segment: t.u16(o + 6),
          base: t.u64(o + 8),
          includeAll: (t.u8(o + 4) & 1) !== 0,
          scopes: deviceScopes(t, o + 16, end),
        });
        break;
      case 1:
        out.reserved.push({
          segment: t.u16(o + 6),
          base: t.u64(o + 8),
          limit: t.u64(o + 16),
          scopes: deviceScopes(t, o + 24, end),
        });
        break;
      case 2:
        out.ats.push({
          segment: t.u16(o + 6),
          allPorts: (t.u8(o + 4) & 1) !== 0,
          scopes: deviceScopes(t, o + 8, end),
        });
        break;
      case 3:
        out.affinity.push({ base: t.u64(o + 8), domain: t.u32(o + 16) });
        break;
      case 4:
        out.namespaceDevices.push({
          number: t.u8(o + 7),
          path: t.text(o + 8, len - 8),
        });
        break;
    }
    o = end;
  }
  return out;
}

/**
 * Devices an IVHD is about: one (`first` is `last`), a range, or all of
 * them; their DTE settings, and the ID they alias (DMA as) if they do.
 */
export type IvhdDevices =
  | {
      kind: "devices";
      first: number;
      last: number;
      settings: number;
      alias: number | null;
      /** Extended settings (types 0x46, 0x47). */
      extended: number | null;
    }
  | { kind: "all"; settings: number }
  /** An I/O APIC or HPET, by its ID (the MADT's or the HPET table's), and the device ID its interrupts come from. */
  | {
      kind: "ioapic" | "hpet";
      handle: number;
      device: number;
      settings: number;
    }
  /** An ACPI device, by its _HID, _CID and _UID, and its device ID. */
  | {
      kind: "acpi";
      device: number;
      settings: number;
      hid: string;
      cid: string;
      uid: string;
    };

/** One of the IVRS's IOMMUs (an IVHD). */
export type Ivhd = {
  /** 0x10, 0x11 or 0x40. */
  type: number;
  flags: number;
  /** Its own PCI device's ID (bus, device and function, 16 bits). */
  deviceId: number;
  segment: number;
  base: number;
  capabilityOffset: number;
  /** Its MSI number and unit ID, as IOMMU info says. */
  info: number;
  /** Type 0x10's IOMMU features; types 0x11 and 0x40's EFR register image (null for 0x10), as its two halves: feature bits, which a number can't hold all 64 of exactly. */
  features: number;
  efr: { lo: number; hi: number } | null;
  devices: IvhdDevices[];
};

/** An IVMD: memory devices use, to map one to one, or to exclude. */
export type Ivmd = {
  /** All devices', one device's, or a range's (`first` to `last`). */
  kind: "all" | "devices";
  first: number;
  last: number;
  unity: boolean;
  read: boolean;
  write: boolean;
  exclusion: boolean;
  start: number;
  length: number;
};

/** The IVRS: AMD's IOMMUs. */
export type Ivrs = {
  efrSupported: boolean;
  virtualAddressSize: number;
  physicalAddressSize: number;
  guestVirtualAddressSize: number;
  iommus: Ivhd[];
  memory: Ivmd[];
  /** The types of the blocks that aren't read here, in their order. */
  other: number[];
};

/** How long an IVHD device entry is, as Linux has it: 0 for one it can't tell. */
function ivhdEntryLength(t: Bytes, o: number): number {
  const type = t.u8(o);
  if (type < 0x80) return 4 << (type >> 6);
  if (type === 0xf0) return 22 + t.u8(o + 21);
  return 0;
}

function ivhdDevices(t: Bytes, from: number, end: number): IvhdDevices[] {
  const out: IvhdDevices[] = [];
  // An open range: its first ID, settings, alias, extended settings.
  let start: {
    first: number;
    settings: number;
    alias: number | null;
    extended: number | null;
  } | null = null;
  for (let o = from; o < end;) {
    const len = ivhdEntryLength(t, o);
    if (len === 0 || o + len > end) break;
    const type = t.u8(o);
    const id = t.u16(o + 1);
    const settings = t.u8(o + 3);
    switch (type) {
      case 1:
        out.push({ kind: "all", settings });
        break;
      case 2:
        out.push({
          kind: "devices",
          first: id,
          last: id,
          settings,
          alias: null,
          extended: null,
        });
        break;
      case 3:
        start = { first: id, settings, alias: null, extended: null };
        break;
      case 0x42:
        out.push({
          kind: "devices",
          first: id,
          last: id,
          settings,
          alias: t.u16(o + 5),
          extended: null,
        });
        break;
      case 0x43:
        start = { first: id, settings, alias: t.u16(o + 5), extended: null };
        break;
      case 0x46:
        out.push({
          kind: "devices",
          first: id,
          last: id,
          settings,
          alias: null,
          extended: t.u32(o + 4),
        });
        break;
      case 0x47:
        start = { first: id, settings, alias: null, extended: t.u32(o + 4) };
        break;
      case 4:
        if (start !== null) {
          out.push({ kind: "devices", ...start, last: id });
          start = null;
        }
        break;
      case 0x48: {
        const variety = t.u8(o + 7);
        if (variety === 1 || variety === 2) {
          out.push({
            kind: variety === 1 ? "ioapic" : "hpet",
            handle: t.u8(o + 4),
            device: t.u16(o + 5),
            settings,
          });
        }
        break;
      }
      case 0xf0:
        out.push({
          kind: "acpi",
          device: id,
          settings,
          hid: t.text(o + 4, 8),
          cid: t.text(o + 12, 8),
          uid: t.text(o + 22, t.u8(o + 21)),
        });
        break;
    }
    o += len;
  }
  return out;
}

/** An IVRS's bytes, read. */
export function parseIvrs(table: Uint8Array): Ivrs {
  const t = body(table);
  const info = t.u32(36);
  const out: Ivrs = {
    efrSupported: (info & 1) !== 0,
    virtualAddressSize: (info >>> 15) & 0x7f,
    physicalAddressSize: (info >>> 8) & 0x7f,
    guestVirtualAddressSize: (info >>> 5) & 7,
    iommus: [],
    memory: [],
    other: [],
  };
  for (let o = 48; o + 4 <= t.length;) {
    const type = t.u8(o);
    const len = t.u16(o + 2);
    if (len < 4 || o + len > t.length) break;
    const end = o + len;
    if (
      (type === 0x10 && len >= 24) ||
      ((type === 0x11 || type === 0x40) && len >= 40)
    ) {
      const efr =
        type === 0x10 ? null : { lo: t.u32(o + 24), hi: t.u32(o + 28) };
      out.iommus.push({
        type,
        flags: t.u8(o + 1),
        deviceId: t.u16(o + 4),
        segment: t.u16(o + 16),
        base: t.u64(o + 8),
        capabilityOffset: t.u16(o + 6),
        info: t.u16(o + 18),
        features: t.u32(o + 20),
        efr,
        devices: ivhdDevices(t, o + (type === 0x10 ? 24 : 40), end),
      });
    } else if (type >= 0x20 && type <= 0x22 && len >= 32) {
      const flags = t.u8(o + 1);
      const id = t.u16(o + 4);
      out.memory.push({
        kind: type === 0x20 ? "all" : "devices",
        first: type === 0x20 ? 0 : id,
        last: type === 0x20 ? 0xffff : type === 0x22 ? t.u16(o + 8) : id,
        unity: (flags & 1) !== 0,
        read: (flags & 2) !== 0,
        write: (flags & 4) !== 0,
        exclusion: (flags & 8) !== 0,
        start: t.u64(o + 16),
        length: t.u64(o + 24),
      });
    } else {
      out.other.push(type);
    }
    o = end;
  }
  return out;
}

/** An Arm generic timer's interrupt: its GSIV, trigger and polarity. */
export type TimerInterrupt = {
  gsiv: number;
  trigger: "level" | "edge";
  polarity: "high" | "low";
};

function timerInterrupt(gsiv: number, flags: number): TimerInterrupt {
  return {
    gsiv,
    trigger: (flags & 1) !== 0 ? "edge" : "level",
    polarity: (flags & 2) !== 0 ? "low" : "high",
  };
}

/** The GTDT: Arm's generic timers. */
export type Gtdt = {
  /** CNTControlBase and CNTReadBase (0: none, or not given). */
  counterControlBase: number;
  counterReadBase: number;
  /** The processors' timers' interrupts (PPIs): secure and non-secure EL1, virtual, non-secure EL2, and (revision 3) virtual EL2 (null before, or 0). */
  secureEl1: TimerInterrupt;
  nonSecureEl1: TimerInterrupt;
  virtual: TimerInterrupt;
  nonSecureEl2: TimerInterrupt;
  virtualEl2: TimerInterrupt | null;
  /** The timers are always on (in every power state): the non-secure EL1 timer's flag. */
  alwaysOn: boolean;
  /** Memory-mapped timer blocks (CNTCTLBase), each with its frames. */
  blocks: {
    base: number;
    frames: {
      number: number;
      /** CNTBaseN, and CNTEL0BaseN (0: none). */
      base: number;
      el0Base: number;
      physical: TimerInterrupt;
      virtual: TimerInterrupt;
      secure: boolean;
      alwaysOn: boolean;
    }[];
  }[];
  /** SBSA generic watchdogs. */
  watchdogs: {
    refreshFrame: number;
    controlFrame: number;
    interrupt: TimerInterrupt;
    secure: boolean;
  }[];
  /** The types of the platform timers that aren't read here, in their order. */
  other: number[];
};

/** A GTDT's bytes, read. */
export function parseGtdt(table: Uint8Array): Gtdt {
  const t = body(table);
  const out: Gtdt = {
    counterControlBase: t.u64(36),
    counterReadBase: t.u64(80),
    secureEl1: timerInterrupt(t.u32(48), t.u32(52)),
    nonSecureEl1: timerInterrupt(t.u32(56), t.u32(60)),
    virtual: timerInterrupt(t.u32(64), t.u32(68)),
    nonSecureEl2: timerInterrupt(t.u32(72), t.u32(76)),
    virtualEl2:
      t.u8(8) >= 3 && t.u32(96) !== 0
        ? timerInterrupt(t.u32(96), t.u32(100))
        : null,
    alwaysOn: (t.u32(60) & 4) !== 0,
    blocks: [],
    watchdogs: [],
    other: [],
  };
  const count = t.u32(88);
  let o = t.u32(92);
  for (let i = 0; i < count && o + 4 <= t.length; i++) {
    const type = t.u8(o);
    const len = t.u16(o + 1);
    if (len < 4 || o + len > t.length) break;
    if (type === 0 && len >= 20) {
      const frames: Gtdt["blocks"][number]["frames"] = [];
      const n = t.u32(o + 12);
      const at = o + t.u32(o + 16);
      for (let k = 0; k < n && at + 40 * (k + 1) <= o + len; k++) {
        const f = at + 40 * k;
        const common = t.u32(f + 36);
        frames.push({
          number: t.u8(f),
          base: t.u64(f + 4),
          el0Base: t.u64(f + 12),
          physical: timerInterrupt(t.u32(f + 20), t.u32(f + 24)),
          virtual: timerInterrupt(t.u32(f + 28), t.u32(f + 32)),
          secure: (common & 1) !== 0,
          alwaysOn: (common & 2) !== 0,
        });
      }
      out.blocks.push({ base: t.u64(o + 4), frames });
    } else if (type === 1 && len >= 28) {
      const flags = t.u32(o + 24);
      out.watchdogs.push({
        refreshFrame: t.u64(o + 4),
        controlFrame: t.u64(o + 12),
        interrupt: timerInterrupt(t.u32(o + 20), flags),
        secure: (flags & 4) !== 0,
      });
    } else {
      out.other.push(type);
    }
    o += len;
  }
  return out;
}

/** A processor hierarchy node of the PPTT: a package, a cluster, a core or a thread. */
export type PpttNode = {
  /** Where it is in the table: what parents and caches are referred to by. */
  offset: number;
  /** Its parent's offset, or null for a root. */
  parent: number | null;
  physicalPackage: boolean;
  thread: boolean;
  /** It's a leaf: a processor (its processorId is its _UID, the MADT's). */
  leaf: boolean;
  /** Its children are all alike. */
  identical: boolean;
  /** Its ACPI processor ID (a leaf's _UID, or a container's), or null if it isn't given. */
  processorId: number | null;
  /** The offsets of the caches private to it. */
  caches: number[];
};

/** A cache of the PPTT: what isn't given is null. */
export type PpttCache = {
  offset: number;
  /** The next level's offset, or null. */
  nextLevel: number | null;
  size: number | null;
  sets: number | null;
  associativity: number | null;
  allocation: "read" | "write" | "read-write" | null;
  type: "data" | "instruction" | "unified" | null;
  writePolicy: "write-back" | "write-through" | null;
  lineSize: number | null;
  /** Revision 3 on. */
  id: number | null;
};

/** The PPTT: the processors' topology and their caches. */
export type Pptt = { nodes: PpttNode[]; caches: PpttCache[]; other: number[] };

/** A PPTT's bytes, read. */
export function parsePptt(table: Uint8Array): Pptt {
  const t = body(table);
  const out: Pptt = { nodes: [], caches: [], other: [] };
  for (let o = 36; o + 2 <= t.length;) {
    const type = t.u8(o);
    const len = t.u8(o + 1);
    if (len < 2 || o + len > t.length) break;
    if (type === 0 && len >= 20) {
      const flags = t.u32(o + 4);
      const parent = t.u32(o + 8);
      const n = t.u32(o + 16);
      const caches: number[] = [];
      for (let k = 0; k < n && o + 20 + 4 * (k + 1) <= o + len; k++) {
        caches.push(t.u32(o + 20 + 4 * k));
      }
      out.nodes.push({
        offset: o,
        parent: parent === 0 ? null : parent,
        physicalPackage: (flags & 1) !== 0,
        processorId: (flags & 2) !== 0 ? t.u32(o + 12) : null,
        thread: (flags & 4) !== 0,
        leaf: (flags & 8) !== 0,
        identical: (flags & 16) !== 0,
        caches,
      });
    } else if (type === 1 && len >= 24) {
      const flags = t.u32(o + 4);
      const attr = t.u8(o + 21);
      const next = t.u32(o + 8);
      const has = (bit: number) => (flags & (1 << bit)) !== 0;
      out.caches.push({
        offset: o,
        nextLevel: next === 0 ? null : next,
        size: has(0) ? t.u32(o + 12) : null,
        sets: has(1) ? t.u32(o + 16) : null,
        associativity: has(2) ? t.u8(o + 20) : null,
        allocation: has(3)
          ? (["read", "write", "read-write", "read-write"] as const)[attr & 3]
          : null,
        type: has(4)
          ? (["data", "instruction", "unified", "unified"] as const)[
              (attr >> 2) & 3
            ]
          : null,
        writePolicy: has(5)
          ? (attr & 0x10) !== 0
            ? "write-through"
            : "write-back"
          : null,
        lineSize: has(6) ? t.u16(o + 22) : null,
        id: has(7) && len >= 28 ? t.u32(o + 24) : null,
      });
    } else {
      out.other.push(type);
    }
    o += len;
  }
  return out;
}

/** A 64-bit mask, as its two halves. */
export type Mask = { lo: number; hi: number };

/** A PCC register and the masks it's written or checked with. */
export type PccRegister = {
  register: Register | null;
  preserve: Mask;
  set: Mask;
};

/** One of the PCCT's subspaces (channels): what a PCC region's subspace ID is the index of. */
export type PccSubspace = {
  /** Its index: the subspace ID. */
  index: number;
  /** 0 generic, 1 and 2 hardware-reduced, 3 and 4 extended (master, slave); other types aren't read (only their index and type are given). */
  type: number;
  /** The shared memory, and its length. */
  base: number;
  length: number;
  /** The doorbell, rung to send a command. */
  doorbell: PccRegister | null;
  /** µs a command takes at most; how many it takes a minute at most (0: no limit); µs between commands at least. */
  latency: number;
  maxRate: number;
  minTurnaround: number;
  /** The platform's interrupt when a command's done (types 1-4; null for 0, or none). */
  interrupt: {
    gsi: number;
    polarity: "high" | "low";
    trigger: "level" | "edge";
  } | null;
  /** Types 2-4: what's written to acknowledge the interrupt. */
  ack: PccRegister | null;
  /** Types 3 and 4: command complete (its mask checked), command update, and error status registers. */
  commandComplete: { register: Register | null; mask: Mask } | null;
  commandUpdate: PccRegister | null;
  errorStatus: { register: Register | null; mask: Mask } | null;
};

/** The PCCT: Platform Communications Channel subspaces. */
export type Pcct = {
  /** The platform interrupts the OS by the SCI (rather than by the subspaces' interrupts). */
  sciDoorbell: boolean;
  subspaces: PccSubspace[];
};

/** A PCCT's bytes, read. */
export function parsePcct(table: Uint8Array): Pcct {
  const t = body(table);
  const mask = (o: number): Mask => ({ lo: t.u32(o), hi: t.u32(o + 4) });
  const reg = (o: number): PccRegister => ({
    register: t.gas(o),
    preserve: mask(o + 12),
    set: mask(o + 20),
  });
  const out: Pcct = { sciDoorbell: (t.u32(36) & 1) !== 0, subspaces: [] };
  let index = 0;
  for (let o = 48; o + 2 <= t.length; index++) {
    const type = t.u8(o);
    const len = t.u8(o + 1);
    if (len < 2 || o + len > t.length) break;
    const s: PccSubspace = {
      index,
      type,
      base: 0,
      length: 0,
      doorbell: null,
      latency: 0,
      maxRate: 0,
      minTurnaround: 0,
      interrupt: null,
      ack: null,
      commandComplete: null,
      commandUpdate: null,
      errorStatus: null,
    };
    const irq = () => {
      const gsi = t.u32(o + 2);
      const flags = t.u8(o + 6);
      s.interrupt =
        gsi === 0
          ? null
          : {
              gsi,
              polarity: (flags & 1) !== 0 ? "low" : "high",
              trigger: (flags & 2) !== 0 ? "edge" : "level",
            };
    };
    if (type <= 2 && len >= 62) {
      if (type !== 0) irq();
      s.base = t.u64(o + 8);
      s.length = t.u64(o + 16);
      s.doorbell = reg(o + 24);
      s.latency = t.u32(o + 52);
      s.maxRate = t.u32(o + 56);
      s.minTurnaround = t.u16(o + 60);
      if (type === 2 && len >= 90) s.ack = reg(o + 62);
    } else if ((type === 3 || type === 4) && len >= 164) {
      irq();
      s.base = t.u64(o + 8);
      s.length = t.u32(o + 16);
      s.doorbell = reg(o + 20);
      s.latency = t.u32(o + 48);
      s.maxRate = t.u32(o + 52);
      s.minTurnaround = t.u32(o + 56);
      s.ack = reg(o + 60);
      s.commandComplete = { register: t.gas(o + 96), mask: mask(o + 108) };
      s.commandUpdate = reg(o + 116);
      s.errorStatus = { register: t.gas(o + 144), mask: mask(o + 156) };
    }
    out.subspaces.push(s);
    o += len;
  }
  return out;
}

/** One of an IORT node's ID mappings: IDs `inputBase` to `inputBase + count - 1` are the output node's from `outputBase`. */
export type IdMapping = {
  inputBase: number;
  count: number;
  outputBase: number;
  /** The output node's offset. */
  output: number;
  /** Single: the node's own ID (all of its input), not a range. */
  single: boolean;
};

/** A device's memory access properties in the IORT. */
export type MemoryAccess = {
  /** Fully cache coherent (CCA). */
  coherent: boolean;
  /** Allocation hints, and memory access flags, as they are. */
  hints: number;
  flags: number;
};

/** One of the IORT's nodes. */
export type IortNode = {
  /** Where it is in the table: what mappings' outputs and PMCGs refer to. */
  offset: number;
  revision: number;
  /** Its identifier (revision 1 of a node on; else 0). */
  id: number;
  mappings: IdMapping[];
} & (
  | { kind: "its-group"; its: number[] }
  | {
      kind: "named-component";
      /** Its device's path in the namespace. */
      path: string;
      memory: MemoryAccess;
      /** How many bits of address it can use (0: not given). */
      addressBits: number;
    }
  | {
      kind: "root-complex";
      segment: number;
      memory: MemoryAccess;
      /** It supports ATS. */
      ats: boolean;
      addressBits: number;
      pasidBits: number;
    }
  | {
      kind: "smmu";
      base: number;
      span: number;
      model: number;
      flags: number;
      /** Its global, context and PMU interrupts. */
      global: TimerInterrupt[];
      context: TimerInterrupt[];
      pmu: TimerInterrupt[];
    }
  | {
      kind: "smmu-v3";
      base: number;
      model: number;
      flags: number;
      /** Its event queue's, PRI queue's, global error's and sync's interrupts (0: none, or MSIs). */
      event: number;
      pri: number;
      gerror: number;
      sync: number;
      /** Its proximity domain, if the flags say it's valid. */
      domain: number | null;
      /** Which of its mappings is its own (for its MSIs), if the flags say. */
      deviceIdMapping: number | null;
    }
  | {
      kind: "pmcg";
      page0: number;
      page1: number;
      overflowGsiv: number;
      /** The node it monitors' offset. */
      node: number;
    }
  | {
      kind: "rmr";
      flags: number;
      /** Memory to map one to one for the devices that map to it. */
      ranges: { base: number; length: number }[];
    }
  | { kind: "other"; type: number }
);

/** The IORT: Arm's I/O topology (SMMUs, ITS groups and what maps to them). */
export type Iort = { nodes: IortNode[] };

/** An IORT's bytes, read. */
export function parseIort(table: Uint8Array): Iort {
  const t = body(table);
  const nodes: IortNode[] = [];
  const count = t.u32(36);
  let o = t.u32(40);
  for (let i = 0; i < count && o + 16 <= t.length; i++) {
    const type = t.u8(o);
    const len = t.u16(o + 1);
    if (len < 16 || o + len > t.length) break;
    const end = o + len;
    const revision = t.u8(o + 3);
    const mappings: IdMapping[] = [];
    const n = t.u32(o + 8);
    const at = o + t.u32(o + 12);
    for (let k = 0; k < n && at + 20 * (k + 1) <= end; k++) {
      const m = at + 20 * k;
      mappings.push({
        inputBase: t.u32(m),
        count: t.u32(m + 4) + 1,
        outputBase: t.u32(m + 8),
        output: t.u32(m + 12),
        single: (t.u32(m + 16) & 1) !== 0,
      });
    }
    const head = { offset: o, revision, id: t.u32(o + 4), mappings };
    const memory = (m: number): MemoryAccess => ({
      coherent: t.u32(m) === 1,
      hints: t.u8(m + 4),
      flags: t.u8(m + 7),
    });
    const irqs = (off: number, k: number): TimerInterrupt[] => {
      const out: TimerInterrupt[] = [];
      for (let j = 0; j < k && o + off + 8 * (j + 1) <= end; j++) {
        const p = o + off + 8 * j;
        out.push(timerInterrupt(t.u32(p), t.u32(p + 4) & 1));
      }
      return out;
    };
    switch (type) {
      case 0: {
        const its: number[] = [];
        const k = t.u32(o + 16);
        for (let j = 0; j < k && o + 20 + 4 * (j + 1) <= end; j++) {
          its.push(t.u32(o + 20 + 4 * j));
        }
        nodes.push({ ...head, kind: "its-group", its });
        break;
      }
      case 1:
        nodes.push({
          ...head,
          kind: "named-component",
          memory: memory(o + 20),
          addressBits: t.u8(o + 28),
          path: t.text(o + 29, Math.max(0, Math.min(end, at) - (o + 29))),
        });
        break;
      case 2:
        nodes.push({
          ...head,
          kind: "root-complex",
          memory: memory(o + 16),
          ats: (t.u32(o + 24) & 1) !== 0,
          segment: t.u32(o + 28),
          addressBits: revision >= 1 ? t.u8(o + 32) : 0,
          pasidBits: revision >= 3 ? t.u16(o + 33) & 0x1f : 0,
        });
        break;
      case 3:
        nodes.push({
          ...head,
          kind: "smmu",
          base: t.u64(o + 16),
          span: t.u64(o + 24),
          model: t.u32(o + 32),
          flags: t.u32(o + 36),
          // The global interrupts are two pairs (NSgIrpt, NSgCfgIrpt).
          global: irqs(t.u32(o + 40), 2),
          context: irqs(t.u32(o + 48), t.u32(o + 44)),
          pmu: irqs(t.u32(o + 56), t.u32(o + 52)),
        });
        break;
      case 4: {
        const flags = t.u32(o + 24);
        nodes.push({
          ...head,
          kind: "smmu-v3",
          base: t.u64(o + 16),
          flags,
          model: t.u32(o + 40),
          event: t.u32(o + 44),
          pri: t.u32(o + 48),
          gerror: t.u32(o + 52),
          sync: t.u32(o + 56),
          domain: flags & 8 ? t.u32(o + 60) : null,
          deviceIdMapping: flags & 16 ? t.u32(o + 64) : null,
        });
        break;
      }
      case 5:
        nodes.push({
          ...head,
          kind: "pmcg",
          page0: t.u64(o + 16),
          overflowGsiv: t.u32(o + 24),
          node: t.u32(o + 28),
          page1: t.u64(o + 32),
        });
        break;
      case 6: {
        const ranges: { base: number; length: number }[] = [];
        const k = t.u32(o + 20);
        const r = o + t.u32(o + 24);
        for (let j = 0; j < k && r + 20 * (j + 1) <= end; j++) {
          ranges.push({
            base: t.u64(r + 20 * j),
            length: t.u64(r + 20 * j + 8),
          });
        }
        nodes.push({ ...head, kind: "rmr", flags: t.u32(o + 16), ranges });
        break;
      }
      default:
        nodes.push({ ...head, kind: "other", type });
    }
    o = end;
  }
  return { nodes };
}

/**
 * Follows `id` (a requester ID, or a named component's own: any, as its
 * mapping is single) from the node at `from` through the IORT's mappings,
 * as Linux's iort_node_map_id does, until a node of a kind in `to` (by
 * default an ITS group: the device ID its MSIs carry; an SMMU's kind: its
 * stream ID). The node and the ID there; null if a node maps no such ID,
 * or the mappings go round (32 steps at most).
 */
export function mapId(
  iort: Iort,
  from: number,
  id: number,
  to: IortNode["kind"][] = ["its-group"],
): { node: IortNode; id: number } | null {
  const byOffset = new Map(iort.nodes.map((n) => [n.offset, n]));
  let node = byOffset.get(from);
  for (let step = 0; node !== undefined && step < 32; step++) {
    if (to.indexOf(node.kind) >= 0) return { node, id };
    let next: IdMapping | undefined;
    for (const m of node.mappings) {
      if (m.single || (id >= m.inputBase && id - m.inputBase < m.count)) {
        next = m;
        break;
      }
    }
    if (next === undefined) return null;
    id = next.single
      ? next.outputBase
      : next.outputBase + (id - next.inputBase);
    node = byOffset.get(next.output);
  }
  return null;
}

/** One of the CEDT's structures. */
export type CedtEntry =
  | {
      kind: "host-bridge";
      /** Its host bridge's _UID. */
      uid: number;
      /** 0: CXL 1.1 (its RCRB), 1: CXL 2.0 or later (its component registers). */
      version: number;
      base: number;
      length: number;
    }
  | {
      kind: "memory-window";
      base: number;
      size: number;
      /** How many ways it's interleaved, and how many bytes go to a target before the next. */
      ways: number;
      granularity: number;
      /** 0: modulo, 1: XOR. */
      arithmetic: number;
      /** What it can be: device coherent (type 2), host-only coherent (type 3), volatile, persistent, with a fixed configuration. */
      restrictions: {
        deviceCoherent: boolean;
        hostOnlyCoherent: boolean;
        volatile: boolean;
        persistent: boolean;
        fixedConfig: boolean;
      };
      /** Its QoS throttling group. */
      qtg: number;
      /** The _UIDs of the host bridges it interleaves, in order. */
      targets: number[];
    }
  | { kind: "other"; type: number };

/** The CEDT: CXL's host bridges and fixed memory windows. */
export type Cedt = { entries: CedtEntry[] };

/** An encoded number of interleave ways (CXL's ENIW): 1, 2, 4, 8 or 16, or 3, 6 or 12; 0 if it's reserved. */
function interleaveWays(eniw: number): number {
  if (eniw <= 4) return 1 << eniw;
  if (eniw >= 8 && eniw <= 10) return 3 << (eniw - 8);
  return 0;
}

/** A CEDT's bytes, read. */
export function parseCedt(table: Uint8Array): Cedt {
  const t = body(table);
  const entries: CedtEntry[] = [];
  for (let o = 36; o + 4 <= t.length;) {
    const type = t.u8(o);
    const len = t.u16(o + 2);
    if (len < 4 || o + len > t.length) break;
    if (type === 0 && len >= 32) {
      entries.push({
        kind: "host-bridge",
        uid: t.u32(o + 4),
        version: t.u32(o + 8),
        base: t.u64(o + 16),
        length: t.u64(o + 24),
      });
    } else if (type === 1 && len >= 36) {
      const ways = interleaveWays(t.u8(o + 24));
      const r = t.u16(o + 32);
      const targets: number[] = [];
      for (let k = 0; k < ways && 36 + 4 * (k + 1) <= len; k++) {
        targets.push(t.u32(o + 36 + 4 * k));
      }
      entries.push({
        kind: "memory-window",
        base: t.u64(o + 8),
        size: t.u64(o + 16),
        ways,
        granularity: 256 * 2 ** t.u32(o + 28),
        arithmetic: t.u8(o + 25),
        restrictions: {
          deviceCoherent: (r & 1) !== 0,
          hostOnlyCoherent: (r & 2) !== 0,
          volatile: (r & 4) !== 0,
          persistent: (r & 8) !== 0,
          fixedConfig: (r & 16) !== 0,
        },
        qtg: t.u16(o + 34),
        targets,
      });
    } else {
      entries.push({ kind: "other", type });
    }
    o += len;
  }
  return { entries };
}

/** One of the HMAT's structures. */
export type HmatEntry =
  | {
      kind: "memory-domain";
      /** A memory proximity domain, and the initiator (processor) domain attached to it, if the flags say there's one. */
      memory: number;
      initiator: number | null;
    }
  | {
      kind: "locality";
      /** 0: the memory, 1-3: the memory side cache of that level. */
      hierarchy: number;
      /** What it measures: "access", "read" or "write", latency or bandwidth. */
      measure: "latency" | "bandwidth";
      access: "access" | "read" | "write";
      /**
       * The initiator and target domains, and from each initiator (its row)
       * to each target, the latency (picoseconds) or bandwidth (MB/s), null
       * where there's none; rows the structure is too short for are left out.
       */
      initiators: number[];
      targets: number[];
      values: (number | null)[][];
    }
  | {
      kind: "cache";
      memory: number;
      size: number;
      /** How many levels there are, and which this is. */
      levels: number;
      level: number;
      /** 0: none, 1: direct mapped, 2: complex. */
      associativity: number;
      /** 0: none, 1: write back, 2: write through. */
      writePolicy: number;
      lineSize: number;
      smbiosHandles: number[];
    }
  | { kind: "other"; type: number };

/** The HMAT: memory's latency and bandwidth between proximity domains, and memory side caches. */
export type Hmat = { revision: number; entries: HmatEntry[] };

const HMAT_ACCESS = ["access", "read", "write"] as const;

/**
 * An HMAT's bytes, read as ACPI 6.3 and later have them (revision 2; 6.2's,
 * revision 1, had other units and flags). Latencies and bandwidths of a
 * data type 6.5 doesn't have are given by their type only.
 */
export function parseHmat(table: Uint8Array): Hmat {
  const t = body(table);
  const entries: HmatEntry[] = [];
  for (let o = 40; o + 8 <= t.length;) {
    const type = t.u16(o);
    const len = t.u32(o + 4);
    if (len < 8 || o + len > t.length) break;
    const end = o + len;
    if (type === 0 && len >= 40) {
      entries.push({
        kind: "memory-domain",
        memory: t.u32(o + 16),
        initiator: t.u16(o + 8) & 1 ? t.u32(o + 12) : null,
      });
    } else if (type === 1 && len >= 32 && t.u8(o + 9) <= 5) {
      const dataType = t.u8(o + 9);
      const ni = t.u32(o + 12);
      const nt = t.u32(o + 16);
      const base = t.u64(o + 24);
      const initiators: number[] = [];
      const targets: number[] = [];
      let p = o + 32;
      for (let i = 0; i < ni && p + 4 <= end; i++, p += 4)
        initiators.push(t.u32(p));
      for (let i = 0; i < nt && p + 4 <= end; i++, p += 4)
        targets.push(t.u32(p));
      // Only the rows the structure has (counts it hasn't the bytes for
      // would make a matrix of nothing, quadratic in its length).
      const values: (number | null)[][] = [];
      for (let i = 0; i < initiators.length; i++) {
        if (p + 2 * targets.length > end) break;
        const row: (number | null)[] = [];
        for (let j = 0; j < targets.length; j++, p += 2) {
          const v = t.u16(p);
          // 0 and 0xFFFF: none, as Linux reads them.
          row.push(v === 0 || v === 0xffff ? null : v * base);
        }
        values.push(row);
      }
      entries.push({
        kind: "locality",
        hierarchy: t.u8(o + 8) & 0xf,
        measure: dataType < 3 ? "latency" : "bandwidth",
        access: HMAT_ACCESS[dataType % 3],
        initiators,
        targets,
        values,
      });
    } else if (type === 2 && len >= 32) {
      const a = t.u32(o + 24);
      const handles: number[] = [];
      const n = t.u16(o + 30);
      for (let i = 0; i < n && o + 32 + 2 * (i + 1) <= end; i++) {
        handles.push(t.u16(o + 32 + 2 * i));
      }
      entries.push({
        kind: "cache",
        memory: t.u32(o + 8),
        size: t.u64(o + 16),
        levels: a & 0xf,
        level: (a >>> 4) & 0xf,
        associativity: (a >>> 8) & 0xf,
        writePolicy: (a >>> 12) & 0xf,
        lineSize: a >>> 16,
        smbiosHandles: handles,
      });
    } else {
      entries.push({ kind: "other", type });
    }
    o = end;
  }
  return { revision: t.u8(8), entries };
}

/**
 * The FPDT: where the firmware's performance records are. They're in
 * tables of their own, in memory the firmware keeps (each with an 8-byte
 * header: its signature and its length, the u32 at 4), which
 * parseFbpt() and parseS3pt() read.
 */
export type Fpdt = {
  /** The Firmware Basic Boot Performance Table's address (null: none). */
  fbpt: number | null;
  /** The S3 Performance Table's address (null: none). */
  s3pt: number | null;
  /** The types of the records that aren't read here (vendors' are 0x3000 to 0x3FFF), in their order. */
  other: number[];
};

/** An FPDT's bytes, read. */
export function parseFpdt(table: Uint8Array): Fpdt {
  const t = body(table);
  const out: Fpdt = { fbpt: null, s3pt: null, other: [] };
  for (let o = 36; o + 4 <= t.length;) {
    const type = t.u16(o);
    const len = t.u8(o + 2);
    if (len < 4 || o + len > t.length) break;
    if ((type === 0 || type === 1) && len >= 16) {
      const a = t.u64(o + 8);
      const at = a === 0 ? null : a;
      if (type === 0) out.fbpt = at;
      else out.s3pt = at;
    } else out.other.push(type);
    o += len;
  }
  return out;
}

/** A performance table's length, from its first 8 bytes (its signature, then the u32 at 4). */
export function performanceTableLength(header: Uint8Array): number {
  return new Bytes(header).u32(4);
}

/** The firmware's boot, in nanoseconds since the processor's reset (0: not recorded). */
export type FirmwareBootPerformance = {
  /** When the reset ended: the timer's start. */
  resetEnd: number;
  /** When the OS loader was loaded, and started (its LoadImage and StartImage). */
  loaderLoadImage: number;
  loaderStartImage: number;
  /** When the loader called ExitBootServices, and when that returned. */
  exitBootServicesEntry: number;
  exitBootServicesExit: number;
};

/** An FBPT's bytes (FPDT's `fbpt`, as long as performanceTableLength() says), read: null if it isn't one, or has no boot record. */
export function parseFbpt(bytes: Uint8Array): FirmwareBootPerformance | null {
  const t = new Bytes(bytes);
  if (t.text(0, 4) !== "FBPT") return null;
  const end = Math.min(t.length, t.u32(4));
  for (let o = 8; o + 4 <= end;) {
    const type = t.u16(o);
    const len = t.u8(o + 2);
    if (len < 4 || o + len > end) break;
    if (type === 2 && len >= 48) {
      return {
        resetEnd: t.u64(o + 8),
        loaderLoadImage: t.u64(o + 16),
        loaderStartImage: t.u64(o + 24),
        exitBootServicesEntry: t.u64(o + 32),
        exitBootServicesExit: t.u64(o + 40),
      };
    }
    o += len;
  }
  return null;
}

/** The last resume from S3, and suspend to it, in nanoseconds (null: no such record). */
export type S3Performance = {
  resume: {
    /** How many times the machine has resumed from S3 since it booted. */
    count: number;
    /** How long the last took, from the reset to the OS's waking vector, and their average. */
    last: number;
    average: number;
  } | null;
  suspend: {
    /** When the OS wrote SLP_TYP, and when the firmware was about to sleep. */
    start: number;
    end: number;
  } | null;
};

/** An S3PT's bytes (FPDT's `s3pt`, as long as performanceTableLength() says), read: null if it isn't one. */
export function parseS3pt(bytes: Uint8Array): S3Performance | null {
  const t = new Bytes(bytes);
  if (t.text(0, 4) !== "S3PT") return null;
  const end = Math.min(t.length, t.u32(4));
  const out: S3Performance = { resume: null, suspend: null };
  for (let o = 8; o + 4 <= end;) {
    const type = t.u16(o);
    const len = t.u8(o + 2);
    if (len < 4 || o + len > end) break;
    if (type === 0 && len >= 24) {
      out.resume = {
        count: t.u32(o + 4),
        last: t.u64(o + 8),
        average: t.u64(o + 16),
      };
    } else if (type === 1 && len >= 20) {
      out.suspend = { start: t.u64(o + 4), end: t.u64(o + 12) };
    }
    o += len;
  }
  return out;
}

/** The WSMT: what the firmware's SMM handlers promise (Windows SMM Security Mitigations). */
export type Wsmt = {
  /** Its SMM communication buffers are fixed: the handlers use no others. */
  fixedCommBuffers: boolean;
  /** Pointers within those buffers are checked too (only with fixedCommBuffers). */
  nestedPointerProtection: boolean;
  /** The handlers don't let the OS's configuration of I/O, MMIO and the like be changed. */
  systemResourceProtection: boolean;
};

/** A WSMT's bytes, read. */
export function parseWsmt(table: Uint8Array): Wsmt {
  const flags = body(table).u32(36);
  return {
    fixedCommBuffers: (flags & 1) !== 0,
    nestedPointerProtection: (flags & 2) !== 0,
    systemResourceProtection: (flags & 4) !== 0,
  };
}

/**
 * The SBST: at what the OS should warn of a smart battery's charge, and
 * act. The spec's unit is mWh; firmware gives what it gives (0s, or
 * Apple's 30, 20 and 10).
 */
export type Sbst = {
  warning: number;
  low: number;
  critical: number;
};

/** An SBST's bytes, read. */
export function parseSbst(table: Uint8Array): Sbst {
  const t = body(table);
  return { warning: t.u32(36), low: t.u32(40), critical: t.u32(44) };
}

/**
 * How a TPM 2.0 is started, as Linux names the TPM2 table's values:
 * "acpi" its _DSM, "tis" the memory-mapped FIFO (TIS, at 0xFED40000),
 * "crb" the Command Response Buffer, "crb-acpi" a CRB its _DSM starts,
 * "crb-smc" one an Arm SMC starts, "crb-ffa" one Arm FF-A does, "pluton"
 * Microsoft's Pluton; another value as it is.
 */
export type TpmStartMethod =
  | "acpi"
  | "tis"
  | "crb"
  | "crb-acpi"
  | "crb-smc"
  | "crb-ffa"
  | "pluton"
  | number;

const START_METHODS: Record<number, TpmStartMethod> = {
  2: "acpi",
  6: "tis",
  7: "crb",
  8: "crb-acpi",
  11: "crb-smc",
  13: "pluton",
  15: "crb-ffa",
};

/** The TPM2 table (the TCG's): where a TPM 2.0 is and how it's started. */
export type Tpm2 = {
  /** 0: a client platform's, 1: a server's. */
  platformClass: number;
  /** Its CRB control area's address (null: none, as a TIS has none). */
  controlArea: number | null;
  startMethod: TpmStartMethod;
  /** The start method's parameters, as they are (12 bytes, Pluton's 16; fewer in older tables). */
  parameters: Uint8Array;
  /** Pluton's: its start and reply registers' addresses (null for other methods). */
  pluton: { start: number; reply: number } | null;
  /** The event log's area, where the table says (null: it doesn't, or its address or length is 0, which Linux takes as none). */
  log: { minimumLength: number; address: number } | null;
};

/** A TPM2 table's bytes, read. */
export function parseTpm2(table: Uint8Array): Tpm2 {
  const t = body(table);
  const method = t.u32(48);
  const startMethod = START_METHODS[method] ?? method;
  // Linux's acpi_tpm2_phy: 12 bytes of parameters (Pluton's 16), then
  // the log area's minimum length and address, where the table is that
  // long.
  const size = method === 13 ? 16 : 12;
  const n = Math.max(0, Math.min(size, t.length - 52));
  const parameters = t.b.slice(52, 52 + n);
  const control = t.u64(40);
  let log: Tpm2["log"] = null;
  if (t.length >= 52 + size + 12) {
    const minimumLength = t.u32(52 + size);
    const address = t.u64(56 + size);
    if (address !== 0 && minimumLength !== 0) log = { minimumLength, address };
  }
  return {
    platformClass: t.u16(36),
    controlArea: control === 0 ? null : control,
    startMethod,
    parameters,
    pluton:
      method === 13 && n === 16 ? { start: t.u64(52), reply: t.u64(60) } : null,
    log,
  };
}

/** One of a WDAT's instructions: what's done to a register for one of its actions (wdat.ts has their numbers). */
export type WatchdogInstruction = {
  action: number;
  /** 0: read a value, 1: read the countdown, 2: write a value, 3: write the countdown. */
  instruction: number;
  /** A write keeps the register's bits outside the mask (reads it first). */
  preserve: boolean;
  register: Register;
  /** What a read is compared with, or a write writes (within the mask). */
  value: number;
  /** Which bits, from the register's bit offset. */
  mask: number;
};

/** The WDAT: a watchdog timer, and the instructions of each of its actions. */
export type Wdat = {
  /** The PCI device its registers are, if they're one's (null: they aren't). */
  pci: { segment: number; bus: number; device: number; fn: number } | null;
  /** Milliseconds a count. */
  period: number;
  maxCount: number;
  minCount: number;
  /** It's enabled (if not, the OS isn't to use it). */
  enabled: boolean;
  /** It stops while the machine sleeps. */
  stoppedInSleep: boolean;
  /** In the table's order; an entry without a register is left out. */
  instructions: WatchdogInstruction[];
};

/** A WDAT's bytes, read. */
export function parseWdat(table: Uint8Array): Wdat {
  const t = body(table);
  const segment = t.u16(40);
  const flags = t.u8(60);
  const instructions: WatchdogInstruction[] = [];
  const count = t.u32(64);
  for (let i = 0, o = 68; i < count && o + 24 <= t.length; i++, o += 24) {
    const register = t.gas(o + 4);
    if (register === null) continue;
    const ins = t.u8(o + 1);
    instructions.push({
      action: t.u8(o),
      instruction: ins & 0x7f,
      preserve: (ins & 0x80) !== 0,
      register,
      value: t.u32(o + 16),
      mask: t.u32(o + 20),
    });
  }
  return {
    pci:
      segment === 0xff || segment === 0xffff
        ? null
        : { segment, bus: t.u8(42), device: t.u8(43), fn: t.u8(44) },
    period: t.u32(48),
    maxCount: t.u32(52),
    minCount: t.u32(56),
    enabled: (flags & 1) !== 0,
    stoppedInSleep: (flags & 0x80) !== 0,
    instructions,
  };
}

/** The BERT: where the errors the firmware saw before this boot are (a Generic Error Status Block, which parseErrorStatus() reads). */
export type Bert = {
  /** Null if the table says none. */
  region: { address: number; length: number } | null;
};

/** A BERT's bytes, read. */
export function parseBert(table: Uint8Array): Bert {
  const t = body(table);
  const length = t.u32(36);
  const address = t.u64(40);
  return {
    region: address === 0 || length === 0 ? null : { address, length },
  };
}

/** An error's severity, as APEI and UEFI's CPER number them (another value as it is). */
export type ErrorSeverity =
  "recoverable" | "fatal" | "corrected" | "none" | number;

const SEVERITIES: ErrorSeverity[] = [
  "recoverable",
  "fatal",
  "corrected",
  "none",
];

function severity(n: number): ErrorSeverity {
  return SEVERITIES[n] ?? n;
}

/** When an error was recorded (CPER's timestamp, read from BCD). */
export type ErrorTimestamp = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** It's the time the error happened, not only when it was recorded. */
  precise: boolean;
};

/** One error's section in a Generic Error Status Block. */
export type GenericErrorData = {
  /** What kind of error (a UEFI CPER section type's GUID: its data's form), as uuidText() writes it. */
  sectionType: string;
  severity: ErrorSeverity;
  revision: number;
  /** The field-replaceable unit's GUID and text, where they're valid. */
  fruId: string | null;
  fruText: string | null;
  timestamp: ErrorTimestamp | null;
  /** The section's own bytes, as the section type lays them out. */
  data: Uint8Array;
};

/** A Generic Error Status Block: what BERT's region, and HEST's generic error sources, have. */
export type GenericErrorStatus = {
  /** There's an uncorrectable error, a correctable one, more than one of each. */
  uncorrectable: boolean;
  correctable: boolean;
  multipleUncorrectable: boolean;
  multipleCorrectable: boolean;
  severity: ErrorSeverity;
  /** The errors' sections, those whose bytes are there (the block's count says how many it means). */
  entries: GenericErrorData[];
  count: number;
  /** Raw error data, in no form ACPI says. */
  raw: Uint8Array;
};

/** A BCD byte's value. */
function bcd(b: number): number {
  return (b >> 4) * 10 + (b & 15);
}

/**
 * A Generic Error Status Block's bytes, read: null if its status says
 * there's no error. Sections are read as far as the block's data length
 * and the bytes go.
 */
export function parseErrorStatus(bytes: Uint8Array): GenericErrorStatus | null {
  const t = new Bytes(bytes);
  const status = t.u32(0);
  if ((status & 0x3fff) === 0) return null;
  const rawOffset = t.u32(4);
  const rawLength = t.u32(8);
  const dataEnd = Math.min(t.length, 20 + t.u32(12));
  const entries: GenericErrorData[] = [];
  for (let o = 20; o + 64 <= dataEnd;) {
    const revision = t.u16(o + 20);
    const valid = t.u8(o + 22);
    const header = revision >= 0x300 ? 72 : 64;
    const len = t.u32(o + 24);
    if (o + header > dataEnd) break;
    const end = Math.min(dataEnd, o + header + len);
    let timestamp: ErrorTimestamp | null = null;
    if (header === 72 && (valid & 4) !== 0) {
      timestamp = {
        second: bcd(t.u8(o + 64)),
        minute: bcd(t.u8(o + 65)),
        hour: bcd(t.u8(o + 66)),
        precise: (t.u8(o + 67) & 1) !== 0,
        day: bcd(t.u8(o + 68)),
        month: bcd(t.u8(o + 69)),
        year: bcd(t.u8(o + 71)) * 100 + bcd(t.u8(o + 70)),
      };
    }
    entries.push({
      sectionType: uuidText(bytes, o),
      severity: severity(t.u32(o + 16)),
      revision,
      fruId: (valid & 1) !== 0 ? uuidText(bytes, o + 28) : null,
      fruText: (valid & 2) !== 0 ? t.text(o + 44, 20) : null,
      timestamp,
      data: bytes.slice(o + header, end),
    });
    o = o + header + len;
  }
  const rawEnd = Math.min(t.length, rawOffset + rawLength);
  return {
    uncorrectable: (status & 1) !== 0,
    correctable: (status & 2) !== 0,
    multipleUncorrectable: (status & 4) !== 0,
    multipleCorrectable: (status & 8) !== 0,
    severity: severity(t.u32(16)),
    entries,
    count: (status >>> 4) & 0x3ff,
    raw:
      rawLength === 0 || rawOffset >= rawEnd
        ? new Uint8Array(0)
        : bytes.slice(rawOffset, rawEnd),
  };
}

/** How an error source tells the OS of an error (HEST's notification structure). */
export type HestNotify = {
  /** 0 polled, 1 an external interrupt, 2 a local one, 3 the SCI, 4 an NMI, 5 CMCI, 6 MCE, 7 a GPIO signal, 8 SEA, 9 SEI, 10 a GSIV, 11 a software delegated exception. */
  type: number;
  /** Milliseconds between polls (polled sources). */
  pollInterval: number;
  /** The interrupt's vector, or GSIV, as the type has it. */
  vector: number;
  pollingThreshold: { value: number; window: number };
  errorThreshold: { value: number; window: number };
  /** Which of these the OS may change (bit 0 the type, 1 the poll interval, ...). */
  configWriteEnable: number;
};

/** An IA-32 machine check bank, as HEST's machine check sources list them (28 bytes each). */
export type HestBank = {
  number: number;
  clearStatusOnInit: boolean;
  /** 0: IA-32's MCA format, 1: Intel 64's, 2: AMD64's. */
  statusFormat: number;
  /** The MSRs of its control, status, address and misc registers, and the control's initial value. */
  controlRegister: number;
  controlData: Mask;
  statusRegister: number;
  addressRegister: number;
  miscRegister: number;
};

/** What every source has. firmwareFirst: the firmware handles its errors first; ghesAssist: a GHES gives more of them. */
type HestCommon = {
  sourceId: number;
  enabled: boolean;
  /** How many error records to keep ready, and the most sections one has. */
  records: number;
  maxSections: number;
};

/** One of a HEST's error sources. */
export type HestSource =
  | (HestCommon & {
      kind: "ia32-mce" | "ia32-cmc" | "ia32-deferred";
      firmwareFirst: boolean;
      ghesAssist: boolean;
      /** A machine check's IA32_MCG_CAP and IA32_MCG_CTL values (null for the others). */
      globalCapability: Mask | null;
      globalControl: Mask | null;
      /** How corrected and deferred machine checks are told (null for machine checks). */
      notify: HestNotify | null;
      banks: HestBank[];
    })
  | (HestCommon & { kind: "nmi"; maxRawDataLength: number })
  | (HestCommon & {
      kind: "aer-root" | "aer-endpoint" | "aer-bridge";
      firmwareFirst: boolean;
      /** It's for every device of its kind, not the one its address says. */
      global: boolean;
      segment: number;
      bus: number;
      device: number;
      fn: number;
      /** What's written to the device's registers: Device Control, and AER's masks, severity and capabilities. */
      deviceControl: number;
      uncorrectableMask: number;
      uncorrectableSeverity: number;
      correctableMask: number;
      advancedCapabilities: number;
      /** A root port's Root Error Command (null for the others). */
      rootErrorCommand: number | null;
      /** A bridge's secondary side's (null for the others). */
      secondary: {
        uncorrectableMask: number;
        uncorrectableSeverity: number;
        advancedCapabilities: number;
      } | null;
    })
  | (HestCommon & {
      kind: "ghes";
      /** The source it gives more of (null: none). */
      relatedSourceId: number | null;
      maxRawDataLength: number;
      /** A register with the address of its Generic Error Status Block (parseErrorStatus()), as long as errorBlockLength. */
      errorStatusAddress: Register | null;
      errorBlockLength: number;
      notify: HestNotify;
      /** Version 2's: how the OS says it has read the block (the register read, kept by `preserve`, ORed with `write`, written back). */
      readAck: {
        register: Register | null;
        preserve: Mask;
        write: Mask;
      } | null;
    });

/** The HEST: the hardware's error sources. */
export type Hest = {
  sources: HestSource[];
  /** The type of a source that isn't read here: the ones after it aren't either (their place isn't known). */
  other: number[];
};

/** A HEST's bytes, read. A source that runs past the end, and what follows one of an unknown type, are left out. */
export function parseHest(table: Uint8Array): Hest {
  const t = body(table);
  const out: Hest = { sources: [], other: [] };
  const mask = (o: number): Mask => ({ lo: t.u32(o), hi: t.u32(o + 4) });
  const notify = (o: number): HestNotify => ({
    type: t.u8(o),
    configWriteEnable: t.u16(o + 2),
    pollInterval: t.u32(o + 4),
    vector: t.u32(o + 8),
    pollingThreshold: { value: t.u32(o + 12), window: t.u32(o + 16) },
    errorThreshold: { value: t.u32(o + 20), window: t.u32(o + 24) },
  });
  const banks = (o: number, n: number): HestBank[] => {
    const list: HestBank[] = [];
    for (let i = 0; i < n; i++, o += 28) {
      list.push({
        number: t.u8(o),
        clearStatusOnInit: t.u8(o + 1) !== 0,
        statusFormat: t.u8(o + 2),
        controlRegister: t.u32(o + 4),
        controlData: mask(o + 8),
        statusRegister: t.u32(o + 16),
        addressRegister: t.u32(o + 20),
        miscRegister: t.u32(o + 24),
      });
    }
    return list;
  };
  const count = t.u32(36);
  for (let i = 0, o = 40; i < count && o + 4 <= t.length; i++) {
    const type = t.u16(o);
    let size: number;
    if (type === 0) size = 40 + 28 * t.u8(o + 32);
    else if (type === 1 || type === 11) size = 48 + 28 * t.u8(o + 44);
    else if (type === 2) size = 20;
    else if (type === 6) size = 48;
    else if (type === 7) size = 44;
    else if (type === 8) size = 56;
    else if (type === 9) size = 64;
    else if (type === 10) size = 92;
    else {
      out.other.push(type);
      break;
    }
    if (o + size > t.length) break;
    const flags = t.u8(o + 6);
    const common: HestCommon = {
      sourceId: t.u16(o + 2),
      enabled: t.u8(o + 7) !== 0,
      records: t.u32(o + 8),
      maxSections: t.u32(o + 12),
    };
    if (type === 0 || type === 1 || type === 11) {
      out.sources.push({
        ...common,
        kind:
          type === 0 ? "ia32-mce" : type === 1 ? "ia32-cmc" : "ia32-deferred",
        firmwareFirst: (flags & 1) !== 0,
        ghesAssist: (flags & 4) !== 0,
        globalCapability: type === 0 ? mask(o + 16) : null,
        globalControl: type === 0 ? mask(o + 24) : null,
        notify: type === 0 ? null : notify(o + 16),
        banks:
          type === 0
            ? banks(o + 40, t.u8(o + 32))
            : banks(o + 48, t.u8(o + 44)),
      });
    } else if (type === 2) {
      // No flags or enabled byte: a reserved u32 where they'd be.
      out.sources.push({
        ...common,
        enabled: true,
        kind: "nmi",
        maxRawDataLength: t.u32(o + 16),
      });
    } else if (type >= 6 && type <= 8) {
      const where = t.u32(o + 16);
      out.sources.push({
        ...common,
        kind:
          type === 6 ? "aer-root" : type === 7 ? "aer-endpoint" : "aer-bridge",
        firmwareFirst: (flags & 1) !== 0,
        global: (flags & 2) !== 0,
        segment: (where >>> 8) & 0xffff,
        bus: where & 0xff,
        device: t.u16(o + 20),
        fn: t.u16(o + 22),
        deviceControl: t.u16(o + 24),
        uncorrectableMask: t.u32(o + 28),
        uncorrectableSeverity: t.u32(o + 32),
        correctableMask: t.u32(o + 36),
        advancedCapabilities: t.u32(o + 40),
        rootErrorCommand: type === 6 ? t.u32(o + 44) : null,
        secondary:
          type === 8
            ? {
                uncorrectableMask: t.u32(o + 44),
                uncorrectableSeverity: t.u32(o + 48),
                advancedCapabilities: t.u32(o + 52),
              }
            : null,
      });
    } else {
      const related = t.u16(o + 4);
      out.sources.push({
        ...common,
        kind: "ghes",
        relatedSourceId: related === 0xffff ? null : related,
        maxRawDataLength: t.u32(o + 16),
        errorStatusAddress: t.gas(o + 20),
        notify: notify(o + 32),
        errorBlockLength: t.u32(o + 60),
        readAck:
          type === 10
            ? {
                register: t.gas(o + 64),
                preserve: mask(o + 76),
                write: mask(o + 84),
              }
            : null,
      });
    }
    o += size;
  }
  return out;
}

/** The DBGP: Microsoft's older debug port table (DBG2 supersedes it). */
export type Dbgp = {
  /** 0: a full 16550, 1: a subset of one's (its registers as DBG2's 16550 subtype has them). */
  interfaceType: number;
  register: Register | null;
};

/** A DBGP's bytes, read. */
export function parseDbgp(table: Uint8Array): Dbgp {
  const t = body(table);
  return { interfaceType: t.u8(36), register: t.gas(40) };
}

/**
 * The TCPA: a TPM 1.2's event log (as Linux's TPM event log code reads
 * it), and a server's TPM's interface.
 */
export type Tcpa = {
  /** 0: a client platform's, 1: a server's. */
  platformClass: number;
  /** The log area's minimum length and address (null: none, or its address or length is 0, as Linux takes it). */
  log: { minimumLength: number; address: number } | null;
  /** A server's (null on a client): the spec's revision, how the TPM is reached and interrupts. */
  server: {
    specRevision: number;
    deviceFlags: number;
    interruptFlags: number;
    gpe: number;
    gsi: number;
    address: Register | null;
    configAddress: Register | null;
    pci: { segment: number; bus: number; device: number; fn: number };
  } | null;
};

/** A TCPA's bytes, read. */
export function parseTcpa(table: Uint8Array): Tcpa {
  const t = body(table);
  const platformClass = t.u16(36);
  const server = platformClass === 1;
  // A client's length is 32 bits, after the class; a server's 64, after
  // 2 reserved bytes.
  const minimumLength = server ? t.u64(40) : t.u32(38);
  const address = server ? t.u64(48) : t.u64(42);
  return {
    platformClass,
    log:
      address === 0 || minimumLength === 0 ? null : { minimumLength, address },
    server: server
      ? {
          specRevision: t.u16(56),
          deviceFlags: t.u8(58),
          interruptFlags: t.u8(59),
          gpe: t.u8(60),
          gsi: t.u32(64),
          address: t.gas(68),
          configAddress: t.gas(84),
          pci: {
            segment: t.u8(96),
            bus: t.u8(97),
            device: t.u8(98),
            fn: t.u8(99),
          },
        }
      : null,
  };
}

/** A UEFI table: data of the firmware's, of the kind its GUID says. */
export type UefiTable = {
  /** As uuidText() writes it. */
  identifier: string;
  /** From the data offset to the table's end. */
  data: Uint8Array;
};

/** A UEFI table's bytes, read. */
export function parseUefi(table: Uint8Array): UefiTable {
  const t = body(table);
  const offset = Math.max(54, t.u16(52));
  return {
    identifier: uuidText(table, 36),
    data: table.slice(Math.min(offset, t.length), t.length),
  };
}

/** The Simple Boot Flag table (BOOT): the CMOS byte the boot flags are in. */
export type BootFlags = {
  /** Its index in the CMOS (the RTC's), at least 0x0e. */
  cmosIndex: number;
};

/** A BOOT table's bytes, read. */
export function parseBoot(table: Uint8Array): BootFlags {
  return { cmosIndex: body(table).u8(36) };
}

/** The SPMI: a server's IPMI controller (its BMC), as IPMI's specification has it. */
export type Spmi = {
  /** 1: KCS, 2: SMIC, 3: BT, 4: SSIF (another value as it is). */
  interfaceType: number;
  /** The IPMI version, in BCD (0x0200: 2.0). */
  specVersion: number;
  /** The GPE its SCI comes on, or null. */
  gpe: number | null;
  /** The GSI its interrupt comes on, or null. */
  gsi: number | null;
  /** Its registers' base (for SSIF, the SMBus address); null if none. */
  register: Register | null;
  /** The PCI function it is, if it's one; else null, and `uid` is its _UID. */
  pci: { segment: number; bus: number; device: number; fn: number } | null;
  uid: number | null;
};

/** An SPMI's bytes, read. */
export function parseSpmi(table: Uint8Array): Spmi {
  const t = body(table);
  const interrupts = t.u8(40);
  const isPci = (t.u8(43) & 1) !== 0;
  return {
    interfaceType: t.u8(36),
    specVersion: t.u16(38),
    gpe: (interrupts & 1) !== 0 ? t.u8(41) : null,
    gsi: (interrupts & 2) !== 0 ? t.u32(44) : null,
    register: t.gas(48),
    pci: isPci
      ? {
          segment: t.u8(60),
          bus: t.u8(61),
          device: t.u8(62) & 0x1f,
          fn: t.u8(63) & 7,
        }
      : null,
    uid: isPci ? null : t.u32(60),
  };
}

/**
 * One of an APEI table's (ERST's, EINJ's) instructions: what an action is
 * done by, as ACPI 6.5's 18.5 and 18.6 have it.
 */
export type ApeiInstruction = {
  /** The action it's a step of (the table's own numbers). */
  action: number;
  /** 0: read a register, 1: read and compare, 2: write a register, 3: write a value, 4: nothing, ... */
  instruction: number;
  /** A write keeps the register's bits outside the mask (reads it first). */
  preserve: boolean;
  /** Null for an instruction without one (address 0). */
  register: Register | null;
  /** What's compared or written, within the mask. */
  value: Mask;
  /** Which bits, from the register's bit offset. */
  mask: Mask;
};

/** Instruction entries of 32 bytes, `count` of them from `at`, as many as there are bytes for. */
function apeiInstructions(
  t: Bytes,
  at: number,
  count: number,
): ApeiInstruction[] {
  const out: ApeiInstruction[] = [];
  for (let i = 0, o = at; i < count && o + 32 <= t.length; i++, o += 32) {
    out.push({
      action: t.u8(o),
      instruction: t.u8(o + 1),
      preserve: (t.u8(o + 2) & 1) !== 0,
      register: t.gas(o + 4),
      value: { lo: t.u32(o + 16), hi: t.u32(o + 20) },
      mask: { lo: t.u32(o + 24), hi: t.u32(o + 28) },
    });
  }
  return out;
}

/** The ERST: how error records are written to, read from and cleared from the platform's persistent store. */
export type Erst = {
  instructions: ApeiInstruction[];
};

/** An ERST's bytes, read. */
export function parseErst(table: Uint8Array): Erst {
  const t = body(table);
  return { instructions: apeiInstructions(t, 48, t.u32(44)) };
}

/** The EINJ: how errors are injected, to test what handles them. */
export type Einj = {
  /** Its injection flags (none are defined yet). */
  flags: number;
  instructions: ApeiInstruction[];
};

/** An EINJ's bytes, read. */
export function parseEinj(table: Uint8Array): Einj {
  const t = body(table);
  return { flags: t.u8(40), instructions: apeiInstructions(t, 48, t.u32(44)) };
}

/** An NHLT format: a WAVEFORMATEXTENSIBLE, and its configuration for the DSP. */
export type NhltFormat = {
  formatTag: number;
  channels: number;
  sampleRate: number;
  averageBytesPerSecond: number;
  blockAlign: number;
  bitsPerSample: number;
  validBitsPerSample: number;
  channelMask: number;
  /** The subformat's GUID, as uuidText() writes it. */
  subformat: string;
  /** The blob the DSP's firmware takes for it. */
  config: Uint8Array;
};

/** One of a vendor-defined microphone array's microphones (NHLT). */
export type NhltMicrophone = {
  /** 0 omnidirectional, 1 subcardioid, 2 cardioid, 3 supercardioid, 4 hypercardioid, 5 figure eight, 7 vendor-defined. */
  type: number;
  /** 0 top, 1 bottom, 2 left, 3 right, 4 front, 5 rear. */
  panel: number;
  /** mm. */
  speakerPositionDistance: number;
  /** mm, signed as real tables have them (-33 and 33 for a pair), though ACPICA's header says u16. */
  horizontalOffset: number;
  verticalOffset: number;
  /** Hz (the table's units: 5 Hz, and 500 Hz). */
  frequencyLowBand: number;
  frequencyHighBand: number;
  /** Degrees, -180 to 180. */
  directionAngle: number;
  elevationAngle: number;
  workVerticalAngleBegin: number;
  workVerticalAngleEnd: number;
  workHorizontalAngleBegin: number;
  workHorizontalAngleEnd: number;
};

/** An NHLT endpoint: a stream between the audio DSP and a device on one of its links. */
export type NhltEndpoint = {
  /** 0 HD Audio, 1 DSP, 2 PDM (digital microphones), 3 SSP (I2S), 4 SLIMbus, 5 SoundWire, 6 UAOL. */
  linkType: number;
  instanceId: number;
  vendorId: number;
  /** 0xAE20 a DMIC, 0xAE30 Bluetooth, 0xAE34 I2S. */
  deviceId: number;
  revisionId: number;
  subsystemId: number;
  /** PDM: 0, or 1 (Skylake's); SSP: 0 Bluetooth, 1 FM, 2 modem, 4 a codec. */
  deviceType: number;
  /** 0 render, 1 capture. */
  direction: number;
  virtualBusId: number;
  /** The device's configuration (its capabilities: for a microphone array, what's below). */
  config: Uint8Array;
  /** A microphone array's type (config type 1): 0xA-0xE Intel's, 0xF vendor-defined; null if it isn't one. */
  micArrayType: number | null;
  /** A vendor-defined array's microphones, if its configuration is as long as they say. */
  microphones: NhltMicrophone[];
  /**
   * How many microphones a PDM endpoint has, as Linux counts them: its
   * array's, else its formats' most channels; null if it isn't PDM, or a
   * vendor-defined array's configuration is malformed.
   */
  micCount: number | null;
  formats: NhltFormat[];
  /** The devices it's for, where the endpoint has room for them (later tables). */
  devices: { id: string; instanceId: number; portId: number }[];
};

/** The NHLT: Intel's audio DSP's endpoints. */
export type Nhlt = {
  endpoints: NhltEndpoint[];
  /** The OED configuration after the endpoints (Windows'), if there's one. */
  oedConfig: Uint8Array | null;
};

const NHLT_ENDPOINT = 19;
const NHLT_WAVE = 40;
const NHLT_MIC = 22;

/**
 * An NHLT's bytes, read as Linux's nhlt.h walks them, but bounded: an
 * endpoint that doesn't fit its length, or runs past the table, ends the
 * list; a format, or the device list, that doesn't fit the endpoint ends
 * its own.
 */
export function parseNhlt(table: Uint8Array): Nhlt {
  const t = body(table);
  const b = table.subarray(0, t.length);
  const endpoints: NhltEndpoint[] = [];
  const count = t.u8(36);
  let o = 37;
  for (let i = 0; i < count; i++) {
    const len = t.u32(o);
    if (len < NHLT_ENDPOINT + 4 || o + len > t.length) break;
    const end = o + len;
    const linkType = t.u8(o + 4);
    let p = o + NHLT_ENDPOINT;
    const cfgSize = t.u32(p);
    if (p + 4 + cfgSize > end) break;
    const config = b.slice(p + 4, p + 4 + cfgSize);
    p += 4 + cfgSize;
    const formats: NhltFormat[] = [];
    const nFormats = p < end ? t.u8(p) : 0;
    p++;
    for (let k = 0; k < nFormats; k++) {
      if (p + NHLT_WAVE + 4 > end) break;
      const size = t.u32(p + NHLT_WAVE);
      if (p + NHLT_WAVE + 4 + size > end) break;
      formats.push({
        formatTag: t.u16(p),
        channels: t.u16(p + 2),
        sampleRate: t.u32(p + 4),
        averageBytesPerSecond: t.u32(p + 8),
        blockAlign: t.u16(p + 12),
        bitsPerSample: t.u16(p + 14),
        validBitsPerSample: t.u16(p + 18),
        channelMask: t.u32(p + 20),
        subformat: uuidText(b, p + 24),
        config: b.slice(p + NHLT_WAVE + 4, p + NHLT_WAVE + 4 + size),
      });
      p += NHLT_WAVE + 4 + size;
    }
    const devices: NhltEndpoint["devices"] = [];
    if (p < end) {
      const nDevices = t.u8(p);
      p++;
      for (let k = 0; k < nDevices && p + 18 <= end; k++, p += 18) {
        devices.push({
          id: uuidText(b, p),
          instanceId: t.u8(p + 16),
          portId: t.u8(p + 17),
        });
      }
    }
    const isArray = config.length >= 3 && config[1] === 1;
    const micArrayType = isArray ? config[2] : null;
    const microphones: NhltMicrophone[] = [];
    const vendorOk =
      config.length >= 4 && config.length === 4 + NHLT_MIC * config[3];
    if (micArrayType === 0xf && vendorOk) {
      const m = new Bytes(config);
      const s16 = (x: number) => (m.u16(x) << 16) >> 16;
      for (let k = 0, q = 4; k < config[3]; k++, q += NHLT_MIC) {
        microphones.push({
          type: m.u8(q),
          panel: m.u8(q + 1),
          speakerPositionDistance: m.u16(q + 2),
          horizontalOffset: s16(q + 4),
          verticalOffset: s16(q + 6),
          frequencyLowBand: m.u8(q + 8) * 5,
          frequencyHighBand: m.u8(q + 9) * 500,
          directionAngle: s16(q + 10),
          elevationAngle: s16(q + 12),
          workVerticalAngleBegin: s16(q + 14),
          workVerticalAngleEnd: s16(q + 16),
          workHorizontalAngleBegin: s16(q + 18),
          workHorizontalAngleEnd: s16(q + 20),
        });
      }
    }
    let micCount: number | null = null;
    if (linkType === 2) {
      const channels = formats.reduce((a, f) => Math.max(a, f.channels), 0);
      if (micArrayType === null) micCount = channels;
      else if (micArrayType === 0xa || micArrayType === 0xb) micCount = 2;
      else if (micArrayType >= 0xc && micArrayType <= 0xe) micCount = 4;
      else if (micArrayType === 0xf) micCount = vendorOk ? config[3] : null;
      else micCount = channels;
    }
    endpoints.push({
      linkType,
      instanceId: t.u8(o + 5),
      vendorId: t.u16(o + 6),
      deviceId: t.u16(o + 8),
      revisionId: t.u16(o + 10),
      subsystemId: t.u32(o + 12),
      deviceType: t.u8(o + 16),
      direction: t.u8(o + 17),
      virtualBusId: t.u8(o + 18),
      config,
      micArrayType,
      microphones,
      micCount,
      formats,
      devices,
    });
    o = end;
  }
  let oedConfig: Uint8Array | null = null;
  if (endpoints.length === count && o + 4 <= t.length) {
    const size = t.u32(o);
    if (o + 4 + size <= t.length) oedConfig = b.slice(o + 4, o + 4 + size);
  }
  return { endpoints, oedConfig };
}

/** A video BIOS image in a VFCT, and the PCI function it's for. */
export type VfctImage = {
  bus: number;
  device: number;
  function: number;
  vendorId: number;
  deviceId: number;
  subsystemVendorId: number;
  subsystemId: number;
  revision: number;
  /** Its bytes: a PCI expansion ROM (Linux takes one only if it starts with 0x55 0xAA). */
  image: Uint8Array;
};

const VFCT_IMAGE_HEADER = 28;

/**
 * A VFCT's (AMD's video BIOS table's) images, walked as Linux's radeon
 * and amdgpu walk them from the offset the table gives: one after
 * another, until one runs past the table; empty ones are left out.
 */
export function parseVfct(table: Uint8Array): VfctImage[] {
  const t = body(table);
  const out: VfctImage[] = [];
  if (t.length < 0x4c) return out;
  for (let o = t.u32(0x34); o + VFCT_IMAGE_HEADER <= t.length;) {
    const n = t.u32(o + 24);
    const start = o + VFCT_IMAGE_HEADER;
    if (start + n > t.length) break;
    if (n > 0) {
      out.push({
        bus: t.u32(o),
        device: t.u32(o + 4),
        function: t.u32(o + 8),
        vendorId: t.u16(o + 12),
        deviceId: t.u16(o + 14),
        subsystemVendorId: t.u16(o + 16),
        subsystemId: t.u16(o + 18),
        revision: t.u32(o + 20),
        image: table.slice(start, start + n),
      });
    }
    o = start + n;
  }
  return out;
}

/** A CRAT compute unit: a CPU's cores, or a GPU's SIMDs, in a proximity domain. */
export type CratComputeUnit = {
  hotPluggable: boolean;
  cpu: boolean;
  gpu: boolean;
  iommu: boolean;
  proximityDomain: number;
  /** Its first processor's (a CPU's APIC ID; a GPU's, its own numbering). */
  processorIdLow: number;
  cpuCores: number;
  simdCores: number;
  maxWavesPerSimd: number;
  ioCount: number;
  hsaCapability: number;
  ldsSizeKiB: number;
  wavefrontSize: number;
  banks: number;
  microEngineId: number;
  arrays: number;
  cusPerArray: number;
  simdsPerCu: number;
  maxSlotsScratchCu: number;
};

/** A CRAT cache or TLB's processors: a bit for each, from `processorIdLow`. */
export type CratSiblings = {
  processorIdLow: number;
  /** 32 bytes, bit n of byte n >> 3 the processor `processorIdLow + n`. */
  siblingMap: Uint8Array;
};

/** The CRAT: AMD's description of its CPUs' and GPUs' topology, for HSA (Linux's amdkfd). */
export type Crat = {
  /** How many proximity domains it describes. */
  domains: number;
  computeUnits: CratComputeUnit[];
  memory: {
    hotPluggable: boolean;
    nonVolatile: boolean;
    proximityDomain: number;
    base: number;
    length: number;
    /** Its bus's width (bits). */
    width: number;
  }[];
  caches: (CratSiblings & {
    data: boolean;
    instruction: boolean;
    cpu: boolean;
    simd: boolean;
    size: number;
    level: number;
    linesPerTag: number;
    lineSize: number;
    associativity: number;
    properties: number;
    latency: number;
  })[];
  tlbs: (CratSiblings & {
    data: boolean;
    instruction: boolean;
    cpu: boolean;
    simd: boolean;
    level: number;
    /** Associativity and entries, data's and instructions', by page size. */
    data2M: [number, number];
    instruction2M: [number, number];
    data4K: [number, number];
    instruction4K: [number, number];
    data1G: [number, number];
    instruction1G: [number, number];
  })[];
  ccompute: (CratSiblings & { apuSize: number })[];
  ioLinks: {
    /** 1 HyperTransport, 2 PCI Express, 11 XGMI, ... */
    interfaceType: number;
    from: number;
    to: number;
    versionMajor: number;
    versionMinor: number;
    nonCoherent: boolean;
    noAtomics32: boolean;
    noAtomics64: boolean;
    noPeerToPeerDma: boolean;
    bidirectional: boolean;
    minimumLatency: number;
    maximumLatency: number;
    /** MB/s. */
    minimumBandwidth: number;
    maximumBandwidth: number;
    recommendedTransferSize: number;
    weightXgmi: number;
  }[];
  /** The types of the entries that aren't read here (too short, or unknown), in their order. */
  other: number[];
};

/**
 * A CRAT's bytes, read with Linux's layout (amdkfd's kfd_crat.h) and
 * walked as kfd_parse_crat_table walks them: an entry shorter than its
 * header, or past the table, ends the list; one that isn't enabled is
 * left out.
 */
export function parseCrat(table: Uint8Array): Crat {
  const t = body(table);
  const crat: Crat = {
    domains: t.u16(40),
    computeUnits: [],
    memory: [],
    caches: [],
    tlbs: [],
    ccompute: [],
    ioLinks: [],
    other: [],
  };
  const MIN = [40, 40, 64, 64, 64, 64];
  const siblings = (o: number): CratSiblings => ({
    processorIdLow: t.u32(o + 8),
    siblingMap: table.slice(o + 12, o + 44),
  });
  const pair = (o: number): [number, number] => [t.u8(o), t.u8(o + 1)];
  for (let o = 48; o + 8 <= t.length;) {
    const type = t.u8(o);
    const len = t.u8(o + 1);
    if (len < 8 || o + len > t.length) break;
    const flags = t.u32(o + 4);
    if ((flags & 1) === 0) {
      o += len;
      continue;
    }
    if (type >= MIN.length || len < MIN[type]) {
      crat.other.push(type);
      o += len;
      continue;
    }
    switch (type) {
      case 0:
        crat.computeUnits.push({
          hotPluggable: (flags & 2) !== 0,
          cpu: (flags & 4) !== 0,
          gpu: (flags & 8) !== 0,
          iommu: (flags & 0x10) !== 0,
          proximityDomain: t.u32(o + 8),
          processorIdLow: t.u32(o + 12),
          cpuCores: t.u16(o + 16),
          simdCores: t.u16(o + 18),
          maxWavesPerSimd: t.u16(o + 20),
          ioCount: t.u16(o + 22),
          hsaCapability: t.u16(o + 24),
          ldsSizeKiB: t.u16(o + 26),
          wavefrontSize: t.u8(o + 28),
          banks: t.u8(o + 29),
          microEngineId: t.u16(o + 30),
          arrays: t.u8(o + 32),
          cusPerArray: t.u8(o + 33),
          simdsPerCu: t.u8(o + 34),
          maxSlotsScratchCu: t.u8(o + 35),
        });
        break;
      case 1:
        crat.memory.push({
          hotPluggable: (flags & 2) !== 0,
          nonVolatile: (flags & 4) !== 0,
          proximityDomain: t.u32(o + 8),
          base: t.u64(o + 12),
          length: t.u64(o + 20),
          width: t.u32(o + 28),
        });
        break;
      case 2:
        crat.caches.push({
          ...siblings(o),
          data: (flags & 2) !== 0,
          instruction: (flags & 4) !== 0,
          cpu: (flags & 8) !== 0,
          simd: (flags & 0x10) !== 0,
          size: t.u32(o + 44),
          level: t.u8(o + 48),
          linesPerTag: t.u8(o + 49),
          lineSize: t.u16(o + 50),
          associativity: t.u8(o + 52),
          properties: t.u8(o + 53),
          latency: t.u16(o + 54),
        });
        break;
      case 3:
        crat.tlbs.push({
          ...siblings(o),
          data: (flags & 2) !== 0,
          instruction: (flags & 4) !== 0,
          cpu: (flags & 8) !== 0,
          simd: (flags & 0x10) !== 0,
          level: t.u32(o + 44),
          data2M: pair(o + 48),
          instruction2M: pair(o + 50),
          data4K: pair(o + 52),
          instruction4K: pair(o + 54),
          data1G: pair(o + 56),
          instruction1G: pair(o + 58),
        });
        break;
      case 4:
        crat.ccompute.push({ ...siblings(o), apuSize: t.u32(o + 44) });
        break;
      case 5:
        crat.ioLinks.push({
          interfaceType: t.u8(o + 16),
          from: t.u32(o + 8),
          to: t.u32(o + 12),
          versionMajor: t.u8(o + 17),
          versionMinor: t.u16(o + 18),
          nonCoherent: (flags & 2) !== 0,
          noAtomics32: (flags & 4) !== 0,
          noAtomics64: (flags & 8) !== 0,
          noPeerToPeerDma: (flags & 0x10) !== 0,
          bidirectional: flags >>> 31 === 1,
          minimumLatency: t.u32(o + 20),
          maximumLatency: t.u32(o + 24),
          minimumBandwidth: t.u32(o + 28),
          maximumBandwidth: t.u32(o + 32),
          recommendedTransferSize: t.u32(o + 36),
          weightXgmi: t.u8(o + 63),
        });
        break;
    }
    o += len;
  }
  return crat;
}

/** A firmware component's version, in a PHAT. */
export type PhatVersion = {
  /** The component's GUID, as uuidText() writes it. */
  component: string;
  /** Its version, as its two halves (the producer's own form, all 64 bits of it). */
  version: { lo: number; hi: number };
  /** Who made it: often four ASCII characters, read little-endian (0x43544E49 "INTC"). */
  producerId: number;
};

/** A device's health, in a PHAT. */
export type PhatHealth = {
  revision: number;
  /** 0 errors found, 1 no errors, 2 unknown, 3 advisory. */
  health: number;
  /** Its device's GUID, as uuidText() writes it. */
  device: string;
  /** A UEFI device path, as text ("PciRoot(0x0)"). */
  devicePath: string;
  /** What the device's GUID says it is; empty if there's none. */
  data: Uint8Array;
};

/** The PHAT (Platform Health Assessment Table). */
export type Phat = {
  versions: PhatVersion[];
  health: PhatHealth[];
  /** The types of the records that aren't read here, in their order. */
  other: number[];
};

/**
 * A PHAT's bytes, read with ACPICA's layout and as its disassembler
 * reads them (a health record's path and data; a block of zeros between
 * records skipped): a record shorter than its header, or past the table,
 * ends them; a version record's elements stop at its end.
 */
export function parsePhat(table: Uint8Array): Phat {
  const t = body(table);
  const phat: Phat = { versions: [], health: [], other: [] };
  for (let o = 36; o + 5 <= t.length;) {
    const type = t.u16(o);
    const len = t.u16(o + 2);
    if (type === 0 && len === 0 && t.u32(o + 8) === 0) {
      // A block of zeros, which some firmware leaves between records:
      // skipped to the next byte that isn't, as ACPICA's disassembler does.
      while (o < t.length && t.u8(o) === 0) o++;
      continue;
    }
    if (len < 5 || o + len > t.length) break;
    const end = o + len;
    if (type === 0 && len >= 12) {
      const n = t.u32(o + 8);
      for (let k = 0, p = o + 12; k < n && p + 28 <= end; k++, p += 28) {
        phat.versions.push({
          component: uuidText(table, p),
          version: { lo: t.u32(p + 16), hi: t.u32(p + 20) },
          producerId: t.u32(p + 24),
        });
      }
    } else if (type === 1 && len >= 28) {
      const at = t.u32(o + 24);
      const dataAt = at >= 28 && at <= len ? o + at : end;
      let devicePath = "";
      for (let p = o + 28; p + 2 <= dataAt; p += 2) {
        const c = t.u16(p);
        if (c === 0) break;
        devicePath += String.fromCharCode(c);
      }
      phat.health.push({
        revision: t.u8(o + 4),
        health: t.u8(o + 7),
        device: uuidText(table, o + 8),
        devicePath,
        data: at === 0 ? new Uint8Array(0) : table.slice(dataAt, end),
      });
    } else {
      phat.other.push(type);
    }
    o = end;
  }
  return phat;
}

/** A CSRT resource group: a vendor's device (a DMA controller, timers, an interrupt controller) and its resources. */
export type CsrtGroup = {
  /** Four ASCII characters, read little-endian ("INTL"), as `vendor` gives them. */
  vendorId: number;
  vendor: string;
  subvendorId: number;
  deviceId: number;
  subdeviceId: number;
  revision: number;
  /** The group's shared information, in its vendor's form. */
  sharedInfo: Uint8Array;
  /**
   * The shared information read as a DMA controller's, as Linux's
   * acpi-dma reads it (only where it's that long, 28 bytes); else null.
   */
  dma: {
    majorVersion: number;
    minorVersion: number;
    mmioBase: number;
    gsi: number;
    polarity: number;
    mode: number;
    channels: number;
    addressWidth: number;
    baseRequestLine: number;
    handshakeSignals: number;
    maxBlockSize: number;
  } | null;
  descriptors: {
    /** 1 interrupt, 2 timer, 3 DMA. */
    type: number;
    /** Interrupt: 0 a line, 1 a controller; timer: 0; DMA: 0 a channel, 1 a controller. */
    subtype: number;
    uid: number;
    /** What follows the descriptor's header. */
    data: Uint8Array;
  }[];
};

/**
 * A CSRT's resource groups, with ACPICA's layout, walked as Linux's
 * acpi-dma walks them: a group shorter than its header, or past the
 * table, ends them; a descriptor that doesn't fit its group ends its
 * group's.
 */
export function parseCsrt(table: Uint8Array): CsrtGroup[] {
  const t = body(table);
  const out: CsrtGroup[] = [];
  for (let o = 36; o + 24 <= t.length;) {
    const len = t.u32(o);
    if (len < 24 || o + len > t.length) break;
    const end = o + len;
    const shared = t.u32(o + 20);
    if (o + 24 + shared > end) break;
    const s = o + 24;
    const descriptors: CsrtGroup["descriptors"] = [];
    for (let p = s + shared; p + 12 <= end;) {
      const n = t.u32(p);
      if (n < 12 || p + n > end) break;
      descriptors.push({
        type: t.u16(p + 4),
        subtype: t.u16(p + 6),
        uid: t.u32(p + 8),
        data: table.slice(p + 12, p + n),
      });
      p += n;
    }
    out.push({
      vendorId: t.u32(o + 4),
      vendor: t.text(o + 4, 4),
      subvendorId: t.u32(o + 8),
      deviceId: t.u16(o + 12),
      subdeviceId: t.u16(o + 14),
      revision: t.u16(o + 16),
      sharedInfo: table.slice(s, s + shared),
      dma:
        shared === 28
          ? {
              majorVersion: t.u16(s),
              minorVersion: t.u16(s + 2),
              mmioBase: t.u64(s + 4),
              gsi: t.u32(s + 12),
              polarity: t.u8(s + 16),
              mode: t.u8(s + 17),
              channels: t.u8(s + 18),
              addressWidth: t.u8(s + 19),
              baseRequestLine: t.u16(s + 20),
              handshakeSignals: t.u16(s + 22),
              maxBlockSize: t.u32(s + 24),
            }
          : null,
      descriptors,
    });
    o = end;
  }
  return out;
}

/** The WPBT (Windows Platform Binary Table): a binary the firmware leaves in memory for Windows to run. */
export type Wpbt = {
  /** The binary's size and physical address. */
  handoffSize: number;
  handoffAddress: number;
  /** 1: a PE image, as the table's specification has it. */
  layout: number;
  /** 1: a native application. */
  type: number;
  /** Its command line (UTF-16 in the table), "" if there's none. */
  arguments: string;
};

/** A WPBT's bytes, read with ACPICA's layout; the arguments stop at the table's end or a NUL. */
export function parseWpbt(table: Uint8Array): Wpbt {
  const t = body(table);
  const n = t.u16(50);
  let args = "";
  for (let p = 52; p + 2 <= Math.min(t.length, 52 + n); p += 2) {
    const c = t.u16(p);
    if (c === 0) break;
    args += String.fromCharCode(c);
  }
  return {
    handoffSize: t.u32(36),
    handoffAddress: t.u64(40),
    layout: t.u8(48),
    type: t.u8(49),
    arguments: args,
  };
}

/** The ASPT (AMD Secure Processor Table): where the security processor's registers are (physical addresses). */
export type Aspt = {
  global: {
    featureRegister: number;
    interruptEnableRegister: number;
    interruptStatusRegister: number;
  } | null;
  sevMailbox: {
    /** The interrupt (its bit in the enable and status registers) the mailbox raises. */
    interruptId: number;
    commandResponseRegister: number;
    commandBufferLowRegister: number;
    commandBufferHighRegister: number;
  } | null;
  acpiMailbox: { commandResponseRegister: number } | null;
  /** The types of the entries that aren't read here, in their order. */
  other: number[];
};

/**
 * An ASPT's bytes, read with ACPICA's layout: an entry shorter than its
 * header, or past the table, ends them; one too short for its type is
 * counted in `other`.
 */
export function parseAspt(table: Uint8Array): Aspt {
  const t = body(table);
  const aspt: Aspt = {
    global: null,
    sevMailbox: null,
    acpiMailbox: null,
    other: [],
  };
  for (let o = 40; o + 4 <= t.length;) {
    const type = t.u16(o);
    const len = t.u16(o + 2);
    if (len < 4 || o + len > t.length) break;
    if (type === 0 && len >= 32) {
      aspt.global = {
        featureRegister: t.u64(o + 8),
        interruptEnableRegister: t.u64(o + 16),
        interruptStatusRegister: t.u64(o + 24),
      };
    } else if (type === 1 && len >= 32) {
      aspt.sevMailbox = {
        interruptId: t.u8(o + 4),
        commandResponseRegister: t.u64(o + 8),
        commandBufferLowRegister: t.u64(o + 16),
        commandBufferHighRegister: t.u64(o + 24),
      };
    } else if (type === 2 && len >= 16) {
      aspt.acpiMailbox = { commandResponseRegister: t.u64(o + 8) };
    } else {
      aspt.other.push(type);
    }
    o += len;
  }
  return aspt;
}

/** A device the SDEV (Secure Devices table) says is secure. */
export type SdevDevice = {
  /** Its handoff to an OS that isn't secure is allowed. */
  handoffToUnsecureOs: boolean;
  /** The vendor's data about it. */
  vendorData: Uint8Array;
} & (
  | {
      kind: "namespace";
      /** Its path in the namespace ("\_SB.PC00.XHCI.RHUB.HS08.DCAM"). */
      path: string;
      /**
       * What secures it, if the entry says there is something (an
       * identification component, type 0, or a memory one, type 1, with
       * its base and length), as bytes after its four-byte header; null
       * if there's none.
       */
      secureComponent: {
        type: number;
        memory: { base: number; length: number } | null;
        data: Uint8Array;
      } | null;
    }
  | {
      kind: "pcie";
      segment: number;
      startBus: number;
      /** The devices and functions from the start bus to it. */
      path: { device: number; function: number }[];
    }
);

/**
 * An SDEV's devices, with ACPICA's layout: an entry shorter than its
 * header, or past the table, ends them; offsets are from the entry's
 * start, and what they point past it at is left empty; entries of other
 * types are left out.
 */
export function parseSdev(table: Uint8Array): SdevDevice[] {
  const t = body(table);
  const out: SdevDevice[] = [];
  for (let o = 36; o + 4 <= t.length;) {
    const type = t.u8(o);
    const flags = t.u8(o + 1);
    const len = t.u16(o + 2);
    if (len < 4 || o + len > t.length) break;
    const end = o + len;
    // `n` bytes at `at` from the entry's start, if they're in it.
    const part = (at: number, n: number) =>
      at + n <= len ? table.slice(o + at, o + at + n) : new Uint8Array(0);
    const handoffToUnsecureOs = (flags & 1) !== 0;
    if (type === 0 && len >= 12) {
      const id = part(t.u16(o + 4), t.u16(o + 6));
      let path = "";
      for (const c of id) {
        if (c === 0) break;
        path += String.fromCharCode(c);
      }
      let secureComponent: (SdevDevice & {
        kind: "namespace";
      })["secureComponent"] = null;
      if ((flags & 2) !== 0 && len >= 16) {
        const c = part(t.u16(o + 12), t.u16(o + 14));
        if (c.length >= 4) {
          const m = new Bytes(c);
          secureComponent = {
            type: c[0],
            memory:
              c[0] === 1 && c.length >= 24
                ? { base: m.u64(8), length: m.u64(16) }
                : null,
            data: c.slice(4),
          };
        }
      }
      out.push({
        kind: "namespace",
        handoffToUnsecureOs,
        path,
        secureComponent,
        vendorData: part(t.u16(o + 8), t.u16(o + 10)),
      });
    } else if (type === 1 && len >= 16) {
      const p = part(t.u16(o + 8), t.u16(o + 10));
      const path: { device: number; function: number }[] = [];
      for (let k = 0; k + 2 <= p.length; k += 2) {
        path.push({ device: p[k], function: p[k + 1] });
      }
      out.push({
        kind: "pcie",
        handoffToUnsecureOs,
        segment: t.u16(o + 4),
        startBus: t.u16(o + 6),
        path,
        vendorData: part(t.u16(o + 12), t.u16(o + 14)),
      });
    }
    o = end;
  }
  return out;
}

/** The MSCT (Maximum System Characteristics Table): the most the system can grow to. */
export type Msct = {
  maxProximityDomains: number;
  maxClockDomains: number;
  /** The highest physical address. */
  maxAddress: number;
  /** The most each range of proximity domains can have. */
  domains: {
    revision: number;
    /** The first and last proximity domains it's about. */
    start: number;
    end: number;
    /** Processors. */
    processorCapacity: number;
    /** Bytes. */
    memoryCapacity: number;
  }[];
};

/**
 * An MSCT's bytes, read with ACPICA's layout: the domains from the offset
 * the table gives to its end; one shorter than its 22 bytes, or past the
 * table, ends them.
 */
export function parseMsct(table: Uint8Array): Msct {
  const t = body(table);
  const domains: Msct["domains"] = [];
  for (let o = t.u32(36); o >= 56 && o + 22 <= t.length;) {
    const len = t.u8(o + 1);
    if (len < 22 || o + len > t.length) break;
    domains.push({
      revision: t.u8(o),
      start: t.u32(o + 2),
      end: t.u32(o + 6),
      processorCapacity: t.u32(o + 10),
      memoryCapacity: t.u64(o + 14),
    });
    o += len;
  }
  return {
    maxProximityDomains: t.u32(40),
    maxClockDomains: t.u32(44),
    maxAddress: t.u64(48),
    domains,
  };
}

/** A PRM (Platform Runtime Mechanism) handler: firmware code the OS calls (by its GUID), with its buffers' physical addresses. */
export type PrmtHandler = {
  revision: number;
  /** As uuidText() writes it. */
  guid: string;
  address: number;
  staticDataBuffer: number;
  acpiParameterBuffer: number;
};

/** The PRMT (Platform Runtime Mechanism Table). */
export type Prmt = {
  /** The platform's GUID, as uuidText() writes it. */
  platform: string;
  modules: {
    revision: number;
    guid: string;
    majorRevision: number;
    minorRevision: number;
    /** The physical address of the module's list of MMIO ranges (0: none). */
    mmioList: number;
    handlers: PrmtHandler[];
  }[];
};

const PRMT_MODULE = 38;
const PRMT_HANDLER = 44;

/**
 * A PRMT's bytes, read with ACPICA's layout and walked as Linux's prmt.c
 * walks them: modules one after another from the header's end, by their
 * length (one shorter than its fixed part, or past the table, ends
 * them); each's handlers from its offset, one after another, as many as
 * fit in the table.
 */
export function parsePrmt(table: Uint8Array): Prmt {
  const t = body(table);
  const count = t.u32(56);
  const modules: Prmt["modules"] = [];
  for (let o = 60, k = 0; k < count && o + PRMT_MODULE <= t.length; k++) {
    const len = t.u16(o + 2);
    if (len < PRMT_MODULE || o + len > t.length) break;
    const handlers: PrmtHandler[] = [];
    const n = t.u16(o + 24);
    for (
      let i = 0, h = o + t.u32(o + 26);
      i < n && h + PRMT_HANDLER <= t.length;
      i++, h += PRMT_HANDLER
    ) {
      handlers.push({
        revision: t.u16(h),
        guid: uuidText(table, h + 4),
        address: t.u64(h + 20),
        staticDataBuffer: t.u64(h + 28),
        acpiParameterBuffer: t.u64(h + 36),
      });
    }
    modules.push({
      revision: t.u16(o),
      guid: uuidText(table, o + 4),
      majorRevision: t.u16(o + 20),
      minorRevision: t.u16(o + 22),
      mmioList: t.u64(o + 30),
      handlers,
    });
    o += len;
  }
  return { platform: t.length >= 52 ? uuidText(table, 36) : "", modules };
}

/** The FIDT (AMI's firmware ID table): which BIOS this is, and when it was built. */
export type Fidt = {
  /** The $FID structure's version, and its size in bytes. */
  structVersion: number;
  size: number;
  /** A short BIOS identification ("1ATQO036"). */
  biosTag: string;
  /** The firmware's GUID, as uuidText() writes it. */
  firmwareGuid: string;
  /** The core's (AMI's, "05.12") and the project's ("00.36") versions, as written. */
  coreVersion: string;
  projectVersion: string;
  /** When it was built; null where the table says year 0. */
  built: {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
  } | null;
  /**
   * An OEM ID and OEM table ID, after two bytes past the build time,
   * where the structure is long enough: not in the patent's layout, but
   * what real tables have there (the table header's own in most).
   */
  oemId: string | null;
  oemTableId: string | null;
  /** The structure's bytes after its build time, whatever they are. */
  rest: Uint8Array;
};

/**
 * An FIDT's bytes, read as the $FID structure AMI's patent (US 10,891,139)
 * lays out, packed, after the table's header: null if it doesn't start
 * with "$FID". What the structure's size says it has, and the table has,
 * is read; the rest is left empty.
 */
export function parseFidt(table: Uint8Array): Fidt | null {
  const t = body(table);
  if (t.text(36, 4) !== "$FID") return null;
  const size = t.u16(41);
  const end = Math.min(t.length, 36 + size);
  const s = new Bytes(table, end);
  const year = s.u16(80);
  const pad = (x: string) => x.replace(/[\s\0]+$/, "");
  return {
    structVersion: s.u8(40),
    size,
    biosTag: s.text(43, 9),
    firmwareGuid: end >= 68 ? uuidText(table, 52) : "",
    coreVersion: `${s.text(68, 3)}.${s.text(71, 3)}`,
    projectVersion: `${s.text(74, 3)}.${s.text(77, 3)}`,
    built:
      year === 0
        ? null
        : {
            year,
            month: s.u8(82),
            day: s.u8(83),
            hour: s.u8(84),
            minute: s.u8(85),
            second: s.u8(86),
          },
    oemId: end >= 95 ? pad(s.text(89, 6)) : null,
    oemTableId: end >= 103 ? pad(s.text(95, 8)) : null,
    rest: table.slice(Math.min(87, end), end),
  };
}

/** An ASF alert: a sensor the alerting device polls on SMBus, and the event it sends when it changes. */
export type AsfAlert = {
  /** The SMBus device's address, the command that reads it, and the mask and value that mean the alert. */
  address: number;
  command: number;
  mask: number;
  value: number;
  /** The event it raises (PET's fields): its sensor type, event type and offset, source, severity, sensor number, entity and instance. */
  sensorType: number;
  eventType: number;
  eventOffset: number;
  sourceType: number;
  severity: number;
  sensorNumber: number;
  entity: number;
  instance: number;
};

/** The ASF! table (Alert Standard Format: a management controller's alerts and remote controls). */
export type Asf = {
  /** What the management controller can do (type 0). */
  info: {
    /** The least time a watchdog reset can be set to, and the shortest polling interval (the table's units). */
    minResetValue: number;
    minPollInterval: number;
    /** The system's ID, and its manufacturer's IANA enterprise number (big-endian in the table, as real ones have it; ACPICA reads it as little-endian). */
    systemId: number;
    manufacturerId: number;
    /** The system's SMBus devices support ASF's SMBus protocols. */
    smbusProtocols: boolean;
  } | null;
  /** The alerts (type 1): the masks that say which assert and deassert, and each. */
  alerts: {
    assertMask: number;
    deassertMask: number;
    alerts: AsfAlert[];
  } | null;
  /** The remote controls (type 2): what each function (0 reset, 1 power up, 2 power down, 3 power cycle) writes, to which SMBus device. */
  remoteControls: {
    function: number;
    address: number;
    command: number;
    value: number;
  }[];
  /** RMCP boot options (type 3). */
  rmcp: {
    /** Which RMCP commands, special boot options and OEM options it supports (7 bytes). */
    capabilities: Uint8Array;
    completionCode: number;
    /** The IANA enterprise number its options are for (big-endian in the table, as manufacturerId). */
    enterpriseId: number;
    command: number;
    parameter: number;
    bootOptions: number;
    oemParameters: number;
  } | null;
  /** The SMBus addresses of the devices that are fixed (type 4), and the EEPROM's. */
  addresses: { eeprom: number; devices: number[] } | null;
  /** The types of the records that aren't read here, in their order. */
  other: number[];
};

/**
 * An ASF! table's bytes, read with ACPICA's layout and walked as its
 * disassembler walks them: by each record's length, its type the low 7
 * bits (bit 7 marks the last); a record shorter than its header, or past
 * the table, ends them. An alert's or control's data is read as long as
 * the record says each is, as far as the record goes.
 */
export function parseAsf(table: Uint8Array): Asf {
  const t = body(table);
  // IANA enterprise numbers are in network byte order (343: Intel).
  const be32 = (o: number) =>
    ((t.u8(o) << 24) |
      (t.u8(o + 1) << 16) |
      (t.u8(o + 2) << 8) |
      t.u8(o + 3)) >>>
    0;
  const asf: Asf = {
    info: null,
    alerts: null,
    remoteControls: [],
    rmcp: null,
    addresses: null,
    other: [],
  };
  for (let o = 36; o + 4 <= t.length;) {
    const type = t.u8(o) & 0x7f;
    const len = t.u16(o + 2);
    if (len < 4 || o + len > t.length) break;
    const end = o + len;
    if (type === 0 && len >= 16) {
      asf.info = {
        minResetValue: t.u8(o + 4),
        minPollInterval: t.u8(o + 5),
        systemId: t.u16(o + 6),
        manufacturerId: be32(o + 8),
        smbusProtocols: (t.u8(o + 12) & 1) !== 0,
      };
    } else if (type === 1 && len >= 8) {
      const n = t.u8(o + 6);
      const size = t.u8(o + 7);
      const alerts: AsfAlert[] = [];
      for (
        let i = 0, p = o + 8;
        i < n && size >= 12 && p + size <= end;
        i++, p += size
      ) {
        alerts.push({
          address: t.u8(p),
          command: t.u8(p + 1),
          mask: t.u8(p + 2),
          value: t.u8(p + 3),
          sensorType: t.u8(p + 4),
          eventType: t.u8(p + 5),
          eventOffset: t.u8(p + 6),
          sourceType: t.u8(p + 7),
          severity: t.u8(p + 8),
          sensorNumber: t.u8(p + 9),
          entity: t.u8(p + 10),
          instance: t.u8(p + 11),
        });
      }
      asf.alerts = {
        assertMask: t.u8(o + 4),
        deassertMask: t.u8(o + 5),
        alerts,
      };
    } else if (type === 2 && len >= 8) {
      const n = t.u8(o + 4);
      const size = t.u8(o + 5);
      for (
        let i = 0, p = o + 8;
        i < n && size >= 4 && p + size <= end;
        i++, p += size
      ) {
        asf.remoteControls.push({
          function: t.u8(p),
          address: t.u8(p + 1),
          command: t.u8(p + 2),
          value: t.u8(p + 3),
        });
      }
    } else if (type === 3 && len >= 23) {
      asf.rmcp = {
        capabilities: table.slice(o + 4, o + 11),
        completionCode: t.u8(o + 11),
        enterpriseId: be32(o + 12),
        command: t.u8(o + 16),
        parameter: t.u16(o + 17),
        bootOptions: t.u16(o + 19),
        oemParameters: t.u16(o + 21),
      };
    } else if (type === 4 && len >= 6) {
      const n = t.u8(o + 5);
      const devices: number[] = [];
      for (let i = 0; i < n && o + 6 + i < end; i++)
        devices.push(t.u8(o + 6 + i));
      asf.addresses = { eeprom: t.u8(o + 4), devices };
    } else {
      asf.other.push(type);
    }
    o = end;
  }
  return asf;
}

/** A RISC-V hart's capabilities, as the RHCT gives them. */
export type RhctHart = {
  /** Its _UID, which the processor's object in the namespace (and its RINTC) has. */
  uid: number;
  /** Its ISA string ("rv64imafdch_zicsr_..."); null if it has none. */
  isa: string | null;
  /**
   * Its cache blocks' sizes in bytes, for management (Zicbom), prefetch
   * (Zicbop) and zeroing (Zicboz): null where the table says more than
   * 2^30, as Linux has it; the whole null where it has no CMO node.
   */
  cacheBlocks: {
    management: number | null;
    prefetch: number | null;
    zero: number | null;
  } | null;
  /** Its MMU's virtual address scheme: 0 Sv39, 1 Sv48, 2 Sv57; null if it has none. */
  mmuType: number | null;
};

/** The RHCT (RISC-V Hart Capabilities Table). */
export type Rhct = {
  flags: number;
  /** The timer can't wake a hart from a suspend that loses its state. */
  timerCannotWakeCpu: boolean;
  /** The frequency of the `time` CSR, in Hz. */
  timebaseFrequency: number;
  harts: RhctHart[];
  /** The types of the nodes that aren't read here, in their order. */
  other: number[];
};

/**
 * An RHCT's bytes, read: its nodes are walked from the table's offset to
 * them by each one's length, as Linux walks them (a node shorter than its
 * header, or past the table, ends them), and each hart's are found by the
 * offsets its hart info node has: those of nodes the walk found.
 */
export function parseRhct(table: Uint8Array): Rhct {
  const t = body(table);
  const flags = t.u32(36);
  const nodes = new Map<number, { type: number; length: number }>();
  const infos: number[] = [];
  const other: number[] = [];
  for (let o = t.u32(52); o >= 36 && o + 6 <= t.length;) {
    const type = t.u16(o);
    const length = t.u16(o + 2);
    if (length < 6 || o + length > t.length) break;
    nodes.set(o, { type, length });
    if (type === 0xffff) infos.push(o);
    else if (type > 2) other.push(type);
    o += length;
  }
  const size = (x: number) => (x <= 30 ? 2 ** x : null);
  const harts = infos.map((o): RhctHart => {
    const { length } = nodes.get(o)!;
    const hart: RhctHart = {
      uid: t.u32(o + 8),
      isa: null,
      cacheBlocks: null,
      mmuType: null,
    };
    for (let i = 0, n = t.u16(o + 6); i < n && 12 + 4 * i + 4 <= length; i++) {
      const at = t.u32(o + 12 + 4 * i);
      const node = nodes.get(at);
      if (!node) continue;
      if (node.type === 0 && node.length >= 8) {
        const n = Math.min(t.u16(at + 6), node.length - 8);
        hart.isa = t.text(at + 8, n);
      } else if (node.type === 1 && node.length >= 10) {
        hart.cacheBlocks = {
          management: size(t.u8(at + 7)),
          prefetch: size(t.u8(at + 8)),
          zero: size(t.u8(at + 9)),
        };
      } else if (node.type === 2 && node.length >= 8) {
        hart.mmuType = t.u8(at + 7);
      }
    }
    return hart;
  });
  return {
    flags,
    timerCannotWakeCpu: (flags & 1) !== 0,
    timebaseFrequency: t.u64(40),
    harts,
    other,
  };
}

/** The WDRT (Microsoft's Watchdog Resource Table): a hardware watchdog's registers. */
export type Wdrt = {
  /** Its control register, and the register its count is set in (null where the address is 0). */
  control: Register | null;
  count: Register | null;
  /** The PCI device it is, as the table has it (0xFFFF IDs in every table of the corpus's). */
  pciVendorId: number;
  pciDeviceId: number;
  pciSegment: number;
  pciBus: number;
  pciDevice: number;
  pciFunction: number;
  /** The largest count it takes, and the units of one, as the table has them. */
  maxCount: number;
  units: number;
};

/** A WDRT's bytes, read with ACPICA's layout. */
export function parseWdrt(table: Uint8Array): Wdrt {
  const t = body(table);
  return {
    control: t.gas(36),
    count: t.gas(48),
    pciDeviceId: t.u16(60),
    pciVendorId: t.u16(62),
    pciBus: t.u8(64),
    pciDevice: t.u8(65),
    pciFunction: t.u8(66),
    pciSegment: t.u8(67),
    maxCount: t.u16(68),
    units: t.u8(70),
  };
}

/** The WDDT (Intel's Watchdog Description Table: the chipset's TCO timer). */
export type Wddt = {
  specVersion: number;
  tableVersion: number;
  pciVendorId: number;
  /** The timer's registers (null where the address is 0, as in every table of the corpus's). */
  timer: Register | null;
  /** The largest and smallest counts it takes, and a count's period, as the table has them. */
  maxCount: number;
  minCount: number;
  period: number;
  /** Its status: it's there, running, the OS owns it; what reset the system (a user, the watchdog, a power failure, unknown). */
  available: boolean;
  active: boolean;
  osOwned: boolean;
  userReset: boolean;
  watchdogReset: boolean;
  powerFailReset: boolean;
  unknownReset: boolean;
  /** It resets the system when it expires; it can alert. */
  autoReset: boolean;
  alert: boolean;
  /** The status and capability fields as they are. */
  status: number;
  capability: number;
};

/** A WDDT's bytes, read with ACPICA's layout. */
export function parseWddt(table: Uint8Array): Wddt {
  const t = body(table);
  const status = t.u16(60);
  const capability = t.u16(62);
  const bit = (x: number, n: number) => (x & (1 << n)) !== 0;
  return {
    specVersion: t.u16(36),
    tableVersion: t.u16(38),
    pciVendorId: t.u16(40),
    timer: t.gas(42),
    maxCount: t.u16(54),
    minCount: t.u16(56),
    period: t.u16(58),
    available: bit(status, 0),
    active: bit(status, 1),
    osOwned: bit(status, 2),
    userReset: bit(status, 11),
    watchdogReset: bit(status, 12),
    powerFailReset: bit(status, 13),
    unknownReset: bit(status, 14),
    autoReset: bit(capability, 0),
    alert: bit(capability, 1),
    status,
    capability,
  };
}

/** One of a RIMT node's ID mappings: `count` IDs from `inputBase` go to `outputBase` on, at the IOMMU node at `output`. */
export type RimtMapping = {
  inputBase: number;
  /**
   * How many IDs, as the RIMT's specification has it: the count, not the
   * count less one as IORT's is (Linux's rimt_id_map takes one more ID
   * than this, and iasl's template, 0xFFFF for 16 bits of requester ID,
   * reads like IORT's).
   */
  count: number;
  outputBase: number;
  /** The IOMMU node's offset in the table (0: none). */
  output: number;
  /** The device needs ATS, PRI enabled to work. */
  atsRequired: boolean;
  priRequired: boolean;
};

/** A RISC-V IOMMU's wired interrupt. */
export type RimtInterrupt = {
  gsi: number;
  level: boolean;
  activeHigh: boolean;
};

/** One of the RIMT's nodes. */
export type RimtNode = {
  /** Where it is in the table: what mappings' outputs refer to. */
  offset: number;
  revision: number;
  id: number;
  mappings: RimtMapping[];
} & (
  | {
      kind: "iommu";
      /** Its _HID-like hardware ID ("RSCV0004"). */
      hardwareId: string;
      /** Its registers' base. */
      base: number;
      /** It's a PCIe device (at `segment` and `bdf`: bus << 8 | device << 3 | function), not a platform one. */
      pcie: boolean;
      segment: number;
      bdf: number;
      /** Its proximity domain, if the flags say it's valid. */
      domain: number | null;
      interrupts: RimtInterrupt[];
    }
  | {
      kind: "root-complex";
      segment: number;
      /** It supports ATS, PRI. */
      ats: boolean;
      pri: boolean;
    }
  | {
      kind: "platform-device";
      /** Its device's path in the namespace. */
      path: string;
    }
  | { kind: "other"; type: number }
);

/** The RIMT: RISC-V's IOMMUs, and which devices' IDs map to which. */
export type Rimt = { nodes: RimtNode[] };

/**
 * A RIMT's bytes, read with the RIMT specification's layout: its nodes
 * from the table's offset to them, by each one's length (one shorter than
 * its header, or past the table, ends them); a node's mappings and
 * interrupts as far as the node goes.
 */
export function parseRimt(table: Uint8Array): Rimt {
  const t = body(table);
  const nodes: RimtNode[] = [];
  const count = t.u32(36);
  let o = t.u32(40);
  for (let i = 0; i < count && o >= 36 && o + 8 <= t.length; i++) {
    const type = t.u8(o);
    const len = t.u16(o + 2);
    if (len < 8 || o + len > t.length) break;
    const end = o + len;
    const mappings = (at: number, n: number): RimtMapping[] => {
      const out: RimtMapping[] = [];
      for (let k = 0; k < n && o + at + 20 * (k + 1) <= end; k++) {
        const m = o + at + 20 * k;
        const flags = t.u32(m + 16);
        out.push({
          inputBase: t.u32(m),
          count: t.u32(m + 4),
          outputBase: t.u32(m + 8),
          output: t.u32(m + 12),
          atsRequired: (flags & 1) !== 0,
          priRequired: (flags & 2) !== 0,
        });
      }
      return out;
    };
    const head = { offset: o, revision: t.u8(o + 1), id: t.u16(o + 6) };
    if (type === 0 && len >= 40) {
      const flags = t.u32(o + 24);
      const interrupts: RimtInterrupt[] = [];
      const at = o + t.u16(o + 38);
      for (
        let k = 0, n = t.u16(o + 36);
        k < n && at + 8 * (k + 1) <= end;
        k++
      ) {
        const f = t.u32(at + 8 * k + 4);
        interrupts.push({
          gsi: t.u32(at + 8 * k),
          level: (f & 1) !== 0,
          activeHigh: (f & 2) !== 0,
        });
      }
      nodes.push({
        ...head,
        mappings: [],
        kind: "iommu",
        hardwareId: t.text(o + 8, 8),
        base: t.u64(o + 16),
        pcie: (flags & 1) !== 0,
        segment: t.u16(o + 32),
        bdf: t.u16(o + 34),
        domain: flags & 2 ? t.u32(o + 28) : null,
        interrupts,
      });
    } else if (type === 1 && len >= 20) {
      const flags = t.u32(o + 8);
      nodes.push({
        ...head,
        mappings: mappings(t.u16(o + 16), t.u16(o + 18)),
        kind: "root-complex",
        segment: t.u16(o + 14),
        ats: (flags & 1) !== 0,
        pri: (flags & 2) !== 0,
      });
    } else if (type === 2 && len >= 12) {
      nodes.push({
        ...head,
        mappings: mappings(t.u16(o + 8), t.u16(o + 10)),
        kind: "platform-device",
        path: t.text(o + 12, end - (o + 12)),
      });
    } else {
      nodes.push({ ...head, mappings: [], kind: "other", type });
    }
    o = end;
  }
  return { nodes };
}

/**
 * The IOMMU the device at node `from` (a root complex's, for a requester
 * ID, or a platform device's) is behind, and the ID it has there: by the
 * first of the node's mappings whose range has `id`. Null if none has, or
 * it maps to no IOMMU node.
 */
export function rimtMapId(
  rimt: Rimt,
  from: number,
  id: number,
): { node: RimtNode & { kind: "iommu" }; id: number } | null {
  const node = rimt.nodes.find((n) => n.offset === from);
  if (!node) return null;
  for (const m of node.mappings) {
    if (id < m.inputBase || id - m.inputBase >= m.count) continue;
    const out = rimt.nodes.find((n) => n.offset === m.output);
    if (!out || out.kind !== "iommu") return null;
    return { node: out, id: m.outputBase + (id - m.inputBase) };
  }
  return null;
}

/** The RASF (RAS features): the identifier of its platform communication channel, as the table has it (12 bytes). */
export type Rasf = { channelId: Uint8Array };

/** A RASF's bytes, read. */
export function parseRasf(table: Uint8Array): Rasf {
  const t = body(table);
  return { channelId: table.slice(36, Math.min(48, t.length)) };
}

/** The BDAT (BIOS Data ACPI Table): where the firmware's BIOS data structure (memory training's results) is. */
export type Bdat = { data: Register | null };

/** A BDAT's bytes, read. */
export function parseBdat(table: Uint8Array): Bdat {
  return { data: body(table).gas(36) };
}

/** The WAET (Windows ACPI Emulated Devices Table): what an emulated machine's devices don't need. */
export type Waet = {
  /** Its RTC needs no interrupt acknowledged (ACPICA: "RTC requires no int acknowledge"). */
  rtcNoAck: boolean;
  /** Its PM timer needs one read only (ACPICA: "PM timer requires only one read"). */
  pmTimerOneRead: boolean;
  flags: number;
};

/** A WAET's bytes, read. */
export function parseWaet(table: Uint8Array): Waet {
  const flags = body(table).u32(36);
  return {
    rtcNoAck: (flags & 1) !== 0,
    pmTimerOneRead: (flags & 2) !== 0,
    flags,
  };
}

/** The DTPR (Intel TXT's DMA Protection Ranges). */
export type Dtpr = {
  flags: number;
  /** Each instance's flags, and the addresses of its TPRs' base registers. */
  instances: { flags: number; tprBases: number[] }[];
  /** The addresses of the serialization request registers (to write before a TPR changes). */
  serializeRequests: number[];
  /** Bytes the table has past what it says it has (0 in every one of the corpus's). */
  rest: number;
};

/**
 * A DTPR's bytes, read as ACPICA's disassembler walks them: its instances,
 * each with its TPRs' bases, then the serialization request registers;
 * a count is followed only as far as the table goes.
 */
export function parseDtpr(table: Uint8Array): Dtpr {
  const t = body(table);
  const instances: Dtpr["instances"] = [];
  let o = 44;
  for (let i = 0, n = t.u32(40); i < n && o + 8 <= t.length; i++) {
    const tprBases: number[] = [];
    const k = t.u32(o + 4);
    const flags = t.u32(o);
    o += 8;
    for (let j = 0; j < k && o + 8 <= t.length; j++, o += 8)
      tprBases.push(t.u64(o));
    instances.push({ flags, tprBases });
  }
  const serializeRequests: number[] = [];
  if (o + 4 <= t.length) {
    const n = t.u32(o);
    o += 4;
    for (let j = 0; j < n && o + 8 <= t.length; j++, o += 8)
      serializeRequests.push(t.u64(o));
  }
  return {
    flags: t.u32(36),
    instances,
    serializeRequests,
    rest: Math.max(0, t.length - o),
  };
}

/** Intel's IGD OpRegion: where Intel graphics and the firmware meet (its mailboxes, and the VBT). */
export type IgdOpRegion = {
  /** Its version (major.minor) and revision. */
  major: number;
  minor: number;
  revision: number;
  /** Its size field as it is (8 in a 1.0 one of the corpus's, 8192 in 2.0 ones). */
  size: number;
  biosVersion: string;
  vbiosVersion: string;
  driverVersion: string;
  /** The mailboxes it has, as Linux's i915 names them: ACPI's (1), SWSCI's (2, obsolete from 2.x), ASLE's (3), ASLE's extension (5), the backlight's (2, from 3.x). */
  mailboxes: {
    acpi: boolean;
    swsci: boolean;
    asle: boolean;
    asleExt: boolean;
    backlight: boolean;
  };
  /** The mailboxes field as it is. */
  mailboxMask: number;
  driverModel: number;
  pcon: number;
  /**
   * The raw VBT the ASLE mailbox points to (2.0 on): a physical address in
   * 2.0, an offset from the OpRegion in 2.1 and later (`relative`), and
   * its size; null where it points nowhere.
   */
  rawVbt: { address: number; size: number; relative: boolean } | null;
  /** The VBT in the OpRegion (at 0x400), if one's there ("$VBT", its size within its area): its bytes. */
  vbt: Uint8Array | null;
};

/**
 * An IGD OpRegion's bytes (what the graphics device's ASLS register
 * points to, 8 KiB; or a GSCI's body), read as Linux's i915 reads its
 * header, its mailboxes and its VBT: null if it doesn't start with
 * "IntelGraphicsMem".
 */
export function parseIgdOpRegion(bytes: Uint8Array): IgdOpRegion | null {
  const t = new Bytes(bytes);
  if (t.text(0, 16) !== "IntelGraphicsMem") return null;
  const major = t.u8(23);
  const minor = t.u8(22);
  const mask = t.u32(88);
  const asle = (mask & 4) !== 0;
  const asleExt = (mask & 16) !== 0;
  const trim = (s: string) => s.replace(/\s+$/, "");
  // ASLE's RVDA and RVDS (its mailbox at 0x300).
  const rvda = t.u64(0x300 + 186);
  const rvds = t.u32(0x300 + 194);
  let vbt: Uint8Array | null = null;
  const end = Math.min(bytes.length, asleExt ? 0x1c00 : 0x2000);
  if (t.text(0x400, 4) === "$VBT") {
    const n = t.u16(0x400 + 24);
    if (n >= 4 && 0x400 + n <= end) vbt = bytes.slice(0x400, 0x400 + n);
  }
  return {
    major,
    minor,
    revision: t.u8(21),
    size: t.u32(16),
    biosVersion: trim(t.text(24, 32)),
    vbiosVersion: trim(t.text(56, 16)),
    driverVersion: trim(t.text(72, 16)),
    mailboxes: {
      acpi: (mask & 1) !== 0,
      swsci: (mask & 2) !== 0,
      asle,
      asleExt,
      backlight: (mask & 32) !== 0,
    },
    mailboxMask: mask,
    driverModel: t.u32(92),
    pcon: t.u32(96),
    rawVbt:
      major >= 2 && asle && rvda !== 0 && rvds !== 0
        ? { address: rvda, size: rvds, relative: major > 2 || minor >= 1 }
        : null,
    vbt,
  };
}

/**
 * A GSCI's bytes ("GMCH SCI": a table ACPICA knows by name alone): a copy
 * of the IGD OpRegion after the header, in every one of the corpus's.
 * Null if what follows the header isn't one.
 */
export function parseGsci(table: Uint8Array): IgdOpRegion | null {
  const t = body(table);
  return parseIgdOpRegion(table.subarray(36, Math.max(36, t.length)));
}

/** One of a PTDT's records: a firmware component's version. */
export type PtdtRecord = {
  /** The component's GUID, as uuidText() writes it, and its name ("ME Firmware Version"). */
  guid: string;
  name: string;
  /**
   * Its version, read as most records have it (a 16-bit build, then
   * revision, minor and major); null where all five bytes are 0xFF (not
   * there). Some records encode theirs otherwise (GOP's reads as hex
   * digits): `value` has the bytes.
   */
  version: {
    major: number;
    minor: number;
    revision: number;
    build: number;
  } | null;
  /** The record's 24 bytes of value, as they are. */
  value: Uint8Array;
};

/**
 * A PTDT's bytes ("Platform Telemetry Data Table": no layout of it is
 * published). It's read as every one of the corpus's is laid out: after
 * the header, records of a 16-bit length (at 2), 24 bytes of value (at 8),
 * a GUID (at 32) and a NUL-terminated UTF-16 name (at 48) to their end;
 * one shorter than that, or past the table, ends them.
 */
export function parsePtdt(table: Uint8Array): { records: PtdtRecord[] } {
  const t = body(table);
  const records: PtdtRecord[] = [];
  for (let o = 36; o + 48 <= t.length;) {
    const len = t.u16(o + 2);
    if (len < 48 || o + len > t.length) break;
    let name = "";
    for (let i = o + 48; i + 1 < o + len; i += 2) {
      const c = t.u16(i);
      if (c === 0) break;
      name += String.fromCharCode(c);
    }
    const v = table.slice(o + 8, o + 32);
    const none = v[0] & v[1] & v[2] & v[3] & v[4];
    records.push({
      guid: uuidText(table, o + 32),
      name,
      version:
        none === 0xff
          ? null
          : {
              major: v[4],
              minor: v[3],
              revision: v[2],
              build: v[0] | (v[1] << 8),
            },
      value: v,
    });
    o += len;
  }
  return { records };
}

/**
 * A CDIT's bytes (AMD's Component Locality Distance Information Table,
 * CRAT's companion), read as a SLIT is: the relative distances between
 * its domains, `[from][to]`. After the header, a 32-bit count of domains
 * and their distances, a byte each, a row a domain: every one of the
 * corpus's is that (a domain, 10 from itself, in 41 bytes). Linux's
 * amdkfd (kfd_crat.h) declares a 16-bit count after the 32-bit one,
 * which none of them has room for. Rows the table is too short for are
 * left out.
 */
export function parseCdit(table: Uint8Array): number[][] {
  const t = body(table);
  const n = t.u32(36);
  const out: number[][] = [];
  for (let i = 0; i < n && 40 + (i + 1) * n <= t.length; i++) {
    const row: number[] = [];
    for (let j = 0; j < n; j++) row.push(t.u8(40 + i * n + j));
    out.push(row);
  }
  return out;
}

/** An MSDM: the Windows licence the machine was sold with. */
export type Msdm = {
  version: number;
  /** What `data` is: 1 a product key (every one of the corpus's that's set). */
  dataType: number;
  /** The data's length as the table says it (0xFFFFFFFF in tables nobody set). */
  dataLength: number;
  /** The data, cut at the table's end. */
  data: Uint8Array;
  /** The product key (XXXXX-XXXXX-XXXXX-XXXXX-XXXXX), where the data is one; else null. */
  productKey: string | null;
};

/**
 * An MSDM's bytes (Microsoft Data Management: its body is "proprietary"
 * in Microsoft's published description of the table), read as FWTS's
 * MSDM test reads it: a version, a reserved word, the data's type, a
 * reserved word, the data's length, and the data.
 */
export function parseMsdm(table: Uint8Array): Msdm {
  const t = body(table);
  const dataType = t.u32(44);
  const dataLength = t.u32(52);
  const data = table.slice(
    Math.min(56, t.length),
    Math.min(t.length, 56 + dataLength),
  );
  let key = "";
  for (const c of data) key += String.fromCharCode(c);
  return {
    version: t.u32(36),
    dataType,
    dataLength,
    data,
    productKey:
      dataType === 1 && /^([0-9A-Z]{5}-){4}[0-9A-Z]{5}$/.test(key) ? key : null,
  };
}

/** A SLIC's OEM public key (its structure of type 0). */
export type SlicKey = {
  keyType: number;
  version: number;
  /** As Windows' CryptoAPI numbers algorithms (0x2400: RSA signatures, in every one of the corpus's). */
  algorithm: number;
  /** "RSA1", in all but one of the corpus's. */
  magic: string;
  bitLength: number;
  exponent: number;
  /** The modulus, as it is (bitLength / 8 bytes, little-endian, as far as the structure goes). */
  modulus: Uint8Array;
};

/** A SLIC's Windows marker (its structure of type 1). */
export type SlicMarker = {
  version: number;
  oemId: string;
  oemTableId: string;
  /** "WINDOWS ". */
  windowsFlag: string;
  /** The SLIC's version (0x20001 in most of the corpus's; 0x20002, 0x20003, 0). */
  slicVersion: number;
  /** The marker's signature (128 bytes), as it is. */
  signature: Uint8Array;
};

/**
 * A SLIC's bytes (Microsoft's Software Licensing Description Table, for
 * OEM Activation 2.0, whose body Microsoft calls proprietary), read as
 * ACPICA declared it until 2012 (Linux 3.4's actbl2.h): structures of a
 * 32-bit type and length, the OEM's public key (0) and the Windows
 * marker (1). A structure that's too short for its type, of a length
 * under 8 or past the table, ends them (tables nobody set are all 0xFF
 * or zeros: they have neither).
 */
export function parseSlic(table: Uint8Array): {
  publicKey: SlicKey | null;
  marker: SlicMarker | null;
} {
  const t = body(table);
  let publicKey: SlicKey | null = null;
  let marker: SlicMarker | null = null;
  for (let o = 36; o + 8 <= t.length;) {
    const type = t.u32(o);
    const len = t.u32(o + 4);
    if (len < 8 || o + len > t.length) break;
    if (type === 0 && len >= 28 && publicKey === null) {
      const bitLength = t.u32(o + 20);
      publicKey = {
        keyType: t.u8(o + 8),
        version: t.u8(o + 9),
        algorithm: t.u32(o + 12),
        magic: t.text(o + 16, 4),
        bitLength,
        exponent: t.u32(o + 24),
        modulus: table.slice(
          o + 28,
          o + 28 + Math.min(Math.ceil(bitLength / 8), len - 28),
        ),
      };
    } else if (type === 1 && len >= 54 && marker === null) {
      marker = {
        version: t.u32(o + 8),
        oemId: t.text(o + 12, 6),
        oemTableId: t.text(o + 18, 8),
        windowsFlag: t.text(o + 26, 8),
        slicVersion: t.u32(o + 34),
        signature: table.slice(o + 54, o + Math.min(len, 182)),
      };
    }
    o += len;
  }
  return { publicKey, marker };
}

/** One of an RTMA's records. */
export type RtmaRecord = {
  /** "_RTACPI_", "_RTUE00_", "_AUXMAC_", ... */
  name: string;
  /** What follows its name and length, up to the next record (or the table's end), as it is. */
  data: Uint8Array;
};

/**
 * An RTMA's bytes (HP's: "_HBMART_" its OEM table ID; no layout of it is
 * published). It's read as all 12 of the corpus's are laid out: records
 * of an 8-character name ("_" and 6 letters or digits and "_") and a
 * NUL, a 16-bit length (to the table's end, in every one: they nest),
 * and data whose last 16 bits count the records inside it. A name that
 * isn't one ends them.
 *
 * `auxMac`, the "_AUXMAC_" record's MAC address (as "40:b0:34:..."), is
 * its data's 6 bytes from its 20th, where its 8th byte is 1; null where
 * that's 0 (and the address 0, in the corpus's 2 such) or there's no such
 * record.
 * Every one of the corpus's that's set has an HP prefix (by IEEE's
 * registry).
 */
export function parseRtma(table: Uint8Array): {
  records: RtmaRecord[];
  auxMac: string | null;
} {
  const t = body(table);
  const nameAt = (o: number): string | null => {
    if (o + 11 > t.length || t.u8(o + 8) !== 0) return null;
    const s = t.text(o, 8);
    return /^_[A-Z0-9]{6}_$/.test(s) ? s : null;
  };
  const records: RtmaRecord[] = [];
  let auxMac: string | null = null;
  let o = 36;
  let name = nameAt(o);
  while (name !== null) {
    // The next record: the first name after this one's header.
    let next = o + 11;
    while (next < t.length && nameAt(next) === null) next++;
    const data = table.slice(o + 11, Math.min(next, t.length));
    records.push({ name, data });
    if (name === "_AUXMAC_" && data.length >= 25 && data[7] === 1) {
      auxMac = [...data.subarray(19, 25)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join(":");
    }
    o = next;
    name = nameAt(o);
  }
  return { records, auxMac };
}
