// What a device says of itself beyond its resources: _DSD's properties
// (ACPI 6.5, 6.2.5, and the UEFI forum's "_DSD Device Properties UUID"
// and "Hierarchical Data Extension UUID For _DSD"); _DSM's functions and
// _OSC's capabilities, which are asked for by a UUID.
import { evaluateNode, integer } from "./namespace.js";
import {
  BUFFER,
  Buffer,
  INTEGER,
  Node,
  PACKAGE,
  Package,
  REFERENCE,
  REF_NAMED,
  STRING,
} from "./objects.js";
import type { Interpreter } from "./interpreter.js";
import type { Obj } from "./objects.js";
import { num } from "./u64.js";

/**
 * A UUID's text ("daffd814-6eba-4d8c-8a91-bc9bbf4aa301") as the 16 bytes
 * ToUUID makes of it: its first three fields little-endian, the rest as
 * they're written. Throws a RangeError if it isn't one.
 */
export function uuid(text: string): Uint8Array {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      text,
    )
  ) {
    throw new RangeError(`"${text}" isn't a UUID`);
  }
  const hex = text.replace(/-/g, "");
  const out = new Uint8Array(16);
  // Where each byte of the text goes.
  const order = [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15];
  for (let i = 0; i < 16; i++) {
    out[order[i]] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  }
  return out;
}

/** The text of the UUID (or GUID) in 16 bytes from `at`, as uuid() reads it: lower case. */
export function uuidText(bytes: Uint8Array, at = 0): string {
  const order = [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15];
  let s = "";
  for (let i = 0; i < 16; i++) {
    if (i === 4 || i === 6 || i === 8 || i === 10) s += "-";
    s += (bytes[at + order[i]] ?? 0).toString(16).padStart(2, "0");
  }
  return s;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function uuidBytes(u: string | Uint8Array): Uint8Array {
  return typeof u === "string" ? uuid(u) : u;
}

/**
 * Calls `device`'s _DSM: function `func` of revision `revision` of the
 * interface `id` (a UUID's text, or its bytes), with `arg` (an empty
 * Package if none). What it returns, or null if there's no _DSM or it
 * failed (which is logged).
 */
export function dsm(
  aml: Interpreter,
  device: Node,
  id: string | Uint8Array,
  revision: number,
  func: number,
  arg: Obj = new Package([]),
): Obj | null {
  const m = device.child("_DSM");
  if (m === undefined) return null;
  return evaluateNode(aml, m, [
    new Buffer(uuidBytes(id).slice()),
    integer(revision),
    integer(func),
    arg,
  ]);
}

/**
 * Whether `device`'s _DSM has all of `funcs` of revision `revision` of
 * `id`: function 0 says which it has, a bit each (in an Integer or a
 * Buffer), and that it has any (bit 0), as Linux's acpi_check_dsm()
 * reads it. Functions past 63 are never had.
 */
export function dsmSupported(
  aml: Interpreter,
  device: Node,
  id: string | Uint8Array,
  revision: number,
  funcs: number[],
): boolean {
  const v = dsm(aml, device, id, revision, 0);
  if (v === null) return false;
  // The mask as two halves: bit n of it is bit (n & 31) of halves[n >> 5].
  let lo = 0;
  let hi = 0;
  if (v.type === INTEGER) {
    lo = v.lo;
    hi = v.hi;
  } else if (v.type === BUFFER) {
    const b = v.data;
    for (let i = 0; i < 8 && i < b.length; i++) {
      if (i < 4) lo |= b[i] << (8 * i);
      else hi |= b[i] << (8 * (i - 4));
    }
  } else {
    return false;
  }
  if ((lo & 1) === 0) return false;
  for (const f of funcs) {
    if (!Number.isInteger(f) || f < 0 || f > 63) return false;
    const half = f < 32 ? lo : hi;
    if (((half >>> (f & 31)) & 1) === 0) return false;
  }
  return true;
}

/** What `_OSC` said: whether it failed, and the capabilities it gave back. */
export type OscResult = {
  /** It failed (bit 1 of the first DWord). */
  failed: boolean;
  /** It doesn't know the UUID (bit 2). */
  unknownUuid: boolean;
  /** It doesn't know the revision (bit 3). */
  unknownRevision: boolean;
  /** It gave back fewer capabilities than were asked for (bit 4). */
  masked: boolean;
  /** The capability DWords it gave back, after the first (each 32 bits, unsigned). */
  capabilities: number[];
};

/**
 * Calls `device`'s _OSC: the interface `id` (a UUID's text, or its bytes),
 * revision `revision`, with the capability DWords `capabilities` (what
 * follows the first, which is _OSC's own: its query bit is set if `query`,
 * to ask what would be granted without being granted it). What it says;
 * null if there's no _OSC, or it failed or gave back fewer DWords than it
 * was given.
 */
export function osc(
  aml: Interpreter,
  device: Node,
  id: string | Uint8Array,
  revision: number,
  capabilities: number[],
  query = false,
): OscResult | null {
  const m = device.child("_OSC");
  if (m === undefined) return null;
  const n = capabilities.length + 1;
  const bytes = new Uint8Array(4 * n);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, query ? 1 : 0, true);
  for (let i = 0; i < capabilities.length; i++) {
    view.setUint32(4 * (i + 1), capabilities[i] >>> 0, true);
  }
  const v = evaluateNode(aml, m, [
    new Buffer(uuidBytes(id).slice()),
    integer(revision),
    integer(n),
    new Buffer(bytes),
  ]);
  if (v === null || v.type !== BUFFER || v.data.length < 4 * n) return null;
  const out = v.data;
  const dword = (i: number): number =>
    (out[4 * i] |
      (out[4 * i + 1] << 8) |
      (out[4 * i + 2] << 16) |
      (out[4 * i + 3] << 24)) >>>
    0;
  const status = dword(0);
  const caps: number[] = [];
  for (let i = 1; i < n; i++) caps.push(dword(i));
  return {
    failed: (status & 2) !== 0,
    unknownUuid: (status & 4) !== 0,
    unknownRevision: (status & 8) !== 0,
    masked: (status & 0x10) !== 0,
    capabilities: caps,
  };
}

/**
 * Tells a processor's firmware what the OS supports (_PDC, the
 * Processor Driver Capabilities, which processors' _OSC replaced but
 * Intel's firmware still uses, and Linux still calls): a Buffer of
 * revision 1, the count of capability DWords, and them, as Intel's
 * "Processor Vendor-Specific ACPI" has it (bit 0 SpeedStep's MSRs, bit 3
 * SMP's _PSD, ...). True if it ran, false if it failed, null if there's no
 * _PDC.
 */
export function processorCapabilities(
  aml: Interpreter,
  processor: Node,
  capabilities: number[],
): boolean | null {
  const m = processor.child("_PDC");
  if (m === undefined) return null;
  const bytes = new Uint8Array(8 + 4 * capabilities.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 1, true);
  view.setUint32(4, capabilities.length, true);
  for (let i = 0; i < capabilities.length; i++) {
    view.setUint32(8 + 4 * i, capabilities[i] >>> 0, true);
  }
  return evaluateNode(aml, m, [new Buffer(bytes)]) !== null;
}

/**
 * A property's value: an Integer as a number (exact below 2^53), a
 * String's text, a Buffer's bytes (a copy), a reference as the node it's
 * to, a Package as an array of its elements' values; null for anything
 * else (an element that's uninitialised, say).
 */
export type PropertyValue =
  number | string | Uint8Array | Node | PropertyValue[] | null;

/** What _DSD says of a device (or of one of its data nodes). */
export type DeviceData = {
  /** The device properties, by name, in their order. */
  properties: Map<string, PropertyValue>;
  /** The hierarchical data extension's data nodes, by name. */
  children: Map<string, DeviceData>;
};

const PROPERTIES = uuid("daffd814-6eba-4d8c-8a91-bc9bbf4aa301");
const HIERARCHY = uuid("dbb8e3e6-5886-4ba6-8795-1319f52a966b");
/** How deep data nodes may nest: a table whose nodes name each other ends there. */
const MAX_DEPTH = 16;

/** The node `path` names from `scope`, or null: also if it can't be a path. */
function findOrNull(aml: Interpreter, path: string, scope: Node): Node | null {
  try {
    return aml.find(path, scope);
  } catch {
    return null;
  }
}

function value(aml: Interpreter, o: Obj): PropertyValue {
  switch (o.type) {
    case INTEGER:
      return num(o);
    case STRING:
      // A name in a package that wasn't there when it was made: what it
      // names if it's there now (it was meant as a reference).
      if (o.scope !== null) return findOrNull(aml, o.s, o.scope) ?? o.s;
      return o.s;
    case BUFFER:
      return o.data.slice();
    case PACKAGE:
      return o.items.map((x) => value(aml, x));
    case REFERENCE:
      return o.kind === REF_NAMED ? o.node : null;
  }
  return null;
}

/**
 * `device`'s _DSD, read: its device properties and its data nodes (each
 * read the same way); null if it has no _DSD, or it failed or isn't a
 * Package. Entries of a UUID it doesn't know, and properties or data
 * nodes that aren't a name and a value, are left out.
 */
export function deviceData(aml: Interpreter, device: Node): DeviceData | null {
  const d = device.child("_DSD");
  if (d === undefined) return null;
  const v = evaluateNode(aml, d);
  return v !== null && v.type === PACKAGE ? dataOf(aml, device, v, 0) : null;
}

/** A _DSD-shaped package `p`, of `scope` (whose names it names): read. */
function dataOf(
  aml: Interpreter,
  scope: Node,
  p: Package,
  depth: number,
): DeviceData {
  const out: DeviceData = { properties: new Map(), children: new Map() };
  const items = p.items;
  // A UUID's Buffer, then a Package of what that UUID's entries are.
  for (let i = 0; i + 1 < items.length; i += 2) {
    const id = items[i];
    const list = items[i + 1];
    if (id.type !== BUFFER || list.type !== PACKAGE) continue;
    if (sameBytes(id.data, PROPERTIES)) {
      for (const e of list.items) {
        if (e.type !== PACKAGE || e.items.length !== 2) continue;
        const [k, x] = e.items;
        if (k.type !== STRING) continue;
        out.properties.set(k.s, value(aml, x));
      }
    } else if (sameBytes(id.data, HIERARCHY) && depth < MAX_DEPTH) {
      for (const e of list.items) {
        if (e.type !== PACKAGE || e.items.length !== 2) continue;
        const [k, x] = e.items;
        if (k.type !== STRING) continue;
        // The data node: a name (from `scope`) or a reference, of a
        // Package (or a method that gives one).
        let node: Node | null = null;
        if (x.type === STRING) node = findOrNull(aml, x.s, x.scope ?? scope);
        else if (x.type === REFERENCE && x.kind === REF_NAMED) node = x.node;
        if (node === null) continue;
        const data = evaluateNode(aml, node);
        if (data === null || data.type !== PACKAGE) continue;
        out.children.set(k.s, dataOf(aml, scope, data, depth + 1));
      }
    }
  }
  return out;
}
