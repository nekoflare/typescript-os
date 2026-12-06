// AML's objects and the ACPI namespace they live in. Types are numbered as
// ObjectType returns them (ACPI 6.5, 19.6.97); references are internal.
import { INTEGER, U64 } from "./u64.js";

export { INTEGER };
export const UNINIT = 0;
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

/**
 * An Integer is a U64 (u64.ts says why), and never changes: one may be
 * shared by many places. `new Integer(v)` gives `v`.
 */
export type Integer = U64;
export const Integer = function Integer(v: U64): U64 {
  return v;
} as unknown as new (v: U64) => Integer;

export class Str {
  readonly type = STRING;
  /** A name in a package (kept as its path, resolved when used, as NT does), relative to `scope`. */
  scope: Node | null = null;
  /**
   * A method's string constant, made once and given each time it's run:
   * it's copied wherever it could be changed (see the interpreter's own()).
   */
  literal = false;
  /**
   * Just made by an operator, and held by nothing yet: a store takes it as
   * it is, where it would copy it (see the interpreter's replace()).
   */
  fresh = false;
  constructor(public s: string) {}
}

/** Where a Buffer's bytes are, in a table's code, until they're first wanted. */
class Pending {
  constructor(
    readonly code: Uint8Array,
    readonly at: number,
    readonly length: number,
  ) {}
}

export class Buffer {
  readonly type = BUFFER;
  private bytes: Uint8Array | null;
  private pending: Pending | null = null;
  /**
   * Just made by an operator, and held by nothing yet: a store takes it as
   * it is, where it would copy it (see the interpreter's replace()).
   */
  fresh = false;
  constructor(data: Uint8Array) {
    this.bytes = data;
  }

  /**
   * A Buffer of `length` bytes of `code` from `at`, copied only when
   * they're first wanted: a table declares many it never reads (_CRS and
   * _PRS templates, in Names), and a typed array is a few hundred bytes.
   */
  static of(code: Uint8Array, at: number, length: number): Buffer {
    const b = new Buffer(EMPTY);
    b.bytes = null;
    b.pending = new Pending(code, at, length);
    return b;
  }

  get data(): Uint8Array {
    return this.bytes ?? this.copied();
  }
  set data(d: Uint8Array) {
    this.bytes = d;
    this.pending = null;
  }

  /** Another Buffer of the same bytes: one that's pending stays so. */
  copy(): Buffer {
    const p = this.pending;
    if (p !== null && this.bytes === null) {
      return Buffer.of(p.code, p.at, p.length);
    }
    return new Buffer(this.data.slice());
  }

  /**
   * -1, 0 or 1 as `a`'s bytes come before `b`'s, are the same, or after,
   * a shorter one first where one starts the other. A pending one's are
   * read where they are, not copied: a method's ToUUID is a Buffer
   * that's compared once, each time it's called. @internal
   */
  static compare(a: Buffer, b: Buffer): number {
    const pa = a.bytes === null ? a.pending! : null;
    const pb = b.bytes === null ? b.pending! : null;
    const x = pa === null ? a.bytes! : pa.code;
    const y = pb === null ? b.bytes! : pb.code;
    const i0 = pa === null ? 0 : pa.at;
    const j0 = pb === null ? 0 : pb.at;
    const m = pa === null ? x.length : pa.length;
    const n = pb === null ? y.length : pb.length;
    const k = m < n ? m : n;
    for (let i = 0; i < k; i++) {
      const u = x[i0 + i];
      const v = y[j0 + i];
      if (u !== v) return u < v ? -1 : 1;
    }
    return m === n ? 0 : m < n ? -1 : 1;
  }

  private copied(): Uint8Array {
    const p = this.pending!;
    const d = p.code.slice(p.at, p.at + p.length);
    this.bytes = d;
    this.pending = null;
    return d;
  }
}

const EMPTY = new Uint8Array(0);

export class Package {
  readonly type = PACKAGE;
  /**
   * Just made by an operator, and held by nothing yet: a store takes it as
   * it is, where it would copy it (see the interpreter's replace()).
   */
  fresh = false;
  constructor(public items: Obj[]) {}
}

/** What a native method (\_OSI, ...) is: it gets the arguments, returns the result. */
export type NativeMethod = (args: Obj[]) => Obj;

export class Method {
  /** On the prototype, not in each of the many Methods (see U64's). */
  declare readonly type: typeof METHOD;
  /**
   * MethodFlags, as AML has them: the argument count in bits 0-2,
   * Serialized bit 3, the sync level in bits 4-7. One field, not three:
   * a field is 8 bytes in node's V8, and a table has many methods.
   */
  private readonly flags: number;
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
  /**
   * The interpreter's, when its jit is on: how many times it's been
   * called, until it's compiled; then what it was compiled to, or null
   * if it can't be. @internal
   */
  compiled: number | (() => number) | null = 0;
  /** Throws a RangeError for an argument count past 7 or a sync level past 15, which AML can't have. */
  constructor(argCount: number, serialized: boolean, syncLevel: number) {
    if (!(
      argCount >= 0 &&
      argCount <= 7 &&
      syncLevel >= 0 &&
      syncLevel <= 15
    )) {
      throw new RangeError(
        `a method of ${argCount} arguments, sync level ${syncLevel}`,
      );
    }
    this.flags = argCount | (serialized ? 8 : 0) | (syncLevel << 4);
  }
  get argCount(): number {
    return this.flags & 7;
  }
  get serialized(): boolean {
    return (this.flags & 8) !== 0;
  }
  get syncLevel(): number {
    return this.flags >>> 4;
  }
}

Object.defineProperty(Method.prototype, "type", { value: METHOD });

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

/** A PCI_Config region's way to its function: the root bridge's segment and bus, and the devices from there down. */
export type PciRoute = { segment: number; bus: number; path: PciHop[] };

/**
 * `Base`, with the members of `Fields` named in `Set` and the rest null: one
 * kind of an object whose kind says which of its fields it has.
 */
type WithFields<Base, Fields, Set extends keyof Fields> = Base & {
  readonly [P in keyof Fields]: P extends Set ? Fields[P] : null;
};

export class Region {
  readonly type = REGION;
  /** PCI_Config regions: the way to the region's function, worked out on first use. */
  pci: PciRoute | null = null;
  /** SystemMemory, DataTableRegion: the host's mapMemory has been called for it. */
  mapped = false;
  /** _REG (connect) has been run for it. */
  regExecuted = false;
  /** Its _REG (disconnect) is running: it can still be used. */
  disconnecting = false;
  /** It's gone (replaced, or its method returned): it can't be used anymore. */
  detached = false;
  /** PCC, with a handler that sends: what its fields read and write. */
  pccBuffer: Uint8Array | null = null;
  /**
   * Its address and length weren't there yet when its table loaded (they
   * name something a later table has): where they are, evaluated when the
   * namespace is initialized or the region is first used, as ACPICA
   * evaluates them. Until then, offset and length are 0. @internal
   */
  deferred: { code: Uint8Array; pc: number; scope: Node } | null = null;
  constructor(
    readonly space: number,
    public offset: U64,
    public length: number,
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

/** Where a field unit is and how it's accessed, whatever its kind. */
export type FieldLayout = {
  readonly bitOffset: number;
  readonly bitLength: number;
  /** ACCESS_*: the width of each access. */
  readonly access: number;
  readonly lock: boolean;
  /** UPDATE_*: what's written to the bits of a unit outside the field. */
  readonly update: number;
  /** What the field list said of the unit besides (AccessAs's attribute, a Connection), if it said anything. */
  readonly attributes: FieldAttributes | null;
};

/**
 * AccessAs's attribute and length, and the Connection, that a unit was
 * declared under, and where its pins start: what a GeneralPurposeIO,
 * SMBus or GenericSerialBus field's handler is told (as uACPI tells it).
 */
export type FieldAttributes = {
  /**
   * The access attribute: ATTRIB_QUICK and the others; AttribBytes,
   * AttribRawBytes and AttribRawProcessBytes are numbered as uACPI numbers
   * them (0x0B, 0x0E, 0x0F). 0 if there's none.
   */
  readonly attribute: number;
  /** AttribBytes's, AttribRawBytes's or AttribRawProcessBytes's length, or an ExtendedAccess's. */
  readonly accessLength: number;
  /** The last Connection before the unit: a resource template (a Buffer, or what a name named then); null if none. */
  readonly connection: Obj | null;
  /** The unit's first pin, of the connection's: the bits declared since the Connection. */
  readonly pinOffset: number;
};

/** AccessAs's attributes (FieldAttributes' attribute). */
export const ATTRIB_QUICK = 0x02;
export const ATTRIB_SEND_RECEIVE = 0x04;
export const ATTRIB_BYTE = 0x06;
export const ATTRIB_WORD = 0x08;
export const ATTRIB_BLOCK = 0x0a;
export const ATTRIB_BYTES = 0x0b;
export const ATTRIB_PROCESS_CALL = 0x0c;
export const ATTRIB_BLOCK_PROCESS_CALL = 0x0d;
export const ATTRIB_RAW_BYTES = 0x0e;
export const ATTRIB_RAW_PROCESS_BYTES = 0x0f;

type FieldUnitFields = {
  region: Region;
  /** IndexField: the index register. */
  index: FieldUnit;
  /** IndexField: the data register. */
  data: FieldUnit;
  /** BankField: the bank register. */
  bank: FieldUnit;
  /** BankField: what's written to the bank register to select this bank. */
  bankValueBytes: Uint8Array;
};
type FieldUnitBase = FieldLayout & { readonly type: typeof FIELD_UNIT };

/** A Field's unit: in a region. */
export type NormalFieldUnit = WithFields<
  FieldUnitBase & { readonly kind: typeof FIELD_NORMAL },
  FieldUnitFields,
  "region"
>;
/** An IndexField's unit: through an index and a data register. */
export type IndexFieldUnit = WithFields<
  FieldUnitBase & { readonly kind: typeof FIELD_INDEX },
  FieldUnitFields,
  "index" | "data"
>;
/** A BankField's unit: in a region, once its bank is selected. */
export type BankFieldUnit = WithFields<
  FieldUnitBase & { readonly kind: typeof FIELD_BANK },
  FieldUnitFields,
  "region" | "bank" | "bankValueBytes"
>;
export type FieldUnit = NormalFieldUnit | IndexFieldUnit | BankFieldUnit;

/** What an IndexField's or a BankField's unit has besides a layout, or a unit with attributes. */
class FieldRegisters {
  constructor(
    /** IndexField: the index register; BankField: the bank register. */
    readonly select: FieldUnit | null,
    /** IndexField: the data register. */
    readonly data: FieldUnit | null,
    /** BankField: what's written to the bank register to select this bank. */
    readonly value: Uint8Array | null,
    readonly attributes: FieldAttributes | null,
  ) {}
}

/**
 * Every kind of field unit is one class, of one shape (an inline cache sees
 * one); the functions below make each with the fields its kind has. A table
 * has thousands, which took 15 fields of 8 bytes each in node's V8: the
 * small numbers are one field now, and what only index and bank fields
 * have is an object of its own. (type stays a field: on the prototype, as
 * U64's is, reading it where objects of every type are read made field
 * accesses 7% slower.)
 */
class FieldUnitObject {
  readonly type = FIELD_UNIT;
  readonly bitOffset: number;
  readonly bitLength: number;
  /** The kind in bits 0-1, access 2-4, lock 5, update 6-7. */
  private readonly flags: number;
  readonly region: Region | null;
  private readonly registers: FieldRegisters | null;
  constructor(
    kind: number,
    layout: FieldLayout,
    region: Region | null,
    registers: FieldRegisters | null,
  ) {
    this.bitOffset = layout.bitOffset;
    this.bitLength = layout.bitLength;
    this.flags =
      kind |
      (layout.access << 2) |
      (layout.lock ? 1 << 5 : 0) |
      (layout.update << 6);
    this.region = region;
    this.registers = registers;
  }
  get kind(): number {
    return this.flags & 3;
  }
  get access(): number {
    return (this.flags >>> 2) & 7;
  }
  get lock(): boolean {
    return (this.flags & (1 << 5)) !== 0;
  }
  get update(): number {
    return this.flags >>> 6;
  }
  get index(): FieldUnit | null {
    return this.kind === FIELD_INDEX ? this.registers!.select! : null;
  }
  get data(): FieldUnit | null {
    return this.kind === FIELD_INDEX ? this.registers!.data : null;
  }
  get bank(): FieldUnit | null {
    return this.kind === FIELD_BANK ? this.registers!.select! : null;
  }
  get bankValueBytes(): Uint8Array | null {
    return this.kind === FIELD_BANK ? this.registers!.value : null;
  }
  get attributes(): FieldAttributes | null {
    return this.registers === null ? null : this.registers.attributes;
  }
}

export function normalField(
  layout: FieldLayout,
  region: Region,
): NormalFieldUnit {
  return new FieldUnitObject(
    FIELD_NORMAL,
    layout,
    region,
    layout.attributes === null
      ? null
      : new FieldRegisters(null, null, null, layout.attributes),
  ) as unknown as NormalFieldUnit;
}

export function indexField(
  layout: FieldLayout,
  index: FieldUnit,
  data: FieldUnit,
): IndexFieldUnit {
  return new FieldUnitObject(
    FIELD_INDEX,
    layout,
    null,
    new FieldRegisters(index, data, null, layout.attributes),
  ) as unknown as IndexFieldUnit;
}

export function bankField(
  layout: FieldLayout,
  region: Region,
  bank: FieldUnit,
  bankValueBytes: Uint8Array,
): BankFieldUnit {
  return new FieldUnitObject(
    FIELD_BANK,
    layout,
    region,
    new FieldRegisters(bank, null, bankValueBytes, layout.attributes),
  ) as unknown as BankFieldUnit;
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

/** What a Processor declares besides its name. */
export type ProcessorInfo = {
  readonly id: number;
  /** Its processor control block (PBLK) in I/O space: 0 for none. */
  readonly pblkAddress: number;
  readonly pblkLength: number;
};

/** What a PowerResource declares besides its name. */
export type PowerResourceInfo = {
  /** The deepest system sleep state (0 for S0, ...) it can be on in. */
  readonly systemLevel: number;
  /** Lower ones are turned on before higher ones, and off after them. */
  readonly resourceOrder: number;
};

/** Devices, processors, power resources, thermal zones: scopes with a type. */
export class Scoped {
  constructor(
    readonly type:
      | typeof DEVICE
      | typeof PROCESSOR
      | typeof THERMAL_ZONE
      | typeof POWER_RESOURCE,
    /** A Processor's. */
    readonly processor: ProcessorInfo | null = null,
    /** A PowerResource's. */
    readonly powerResource: PowerResourceInfo | null = null,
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
/** Only as targets, never values: a local or argument named directly, Debug. */
export const REF_LOCAL = 5; // stores overwrite it (or go through a reference it holds)
export const REF_ARG = 6; // stores overwrite it, or the object a reference it holds refers to
export const REF_DEBUG = 7;

type RefFields = {
  node: Node;
  slot: Slot;
  pkg: Package;
  buf: Buffer;
  str: Str;
};
type RefBase = {
  readonly type: typeof REFERENCE;
  /** A package element's, a byte's or character's, a local's or argument's number. */
  readonly index: number;
};
type RefTo<Kind extends number, Set extends keyof RefFields> = WithFields<
  RefBase & { readonly kind: Kind },
  RefFields,
  Set
>;

export type NamedRef = RefTo<typeof REF_NAMED, "node">;
export type SlotRef = RefTo<typeof REF_SLOT, "slot">;
export type ElementRef = RefTo<typeof REF_ELEMENT, "pkg">;
export type ByteRef = RefTo<typeof REF_BYTE, "buf">;
export type CharRef = RefTo<typeof REF_CHAR, "str">;
export type LocalRef = RefTo<typeof REF_LOCAL, "slot">;
export type ArgRef = RefTo<typeof REF_ARG, "slot">;
export type DebugRef = RefTo<typeof REF_DEBUG, never>;
/** An object reference (RefOf, Index, CondRefOf's result), or a target. */
export type Ref =
  | NamedRef
  | SlotRef
  | ElementRef
  | ByteRef
  | CharRef
  | LocalRef
  | ArgRef
  | DebugRef;

/**
 * Every kind of reference is one class, of one shape (an inline cache sees
 * one); the functions below make each with the fields its kind has.
 */
class RefObject {
  readonly type = REFERENCE;
  constructor(
    readonly kind: number,
    readonly node: Node | null,
    readonly slot: Slot | null,
    readonly pkg: Package | null,
    readonly buf: Buffer | null,
    readonly str: Str | null,
    readonly index: number,
  ) {}
}

// References to a name, a local or an argument are made once and kept on
// what they refer to: every target is one, and they never change.

/** A reference to a name. */
export function namedRef(node: Node): NamedRef {
  return (node.ref ??= new RefObject(
    REF_NAMED,
    node,
    null,
    null,
    null,
    null,
    0,
  ) as NamedRef);
}

export function slotRef(slot: Slot): SlotRef {
  return new RefObject(REF_SLOT, null, slot, null, null, null, 0) as SlotRef;
}

export function elementRef(pkg: Package, index: number): ElementRef {
  return new RefObject(
    REF_ELEMENT,
    null,
    null,
    pkg,
    null,
    null,
    index,
  ) as ElementRef;
}

export function byteRef(buf: Buffer, index: number): ByteRef {
  return new RefObject(REF_BYTE, null, null, null, buf, null, index) as ByteRef;
}

export function charRef(str: Str, index: number): CharRef {
  return new RefObject(REF_CHAR, null, null, null, null, str, index) as CharRef;
}

/** A reference to a local: a slot is only ever the one local's. */
export function localRef(slot: Slot, index: number): LocalRef {
  return (slot.ref ??= new RefObject(
    REF_LOCAL,
    null,
    slot,
    null,
    null,
    null,
    index,
  ) as LocalRef) as LocalRef;
}

/** A reference to an argument: a slot is only ever the one argument's. */
export function argRef(slot: Slot, index: number): ArgRef {
  return (slot.ref ??= new RefObject(
    REF_ARG,
    null,
    slot,
    null,
    null,
    null,
    index,
  ) as ArgRef) as ArgRef;
}

const DEBUG_REF = new RefObject(
  REF_DEBUG,
  null,
  null,
  null,
  null,
  null,
  0,
) as DebugRef;

export function debugRef(): DebugRef {
  return DEBUG_REF;
}

export const DEBUG_OBJECT: Obj = new Special(DEBUG);
export const UNINITIALIZED: Obj = new Special(UNINIT);

/** Something that holds an object: a local, an argument. */
export class Slot {
  obj: Obj = UNINITIALIZED;
  /** localRef() or argRef() of it, once made. */
  ref: LocalRef | ArgRef | null = null;
  /** RefOf made a reference to it, which may outlive its frame. */
  referred = false;
}

/**
 * Children a node finds by searching its list, before it keeps a Map of
 * them by name. Real machines' tables declare dozens of fields and methods
 * in a device: from 8, a Map each (75 a machine) was a seventh of what
 * they kept loaded. From 32 they keep 6% less and load as fast; from 64,
 * 8% less, and they load 3% slower.
 */
const INDEX_FROM = 32;

/**
 * A name segment as a number: its four bytes, the first lowest, as AML
 * has them (signed, which V8 keeps as a small integer). Children are
 * found by these: comparing two numbers is less than comparing two
 * strings, which may be the same name made twice, and a node keeps
 * only the number. -1 for a string that isn't four bytes (and for the
 * bytes FF FF FF FF, which no name has).
 * @internal
 */
export function segKey(name: string): number {
  if (name.length !== 4) return -1;
  const a = name.charCodeAt(0);
  const b = name.charCodeAt(1);
  const c = name.charCodeAt(2);
  const d = name.charCodeAt(3);
  if ((a | b | c | d) > 0xff) return -1;
  return a | (b << 8) | (c << 16) | (d << 24);
}

/** The name segment a segKey() is of. @internal */
export function keyName(key: number): string {
  return String.fromCharCode(
    key & 0xff,
    (key >>> 8) & 0xff,
    (key >>> 16) & 0xff,
    key >>> 24,
  );
}

/** What few nodes have: a node makes one when it's first given any of it. */
class NodeMore {
  temporary = false;
  ref: NamedRef | null = null;
  aliasOf: Node | null = null;
  index: Map<number, Node> | null = null;
  /** The last child, once there's an index: a node with fewer is walked to its end. */
  last: Node | null = null;
  /** The name of a node whose key is -1 (the root's, `\`). */
  name = "";
}

/**
 * A name in the ACPI namespace. Its children are a list, in the order
 * they were made (a Map for every node that had any was most of what a
 * table's namespace took), and a Map by name too once there are many.
 * What few nodes have is in an object of its own: a field is 8 bytes in
 * node's V8, and a table has thousands of nodes.
 */
/**
 * Changes of the namespace by a hash of the key of what changed (a node
 * made, removed or made an alias): a name none of whose segments' counts
 * has moved is found where it was. @internal
 */
export const NAME_CHANGES = new Uint32Array(1024);

/** A key's place in NAME_CHANGES. @internal */
export function changeSlot(key: number): number {
  return Math.imul(key, 0x9e3779b1) >>> 22;
}

export class Node {
  obj: Obj = UNINITIALIZED;
  /** Its first child, and the parent's next after it. */
  first: Node | null = null;
  next: Node | null = null;
  private more: NodeMore | null = null;
  /** segKey() of its name. @internal */
  readonly key: number;
  constructor(
    name: string,
    readonly parent: Node | null,
    key = segKey(name),
  ) {
    this.key = key;
    if (key === -1) this.extra().name = name;
  }

  /** Its name segment, `PCI0` (the root's is `\`): made from its key when it's asked for. */
  get name(): string {
    return this.key === -1 ? this.more!.name : keyName(this.key);
  }

  private extra(): NodeMore {
    return (this.more ??= new NodeMore());
  }

  /** Created by a method that's running: it goes when the method returns. */
  get temporary(): boolean {
    return this.more !== null && this.more.temporary;
  }
  set temporary(v: boolean) {
    if (v || this.more !== null) this.extra().temporary = v;
  }

  /** namedRef() of it, once made. */
  get ref(): NamedRef | null {
    return this.more === null ? null : this.more.ref;
  }
  set ref(r: NamedRef | null) {
    if (r !== null || this.more !== null) this.extra().ref = r;
  }

  /** Alias's: what it's another name of, and what finding it finds. */
  get aliasOf(): Node | null {
    return this.more === null ? null : this.more.aliasOf;
  }
  set aliasOf(n: Node | null) {
    NAME_CHANGES[changeSlot(this.key)]++;
    if (n !== null || this.more !== null) this.extra().aliasOf = n;
  }

  /** The children by key, once there are more than INDEX_FROM. */
  private get index(): Map<number, Node> | null {
    return this.more === null ? null : this.more.index;
  }

  /** `\_SB_.PCI0.SF8_`. */
  path(): string {
    if (this.parent === null) return "\\";
    const up = this.parent.path();
    return up === "\\" ? "\\" + this.name : up + "." + this.name;
  }

  /** The children by name, in the order they were made: a Map made each time it's asked for. */
  get children(): ReadonlyMap<string, Node> {
    const m = new Map<string, Node>();
    for (let c = this.first; c !== null; c = c.next) m.set(c.name, c);
    return m;
  }

  private indexed(): Map<number, Node> {
    const m = new Map<number, Node>();
    let last: Node | null = null;
    for (let c = this.first; c !== null; c = c.next) {
      m.set(c.key, c);
      last = c;
    }
    const more = this.extra();
    more.index = m;
    more.last = last;
    return m;
  }

  /** A child by name: an alias's is what it's an alias of. */
  child(name: string): Node | undefined {
    const key = segKey(name);
    return key === -1 ? undefined : this.childByKey(key);
  }

  /** A child by segKey() of its name. @internal */
  childByKey(key: number): Node | undefined {
    let c: Node | undefined;
    if (this.index !== null) c = this.index.get(key);
    else {
      let n = 0;
      for (let x = this.first; x !== null; x = x.next) {
        if (x.key === key) {
          c = x;
          break;
        }
        n++;
      }
      if (c === undefined && n > INDEX_FROM) this.indexed();
    }
    return c !== undefined && c.aliasOf !== null ? c.aliasOf : c;
  }

  /** Makes a child, last: there mustn't be one of that name already. */
  add(name: string): Node {
    return this.addByKey(segKey(name), name);
  }

  /** add() by segKey() of the name; `name` is needed only for a key of -1. @internal */
  addByKey(key: number, name = ""): Node {
    NAME_CHANGES[changeSlot(key)]++;
    const n = new Node(name, this, key);
    const more = this.more;
    if (more !== null && more.index !== null) {
      if (more.last === null) this.first = n;
      else {
        more.last.next = n;
      }
      more.last = n;
      more.index.set(key, n);
      return n;
    }
    if (this.first === null) {
      this.first = n;
      return n;
    }
    // Few children (else there'd be an index): walked to the last.
    let last = this.first;
    let count = 1;
    while (last.next !== null) {
      last = last.next;
      count++;
    }
    last.next = n;
    if (count >= INDEX_FROM) this.indexed();
    return n;
  }

  remove(): void {
    const p = this.parent;
    if (p === null) return;
    // Its next is left as it is: a walk that's at it goes on from there.
    let prev: Node | null = null;
    for (let x = p.first; x !== null; prev = x, x = x.next) {
      if (x !== this) continue;
      NAME_CHANGES[changeSlot(this.key)]++;
      if (prev === null) p.first = this.next;
      else {
        prev.next = this.next;
      }
      const more = p.more;
      if (more !== null && more.index !== null) {
        if (more.last === this) more.last = prev;
        if (more.index.get(this.key) === this) more.index.delete(this.key);
      }
      return;
    }
  }
}

/** Visits `node` and everything under it, parents before children; `visit` returning false skips a node's children. */
export function walk(
  node: Node,
  visit: (n: Node, depth: number) => boolean,
  depth = 0,
): void {
  if (!visit(node, depth)) return;
  for (let c = node.first; c !== null; c = c.next) walk(c, visit, depth + 1);
}
