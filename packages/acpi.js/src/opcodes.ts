// AML's encoding (ACPI 6.5, 20.2-20.3): opcodes and the other bytes the
// interpreter tells apart. They're const enums, which tsc compiles to the
// numbers themselves: the interpreter's switches stay switches on literals,
// with nothing to look up. Internal: not exported, so no consumer compiles
// them (const enums across packages break under isolatedModules).

/** One-byte opcodes, and the bytes a NameString or a target starts with. */
export const enum Op {
  Zero = 0x00,
  /** A NameString with no segments, or no target. */
  NullName = 0x00,
  One = 0x01,
  Alias = 0x06,
  Name = 0x08,
  BytePrefix = 0x0a,
  WordPrefix = 0x0b,
  DWordPrefix = 0x0c,
  StringPrefix = 0x0d,
  QWordPrefix = 0x0e,
  Scope = 0x10,
  Buffer = 0x11,
  Package = 0x12,
  VarPackage = 0x13,
  Method = 0x14,
  External = 0x15,
  /** `.`: two NameSegs follow. */
  DualNamePrefix = 0x2e,
  /** `/`: a count, then that many NameSegs. */
  MultiNamePrefix = 0x2f,
  /** The second byte says which of ExtOp it is. */
  ExtOpPrefix = 0x5b,
  /** `\`: the path starts at the root. */
  RootChar = 0x5c,
  /** `^`: one scope up. */
  ParentPrefix = 0x5e,
  /** `_`, which a NameSeg may start with besides A-Z. */
  Underscore = 0x5f,
  Local0 = 0x60,
  Local7 = 0x67,
  Arg0 = 0x68,
  Arg6 = 0x6e,
  Store = 0x70,
  RefOf = 0x71,
  Add = 0x72,
  Concatenate = 0x73,
  Subtract = 0x74,
  Increment = 0x75,
  Decrement = 0x76,
  Multiply = 0x77,
  Divide = 0x78,
  ShiftLeft = 0x79,
  ShiftRight = 0x7a,
  And = 0x7b,
  NAnd = 0x7c,
  Or = 0x7d,
  NOr = 0x7e,
  XOr = 0x7f,
  Not = 0x80,
  FindSetLeftBit = 0x81,
  FindSetRightBit = 0x82,
  DerefOf = 0x83,
  ConcatenateResTemplate = 0x84,
  Mod = 0x85,
  Notify = 0x86,
  SizeOf = 0x87,
  Index = 0x88,
  Match = 0x89,
  CreateDWordField = 0x8a,
  CreateWordField = 0x8b,
  CreateByteField = 0x8c,
  CreateBitField = 0x8d,
  ObjectType = 0x8e,
  CreateQWordField = 0x8f,
  LAnd = 0x90,
  LOr = 0x91,
  LNot = 0x92,
  LEqual = 0x93,
  LGreater = 0x94,
  LLess = 0x95,
  ToBuffer = 0x96,
  ToDecimalString = 0x97,
  ToHexString = 0x98,
  ToInteger = 0x99,
  ToString = 0x9c,
  CopyObject = 0x9d,
  Mid = 0x9e,
  Continue = 0x9f,
  If = 0xa0,
  Else = 0xa1,
  While = 0xa2,
  Noop = 0xa3,
  Return = 0xa4,
  Break = 0xa5,
  BreakPoint = 0xcc,
  Ones = 0xff,
}

/** The opcodes after Op.ExtOpPrefix. */
export const enum ExtOp {
  Mutex = 0x01,
  Event = 0x02,
  CondRefOf = 0x12,
  CreateField = 0x13,
  LoadTable = 0x1f,
  Load = 0x20,
  Stall = 0x21,
  Sleep = 0x22,
  Acquire = 0x23,
  Signal = 0x24,
  Wait = 0x25,
  Reset = 0x26,
  Release = 0x27,
  FromBCD = 0x28,
  ToBCD = 0x29,
  Unload = 0x2a,
  Revision = 0x30,
  Debug = 0x31,
  Fatal = 0x32,
  Timer = 0x33,
  OperationRegion = 0x80,
  Field = 0x81,
  Device = 0x82,
  Processor = 0x83,
  PowerResource = 0x84,
  ThermalZone = 0x85,
  IndexField = 0x86,
  BankField = 0x87,
  DataTableRegion = 0x88,
}

/** What a field list's elements start with (a NamedField starts with its NameSeg). */
export const enum FieldElement {
  /** Bits skipped. */
  Reserved = 0x00,
  /** The access type (and attribute) from here on. */
  Access = 0x01,
  /** A GPIO or serial bus connection, for the fields after it. */
  Connect = 0x02,
  /** Access, with a length besides. */
  ExtendedAccess = 0x03,
}

/** Match's comparisons (MTR, MEQ, ...): how a package's element is compared with an operand. */
export const enum MatchOp {
  True = 0,
  Equal = 1,
  LessEqual = 2,
  Less = 3,
  GreaterEqual = 4,
  Greater = 5,
}
