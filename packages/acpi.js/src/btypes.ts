// iasl's operand type checks' tables (aslbtypes.c, aslmap.c and ACPICA's
// opcode table): what each operator gives, as a Btype (a bit for each
// ACPI type), and what each of its operands has to be, as an ARGI type.
// Generated from ACPICA's source.

/** Each keyword's Btype, the name ACPICA gives its opcode, and its operands' ARGI types (null: not checked). */
// prettier-ignore
export const KEYWORDS: Record<string, [number, string | null, number[] | null]> = {
  acquire: [0x1, "Acquire", [4, 6]],
  add: [0x1, "Add", [6, 6, 15]],
  and: [0x1, "And", [6, 6, 15]],
  bankfield: [0x0, "BankField", [6]],
  buffer: [0x4, "Buffer", [6]],
  concatenate: [0x7, "Concatenate", [1, 1, 15]],
  concatenaterestemplate: [0x4, "ConcatenateResTemplate", [8, 8, 15]],
  condrefof: [0x1, "CondRefOf", [12, 15]],
  copyobject: [0x1400f, "CopyObject", [1, 17]],
  createbitfield: [0x0, "CreateBitField", [8, 6, 14]],
  createbytefield: [0x0, "CreateByteField", [8, 6, 14]],
  createdwordfield: [0x0, "CreateDWordField", [8, 6, 14]],
  createfield: [0x0, "CreateField", [8, 6, 6, 14]],
  createqwordfield: [0x0, "CreateQWordField", [8, 6, 14]],
  createwordfield: [0x0, "CreateWordField", [8, 6, 14]],
  datatableregion: [0x0, "DataTableRegion", [7, 7, 7]],
  debug: [0x8000, null, null],
  decrement: [0x1, "Decrement", [15]],
  derefof: [0x1400f, "DerefOf", [21]],
  divide: [0x1, "Divide", [6, 6, 15, 15]],
  eisaid: [0x1, null, null],
  extendedspace: [0x1, null, null],
  fatal: [0x0, "Fatal", [6, 6, 6]],
  findsetleftbit: [0x1, "FindSetLeftBit", [6, 15]],
  findsetrightbit: [0x1, "FindSetRightBit", [6, 15]],
  frombcd: [0x1, "FromBCD", [6, 16]],
  increment: [0x1, "Increment", [15]],
  index: [0x10000, "Index", [20, 6, 15]],
  land: [0x1, "LAnd", [6, 6]],
  lequal: [0x1, "LEqual", [10, 10]],
  lgreater: [0x1, "LGreater", [10, 10]],
  lgreaterequal: [0x1, null, null],
  lless: [0x1, "LLess", [10, 10]],
  llessequal: [0x1, null, null],
  lnot: [0x1, "LNot", [6]],
  lnotequal: [0x1, null, null],
  load: [0x1, "Load", [22, 15]],
  loadtable: [0x1, "LoadTable", [7, 7, 7, 7, 7, 1]],
  lor: [0x1, "LOr", [6, 6]],
  match: [0x1, "Match", [2, 6, 10, 6, 10, 6]],
  mid: [0x6, "Mid", [9, 6, 6, 15]],
  mod: [0x1, "Mod", [6, 6, 15]],
  multiply: [0x1, "Multiply", [6, 6, 15]],
  nand: [0x1, "NAnd", [6, 6, 15]],
  nor: [0x1, "NOr", [6, 6, 15]],
  not: [0x1, "Not", [6, 15]],
  notify: [0x0, "Notify", [13, 6]],
  objecttype: [0x1, "ObjectType", [1]],
  one: [0x1, null, null],
  ones: [0x1, null, null],
  operationregion: [0x0, "OperationRegion", [6, 6]],
  or: [0x1, "Or", [6, 6, 15]],
  package: [0x8, "Package", [6]],
  refof: [0x10000, "RefOf", [12]],
  release: [0x0, "Release", [4]],
  reset: [0x0, "Reset", [3]],
  resourcetemplate: [0x4, "Buffer", [6]],
  revision: [0x1, null, null],
  shiftleft: [0x1, "ShiftLeft", [6, 6, 15]],
  shiftright: [0x1, "ShiftRight", [6, 6, 15]],
  signal: [0x0, "Signal", [3]],
  sizeof: [0x1, "SizeOf", [19]],
  sleep: [0x0, "Sleep", [6]],
  stall: [0x0, "Stall", [6]],
  store: [0x1400f, "Store", [23, 18]],
  subtract: [0x1, "Subtract", [6, 6, 15]],
  timer: [0x1, null, null],
  tobcd: [0x1, "ToBCD", [6, 16]],
  tobuffer: [0x4, "ToBuffer", [10, 16]],
  todecimalstring: [0x2, "ToDecimalString", [10, 16]],
  tohexstring: [0x2, "ToHexString", [10, 16]],
  tointeger: [0x1, "ToInteger", [10, 16]],
  tostring: [0x2, "ToString", [8, 6, 16]],
  touuid: [0x1, null, null],
  unicode: [0x4, "Buffer", [6]],
  unload: [0x0, "Unload", [5]],
  varpackage: [0x8, "Package", [6]],
  wait: [0x1, "Wait", [3, 6]],
  xor: [0x1, "XOr", [6, 6, 15]],
  zero: [0x1, null, null],
  topld: [0x1, null, null],
  printf: [0x1400f, "Store", [23, 18]],
  fprintf: [0x1400f, "Store", [23, 18]],
};

export const BTYPE_INTEGER = 0x1;
export const BTYPE_STRING = 0x2;
export const BTYPE_BUFFER = 0x4;
export const BTYPE_PACKAGE = 0x8;
export const BTYPE_COMPUTE_DATA = 0x7;
export const BTYPE_DEBUG = 0x8000;
export const BTYPE_REFERENCE = 0x10000;
/** An Arg or a Local: anything. */
export const BTYPE_ANY = 0x1ffff;

/** The Btypes an operand of an ARGI type may have (AnMapArgTypeToBtype). */
export function argBtype(arg: number): number {
  switch (arg) {
    case 0x02: // ARGI_PACKAGE
      return 0x8;
    case 0x03: // ARGI_EVENT
      return 0x40;
    case 0x04: // ARGI_MUTEX
      return 0x100;
    case 0x05: // ARGI_DDBHANDLE
      return 0x4000 | 0x10000;
    case 0x06: // ARGI_INTEGER
    case 0x07: // ARGI_STRING
    case 0x08: // ARGI_BUFFER
    case 0x09: // ARGI_BUFFER_OR_STRING
    case 0x0a: // ARGI_COMPUTEDATA
      return 0x7;
    case 0x0b: // ARGI_INTEGER_REF
      return 0x1;
    case 0x0c: // ARGI_OBJECT_REF
      return 0xffff;
    case 0x0d: // ARGI_DEVICE_REF
      return 0x20 | 0x1000 | 0x800;
    case 0x0e: // ARGI_REFERENCE
      return 0x40000;
    case 0x0f: // ARGI_TARGETREF
      return 0x7 | 0x8000 | 0x10000;
    case 0x12: // ARGI_STORE_TARGET
      return 0xf | 0x8000 | 0x10000;
    case 0x13: // ARGI_DATAOBJECT
      return 0x2 | 0x4 | 0x8 | 0x10000;
    case 0x14: // ARGI_COMPLEXOBJ
      return 0x2 | 0x4 | 0x8;
    case 0x15: // ARGI_REF_OR_STRING
      return 0x2 | 0x10000;
    case 0x16: // ARGI_REGION_OR_BUFFER
      return 0x200 | 0x4 | 0x10;
    case 0x17: // ARGI_DATAREFOBJ
      return 0xf | 0x10000 | 0x4000;
  }
  // ARGI_ANYTYPE, ARGI_FIXED_TARGET, ARGI_SIMPLE_TARGET and the rest.
  return 0x1ffff;
}

/** A namespace object's Btype, by its ACPI type (AnMapEtypeToBtype). */
export function etypeBtype(etype: number): number {
  switch (etype) {
    case 0: // Any
      return 0x1ffff;
    case 1: // Integer
      return 0x7 | 0x4000;
    case 2: // String
    case 3: // Buffer
      return 0x7;
    case 4: // Package
      return 0x8;
    case 5: // FieldUnit
      return 0x7 | 0x10;
    case 14: // BufferField
      return 0x7 | 0x2000;
    case 15: // DdbHandle
      return 0x1 | 0x4000;
    case 16: // Debug
      return 0;
  }
  return 1 << (etype - 1);
}

/** A Btype as iasl shows it (AnFormatBtype). */
export function formatBtype(b: number): string {
  if (b === 0) return "NoReturnValue";
  const names = [
    "Integer",
    "String",
    "Buffer",
    "Package",
    "FieldUnit",
    "Device",
    "Event",
    "Method",
    "Mutex",
    "Region",
    "Power",
    "Processor",
    "Thermal",
    "BufferField",
    "DdbHandle",
    "DebugObject",
    "Reference",
    "Resource",
  ];
  return names.filter((_, i) => (b & (1 << i)) !== 0).join("|");
}

/** The ACPI type of a Name whose value's Btype is `b`, as iasl reckons it (a log2, rounded up). */
export function nameEtype(b: number): number {
  let type = 1;
  for (let i = 1; i < b; i *= 2) type++;
  return type;
}
