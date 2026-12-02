// HID report descriptors (HID 1.11, chapter 6.2.2): what a HID device's
// reports hold. The descriptor is a list of items: global ones set state
// that lasts (usage page, logical range, report size, count and ID; push
// and pop), local ones describe the next main item (usages, usage ranges),
// and main items (Input, Output, Feature) lay out that many fields of that
// size in their report; Collections group them, the outermost Application
// collection saying what it all is (a keyboard, a mouse).
//
// parseReportDescriptor turns it into reports and their fields, with bit
// offsets and the collection each is in (a touchscreen's fingers are a
// logical collection each); fieldValue reads a field's elements out of a
// report as it comes. Descriptors that get things wrong in ways devices
// commonly do are read as they meant: a logical maximum that only makes
// sense unsigned, a usage range given backwards, a field too big to be one.

export type ReportKind = "input" | "output" | "feature";

export type HidField = {
  kind: ReportKind;
  reportId: number;
  /** Where its first element starts, in bits from the start of the report's data (after the ID byte). */
  bitOffset: number;
  /** Bits per element. */
  size: number;
  count: number;
  logicalMin: number;
  logicalMax: number;
  /** Its values are signed (two's complement): its logical minimum is negative, and its maximum was meant signed. */
  signed: boolean;
  /** Constant (padding), not data. */
  constant: boolean;
  /** Each element is a value for its own usage; else (an array) each element is a usage index. */
  variable: boolean;
  /** Relative (a mouse's motion) rather than absolute. */
  relative: boolean;
  /** Full usages (page << 16 | id): one per element for a variable field (the last repeats), the choices for an array. */
  usages: number[];
  /** The outermost Application collection's usage (0 if none). */
  application: number;
  /** The innermost collection it's in: a number for each one the descriptor opens (0: none), and its usage. */
  collection: number;
  collectionUsage: number;
};

export type HidReport = {
  kind: ReportKind;
  id: number;
  fields: HidField[];
  bits: number;
};

export type ReportDescriptor = {
  reports: HidReport[];
  /** Reports start with an ID byte. */
  numbered: boolean;
  /** The Application collections, in order. */
  applications: number[];
};

type Globals = {
  usagePage: number;
  logicalMin: number;
  /** The logical maximum read unsigned and signed: it's signed when the minimum is negative. */
  logicalMaxU: number;
  logicalMaxS: number;
  reportSize: number;
  reportCount: number;
  reportId: number;
};

const MAX_USAGES = 4096;
/** The most elements a field may have, and bits an element: more is a broken descriptor's. */
const MAX_COUNT = 4096;
const MAX_SIZE = 32;

export const usage = (page: number, id: number): number => page * 65536 + id;
export const usagePage = (u: number): number => Math.floor(u / 65536);
export const usageId = (u: number): number => u % 65536;

export function parseReportDescriptor(d: Uint8Array): ReportDescriptor {
  let g: Globals = {
    usagePage: 0,
    logicalMin: 0,
    logicalMaxU: 0,
    logicalMaxS: 0,
    reportSize: 0,
    reportCount: 0,
    reportId: 0,
  };
  const stack: Globals[] = [];
  // Locals: usages as given (an id alone takes the page at the main item), and ranges.
  let usages: { value: number; full: boolean }[] = [];
  let usageMin: { value: number; full: boolean } | null = null;
  const collections: { usage: number; id: number }[] = []; // the open collections
  let collectionIds = 0;
  let application = 0;
  const applications: number[] = [];
  const reports: HidReport[] = [];
  let numbered = false;

  const report = (kind: ReportKind, id: number): HidReport => {
    let r = reports.find((x) => x.kind === kind && x.id === id);
    if (r === undefined) {
      r = { kind, id, fields: [], bits: 0 };
      reports.push(r);
    }
    return r;
  };
  const full = (u: { value: number; full: boolean }): number =>
    u.full ? u.value : usage(g.usagePage, u.value);

  for (let off = 0; off < d.length;) {
    const prefix = d[off];
    if (prefix === 0xfe) {
      // A long item: skipped (none are defined).
      off += 3 + (d[off + 1] ?? 0);
      continue;
    }
    const size = [0, 1, 2, 4][prefix & 3];
    const type = (prefix >> 2) & 3;
    const tag = prefix >> 4;
    if (off + 1 + size > d.length) break;
    let u = 0;
    for (let i = size - 1; i >= 0; i--) u = u * 256 + d[off + 1 + i];
    // As a signed number of `size` bytes.
    const s =
      size === 0 ? 0 : u >= 2 ** (size * 8 - 1) ? u - 2 ** (size * 8) : u;
    off += 1 + size;

    if (type === 1) {
      // Global.
      switch (tag) {
        case 0:
          g.usagePage = u;
          break;
        case 1:
          g.logicalMin = s;
          break;
        case 2:
          g.logicalMaxU = u;
          g.logicalMaxS = s;
          break;
        case 7:
          g.reportSize = u;
          break;
        case 8:
          g.reportId = u;
          numbered = true;
          break;
        case 9:
          g.reportCount = u;
          break;
        case 10:
          stack.push({ ...g });
          break;
        case 11: {
          const p = stack.pop();
          if (p !== undefined) g = p;
          break;
        }
        default:
          break; // physical range, units: not needed
      }
    } else if (type === 2) {
      // Local.
      const value = { value: u, full: size === 4 };
      if (tag === 0) {
        if (usages.length < MAX_USAGES) usages.push(value);
      } else if (tag === 1) usageMin = value;
      else if (tag === 2 && usageMin !== null) {
        let lo = full(usageMin);
        let hi = full(value);
        if (hi < lo) [lo, hi] = [hi, lo];
        for (let x = lo; x <= hi && usages.length < MAX_USAGES; x++)
          usages.push({ value: x, full: true });
        usageMin = null;
      }
    } else if (type === 0) {
      // Main.
      const resolved = usages.map(full);
      if (tag === 8 || tag === 9 || tag === 11) {
        const kind: ReportKind =
          tag === 8 ? "input" : tag === 9 ? "output" : "feature";
        const r = report(kind, g.reportId);
        // A maximum that's less than the minimum signed was meant unsigned (0xffff for 65535 with a negative minimum).
        let logicalMax = g.logicalMin < 0 ? g.logicalMaxS : g.logicalMaxU;
        if (logicalMax < g.logicalMin) logicalMax = g.logicalMaxU;
        const inner = collections.length
          ? collections[collections.length - 1]
          : { usage: 0, id: 0 };
        const field: HidField = {
          kind,
          reportId: g.reportId,
          bitOffset: r.bits,
          size: g.reportSize,
          count: g.reportCount,
          logicalMin: g.logicalMin,
          logicalMax,
          signed: g.logicalMin < 0 && logicalMax === g.logicalMaxS,
          constant: (u & 1) !== 0,
          variable: (u & 2) !== 0,
          relative: (u & 4) !== 0,
          usages: resolved,
          application,
          collection: inner.id,
          collectionUsage: inner.usage,
        };
        r.bits += g.reportSize * g.reportCount;
        if (
          field.size > 0 &&
          field.count > 0 &&
          field.size <= MAX_SIZE &&
          field.count <= MAX_COUNT
        )
          r.fields.push(field);
      } else if (tag === 10) {
        // Collection: 1 is Application.
        const cu = resolved.length ? resolved[0] : 0;
        if (u === 1 && collections.length === 0) {
          application = cu;
          applications.push(cu);
        }
        collections.push({ usage: cu, id: ++collectionIds });
      } else if (tag === 12) {
        collections.pop();
        if (collections.length === 0) application = 0;
      }
      usages = [];
      usageMin = null;
    }
  }
  return { reports, numbered, applications };
}

/** Bits [offset, offset + size) of `data` (little-endian, size up to 32). */
function bitsAt(data: Uint8Array, offset: number, size: number): number {
  let v = 0;
  for (let i = 0; i < size; i++) {
    const b = offset + i;
    const byte = data[b >> 3];
    if (byte === undefined) break;
    if ((byte >> (b & 7)) & 1) v += 2 ** i;
  }
  return v;
}

/** Element `i` of field `f` in a report's data (after its ID byte), signed if its logical minimum is negative. */
export function fieldValue(data: Uint8Array, f: HidField, i: number): number {
  const v = bitsAt(data, f.bitOffset + i * f.size, f.size);
  return f.signed && f.size < 53 && v >= 2 ** (f.size - 1)
    ? v - 2 ** f.size
    : v;
}

/** Writes element `i` of field `f` into a report's data (for output reports). */
export function setFieldValue(
  data: Uint8Array,
  f: HidField,
  i: number,
  value: number,
): void {
  const offset = f.bitOffset + i * f.size;
  let v = value < 0 ? value + 2 ** f.size : value;
  for (let k = 0; k < f.size; k++) {
    const b = offset + k;
    if (v % 2 === 1) data[b >> 3] |= 1 << (b & 7);
    else data[b >> 3] &= ~(1 << (b & 7));
    v = Math.floor(v / 2);
  }
}

/** The bytes a report takes, ID byte included. */
export function reportBytes(d: ReportDescriptor, r: HidReport): number {
  return Math.ceil(r.bits / 8) + (d.numbered ? 1 : 0);
}

/** The boot keyboard's report descriptor (HID 1.11 appendix B.1): what a keyboard's boot protocol reports are, whatever its own says. */
export const BOOT_KEYBOARD = Uint8Array.of(
  0x05,
  0x01,
  0x09,
  0x06,
  0xa1,
  0x01, // Generic Desktop, Keyboard, Application
  0x05,
  0x07,
  0x19,
  0xe0,
  0x29,
  0xe7,
  0x15,
  0x00,
  0x25,
  0x01,
  0x75,
  0x01,
  0x95,
  0x08,
  0x81,
  0x02, // modifiers
  0x95,
  0x01,
  0x75,
  0x08,
  0x81,
  0x01, // reserved
  0x95,
  0x05,
  0x75,
  0x01,
  0x05,
  0x08,
  0x19,
  0x01,
  0x29,
  0x05,
  0x91,
  0x02, // LEDs
  0x95,
  0x01,
  0x75,
  0x03,
  0x91,
  0x01,
  0x95,
  0x06,
  0x75,
  0x08,
  0x15,
  0x00,
  0x25,
  0x65,
  0x05,
  0x07,
  0x19,
  0x00,
  0x29,
  0x65,
  0x81,
  0x00, // keys
  0xc0,
);

/** The boot mouse's (appendix B.2): three buttons, X and Y. */
export const BOOT_MOUSE = Uint8Array.of(
  0x05,
  0x01,
  0x09,
  0x02,
  0xa1,
  0x01,
  0x09,
  0x01,
  0xa1,
  0x00, // Mouse, Application; Pointer, Physical
  0x05,
  0x09,
  0x19,
  0x01,
  0x29,
  0x03,
  0x15,
  0x00,
  0x25,
  0x01,
  0x95,
  0x03,
  0x75,
  0x01,
  0x81,
  0x02,
  0x95,
  0x01,
  0x75,
  0x05,
  0x81,
  0x01,
  0x05,
  0x01,
  0x09,
  0x30,
  0x09,
  0x31,
  0x15,
  0x81,
  0x25,
  0x7f,
  0x75,
  0x08,
  0x95,
  0x02,
  0x81,
  0x06,
  0xc0,
  0xc0,
);
