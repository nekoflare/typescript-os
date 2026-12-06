// Operation regions and the fields in them: AML's way to reach hardware.
// A field is a run of bits in a region, read and written in units of its
// access width (aligned to it); bits of a unit outside the field are kept
// (Preserve) or written as ones or zeros. IndexFields go through an index
// and a data register, BankFields select their bank first. The accesses
// themselves are the host's (host.ts): SystemMemory, SystemIO, PCI_Config,
// SystemCMOS (through SystemIO's ports) and DataTableRegion, and whatever
// spaces it has handlers for.
import type {
  AccessWidth,
  GpioAccess,
  Host,
  PciAddress,
  RegionHandler,
} from "./host.js";
import {
  DEVICE,
  ACCESS_ANY,
  ACCESS_BUFFER,
  ACCESS_BYTE,
  ACCESS_DWORD,
  ACCESS_QWORD,
  ACCESS_WORD,
  FIELD_BANK,
  FIELD_INDEX,
  ATTRIB_BLOCK,
  ATTRIB_BLOCK_PROCESS_CALL,
  ATTRIB_BYTE,
  ATTRIB_BYTES,
  ATTRIB_PROCESS_CALL,
  ATTRIB_QUICK,
  ATTRIB_RAW_BYTES,
  ATTRIB_RAW_PROCESS_BYTES,
  ATTRIB_SEND_RECEIVE,
  ATTRIB_WORD,
  BUFFER,
  SPACE_CMOS,
  SPACE_FFIXEDHW,
  SPACE_GPIO,
  SPACE_GSB,
  SPACE_IO,
  SPACE_IPMI,
  SPACE_PRM,
  SPACE_SMBUS,
  STRING,
  SPACE_MEMORY,
  SPACE_PCC,
  SPACE_PCI,
  SPACE_TABLE,
  UPDATE_ONES,
  UPDATE_PRESERVE,
} from "./objects.js";
import type {
  BankFieldUnit,
  BufferField,
  FieldUnit,
  Node,
  PciHop,
  PciRoute,
  Region,
} from "./objects.js";
import { fromBytes, num, toBytes, u64, U64 } from "./u64.js";

/** What field access needs from the interpreter: the host, and integers from the namespace (_ADR, _BBN, ...). */
export type RegionHost = {
  readonly host: Host;
  /** Evaluates `name` under `node` as an integer; null if it isn't there. */
  evalInt(node: Node, name: string): number | null;
  /** Whether a device's _HID or _CID is one of `ids` (PNP0A03, ...). */
  isDevice(node: Node, ids: string[]): boolean;
  /** Whether AML has asked _OSI about Windows XP or anything newer. */
  osiXp(): boolean;
  /** How long one access to a field may take, as a While loop may run (ms). */
  readonly loopTimeoutMs: number;
  /** Evaluates a region's address and length, if they were put off (Region.deferred); throws if they can't be. */
  settleRegion(r: Region): void;
};

const SPACE_NAMES = [
  "SystemMemory",
  "SystemIO",
  "PCI_Config",
  "EmbeddedControl",
  "SMBus",
  "SystemCMOS",
  "PciBarTarget",
  "IPMI",
  "GeneralPurposeIO",
  "GenericSerialBus",
  "PCC",
  "PlatformRtMechanism",
];

/** An address space's name: "SystemMemory", "EmbeddedControl", ... */
export function spaceName(space: number): string {
  if (space === SPACE_TABLE) return "DataTable";
  if (space === SPACE_FFIXEDHW) return "FFixedHW";
  return (
    SPACE_NAMES[space] ?? (space >= 0x80 ? "OEM " + space : "space " + space)
  );
}

/** Whether `host` can reach `space` (and _REG may say so). */
export function spaceSupported(host: Host, space: number): boolean {
  if (
    host.regionHandlers !== undefined &&
    host.regionHandlers[space] !== undefined
  ) {
    return true;
  }
  switch (space) {
    case SPACE_MEMORY:
      return host.readMemory !== undefined && host.writeMemory !== undefined;
    case SPACE_TABLE:
      return host.readMemory !== undefined;
    case SPACE_IO:
    case SPACE_CMOS:
      return host.readIo !== undefined && host.writeIo !== undefined;
    case SPACE_PCI:
      return (
        host.readPciConfig !== undefined && host.writePciConfig !== undefined
      );
  }
  return false;
}

const ROOT_BRIDGES = ["PNP0A03", "PNP0A08"];

/** Where things are in a PCI function's configuration space, and what's there. */
const enum PciConfig {
  HeaderType = 0x0e,
  /** A bridge's (header types 1 and 2). */
  SecondaryBus = 0x19,
  SubsystemIds = 0x2c,
  ExpansionRom = 0x30,
  InterruptLine = 0x3c,
  /** Past the standard header: the device's own registers. */
  DeviceSpecific = 0x40,
}
/** HeaderType's bit 7 says whether the device has more functions; the rest is the type. */
const HEADER_TYPE_MASK = 0x7f;
const enum HeaderType {
  Endpoint = 0,
  PciBridge = 1,
  CardBusBridge = 2,
}
/** What a read of a function that isn't there gives. */
const NO_DEVICE = 0xff;

/**
 * Works out, once, where a PCI_Config region's function is, as uACPI (and
 * NT) does: the root bridge above the region gives the segment (_SEG) and
 * bus (_BBN), and the devices from there down to the region's own, for as
 * long as each has an _ADR, give the path. pciAddress() follows the path at
 * each access, as the host may renumber buses.
 */
function findPciPath(r: Region, rh: RegionHost): PciRoute {
  if (r.pci !== null) return r.pci;
  let root: Node | null = r.node.parent;
  while (
    root !== null &&
    root.parent !== null &&
    !rh.isDevice(root, ROOT_BRIDGES)
  ) {
    root = root.parent;
  }
  if (root === null || root.parent === null) root = r.node;
  let device: Node | null = r.node;
  while (device !== null && device.obj.type !== DEVICE) device = device.parent;
  const segment = rh.evalInt(root, "_SEG") ?? 0;
  const bus = rh.evalInt(root, "_BBN") ?? 0;
  const path: PciHop[] = [];
  if (device !== null) {
    const chain: Node[] = [];
    let n: Node | null = device;
    for (; n !== null && n !== root; n = n.parent) chain.push(n);
    // No root above it: its own _ADR is all there is.
    if (n === null) chain.length = 1;
    for (let i = chain.length - 1; i >= 0; i--) {
      if (chain[i].obj.type !== DEVICE) break;
      const adr = rh.evalInt(chain[i], "_ADR");
      if (adr === null) break;
      path.push({ device: (adr / 65536) & 0xff, fn: adr & 0xff });
    }
  }
  if (path.length === 0) {
    const adr = rh.evalInt(root, "_ADR");
    if (adr !== null) {
      path.push({ device: (adr / 65536) & 0xff, fn: adr & 0xff });
    }
  }
  r.pci = { segment: segment & 0xffff, bus: bus & 0xff, path };
  return r.pci;
}

/** The host's readPciConfig, which regionAccess() has checked is there. */
function pciRead(rh: RegionHost): NonNullable<Host["readPciConfig"]> {
  return rh.host.readPciConfig as NonNullable<Host["readPciConfig"]>;
}

/**
 * The function a PCI_Config region's access goes to now, or null if
 * there's none. Each bridge on the path leads to its secondary bus, and the
 * path ends early at a device that isn't a bridge; a device that's missing,
 * or a bridge without a secondary bus, means there's no function there.
 */
function pciAddress(r: Region, rh: RegionHost): PciAddress | null {
  const route = findPciPath(r, rh);
  const path = route.path;
  if (path.length === 0) return null;
  const read = pciRead(rh);
  let bus = route.bus;
  for (let i = 0; ; i++) {
    const a = {
      segment: route.segment,
      bus,
      device: path[i].device,
      fn: path[i].fn,
    };
    if (i + 1 === path.length) return a;
    const header = read(a, PciConfig.HeaderType, 8) & 0xff;
    if (header === NO_DEVICE) return null;
    const type = header & HEADER_TYPE_MASK;
    if (type !== HeaderType.PciBridge && type !== HeaderType.CardBusBridge) {
      return a;
    }
    const secondary = read(a, PciConfig.SecondaryBus, 8) & 0xff;
    if (secondary === 0) return null;
    bus = secondary;
  }
}

/**
 * What AML can't write in a PCI function's header (NT's rule; only the
 * first byte of an access counts): all of it but the subsystem IDs and the
 * interrupt line and pin, and those too in a bridge's.
 */
function pciWriteProtected(
  a: PciAddress,
  offset: number,
  rh: RegionHost,
): boolean {
  if (offset >= PciConfig.DeviceSpecific) return false;
  if (offset < PciConfig.SubsystemIds) return true;
  if (offset >= PciConfig.ExpansionRom && offset < PciConfig.InterruptLine) {
    return true;
  }
  const header = pciRead(rh)(a, PciConfig.HeaderType, 8) & 0xff;
  return (header & HEADER_TYPE_MASK) !== HeaderType.Endpoint;
}

// I/O ports AML can't reach (NT's list, after uACPI), as [first, last]
// ranges, named as ACPICA's acpi_protected_ports names them: reads are 0,
// writes are dropped. Some only once AML has asked _OSI about Windows XP
// or newer. Only the first port of an access counts.
const IO_ALWAYS: [number, number][] = [
  [0x20, 0x21], // PIC0
  [0xa0, 0xa1], // PIC1
  [0x4d0, 0x4d1], // ELCR
  [0xcf8, 0xcff], // PCI
];
const IO_XP: [number, number][] = [
  [0x00, 0x0f], // DMA
  [0x40, 0x43], // PIT1
  [0x48, 0x4b], // PIT2
  [0x70, 0x71], // RTC
  [0x74, 0x76], // CMOS
  [0x81, 0x83], // DMA1
  [0x87, 0x87], // DMA1L
  [0x89, 0x8b], // DMA2
  [0x8f, 0x8f], // DMA2L
  [0x90, 0x91], // ARBC
  [0x93, 0x94], // SETUP
  [0x96, 0x97], // POS
  [0xc0, 0xdf], // IDMA
];

function ioProtected(port: number, rh: RegionHost): boolean {
  for (const [first, last] of IO_ALWAYS) {
    if (port >= first && port <= last) return true;
  }
  for (const [first, last] of IO_XP) {
    if (port >= first && port <= last) return rh.osiXp();
  }
  return false;
}

const CMOS_INDEX = 0x70;
const CMOS_DATA = 0x71;

function noHandler(r: Region): never {
  throw new Error(`no handler for ${spaceName(r.space)} (${r.node.path()})`);
}

/** Reads 1, 2 or 4 bytes at `off` into the region, little-endian. */
function regionRead(
  r: Region,
  off: number,
  bytes: number,
  rh: RegionHost,
): number {
  return regionAccess(r, off, bytes, 0, false, rh);
}

/** Writes `value`'s low 1, 2 or 4 bytes at `off` into the region. */
function regionWrite(
  r: Region,
  off: number,
  bytes: number,
  value: number,
  rh: RegionHost,
): void {
  regionAccess(r, off, bytes, value, true, rh);
}

/**
 * regionRead() and regionWrite(), which check and dispatch alike: `value`
 * is a write's (a read's is 0), and what's returned a read's.
 */
function regionAccess(
  r: Region,
  off: number,
  bytes: number,
  value: number,
  write: boolean,
  rh: RegionHost,
): number {
  if (r.detached) throw new Error(`${r.node.path()} is gone`);
  if (r.deferred !== null) rh.settleRegion(r);
  if (off + bytes > r.length) {
    throw new Error(
      `access at ${off} (${bytes} bytes) is past the end of ${r.node.path()} (${r.length} bytes)`,
    );
  }
  const width = (bytes * 8) as AccessWidth;
  const host = rh.host;
  const handler =
    host.regionHandlers !== undefined
      ? host.regionHandlers[r.space]
      : undefined;
  if (handler !== undefined) {
    if (r.space === SPACE_PCC && handler.send !== undefined) {
      const b = (r.pccBuffer ??= new Uint8Array(r.length));
      if (write) {
        for (let i = 0; i < bytes; i++) b[off + i] = value >>> (8 * i);
        return 0;
      }
      let v = 0;
      for (let i = bytes - 1; i >= 0; i--) v = v * 256 + b[off + i];
      return v;
    }
    if (write) {
      if (handler.write === undefined) noHandler(r);
      handler.write(r, num(r.offset) + off, width, value);
      return 0;
    }
    if (handler.read === undefined) noHandler(r);
    return handler.read(r, num(r.offset) + off, width);
  }
  switch (r.space) {
    case SPACE_MEMORY:
    case SPACE_TABLE: {
      const base = num(r.offset);
      if (host.readMemory === undefined) noHandler(r);
      if (!r.mapped) {
        if (host.mapMemory !== undefined) {
          host.mapMemory(base, r.length, r.space === SPACE_MEMORY);
        }
        r.mapped = true;
      }
      if (write) {
        if (host.writeMemory === undefined) noHandler(r);
        host.writeMemory(base + off, width, value);
        return 0;
      }
      return host.readMemory(base + off, width);
    }
    case SPACE_IO: {
      if (host.readIo === undefined || host.writeIo === undefined) noHandler(r);
      const port = num(r.offset) + off;
      // Ports are 16 bits: past them there's nothing, and a region that
      // reaches there (a broken base or length) fails as under ACPICA,
      // rather than making millions of accesses.
      if (port + bytes > 0x10000) {
        throw new Error(
          `I/O port 0x${port.toString(16)} (${bytes} bytes) is past 0xFFFF (${r.node.path()})`,
        );
      }
      if (ioProtected(port, rh)) return 0;
      if (write) {
        host.writeIo(port, width, value);
        return 0;
      }
      return host.readIo(port, width);
    }
    case SPACE_PCI: {
      if (
        host.readPciConfig === undefined ||
        host.writePciConfig === undefined
      ) {
        noHandler(r);
      }
      const p = pciAddress(r, rh);
      const at = num(r.offset) + off;
      if (write) {
        if (p !== null && !pciWriteProtected(p, at, rh)) {
          host.writePciConfig(p, at, width, value);
        }
        return 0;
      }
      // No function there: all ones, as the bus reads it.
      return p === null
        ? bytes === 4
          ? 0xffffffff
          : (1 << (bytes * 8)) - 1
        : host.readPciConfig(p, at, width);
    }
    case SPACE_CMOS: {
      if (host.readIo === undefined || host.writeIo === undefined) noHandler(r);
      // A byte at a time, through the RTC's index and data ports. Bit 7 of
      // the index masks NMIs: it's left clear.
      let v = 0;
      for (let i = 0; i < bytes; i++) {
        host.writeIo(CMOS_INDEX, 8, (num(r.offset) + off + i) & 0x7f);
        if (write) host.writeIo(CMOS_DATA, 8, (value >>> (8 * i)) & 0xff);
        else {
          v |= host.readIo(CMOS_DATA, 8) << (8 * i);
        }
      }
      return v >>> 0;
    }
  }
  noHandler(r);
}

function widthOf(f: FieldUnit): number {
  switch (f.access) {
    // AnyAcc a byte at a time, as NT accesses it (uACPI too): firmware has
    // been tested only that way, and a wider access could run past the end
    // of the region (a field in its last three bytes, read as a dword).
    case ACCESS_ANY:
    case ACCESS_BYTE:
    case ACCESS_BUFFER:
      return 1;
    case ACCESS_WORD:
      return 2;
    case ACCESS_DWORD:
      return 4;
    case ACCESS_QWORD:
      return 8;
  }
  // The parser refuses the reserved ones.
  throw new Error(`a field's access type ${f.access}`);
}

/** Copies `n` bits from bit `srcBit` of `src` to bit `dstBit` of `dst` (bits past `src`'s end are 0). */
export function copyBits(
  src: Uint8Array,
  srcBit: number,
  dst: Uint8Array,
  dstBit: number,
  n: number,
): void {
  // Whole bytes when both sides are byte-aligned.
  while (n >= 8 && (srcBit & 7) === 0 && (dstBit & 7) === 0) {
    dst[dstBit >>> 3] = src[srcBit >>> 3] ?? 0;
    srcBit += 8;
    dstBit += 8;
    n -= 8;
  }
  for (let i = 0; i < n; i++) {
    const s = srcBit + i;
    const d = dstBit + i;
    const b = ((src[s >>> 3] ?? 0) >>> (s & 7)) & 1;
    if (b) dst[d >>> 3] |= 1 << (d & 7);
    else {
      dst[d >>> 3] &= ~(1 << (d & 7));
    }
  }
}

// A unit (1 to 8 bytes) and fields of 64 bits or fewer are held as two
// halves, so that reading and writing them makes no arrays: these are what
// most stores and reads of fields are.

/**
 * What readUnit() and readFieldBits() read: the low half, then the high one.
 * Halves too big for V8's small integers (2^30 or 2^31, by how it was
 * built) that were returned, or kept in a variable of the module's, would
 * be numbers on the heap, each read one more allocation.
 */
const halves = new Int32Array(2);

/** `take` (1 to 32) bits of the 64 in `lo` and `hi` from `bit` on: 0 past them. */
function bitsAt(lo: number, hi: number, bit: number, take: number): number {
  if (bit >= 64) return 0;
  return ((bit < 32 ? lo : hi) >>> (bit & 31)) & (-1 >>> (32 - take));
}

/** As many bits from `bit` on as stay in its 32 bits and `a`'s and `b`'s, at most `n`. */
function chunk(bit: number, a: number, b: number, n: number): number {
  return Math.min(n, 32 - (bit & 31), 32 - (a & 31), 32 - (b & 31));
}

/**
 * A unit of `w` bytes at byte `off` of the field's region (or through its
 * index/data or bank registers), into `halves`.
 */
function readUnit(
  f: FieldUnit,
  off: number,
  w: number,
  host: RegionHost,
): void {
  let lo: number;
  let hi = 0;
  if (f.kind === FIELD_INDEX) {
    writeFieldBits(f.index, off, 0, host);
    if (f.data.bitLength <= 64) {
      readFieldBits(f.data, host);
      lo = halves[0];
      hi = halves[1];
    } else {
      const v = readField(f.data, host);
      lo = (v[0] | (v[1] << 8) | (v[2] << 16) | (v[3] << 24)) >>> 0;
      hi = (v[4] | (v[5] << 8) | (v[6] << 16) | (v[7] << 24)) >>> 0;
    }
    // Only the unit's bytes of what the data register gave.
    if (w < 4) lo &= (1 << (8 * w)) - 1;
    if (w < 8) hi = 0;
  } else {
    if (f.kind === FIELD_BANK) selectBank(f, host);
    lo = regionRead(f.region, off, w < 4 ? w : 4, host);
    if (w === 8) hi = regionRead(f.region, off + 4, 4, host);
  }
  halves[0] = lo;
  halves[1] = hi;
}

function writeUnit(
  f: FieldUnit,
  off: number,
  w: number,
  lo: number,
  hi: number,
  host: RegionHost,
): void {
  // Only the unit's bytes (an update rule's ones may have filled the rest).
  if (w < 4) lo &= (1 << (8 * w)) - 1;
  if (w < 8) hi = 0;
  if (f.kind === FIELD_INDEX) {
    writeFieldBits(f.index, off, 0, host);
    writeFieldBits(f.data, lo, hi, host);
    return;
  }
  if (f.kind === FIELD_BANK) selectBank(f, host);
  regionWrite(f.region, off, w < 4 ? w : 4, lo >>> 0, host);
  if (w === 8) regionWrite(f.region, off + 4, 4, hi >>> 0, host);
  if (f.region.space === SPACE_PCC) pccSend(f.region, f, off, w, host);
}

/** Where a PCC region's command is (in the extended subspace's shared memory, after its signature). */
const PCC_COMMAND = 8;
const PCC_COMMAND_SIZE = 4;

/**
 * After a write of the unit at `off` of a PCC field (of `r`): if the field starts
 * where the command is (8 to 11 bytes in), and this is its last unit, the
 * buffer is sent, as uACPI sends it (pcc_write_completes_command).
 */
function pccSend(
  r: Region,
  f: FieldUnit,
  off: number,
  w: number,
  rh: RegionHost,
): void {
  const handler =
    rh.host.regionHandlers !== undefined
      ? rh.host.regionHandlers[r.space]
      : undefined;
  if (handler === undefined || handler.send === undefined) return;
  const first = Math.floor(f.bitOffset / (w * 8)) * w;
  if (first < PCC_COMMAND || first >= PCC_COMMAND + PCC_COMMAND_SIZE) return;
  const last = Math.floor((f.bitOffset + f.bitLength - 1) / (w * 8)) * w;
  if (off !== last) return;
  handler.send(r, (r.pccBuffer ??= new Uint8Array(r.length)));
}

/** Writes a BankField's bank value into its bank register. */
function selectBank(f: BankFieldUnit, host: RegionHost): void {
  const v = f.bankValueBytes;
  // A register of 64 bits or fewer (all of them, but in a table made to
  // be odd) as an Integer is stored, without arrays.
  if (f.bank.bitLength <= 64) {
    writeFieldBits(f.bank, halfOf(v, 0), halfOf(v, 4), host);
  } else {
    writeField(f.bank, v, host);
  }
}

/** The 32 bits of `bytes` from `at` on, little-endian (0 past its end). */
function halfOf(bytes: Uint8Array, at: number): number {
  let h = 0;
  for (let i = 3; i >= 0; i--) h = (h << 8) | (bytes[at + i] ?? 0);
  return h;
}

/** Units of a field between two looks at the clock (eachUnit()). */
const UNITS_A_LOOK = 1024;

/**
 * Calls `each` with every unit the field takes part of, in order: its byte
 * offset, the unit's bit the part starts at, the field's bit it's of, and
 * how many bits it is. An access that takes longer than a While loop may
 * run (loopTimeoutMs) fails: a huge field (an IndexField of millions of
 * units, a broken or hostile table's) would otherwise take minutes.
 */
function eachUnit(
  f: FieldUnit,
  rh: RegionHost,
  each: (off: number, at: number, done: number, n: number) => void,
): void {
  const w = widthOf(f);
  let off = Math.floor(f.bitOffset / (w * 8)) * w;
  // When the first look was: a field of fewer units never reads the clock.
  let start = -1;
  let left = UNITS_A_LOOK;
  for (let done = 0; done < f.bitLength; off += w) {
    const at = f.bitOffset + done - off * 8;
    const n = Math.min(w * 8 - at, f.bitLength - done);
    each(off, at, done, n);
    done += n;
    if (--left === 0) {
      left = UNITS_A_LOOK;
      const now = rh.host.now();
      if (start < 0) start = now;
      else if (now - start > rh.loopTimeoutMs) {
        throw new Error(
          `an access to a field of ${f.bitLength} bits ran for ${rh.loopTimeoutMs} ms (${done} bits done)`,
        );
      }
    }
  }
}

/** A field of 64 bits or fewer, into `halves`. */
function readFieldBits(f: FieldUnit, host: RegionHost): void {
  const w = widthOf(f);
  let lo = 0;
  let hi = 0;
  let off = Math.floor(f.bitOffset / (w * 8)) * w;
  for (let done = 0; done < f.bitLength; off += w) {
    const at = f.bitOffset + done - off * 8;
    const n = Math.min(w * 8 - at, f.bitLength - done);
    readUnit(f, off, w, host);
    const ulo = halves[0];
    const uhi = halves[1];
    for (let k = 0; k < n;) {
      const d = done + k;
      const take = chunk(at + k, d, d, n - k);
      const bits = bitsAt(ulo, uhi, at + k, take);
      if (d < 32) lo |= bits << d;
      else hi |= bits << (d - 32);
      k += take;
    }
    done += n;
  }
  halves[0] = lo;
  halves[1] = hi;
}

/** Writes the 64 bits of `lo` and `hi` (0 past them) into the field, however long it is. */
function writeFieldBits(
  f: FieldUnit,
  lo: number,
  hi: number,
  host: RegionHost,
): void {
  const w = widthOf(f);
  let off = Math.floor(f.bitOffset / (w * 8)) * w;
  for (let done = 0; done < f.bitLength; off += w) {
    const at = f.bitOffset + done - off * 8;
    const n = Math.min(w * 8 - at, f.bitLength - done);
    let ulo = 0;
    let uhi = 0;
    if (n === w * 8) {
      // The whole unit is the field's.
    } else if (f.update === UPDATE_PRESERVE) {
      readUnit(f, off, w, host);
      ulo = halves[0];
      uhi = halves[1];
    } else if (f.update === UPDATE_ONES) {
      ulo = uhi = -1;
    }
    for (let k = 0; k < n;) {
      const u = at + k;
      const take = chunk(u, done + k, u, n - k);
      const mask = (-1 >>> (32 - take)) << (u & 31);
      const bits = bitsAt(lo, hi, done + k, take) << (u & 31);
      if (u < 32) ulo = (ulo & ~mask) | (bits & mask);
      else uhi = (uhi & ~mask) | (bits & mask);
      k += take;
    }
    writeUnit(f, off, w, ulo, uhi, host);
    done += n;
  }
}

// The spaces whose fields a handler may take whole: SMBus, IPMI,
// GeneralPurposeIO, GenericSerialBus, PRM (by bit), and FFixedHW.
const WHOLE_SPACES =
  (1 << SPACE_SMBUS) |
  (1 << SPACE_IPMI) |
  (1 << SPACE_GPIO) |
  (1 << SPACE_GSB) |
  (1 << SPACE_PRM);

/**
 * The handler of `f`'s space, if it takes the field whole rather than a
 * unit at a time: readGpio() and writeGpio() for GeneralPurposeIO,
 * transfer() for the others above, as uACPI's handle_special_field()
 * takes a field (not an IndexField's, and a BankField's without selecting
 * its bank). Null otherwise.
 */
export function wholeFieldHandler(
  f: FieldUnit,
  host: Host,
): RegionHandler | null {
  const r = f.region;
  if (r === null) return null; // an IndexField's
  const space = r.space;
  if (
    space !== SPACE_FFIXEDHW &&
    (space >= 32 || ((WHOLE_SPACES >>> space) & 1) === 0)
  ) {
    return null;
  }
  const hs = host.regionHandlers;
  const h = hs === undefined ? undefined : hs[space];
  if (h === undefined) return null;
  if (space === SPACE_GPIO) {
    return h.readGpio !== undefined && h.writeGpio !== undefined ? h : null;
  }
  return h.transfer !== undefined ? h : null;
}

/** A field's region, settled, before a whole-field access. */
function settled(f: FieldUnit, rh: RegionHost): Region {
  const r = f.region!;
  if (r.detached) throw new Error(`${r.node.path()} is gone`);
  if (r.deferred !== null) rh.settleRegion(r);
  return r;
}

/** A Connection's bytes: a Buffer's, or a String's; what else it is, an error. */
function connectionBytes(f: FieldUnit): Uint8Array | null {
  const a = f.attributes;
  const c = a === null ? null : a.connection;
  if (c === null) return null;
  if (c.type === BUFFER) return c.data;
  if (c.type === STRING) {
    const out = new Uint8Array(c.s.length);
    for (let i = 0; i < out.length; i++) out[i] = c.s.charCodeAt(i);
    return out;
  }
  throw new Error(`a field's Connection isn't a resource template`);
}

function gpioAccess(f: FieldUnit, rh: RegionHost): GpioAccess {
  return {
    region: settled(f, rh),
    connection: connectionBytes(f),
    pinOffset: f.attributes === null ? 0 : f.attributes.pinOffset,
    pins: f.bitLength,
  };
}

/** The size of a message of `space`, for a field of attribute `attribute` and access length `length` (uACPI's wtr_buffer_size). */
function messageSize(space: number, attribute: number, length: number): number {
  if (space === SPACE_IPMI) return 66;
  if (space === SPACE_PRM) return 26;
  if (space === SPACE_FFIXEDHW) return 256;
  switch (attribute) {
    case ATTRIB_QUICK:
      return 2;
    case ATTRIB_SEND_RECEIVE:
    case ATTRIB_BYTE:
      return 3;
    case ATTRIB_WORD:
    case ATTRIB_PROCESS_CALL:
      return 4;
    case ATTRIB_BYTES:
      return 2 + length;
    case ATTRIB_BLOCK:
    case ATTRIB_BLOCK_PROCESS_CALL:
    case ATTRIB_RAW_BYTES:
    case ATTRIB_RAW_PROCESS_BYTES:
      return 2 + 255;
  }
  throw new Error(
    `a ${spaceName(space)} field's access attribute ${attribute}`,
  );
}

/**
 * A message through transfer(): `src` (null for a read) cut or filled with
 * zeros to the space's size, sent, and the reply. IPMI's and PRM's fields
 * can't be read.
 */
function transferField(
  f: FieldUnit,
  h: RegionHandler,
  src: Uint8Array | null,
  rh: RegionHost,
): Uint8Array {
  const r = settled(f, rh);
  if (src === null && (r.space === SPACE_IPMI || r.space === SPACE_PRM)) {
    throw new Error(
      `${r.node.path()}: a ${spaceName(r.space)} field can only be written`,
    );
  }
  const a = f.attributes;
  const attribute = a === null ? 0 : a.attribute;
  const accessLength = a === null ? 0 : a.accessLength;
  const buffer = new Uint8Array(messageSize(r.space, attribute, accessLength));
  if (src !== null) buffer.set(src.subarray(0, buffer.length));
  // The field's first byte, of its access width (uACPI's byte_offset).
  const w = widthOf(f);
  const at = Math.floor((f.bitOffset >>> 3) / w) * w;
  h.transfer!({
    region: r,
    write: src !== null,
    command: num(r.offset) + at,
    buffer,
    attribute,
    accessLength,
    connection: connectionBytes(f),
  });
  return buffer;
}

/** A field of as many bits as an Integer has or fewer, as one. */
export function readFieldInt(f: FieldUnit, host: RegionHost): U64 {
  const h = wholeFieldHandler(f, host.host);
  if (h !== null) {
    if (h.readGpio !== undefined) return h.readGpio(gpioAccess(f, host));
    return fromBytes(transferField(f, h, null, host), 0, 8);
  }
  readFieldBits(f, host);
  const hi = halves[1];
  // A small one is shared (U64s don't change).
  return hi === 0 ? u64(halves[0] >>> 0) : new U64(hi >>> 0, halves[0] >>> 0);
}

/** Writes an Integer into the field: its low bitLength bits (0 past the 64th). */
export function writeFieldInt(f: FieldUnit, v: U64, host: RegionHost): void {
  const h = wholeFieldHandler(f, host.host);
  if (h !== null) {
    writeField(f, toBytes(v, 8), host);
    return;
  }
  writeFieldBits(f, v.lo, v.hi, host);
}

/**
 * A field's bits, as ceil(bitLength / 8) bytes; a GeneralPurposeIO field's
 * pins that a handler reads whole, as that many (but 8 of them at most:
 * the rest are 0); a message's reply (its size, not the field's).
 */
export function readField(f: FieldUnit, host: RegionHost): Uint8Array {
  const h = wholeFieldHandler(f, host.host);
  if (h !== null) {
    if (h.readGpio === undefined) return transferField(f, h, null, host);
    const out = new Uint8Array((f.bitLength + 7) >>> 3);
    out.set(
      toBytes(h.readGpio(gpioAccess(f, host)), 8).subarray(0, out.length),
    );
    return out;
  }
  const w = widthOf(f);
  const out = new Uint8Array((f.bitLength + 7) >>> 3);
  const unit = new Uint8Array(8);
  eachUnit(f, host, (off, at, done, n) => {
    readUnit(f, off, w, host);
    const lo = halves[0];
    const hi = halves[1];
    for (let i = 0; i < 4; i++) {
      unit[i] = lo >>> (8 * i);
      unit[4 + i] = hi >>> (8 * i);
    }
    copyBits(unit, at, out, done, n);
  });
  return out;
}

/**
 * Writes `value`'s low bitLength bits (missing ones are 0) into the field.
 * A field a handler takes whole is given all of `value` (a GeneralPurposeIO
 * field its first 8 bytes); a message's reply is what this gives back
 * (null for any other field).
 */
export function writeField(
  f: FieldUnit,
  value: Uint8Array,
  host: RegionHost,
): Uint8Array | null {
  const h = wholeFieldHandler(f, host.host);
  if (h !== null) {
    if (h.writeGpio === undefined) return transferField(f, h, value, host);
    const v = new Uint8Array(8);
    v.set(value.subarray(0, 8));
    h.writeGpio(gpioAccess(f, host), fromBytes(v, 0, 8));
    return null;
  }
  const w = widthOf(f);
  const unit = new Uint8Array(8);
  eachUnit(f, host, (off, at, done, n) => {
    let lo = 0;
    let hi = 0;
    if (n === w * 8) {
      // The whole unit is the field's.
    } else if (f.update === UPDATE_PRESERVE) {
      readUnit(f, off, w, host);
      lo = halves[0];
      hi = halves[1];
    } else if (f.update === UPDATE_ONES) {
      lo = hi = -1;
    }
    for (let i = 0; i < 4; i++) {
      unit[i] = lo >>> (8 * i);
      unit[4 + i] = hi >>> (8 * i);
    }
    copyBits(value, done, unit, at, n);
    lo = unit[0] | (unit[1] << 8) | (unit[2] << 16) | (unit[3] << 24);
    hi = unit[4] | (unit[5] << 8) | (unit[6] << 16) | (unit[7] << 24);
    writeUnit(f, off, w, lo, hi, host);
  });
  return null;
}

/** A buffer field's bits, as ceil(bitLength / 8) bytes (those past the buffer's end are 0). */
export function readBufferField(f: BufferField): Uint8Array {
  const data = f.buffer.data;
  const o = f.bitOffset;
  // Whole bytes, all of them in the buffer: copied as they are.
  if (((o | f.bitLength) & 7) === 0 && o + f.bitLength <= data.length * 8) {
    return data.slice(o >>> 3, (o + f.bitLength) >>> 3);
  }
  const out = new Uint8Array((f.bitLength + 7) >>> 3);
  copyBits(
    f.buffer.data,
    f.bitOffset,
    out,
    0,
    Math.min(f.bitLength, Math.max(0, f.buffer.data.length * 8 - f.bitOffset)),
  );
  return out;
}

/**
 * Writes the low bitLength bits of `value` from byte `from` on (missing ones
 * are 0) into the buffer, as much as it holds.
 */
export function writeBufferField(
  f: BufferField,
  value: Uint8Array,
  from = 0,
): void {
  const room = f.buffer.data.length * 8 - f.bitOffset;
  const n = Math.min(f.bitLength, room);
  if (n <= 0) return;
  // Bits the value doesn't have are zeros.
  const have = Math.max(0, (value.length - from) * 8);
  if (have >= n) {
    copyBits(value, from * 8, f.buffer.data, f.bitOffset, n);
    return;
  }
  const src = new Uint8Array((f.bitLength + 7) >>> 3);
  copyBits(value, from * 8, src, 0, Math.min(f.bitLength, have));
  copyBits(src, 0, f.buffer.data, f.bitOffset, n);
}

/**
 * A buffer field of 64 bits or fewer, read as an Integer would hold it
 * (bits past the buffer's end are 0), without the bytes in between.
 */
export function readBufferFieldInt(f: BufferField): U64 {
  const data = f.buffer.data;
  const o = f.bitOffset;
  const n = Math.min(f.bitLength, Math.max(0, data.length * 8 - o));
  if (((o | n) & 7) !== 0) return readBitsInt(data, o, n);
  // Whole bytes (CreateByteField to CreateQWordField's): a byte at a time.
  const at = o >>> 3;
  const bytes = n >>> 3;
  let lo = 0;
  let hi = 0;
  for (let i = bytes > 4 ? 4 : bytes; i-- > 0;) lo = (lo << 8) | data[at + i];
  for (let i = bytes; i-- > 4;) hi = (hi << 8) | data[at + i];
  return hi === 0 ? u64(lo >>> 0) : new U64(hi >>> 0, lo >>> 0);
}

/**
 * readBufferFieldInt() of what isn't whole bytes: `n` bits from bit `o`.
 * A function of its own, so that the common case is small enough to
 * inline where it's called.
 */
function readBitsInt(data: Uint8Array, o: number, n: number): U64 {
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < n;) {
    const bit = o + i;
    const shift = bit & 7;
    const take = Math.min(8 - shift, n - i);
    const bits = (data[bit >>> 3] >>> shift) & ((1 << take) - 1);
    if (i < 32) {
      lo |= bits << i;
      // What doesn't fit in the low half (i > 24 only: 32 - i is 1 to 7).
      if (i + take > 32) hi |= bits >>> (32 - i);
    } else {
      hi |= bits << (i - 32);
    }
    i += take;
  }
  return hi === 0 ? u64(lo >>> 0) : new U64(hi >>> 0, lo >>> 0);
}

/**
 * Writes an Integer into a buffer field: its low bitLength bits (0 past
 * the 64th), as much as the buffer holds.
 */
export function writeBufferFieldInt(f: BufferField, v: U64): void {
  const data = f.buffer.data;
  const o = f.bitOffset;
  const n = Math.min(f.bitLength, data.length * 8 - o);
  if (n <= 0) return;
  if (((o | n) & 7) !== 0) {
    writeBitsInt(data, o, n, v);
    return;
  }
  // Whole bytes: a byte at a time, and zeros past the value's 64 bits.
  const at = o >>> 3;
  const bytes = n >>> 3;
  let lo = v.lo;
  let hi = v.hi;
  for (let i = 0; i < bytes; i++) {
    if (i < 4) {
      data[at + i] = lo;
      lo >>>= 8;
    } else {
      data[at + i] = hi;
      hi >>>= 8;
    }
  }
}

/** writeBufferFieldInt() of what isn't whole bytes: as readBitsInt(). */
function writeBitsInt(data: Uint8Array, o: number, n: number, v: U64): void {
  for (let i = 0; i < n;) {
    const bit = o + i;
    const shift = bit & 7;
    const take = Math.min(8 - shift, n - i);
    let bits: number;
    if (i >= 64) bits = 0;
    else if (i < 32) {
      bits = v.lo >>> i;
      if (i + take > 32) bits |= v.hi << (32 - i);
    } else {
      bits = v.hi >>> (i - 32);
    }
    const mask = ((1 << take) - 1) << shift;
    const at = bit >>> 3;
    data[at] = (data[at] & ~mask) | ((bits << shift) & mask);
    i += take;
  }
}
