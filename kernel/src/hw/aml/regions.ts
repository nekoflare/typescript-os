// Operation regions and the fields in them: AML's way to reach hardware.
// A field is a run of bits in a region, read and written in units of its
// access width (aligned to it); bits of a unit outside the field are kept
// (Preserve) or written as ones or zeros. IndexFields go through an index
// and a data register, BankFields select their bank first. Address spaces:
// SystemMemory, SystemIO, PCI_Config (ECAM, or ports 0xCF8/0xCFC), CMOS and
// DataTableRegion; the others (EmbeddedControl, SMBus, ...) have no handler.
import { mapPhys, physRead, physWrite } from "jsos:intrinsics";
import { acpi } from "../acpi";
import { inb, inl, inw, outb, outl, outw } from "../io";
import {
  ACCESS_BUFFER,
  ACCESS_BYTE,
  ACCESS_DWORD,
  ACCESS_QWORD,
  ACCESS_WORD,
  FIELD_BANK,
  FIELD_INDEX,
  SPACE_CMOS,
  SPACE_IO,
  SPACE_MEMORY,
  SPACE_PCI,
  SPACE_TABLE,
  UPDATE_ONES,
  UPDATE_PRESERVE,
} from "./objects";
import type { BufferField, FieldUnit, Node, Region } from "./objects";
import { num } from "./u64";

/** What field access needs from the interpreter: integers from the namespace (_ADR, _BBN, ...). */
export type RegionHost = {
  /** Evaluates `name` under `node` as an integer; null if it isn't there. */
  evalInt(node: Node, name: string): number | null;
  /** Whether a device's _HID or _CID is one of `ids` (PNP0A03, ...). */
  isDevice(node: Node, ids: string[]): boolean;
};

const SPACE_NAMES = ["SystemMemory", "SystemIO", "PCI_Config", "EmbeddedControl", "SMBus", "SystemCMOS", "PciBarTarget", "IPMI", "GeneralPurposeIO", "GenericSerialBus", "PCC"];

export function spaceName(space: number): string {
  if (space === SPACE_TABLE) return "DataTable";
  return SPACE_NAMES[space] ?? (space >= 0x80 ? "OEM " + space : "space " + space);
}

/** Whether accesses to `space` work (and _REG may be told so). SystemIO and
 * CMOS (ports 0x70/0x71) are x86's. */
export function spaceSupported(space: number): boolean {
  if (space === SPACE_IO || space === SPACE_CMOS) return __JSOS_ARCH__ === "x86_64";
  return space === SPACE_MEMORY || space === SPACE_PCI || space === SPACE_TABLE;
}

const ROOT_BRIDGES = ["PNP0A03", "PNP0A08"];

// Which PCI function a PCI_Config region belongs to: the device it's in
// (_ADR: device << 16 | function), and the bus and segment of the root
// bridge above it (_BBN, _SEG; 0 without them).
function pciAddress(r: Region, host: RegionHost): { segment: number; bus: number; device: number; fn: number } {
  if (r.pci !== null) return r.pci;
  let dev: Node | null = r.node.parent;
  while (dev !== null && host.evalInt(dev, "_ADR") === null && !host.isDevice(dev, ROOT_BRIDGES)) dev = dev.parent;
  const adr = dev !== null && !host.isDevice(dev, ROOT_BRIDGES) ? (host.evalInt(dev, "_ADR") ?? 0) : 0;
  let bridge: Node | null = dev;
  while (bridge !== null && !host.isDevice(bridge, ROOT_BRIDGES)) bridge = bridge.parent;
  const bus = bridge !== null ? (host.evalInt(bridge, "_BBN") ?? 0) : 0;
  const segment = bridge !== null ? (host.evalInt(bridge, "_SEG") ?? 0) : 0;
  r.pci = { segment, bus: bus & 0xff, device: (adr >>> 16) & 0x1f, fn: adr & 7 };
  return r.pci;
}

const PCI_ADDRESS = 0xcf8;
const PCI_DATA = 0xcfc;

// A PCI function's configuration space at `off`: through ECAM if the MCFG
// covers it, else configuration mechanism #1 (the first 256 bytes only;
// x86's ports).
function pciConfig(p: { segment: number; bus: number; device: number; fn: number }, off: number, bytes: number, value: number, write: boolean): number {
  const a = acpi();
  const range = a ? a.ecam.find((e) => e.segment === p.segment && p.bus >= e.startBus && p.bus <= e.endBus) : undefined;
  if (range !== undefined) {
    const addr = range.base + (p.bus - range.startBus) * 1048576 + p.device * 32768 + p.fn * 4096 + off;
    mapPhys(addr - (addr % 4096), 4096, true);
    if (write) physWrite(addr, (bytes * 8) as 8 | 16 | 32, value);
    return write ? 0 : physRead(addr, (bytes * 8) as 8 | 16 | 32);
  }
  if (__JSOS_ARCH__ !== "x86_64" || p.segment !== 0 || off >= 256) {
    throw new Error(`PCI config ${p.segment}:${p.bus}:${p.device}.${p.fn}+${off}: no ECAM for it`);
  }
  outl(PCI_ADDRESS, (0x80000000 | (p.bus << 16) | (p.device << 11) | (p.fn << 8) | (off & 0xfc)) >>> 0);
  const port = PCI_DATA + (off & 3);
  if (write) {
    if (bytes === 1) outb(port, value);
    else if (bytes === 2) outw(port, value);
    else outl(port, value);
    return 0;
  }
  return bytes === 1 ? inb(port) : bytes === 2 ? inw(port) : inl(port);
}

// One access of 1, 2 or 4 bytes at `off` into the region.
function regionAccess(r: Region, off: number, bytes: number, value: number, write: boolean, host: RegionHost): number {
  if (off + bytes > r.length) throw new Error(`access at ${off} (${bytes} bytes) is past the end of ${r.node.path()} (${r.length} bytes)`);
  const width = (bytes * 8) as 8 | 16 | 32;
  switch (r.space) {
    case SPACE_MEMORY:
    case SPACE_TABLE: {
      const base = num(r.offset);
      if (!r.mapped) {
        mapPhys(base, r.length, r.space === SPACE_MEMORY);
        r.mapped = true;
      }
      if (write) {
        if (r.space === SPACE_TABLE) throw new Error("DataTableRegions are read-only");
        physWrite(base + off, width, value);
        return 0;
      }
      return physRead(base + off, width);
    }
    case SPACE_IO: {
      if (__JSOS_ARCH__ !== "x86_64") break;
      const port = num(r.offset) + off;
      if (write) {
        if (bytes === 1) outb(port, value);
        else if (bytes === 2) outw(port, value);
        else outl(port, value);
        return 0;
      }
      return bytes === 1 ? inb(port) : bytes === 2 ? inw(port) : inl(port);
    }
    case SPACE_PCI:
      return pciConfig(pciAddress(r, host), num(r.offset) + off, bytes, value, write);
    case SPACE_CMOS: {
      if (__JSOS_ARCH__ !== "x86_64") break;
      // A byte at a time: the RTC's index and data ports.
      let v = 0;
      for (let i = 0; i < bytes; i++) {
        outb(0x70, (num(r.offset) + off + i) & 0x7f);
        if (write) outb(0x71, (value >>> (8 * i)) & 0xff);
        else v |= inb(0x71) << (8 * i);
      }
      return v >>> 0;
    }
  }
  throw new Error(`no handler for ${spaceName(r.space)} (${r.node.path()})`);
}

function widthOf(f: FieldUnit): number {
  switch (f.access) {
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
  // AnyAcc: the narrowest aligned unit that holds the whole field, up to 4 bytes.
  for (let w = 1; w <= 4; w *= 2) {
    const first = Math.floor(f.bitOffset / (w * 8));
    const last = Math.floor((f.bitOffset + f.bitLength - 1) / (w * 8));
    if (first === last) return w;
  }
  return 4;
}

export function copyBits(src: Uint8Array, srcBit: number, dst: Uint8Array, dstBit: number, n: number): void {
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
    else dst[d >>> 3] &= ~(1 << (d & 7));
  }
}

// A unit of `w` bytes at byte `off` of the field's region (or through its
// index/data or bank registers), as bytes.
function readUnit(f: FieldUnit, off: number, w: number, host: RegionHost): Uint8Array {
  const out = new Uint8Array(w);
  if (f.kind === FIELD_INDEX) {
    writeField(f.index as FieldUnit, intBytes(off), host);
    const v = readField(f.data as FieldUnit, host);
    for (let i = 0; i < w; i++) out[i] = v[i] ?? 0;
    return out;
  }
  if (f.kind === FIELD_BANK) writeField(f.bank as FieldUnit, f.bankValueBytes as Uint8Array, host);
  const r = f.region as Region;
  for (let i = 0; i < w; i += 4) {
    const n = w - i < 4 ? w - i : 4;
    const v = regionAccess(r, off + i, n, 0, false, host);
    for (let j = 0; j < n; j++) out[i + j] = (v >>> (8 * j)) & 0xff;
  }
  return out;
}

function writeUnit(f: FieldUnit, off: number, unit: Uint8Array, host: RegionHost): void {
  if (f.kind === FIELD_INDEX) {
    writeField(f.index as FieldUnit, intBytes(off), host);
    writeField(f.data as FieldUnit, unit, host);
    return;
  }
  if (f.kind === FIELD_BANK) writeField(f.bank as FieldUnit, f.bankValueBytes as Uint8Array, host);
  const r = f.region as Region;
  for (let i = 0; i < unit.length; i += 4) {
    const n = unit.length - i < 4 ? unit.length - i : 4;
    let v = 0;
    for (let j = 0; j < n; j++) v |= unit[i + j] << (8 * j);
    regionAccess(r, off + i, n, v >>> 0, true, host);
  }
}

function intBytes(v: number): Uint8Array {
  const b = new Uint8Array(4);
  for (let i = 0; i < 4; i++) b[i] = (v >>> (8 * i)) & 0xff;
  return b;
}

/** A field's bits, as ceil(bitLength / 8) bytes. */
export function readField(f: FieldUnit, host: RegionHost): Uint8Array {
  const w = widthOf(f);
  const out = new Uint8Array((f.bitLength + 7) >>> 3);
  let off = Math.floor(f.bitOffset / (w * 8)) * w;
  for (let done = 0; done < f.bitLength; off += w) {
    const unit = readUnit(f, off, w, host);
    const at = f.bitOffset + done - off * 8;
    const n = Math.min(w * 8 - at, f.bitLength - done);
    copyBits(unit, at, out, done, n);
    done += n;
  }
  return out;
}

/** Writes `value`'s low bitLength bits (missing ones are 0) into the field. */
export function writeField(f: FieldUnit, value: Uint8Array, host: RegionHost): void {
  const w = widthOf(f);
  let off = Math.floor(f.bitOffset / (w * 8)) * w;
  for (let done = 0; done < f.bitLength; off += w) {
    const at = f.bitOffset + done - off * 8;
    const n = Math.min(w * 8 - at, f.bitLength - done);
    let unit: Uint8Array;
    if (n === w * 8) unit = new Uint8Array(w);
    else if (f.update === UPDATE_PRESERVE) unit = readUnit(f, off, w, host);
    else {
      unit = new Uint8Array(w);
      if (f.update === UPDATE_ONES) unit.fill(0xff);
    }
    copyBits(value, done, unit, at, n);
    writeUnit(f, off, unit, host);
    done += n;
  }
}

export function readBufferField(f: BufferField): Uint8Array {
  const out = new Uint8Array((f.bitLength + 7) >>> 3);
  copyBits(f.buffer.data, f.bitOffset, out, 0, Math.min(f.bitLength, Math.max(0, f.buffer.data.length * 8 - f.bitOffset)));
  return out;
}

export function writeBufferField(f: BufferField, value: Uint8Array): void {
  const room = f.buffer.data.length * 8 - f.bitOffset;
  const n = Math.min(f.bitLength, room);
  // Bits the value doesn't have are zeros.
  const src = new Uint8Array((f.bitLength + 7) >>> 3);
  copyBits(value, 0, src, 0, Math.min(f.bitLength, value.length * 8));
  if (n > 0) copyBits(src, 0, f.buffer.data, f.bitOffset, n);
}
