// HID report descriptors (HID 1.11, chapter 6.2.2): what a HID device's
// reports hold. The descriptor is a list of items: global ones set state
// that lasts (usage page, logical and physical ranges, unit, report size,
// count and ID; push and pop), local ones describe the next main item
// (usages, usage ranges, delimited sets of them), and main items (Input,
// Output, Feature) lay out that many fields of that size in their report;
// Collections group them, the innermost Application collection a field is
// in saying what it's part of (a keyboard, a mouse, a gamepad).
//
// parseReportDescriptor turns it into reports and their fields, with bit
// offsets and the collections each is in (a touchscreen's fingers are a
// logical collection each); fieldValue reads a field's elements out of a
// report as it comes. Descriptors that get things wrong in ways devices
// commonly do are read as they meant: a logical or physical maximum that
// only makes sense unsigned, a usage range given backwards or with a
// usage page of its own for its end, a usage page given after the usages
// it's for, a field too big to be one. One that can't be read (a data
// field's range backwards, report ID 0, a report longer than 64 KiB, no
// reports with anything in them) throws, and so does one that would take
// more memory than any device's needs (its collections nested too deep, too
// many fields or usages): it's the device that says how much that is.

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
  /** What the logical range stands for, in `unit`s of 10^unitExponent (the logical range itself if it says nothing). */
  physicalMin: number;
  physicalMax: number;
  /** HID 1.11 6.2.2.7's unit: a nibble each for the system, then length, mass, time and so on, as exponents (0: none). */
  unit: number;
  unitExponent: number;
  /** Its values are signed (two's complement): its logical minimum is negative, and its maximum was meant signed. */
  signed: boolean;
  /** Constant (padding), not data. */
  constant: boolean;
  /** Each element is a value for its own usage; else (an array) each element is a usage index. */
  variable: boolean;
  /** Relative (a mouse's motion) rather than absolute. */
  relative: boolean;
  /** A value outside its logical range means nothing (a hat switch let go, a pen out of range). */
  nullState: boolean;
  /** Full usages (page << 16 | id): one per element for a variable field (the last repeats), the choices for an array. */
  usages: number[];
  /** The innermost Application collection's usage (0 if none). */
  application: number;
  /** The collections it's in, the outermost first: a number for each one the descriptor opens, and its usage. */
  within: readonly { id: number; usage: number }[];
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
  physicalMin: number;
  physicalMaxU: number;
  physicalMaxS: number;
  unit: number;
  unitExponent: number;
  reportSize: number;
  reportCount: number;
  reportId: number;
};

/** A usage as a local item gave it: an ID with the usage page of the moment, or a 32-bit one with its own (extended). */
type LocalUsage = { usage: number; extended: boolean };

const MAX_USAGES = 4096;
/** The most elements a field may have, and bits an element: more is a broken descriptor's. */
const MAX_COUNT = 4096;
const MAX_SIZE = 32;
/** The most bits a report may have: more is a broken descriptor's. */
const MAX_REPORT_BITS = 65536 * 8;
/** The most collections open at once, fields of a report, and usages of all fields together. */
const MAX_COLLECTIONS = 32;
const MAX_FIELDS = 256;
const MAX_ALL_USAGES = 65536;

export const usage = (page: number, id: number): number => page * 65536 + id;
export const usagePage = (u: number): number => Math.floor(u / 65536);
export const usageId = (u: number): number => u % 65536;

/** A maximum as it was meant: signed where the minimum is negative, unless only the unsigned reading is at least the minimum (0xffff for 65535). */
function maximum(min: number, unsigned: number, signed: number): number {
  const max = min < 0 ? signed : unsigned;
  return max < min ? unsigned : max;
}

export function parseReportDescriptor(d: Uint8Array): ReportDescriptor {
  let g: Globals = {
    usagePage: 0,
    logicalMin: 0,
    logicalMaxU: 0,
    logicalMaxS: 0,
    physicalMin: 0,
    physicalMaxU: 0,
    physicalMaxS: 0,
    unit: 0,
    unitExponent: 0,
    reportSize: 0,
    reportCount: 0,
    reportId: 0,
  };
  const stack: Globals[] = [];
  let usages: LocalUsage[] = [];
  let usageMin: LocalUsage | null = null;
  // In a delimited set (HID 1.11 6.2.2.8) the first usage, or range, is the one: the others are other names for it.
  let delimited = false;
  let named = false;
  const collections: { usage: number; id: number; application: boolean }[] = []; // the open ones
  let collectionIds = 0;
  // The open ones as the fields in them have them: one list for all of those (null: not made yet).
  let within: HidField["within"] | null = null;
  let allUsages = 0;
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
  const local = (value: number, size: number): LocalUsage =>
    size === 4
      ? { usage: value, extended: true }
      : { usage: usage(g.usagePage, value), extended: false };
  const add = (lo: LocalUsage, hi: LocalUsage): void => {
    if (delimited) {
      if (named) return;
      named = true;
    }
    let a = lo.usage;
    let b = hi.usage;
    const extended = lo.extended || hi.extended;
    if (!extended) a = usage(usagePage(b), usageId(a));
    if (b < a) [a, b] = [b, a];
    for (let x = a; x <= b && usages.length < MAX_USAGES; x++)
      usages.push({ usage: x, extended });
  };
  const application = (): number => {
    for (let i = collections.length - 1; i >= 0; i--)
      if (collections[i].application) return collections[i].usage;
    return 0;
  };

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
          g.usagePage = u % 65536; // (a 32-bit one's high half is nothing)
          break;
        case 1:
          g.logicalMin = s;
          break;
        case 2:
          g.logicalMaxU = u;
          g.logicalMaxS = s;
          break;
        case 3:
          g.physicalMin = s;
          break;
        case 4:
          g.physicalMaxU = u;
          g.physicalMaxS = s;
          break;
        case 5:
          // A nibble, in two's complement (HID 1.11 6.2.2.7); some give a whole byte.
          g.unitExponent = u <= 0xf ? (u < 8 ? u : u - 16) : s;
          break;
        case 6:
          g.unit = u;
          break;
        case 7:
          g.reportSize = u;
          break;
        case 8:
          // 0 is reserved (HID 1.11 6.2.2.7), and an ID is the byte reports start with.
          if (u === 0 || u > 255) throw new Error(`report ID ${u}`);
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
          break;
      }
    } else if (type === 2) {
      // Local.
      if (tag === 0) add(local(u, size), local(u, size));
      else if (tag === 1) usageMin = local(u, size);
      else if (tag === 2 && usageMin !== null) {
        add(usageMin, local(u, size));
        usageMin = null;
      } else if (tag === 10) {
        delimited = u === 1; // 1 opens a set, 0 closes it
        named = false;
      }
    } else if (type === 0) {
      // Main. Usages before the last Usage Page take it, as Windows reads
      // them (HID 1.11 6.2.2.8), unless one came after it: then those
      // before keep the page they came with, as Linux reads them.
      for (let i = usages.length - 1; i >= 0; i--) {
        const x = usages[i];
        if (x.extended) continue;
        if (usagePage(x.usage) === g.usagePage) break;
        x.usage = usage(g.usagePage, usageId(x.usage));
      }
      const resolved = usages.map((x) => x.usage);
      if (tag === 8 || tag === 9 || tag === 11) {
        const kind: ReportKind =
          tag === 8 ? "input" : tag === 9 ? "output" : "feature";
        const r = report(kind, g.reportId);
        const bits = g.reportSize * g.reportCount;
        const constant = (u & 1) !== 0;
        const logicalMax = maximum(g.logicalMin, g.logicalMaxU, g.logicalMaxS);
        if (logicalMax < g.logicalMin && !constant && bits > 0)
          throw new Error(
            `a field's logical range is backwards (${g.logicalMin} to ${logicalMax})`,
          );
        // No physical range (both 0), or one backwards: the logical range (HID 1.11 6.2.2.7).
        let physicalMin = g.physicalMin;
        let physicalMax = maximum(
          g.physicalMin,
          g.physicalMaxU,
          g.physicalMaxS,
        );
        if (
          (physicalMin === 0 && physicalMax === 0) ||
          physicalMax < physicalMin
        ) {
          physicalMin = g.logicalMin;
          physicalMax = logicalMax;
        }
        const field: HidField = {
          kind,
          reportId: g.reportId,
          bitOffset: r.bits,
          size: g.reportSize,
          count: g.reportCount,
          logicalMin: g.logicalMin,
          logicalMax,
          physicalMin,
          physicalMax,
          unit: g.unit,
          unitExponent: g.unitExponent,
          signed: g.logicalMin < 0 && logicalMax === g.logicalMaxS,
          constant,
          variable: (u & 2) !== 0,
          relative: (u & 4) !== 0,
          nullState: (u & 0x40) !== 0,
          usages: resolved,
          application: application(),
          within: (within ??= collections.slice()),
        };
        r.bits += bits;
        if (r.bits > MAX_REPORT_BITS)
          throw new Error(`${kind} report ${r.id} is longer than 64 KiB`);
        if (
          field.size > 0 &&
          field.count > 0 &&
          field.size <= MAX_SIZE &&
          field.count <= MAX_COUNT
        ) {
          if (r.fields.length === MAX_FIELDS)
            throw new Error(
              `${kind} report ${r.id} has more than ${MAX_FIELDS} fields`,
            );
          allUsages += resolved.length;
          if (allUsages > MAX_ALL_USAGES)
            throw new Error(`more than ${MAX_ALL_USAGES} usages`);
          r.fields.push(field);
        }
      } else if (tag === 10) {
        // Collection: 1 is Application.
        if (collections.length === MAX_COLLECTIONS)
          throw new Error(`more than ${MAX_COLLECTIONS} collections deep`);
        const cu = resolved.length ? resolved[0] : 0;
        const app = (u & 0xff) === 1;
        if (app) applications.push(cu);
        collections.push({ usage: cu, id: ++collectionIds, application: app });
        within = null;
      } else if (tag === 12) {
        collections.pop();
        within = null;
      }
      usages = [];
      usageMin = null;
      delimited = false;
    }
  }
  if (!reports.some((r) => r.bits > 0))
    throw new Error("it describes no reports");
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

/** Whether a value of field `f` means nothing: it's outside the logical range, and the field has a null state (HID 1.11 6.2.2.5). */
export function isNull(f: HidField, v: number): boolean {
  return f.nullState && (v < f.logicalMin || v > f.logicalMax);
}

/** The usage an element of array field `f` selects with value `v` (its index from the logical minimum), or undefined: outside the logical range, it's none. */
export function arrayUsage(f: HidField, v: number): number | undefined {
  if (v < f.logicalMin || v > f.logicalMax) return undefined;
  return f.usages[v - f.logicalMin];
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
  0x26,
  0xff,
  0x00,
  0x05,
  0x07,
  0x19,
  0x00,
  0x29,
  0xff,
  0x81,
  0x00, // keys: any of the page's 256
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
