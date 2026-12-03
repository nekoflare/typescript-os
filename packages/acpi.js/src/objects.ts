// AML's objects and the ACPI namespace they live in. Types are numbered as
// ObjectType returns them (ACPI 6.5, 19.6.97); references are internal.
import type { PciAddress } from "./host.js";
import type { U64 } from "./u64.js";

export const UNINIT = 0;
export const INTEGER = 1;
export const STRING = 2;
export const BUFFER = 3;
export const PACKAGE = 4;
export const FIELD_UNIT = 5;
export const DEVICE = 6;
export const EVENT = 7;
export const METHOD = 8;
export const MUTEX = 9;
export const REGION = 10;
export const POWER_RESOURCE = 11;
export const PROCESSOR = 12;
export const THERMAL_ZONE = 13;
export const BUFFER_FIELD = 14;
export const DDB_HANDLE = 15;
export const DEBUG = 16;
export const REFERENCE = 20;

const TYPE_NAMES = [
  "Uninitialized",
  "Integer",
  "String",
  "Buffer",
  "Package",
  "FieldUnit",
  "Device",
  "Event",
  "Method",
  "Mutex",
  "OperationRegion",
  "PowerResource",
  "Processor",
  "ThermalZone",
  "BufferField",
  "DDBHandle",
  "Debug",
];

/** A type's name, as ObjectType's numbers go: "Integer", "Package", ... */
export function typeName(type: number): string {
  return type === REFERENCE
    ? "Reference"
    : (TYPE_NAMES[type] ?? "type " + type);
}

/**
 * Anything AML can hold: in the namespace, a local, an argument, a package
 * element. Its `type` tells which class it is, so a test of it narrows:
 * after `o.type === INTEGER`, `o` is an Integer. The classes don't extend
 * a base class: in some engines (jsosc's, for one) constructing a derived
 * class is several times slower, and the interpreter makes a lot of them.
 */
export type Obj =
  | Special
  | Integer
  | Str
  | Buffer
  | Package
  | Method
  | Mutex
  | Event
  | Region
  | FieldUnit
  | BufferField
  | Scoped
  | Ref;

/** Objects with nothing but a type: Debug, Uninitialized. */
export class Special {
  constructor(readonly type: typeof DEBUG | typeof UNINIT) {}
}

export class Integer {
  readonly type = INTEGER;
  constructor(public v: U64) {}
}

export class Str {
  readonly type = STRING;
  /** A name in a package (kept as its path, resolved when used, as NT does), relative to `scope`. */
  scope: Node | null = null;
  constructor(public s: string) {}
}

export class Buffer {
  readonly type = BUFFER;
  constructor(public data: Uint8Array) {}
}

export class Package {
  readonly type = PACKAGE;
  constructor(public items: Obj[]) {}
}

/** What a native method (\_OSI, ...) is: it gets the arguments, returns the result. */
export type NativeMethod = (args: Obj[]) => Obj;

export class Method {
  readonly type = METHOD;
  /** Bytecode, [start, end) of `code`, for AML methods. */
  code: Uint8Array | null = null;
  start = 0;
  end = 0;
  native: NativeMethod | null = null;
  /** Serialized methods hold this while they run. */
  mutex: Mutex | null = null;
  /** The method's frames on the call stack (to refuse runaway recursion). */
  active = 0;
  /** Where it is in the namespace: its body's scope. */
  node: Node | null = null;
  constructor(
    readonly argCount: number,
    readonly serialized: boolean,
    readonly syncLevel: number,
  ) {}
}

export class Mutex {
  readonly type = MUTEX;
  /** How many times it's held (one thread: only the depth matters). */
  depth = 0;
  constructor(readonly syncLevel: number) {}
}

export class Event {
  readonly type = EVENT;
  count = 0;
}

// Address spaces (RegionSpace).
export const SPACE_MEMORY = 0;
export const SPACE_IO = 1;
export const SPACE_PCI = 2;
export const SPACE_EC = 3;
export const SPACE_SMBUS = 4;
export const SPACE_CMOS = 5;
export const SPACE_PCI_BAR = 6;
export const SPACE_IPMI = 7;
export const SPACE_GPIO = 8;
export const SPACE_GSB = 9;
export const SPACE_PCC = 10;
export const SPACE_PRM = 11; // PlatformRtMechanism
export const SPACE_FFIXEDHW = 0x7f; // FFixedHW: only in a generic register, never a region
export const SPACE_TABLE = 0x100; // DataTableRegion (a table, in memory)

/** A PCI device and function, on a bus that's found as the path is followed. */
export type PciHop = { device: number; fn: number };

export class Region {
  readonly type = REGION;
  /** PCI_Config regions: the root bridge's segment and bus, worked out on first use. */
  pci: PciAddress | null = null;
  /** SystemMemory, DataTableRegion: the host's mapMemory has been called for it. */
  mapped = false;
  /** _REG (connect) has been run for it. */
  regExecuted = false;
  /** Its _REG (disconnect) is running: it can still be used. */
  disconnecting = false;
  /** It's gone (replaced, or its method returned): it can't be used anymore. */
  detached = false;
  /** PCI_Config regions: the devices from the root bridge down to the region's, worked out on first use. */
  pciPath: PciHop[] | null = null;
  constructor(
    readonly space: number,
    readonly offset: U64,
    readonly length: number,
    readonly node: Node,
  ) {}
}

// Field flags.
export const ACCESS_ANY = 0;
export const ACCESS_BYTE = 1;
export const ACCESS_WORD = 2;
export const ACCESS_DWORD = 3;
export const ACCESS_QWORD = 4;
export const ACCESS_BUFFER = 5;
export const UPDATE_PRESERVE = 0;
export const UPDATE_ONES = 1;
export const UPDATE_ZEROS = 2;

export const FIELD_NORMAL = 0;
export const FIELD_INDEX = 1;
export const FIELD_BANK = 2;

export class FieldUnit {
  readonly type = FIELD_UNIT;
  region: Region | null = null;
  /** IndexField: the index and data registers. */
  index: FieldUnit | null = null;
  data: FieldUnit | null = null;
  /** BankField: the bank register and the value selecting this bank. */
  bank: FieldUnit | null = null;
  bankValue: Obj | null = null;
  /** bankValue as the bytes written to the bank register. */
  bankValueBytes: Uint8Array | null = null;
  constructor(
    readonly kind: number,
    readonly bitOffset: number,
    readonly bitLength: number,
    /** ACCESS_*: the width of each access. */
    readonly access: number,
    readonly lock: boolean,
    readonly update: number,
  ) {}
}

export class BufferField {
  readonly type = BUFFER_FIELD;
  constructor(
    readonly buffer: Buffer,
    readonly bitOffset: number,
    readonly bitLength: number,
    /** CreateField's: read as a Buffer however short it is (as NT does). */
    readonly forceBuffer = false,
  ) {}
}

/** Devices, processors, power resources, thermal zones: scopes with a type. */
export class Scoped {
  /** Processor: ID, PBLK address and length. PowerResource: system level, resource order. */
  info: number[] = [];
  constructor(
    readonly type:
      | typeof DEVICE
      | typeof PROCESSOR
      | typeof THERMAL_ZONE
      | typeof POWER_RESOURCE,
  ) {}
}

// References to a place that holds an object (a name, a local or argument, a
// package element) are followed to the end of a chain of them; Index into a
// buffer or string refers to a byte, which is written in place.
export const REF_NAMED = 0; // a namespace node: stores convert to its object's type
export const REF_SLOT = 1; // a local or argument (RefOf(Local0))
export const REF_ELEMENT = 2; // Index into a package: the element's slot
export const REF_BYTE = 3; // Index into a buffer
export const REF_CHAR = 4; // Index into a string
// Only as targets, never values: a local or argument named directly, Debug.
export const REF_LOCAL = 5; // stores overwrite it (or go through a reference it holds)
export const REF_ARG = 6; // stores overwrite it, or the object a reference it holds refers to
export const REF_DEBUG = 7;

/** An object reference: RefOf, Index, CondRefOf's result. */
export class Ref {
  readonly type = REFERENCE;
  node: Node | null = null;
  slot: Slot | null = null;
  pkg: Package | null = null;
  buf: Buffer | null = null;
  str: Str | null = null;
  index = 0;
  constructor(readonly kind: number) {}
}

export const DEBUG_OBJECT: Obj = new Special(DEBUG);
export const UNINITIALIZED: Obj = new Special(UNINIT);

/** Something that holds an object: a local, an argument. */
export class Slot {
  obj: Obj = UNINITIALIZED;
}

// What a node without children has: shared, never added to (add() makes the node its own map).
const NO_CHILDREN = new Map<string, Node>();

/** A name in the ACPI namespace. */
export class Node {
  children = NO_CHILDREN;
  obj: Obj = UNINITIALIZED;
  /** Created by a method that's running: it goes when the method returns. */
  temporary = false;
  constructor(
    readonly name: string,
    readonly parent: Node | null,
  ) {}

  /** `\_SB_.PCI0.SF8_`. */
  path(): string {
    if (this.parent === null) return "\\";
    const up = this.parent.path();
    return up === "\\" ? "\\" + this.name : up + "." + this.name;
  }

  child(name: string): Node | undefined {
    return this.children.get(name);
  }

  add(name: string): Node {
    const n = new Node(name, this);
    if (this.children === NO_CHILDREN) this.children = new Map<string, Node>();
    this.children.set(name, n);
    return n;
  }

  remove(): void {
    if (this.parent !== null && this.parent.children.get(this.name) === this)
      this.parent.children.delete(this.name);
  }
}

/** Visits `node` and everything under it, parents before children; `visit` returning false skips a node's children. */
export function walk(
  node: Node,
  visit: (n: Node, depth: number) => boolean,
  depth = 0,
): void {
  if (!visit(node, depth)) return;
  // forEach, not for...of: no iterator results to allocate, no handler to set up per node.
  if (node.children.size !== 0)
    node.children.forEach((c) => walk(c, visit, depth + 1));
}
