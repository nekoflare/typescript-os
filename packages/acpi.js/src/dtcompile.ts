// iasl's data table compiler (ACPICA's compiler/dt*.c, 20251212): the
// source iasl's disassembler and its templates write ("[0004] Signature
// : "HPET"", a field a line), to the table's bytes. A port of it, field
// by field: what it accepts, the bytes it writes and the errors it gives
// are iasl's.

import { AslError } from "./aslparse.js";
import type { AslWarning } from "./compile.js";
import { Dmt, INFO, type Info } from "./dtinfo.js";
import { uuid } from "./properties.js";
import {
  U64,
  ZERO,
  add,
  and,
  cmp,
  div,
  isZero,
  mod,
  mul,
  not,
  or,
  shl,
  shr,
  sub,
  toBytes,
  u64,
  xor,
} from "./u64.js";

/** One "Name : Value" line of the source. */
export type Field = {
  name: string;
  value: string;
  line: number;
  /** Where the value starts, 1-based, as iasl counts it. */
  column: number;
  nameColumn: number;
  /** Where in the table the field is (labels resolve to it). */
  tableOffset: number;
  next: Field | null;
};

/** A cursor into the fields: ACPICA's DT_FIELD **. */
export type Cursor = { f: Field | null };

/** A piece of the table being made: ACPICA's DT_SUBTABLE. */
export class Subtable {
  /** This piece's own bytes. */
  buf: Uint8Array;
  /** Its length with its descendants'. */
  totalLength: number;
  /** Where its length field is, in `buf` (-1: it has none), and its size. */
  lengthAt = -1;
  lengthSize = 0;
  parent: Subtable | null = null;
  child: Subtable | null = null;
  peer: Subtable | null = null;
  /** The next one down the stack of those being filled. */
  stackNext: Subtable | null = null;
  constructor(buf: Uint8Array) {
    this.buf = buf;
    this.totalLength = buf.length;
  }
  get length(): number {
    return this.buf.length;
  }
}

/** What ACPICA's functions give back where they don't throw. */
export const enum Status {
  OK,
  /** No fields left. */
  END_OF_TABLE,
  /** A failure; what's wrong has been said. */
  ERROR,
  NOT_FOUND,
}

/** iasl's numbers for the table compiler's messages, and their text. */
export const enum Msg {
  BUFFER_ELEMENT = 6300,
  DIVIDE_BY_ZERO,
  FLAG_VALUE,
  INTEGER_SIZE,
  INVALID_EXPRESSION,
  INVALID_FIELD_NAME,
  INVALID_HEX_INTEGER,
  OEM_TABLE,
  RESERVED_FIELD,
  UNKNOWN_LABEL,
  UNKNOWN_SUBTABLE,
  UNKNOWN_TABLE,
  ZERO_VALUE,
  INVALID_LABEL,
  BUFFER_LIST,
  ENTRY_LIST,
  UNKNOWN_FORMAT,
  RESERVED_VALUE,
  TWO_ZERO_VALUES,
  BAD_PARSE_TREE,
  DUPLICATE_ITEM = 6023,
  INVALID_LENGTH = 6049,
  INVALID_TYPE = 6058,
  COMPILER_INTERNAL = 6010,
  MEMORY_ALLOCATION = 6069,
  UNSUPPORTED = 6135,
  INVALID_UUID = 6059,
  STRING_LENGTH = 6123,
  SYNTAX = 6126,
}

const MESSAGES: Record<number, string> = {
  [Msg.BUFFER_ELEMENT]: "Invalid element in buffer initializer list",
  [Msg.DIVIDE_BY_ZERO]: "Expression contains divide-by-zero",
  [Msg.FLAG_VALUE]: "Flag value is too large",
  [Msg.INTEGER_SIZE]: "Integer too large for target",
  [Msg.INVALID_EXPRESSION]: "Invalid expression",
  [Msg.INVALID_FIELD_NAME]: "Invalid Field Name",
  [Msg.INVALID_HEX_INTEGER]: "Invalid hex integer constant",
  [Msg.OEM_TABLE]: "OEM table - unknown contents",
  [Msg.RESERVED_FIELD]: "Reserved field",
  [Msg.UNKNOWN_LABEL]: "Label is undefined",
  [Msg.UNKNOWN_SUBTABLE]: "Unknown subtable type",
  [Msg.UNKNOWN_TABLE]: "Unknown ACPI table signature",
  [Msg.ZERO_VALUE]: "Value must be non-zero",
  [Msg.INVALID_LABEL]: "Invalid field label detected",
  [Msg.BUFFER_LIST]: "Invalid buffer initializer list",
  [Msg.ENTRY_LIST]: "Invalid entry initializer list",
  [Msg.UNKNOWN_FORMAT]: "Unknown format value",
  [Msg.RESERVED_VALUE]: "Value for field is reserved or unknown",
  [Msg.TWO_ZERO_VALUES]:
    "32-bit DSDT Address and 64-bit X_DSDT Address cannot both be zero",
  [Msg.BAD_PARSE_TREE]: "Parse tree appears to be ill-defined",
  [Msg.STRING_LENGTH]: "String literal too long",
  [Msg.DUPLICATE_ITEM]: "Duplicate value in list",
  [Msg.INVALID_LENGTH]: "Length is larger than Min/Max window",
  [Msg.INVALID_TYPE]: "Invalid type",
  [Msg.SYNTAX]: "",
  [Msg.COMPILER_INTERNAL]: "Internal compiler error",
  [Msg.MEMORY_ALLOCATION]: "Memory allocation failure",
  [Msg.UNSUPPORTED]: "Unsupported feature",
  [Msg.INVALID_UUID]:
    'UUID string must be of the form "aabbccdd-eeff-gghh-iijj-kkllmmnnoopp"',
};

/** How a field is compiled (ACPICA's DT_FIELD_TYPE_). */
const enum FieldType {
  INTEGER,
  FLAG,
  STRING,
  BUFFER,
  INLINE_SUBTABLE,
  UNICODE,
  UUID,
  DEVICE_PATH,
  LABEL,
  FLAGS_INTEGER,
}

/** Flags of a field's Info (ACPICA's DT_). */
export const enum DtFlag {
  LENGTH = 0x01,
  FLAG = 0x02,
  NON_ZERO = 0x04,
  OPTIONAL = 0x08,
  DESCRIBES_OPTIONAL = 0x10,
  COUNT = 0x20,
}

/** The fields of a table compiled from what its fields say they are (iasl's generic types). */
const GENERIC: readonly Info[] = (
  [
    [Dmt.UINT8, "UINT8"],
    [Dmt.UINT16, "UINT16"],
    [Dmt.UINT24, "UINT24"],
    [Dmt.UINT32, "UINT32"],
    [Dmt.UINT40, "UINT40"],
    [Dmt.UINT48, "UINT48"],
    [Dmt.UINT56, "UINT56"],
    [Dmt.UINT64, "UINT64"],
    [Dmt.STRING, "String"],
    [Dmt.UNICODE, "Unicode"],
    [Dmt.BUFFER, "Buffer"],
    [Dmt.BUF16, "BUF16"],
    [Dmt.UUID, "GUID"],
    [Dmt.STRING, "DevicePath"],
    [Dmt.LABEL, "Label"],
  ] as const
).map(([op, name]) => [op, 0, name, 0] as const);

/** The generic type a field's name names, or undefined. */
export function genericInfo(name: string): readonly Info[] | undefined {
  const lower = name.toLowerCase();
  const i = GENERIC.find((g) => g[2].toLowerCase() === lower);
  return i === undefined ? undefined : [i];
}

// The source's lines (DtGetNextLine and DtParseLine, dtio.c).

const RAW_TABLE_DATA_HEADER = "Raw Table Data";

/** The fields of the source, in order. */
export function scanFields(source: string): Field[] {
  const fields: Field[] = [];
  let line = 0;
  let at = 0;
  const n = source.length;
  for (;;) {
    // One logical line: comments out, continued lines joined.
    let buf = "";
    let notBlank = false;
    let state:
      | "text"
      | "quoted"
      | "escape"
      | "slash"
      | "block"
      | "line"
      | "star"
      | "merge" = "text";
    let done = false;
    for (;;) {
      let c: string;
      if (at >= n) {
        if (buf.length === 0) return fields;
        c = "\n";
        state = "text";
        done = true;
      } else {
        c = source[at++];
        if (c === "\r") {
          if (source[at] !== "\n") {
            throw new AslError(
              "Internal compiler error (Carriage return without linefeed detected)",
              line + 1,
              1,
            );
          }
          at++;
          c = "\n";
        }
      }
      if (state === "text") {
        if (c === "/") state = "slash";
        else if (c === '"') {
          state = "quoted";
          notBlank = true;
          buf += c;
        } else if (c === "\\") state = "merge";
        else if (c === "\n") {
          line++;
          if (buf.length !== 0 && notBlank) break;
          buf = "";
          notBlank = false;
          if (done) return fields;
        } else {
          if (c !== " ") notBlank = true;
          buf += c;
        }
      } else if (state === "quoted") {
        buf += c;
        if (c === '"') state = "text";
        else if (c === "\\") state = "escape";
        else if (c === "\n") {
          // iasl says so on its console, not as an error, and goes on.
          line++;
          state = "text";
        }
      } else if (state === "escape") {
        buf += c;
        state = "quoted";
      } else if (state === "slash") {
        if (c === "*") state = "block";
        else if (c === "/") state = "line";
        else {
          buf += "/" + c;
          state = "text";
        }
      } else if (state === "block") {
        if (c === "\n") line++;
        else if (c === "*") state = "star";
      } else if (state === "line") {
        if (c === "\n") {
          at--;
          state = "text";
        }
      } else if (state === "star") {
        if (c === "/") state = "text";
        else if (c === "\n") line++;
        else if (c !== "*") state = "block";
      } else {
        // A backslash: the line goes on, unless it's not at its end.
        if (c !== "\n") {
          buf += "\\";
          at--;
        } else {
          buf += " ";
          line++;
        }
        state = "text";
      }
      if (done && state === "text" && at >= n && c === "\n") break;
    }
    if (buf.includes(RAW_TABLE_DATA_HEADER)) return fields;
    const f = parseLine(buf, line);
    if (f !== null) fields.push(f);
    if (done) return fields;
  }
}

/** A value or name without the blanks around it, nor its quotes (DtTrim). */
function trim(s: string): string {
  if (s === "" || s === " ") return "";
  let start = 0;
  let end = s.length - 1;
  while (start <= end && (s[start] === " " || s[start] === "\t")) start++;
  while (end >= start && (s[end] === "\n" || s[end] === " ")) end--;
  if (s[start] === '"') start++;
  if (s[end] === '"') end--;
  return end < start ? "" : s.slice(start, end + 1);
}

function parseLine(text: string, line: number): Field | null {
  const colon = text.indexOf(":");
  if (colon < 0) return null;
  // The name: after what's in brackets ("[0004]"), up to the colon.
  let start = 0;
  while (start < colon) {
    if (text[start] === "[") {
      while (start < colon && text[start] !== "]") start++;
    } else if (text[start] !== " ") break;
    start++;
  }
  const name = trim(text.slice(start, colon));
  const nameColumn = start + 1;
  // The value: a quoted string, or up to a bracket (a comment, "[SystemMemory]").
  const valueStart = colon + 1;
  let end = valueStart;
  let emptyString = false;
  while (end < text.length) {
    if (text[end] === '"') {
      end++;
      if (text[end] === '"') emptyString = true;
      while (end < text.length && text[end] !== '"') end++;
      end++;
      break;
    }
    if (text[end] === "[") {
      end--;
      break;
    }
    end++;
  }
  const value = trim(text.slice(valueStart, Math.max(valueStart, end)));
  if (value === "" && !emptyString) return null;
  return {
    name,
    value,
    line,
    column: colon + 3,
    nameColumn,
    tableOffset: 0,
    next: null,
  };
}

// Integers (AcpiUtImplicitStrtoul64 and dtparser.y's expressions).

/** A number, in hex whether or not it says so; digits past 64 bits are dropped, as ACPICA drops them. */
export function hexValue(s: string): U64 {
  let i = 0;
  while (s[i] === " " || s[i] === "\t" || s[i] === "\n") i++;
  if (s[i] === "0" && (s[i + 1] === "x" || s[i + 1] === "X")) i += 2;
  while (s[i] === "0") i++;
  let v = ZERO;
  for (let digits = 0; i < s.length && /[0-9A-Fa-f]/.test(s[i]); i++) {
    if (++digits > 16) break;
    v = or(shl(v, 4), u64(parseInt(s[i], 16)));
  }
  return v;
}

type Token = { k: "num" | "label" | "op" | "eof"; text: string };

function exprTokens(s: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const ops = ["<<", ">>", "<=", ">=", "==", "!=", "&&", "||"];
  while (i < s.length) {
    const c = s[i];
    if (c === " " || c === "\t" || c === "\v" || c === "\r") {
      i++;
      continue;
    }
    if (c === "\n") {
      out.push({ k: "eof", text: "\n" });
      return out;
    }
    const two = s.slice(i, i + 2);
    if (ops.includes(two)) {
      out.push({ k: "op", text: two });
      i += 2;
      continue;
    }
    if ("()~!*/%+-<>&^|".includes(c)) {
      out.push({ k: "op", text: c });
      i++;
      continue;
    }
    const label = /^\$[a-zA-Z][0-9a-zA-Z]*/.exec(s.slice(i));
    if (label !== null) {
      out.push({ k: "label", text: label[0] });
      i += label[0].length;
      continue;
    }
    const hex = /^0[xX][0-9a-fA-F]+/.exec(s.slice(i));
    const num = /^[0-9a-fA-F]+/.exec(s.slice(i));
    if (hex !== null && (num === null || hex[0].length > num[0].length)) {
      out.push({ k: "num", text: hex[0] });
      i += hex[0].length;
      continue;
    }
    if (num !== null) {
      out.push({ k: "num", text: num[0] });
      i += num[0].length;
      continue;
    }
    // Anything else ends the expression, as dtparser.l's "." does.
    break;
  }
  out.push({ k: "eof", text: "" });
  return out;
}

/** Binary operators' precedence, dtparser.y's (higher binds tighter); all left-associative. */
const PRECEDENCE: Record<string, number> = {
  "||": 1,
  "&&": 2,
  "|": 3,
  "^": 4,
  "&": 5,
  "==": 6,
  "!=": 6,
  ">": 7,
  "<": 7,
  ">=": 7,
  "<=": 7,
  ">>": 8,
  "<<": 8,
  "+": 9,
  "-": 9,
  "*": 10,
  "/": 10,
  "%": 10,
};

/** A data table's compilation: ACPICA's globals. */
/** A failure that ends the compilation: ACPICA's ACPI_FAILURE status, passed up. */
export class Failed extends Error {
  constructor(readonly status: Status) {
    super("failed");
  }
}

/**
 * The most a data table's compilation allocates: past it, it fails as
 * iasl does when its allocator gives out ("Memory allocation failure"),
 * which happens wherever malloc says no.
 */
const ALLOCATION_LIMIT = 256 << 20;

export class DtCompiler {
  root: Subtable | null = null;
  private stack: Subtable | null = null;
  /** Where the next field goes, in the whole table (ACPICA's AslGbl_CurrentTableOffset). */
  tableOffset = 0;
  private labels: Field[] = [];
  /**
   * The subtables' bytes, in the order they were made: one after the
   * other in iasl's memory, where its handlers read and write a table's
   * fields past the end of the subtable they have (see `flat`).
   */
  private chain: Subtable[] = [];
  /** What the last expression came to: kept when one fails, as dtparser.y keeps it. */
  private lastResult: U64 = ZERO;
  signature = "";
  readonly warnings: AslWarning[] = [];

  /** The errors, in the order they were found: iasl goes on past them, and so does this. */
  readonly errors: AslError[] = [];

  /** An error at `field` (its value, or its name), or with none. */
  error(
    id: Msg,
    field: Field | null,
    extra: string | null,
    atName = false,
  ): void {
    const main = MESSAGES[id] ?? "";
    // iasl puts what's extra in parentheses only where it gives a line.
    const reason =
      extra === null
        ? main
        : main === ""
          ? extra
          : field === null
            ? `${main} ${extra}`
            : `${main} (${extra})`;
    this.errors.push(
      new AslError(
        reason,
        field?.line ?? 0,
        field === null ? 0 : atName ? field.nameColumn : field.column,
      ),
    );
  }

  /**
   * The error to report: the first by line, as iasl lists them, of those
   * that have one. Null if there's none.
   */
  firstError(): AslError | null {
    let first: AslError | null = null;
    for (const e of this.errors) {
      if (
        first === null ||
        (e.line !== 0 && (first.line === 0 || e.line < first.line))
      )
        first = e;
    }
    return first;
  }

  warning(id: number, field: Field | null, reason: string): void {
    this.warnings.push({
      level: "warning",
      id,
      reason,
      line: field?.line ?? 0,
      column: field?.column ?? 0,
      file: null,
    });
  }

  // Subtables (dtsubtable.c).

  insert(parent: Subtable, sub: Subtable): void {
    sub.peer = null;
    sub.parent = parent;
    if (parent.child === null) parent.child = sub;
    else {
      let c = parent.child;
      while (c.peer !== null) c = c.peer;
      c.peer = sub;
    }
  }

  push(sub: Subtable): void {
    sub.stackNext = this.stack;
    this.stack = sub;
  }

  pop(): void {
    if (this.stack !== null) this.stack = this.stack.stackNext;
  }

  peek(): Subtable {
    if (this.stack === null) throw new Error("no subtable to add to");
    return this.stack;
  }

  /** A new subtable, `length` bytes of zeros. */
  private allocated = 0;
  /** How many lines the source has: where iasl's scanner is, after it, for errors of no field's. */
  lines = 0;

  /**
   * Counts `length` bytes as allocated, or ends the compilation where
   * that's more than it may have, as iasl's allocator ends it.
   */
  reserve(length: number): void {
    this.allocated += length;
    if (this.allocated > ALLOCATION_LIMIT) {
      this.errors.push(
        new AslError(MESSAGES[Msg.MEMORY_ALLOCATION], this.lines, 0),
      );
      throw new Failed(Status.ERROR);
    }
  }

  /** `length` bytes, counted against what may be allocated. */
  allocate(length: number): Uint8Array {
    this.reserve(length);
    return new Uint8Array(length);
  }

  alloc(length: number): Subtable {
    const s = new Subtable(this.allocate(length));
    if (length > 0) this.chain.push(s);
    return s;
  }

  /**
   * How far `to`'s bytes are from `from`'s in iasl's memory, where its
   * allocator lays subtables out one after the other (ACPI_PTR_DIFF of
   * their buffers): the lengths of those made from `from` up to `to`.
   */
  distance(from: Subtable, to: Subtable): number {
    const a = this.chain.indexOf(from);
    const b = this.chain.indexOf(to);
    let d = 0;
    for (let i = Math.min(a, b); i < Math.max(a, b); i++)
      d += this.chain[i].length;
    return b < a ? -d : d;
  }

  /** A subtable of these bytes. */
  create(bytes: Uint8Array): Subtable {
    const s = this.alloc(bytes.length);
    s.buf.set(bytes);
    return s;
  }

  /**
   * Where the byte `offset` bytes from the start of `sub` is: in it, or
   * in one made before or after it. iasl reads and writes a table's
   * fields through a pointer to the subtable it has, as if the rest of
   * the table were after it, and they are, as its allocator lays them
   * out. Null where there's no such byte.
   */
  private flat(sub: Subtable, offset: number): [Uint8Array, number] | null {
    let i = this.chain.indexOf(sub);
    if (i < 0) return null;
    while (offset < 0 && i > 0) offset += this.chain[--i].length;
    while (offset >= 0 && i < this.chain.length) {
      const b = this.chain[i].buf;
      if (offset < b.length) return [b, offset];
      offset -= b.length;
      i++;
    }
    return null;
  }

  /** The unsigned little-endian integer of `size` bytes (up to 4) at `offset` from `sub`'s start. */
  read(sub: Subtable, offset: number, size: number): number {
    let v = 0;
    for (let k = 0; k < size; k++) {
      const at = this.flat(sub, offset + k);
      v += (at === null ? 0 : at[0][at[1]]) * 2 ** (8 * k);
    }
    return v;
  }

  /** Writes `value`'s low `size` bytes at `offset` from `sub`'s start. */
  write(sub: Subtable, offset: number, size: number, value: number): void {
    for (let k = 0; k < size; k++) {
      const at = this.flat(sub, offset + k);
      if (at !== null) at[0][at[1]] = Math.floor(value / 2 ** (8 * k)) & 0xff;
    }
  }

  /** How long a subtable of these fields is (DtGetSubtableLength); -1 if there aren't enough. */
  private subtableLength(field: Field | null, info: readonly Info[]): number {
    let length = 0;
    for (const i of info) {
      if (field === null) return this.missing(i);
      length += this.fieldLength(field, i);
      const step =
        i[0] === Dmt.GAS
          ? 5
          : i[0] === Dmt.HESTNTFY
            ? 9
            : i[0] === Dmt.IORTMEM
              ? 10
              : 1;
      for (let k = 0; k < step; k++) {
        if (field === null) return this.missing(i);
        field = field.next;
      }
    }
    return length;
  }

  private missing(i: Info): number {
    this.error(
      Msg.COMPILER_INTERNAL,
      null,
      `Found NULL field - Field name "${i[2]}" needed`,
    );
    return -1;
  }

  /** How many bytes a field takes (DtGetFieldLength). */
  fieldLength(field: Field | null, info: Info): number {
    switch (info[0]) {
      case Dmt.UINT8:
      case Dmt.CHKSUM:
      case Dmt.SPACEID:
      case Dmt.ACCWIDTH:
      case Dmt.CEDT:
      case Dmt.IVRS:
      case Dmt.IVRS_DE:
      case Dmt.GTDT:
      case Dmt.MADT:
      case Dmt.MPAM_LOCATOR:
      case Dmt.PCCT:
      case Dmt.PMTT:
      case Dmt.PPTT:
      case Dmt.RGRT:
      case Dmt.SDEV:
      case Dmt.SRAT:
      case Dmt.AEST:
      case Dmt.AEST_RES:
      case Dmt.AEST_XFACE:
      case Dmt.AEST_XRUPT:
      case Dmt.ASF:
      case Dmt.CDAT:
      case Dmt.HESTNTYP:
      case Dmt.FADTPM:
      case Dmt.EINJACT:
      case Dmt.EINJINST:
      case Dmt.ERSTACT:
      case Dmt.ERSTINST:
      case Dmt.DMAR_SCOPE:
      case Dmt.IOVTDEV:
      case Dmt.VIOT:
        return 1;
      case Dmt.ASPT:
      case Dmt.UINT16:
      case Dmt.DMAR:
      case Dmt.ERDT:
      case Dmt.HEST:
      case Dmt.HMAT:
      case Dmt.IOVT:
      case Dmt.NFIT:
      case Dmt.PCI_PATH:
      case Dmt.PHAT:
      case Dmt.RHCT:
        return 2;
      case Dmt.UINT24:
        return 3;
      case Dmt.UINT32:
      case Dmt.AEST_CACHE:
      case Dmt.AEST_GIC:
      case Dmt.NAME4:
      case Dmt.SIG:
      case Dmt.LPIT:
      case Dmt.TPM2:
        return 4;
      case Dmt.UINT40:
        return 5;
      case Dmt.UINT48:
      case Dmt.NAME6:
        return 6;
      case Dmt.UINT56:
      case Dmt.BUF7:
        return 7;
      case Dmt.UINT64:
      case Dmt.NAME8:
        return 8;
      case Dmt.STRING:
      case Dmt.IVRS_UNTERMINATED_STRING:
        if (field === null) return this.expected(info);
        return field.value.length + (info[0] === Dmt.STRING ? 1 : 0);
      case Dmt.GAS:
        return 12;
      case Dmt.HESTNTFY:
        return 28;
      case Dmt.IORTMEM:
        return 8;
      case Dmt.BUFFER:
      case Dmt.RAW_BUFFER:
      case Dmt.PMTT_VENDOR:
        if (field === null) return this.expected(info);
        return bufferLength(field.value);
      case Dmt.BUF10:
        return 10;
      case Dmt.BUF11:
        return 11;
      case Dmt.BUF12:
        return 12;
      case Dmt.BUF16:
      case Dmt.UUID:
        return 16;
      case Dmt.BUF18:
        return 18;
      case Dmt.BUF24:
        return 24;
      case Dmt.BUF26:
        return 26;
      case Dmt.BUF32:
        return 32;
      case Dmt.BUF112:
        return 112;
      case Dmt.BUF128:
        return 128;
      case Dmt.UNICODE:
      case Dmt.WPBT_UNICODE:
        return ((field?.value.length ?? 0) + 1) * 2;
      default:
        if (info[0] <= Dmt.FLAGS16_16 || info[0] === Dmt.LABEL) return 0;
        this.error(Msg.COMPILER_INTERNAL, field, "Invalid table opcode");
        return 0;
    }
  }

  private expected(info: Info): number {
    this.error(Msg.COMPILER_INTERNAL, null, `Expected "${info[2]}"`);
    return 0;
  }

  /**
   * One subtable, of `info`'s fields, from `cursor`'s on (DtCompileTable):
   * null where it's optional and isn't there.
   */
  table(
    cursor: Cursor,
    info: readonly Info[],
  ): { status: Status; sub: Subtable | null } {
    if (cursor.f === null) return { status: Status.END_OF_TABLE, sub: null };
    if (
      info.length > 0 &&
      info[0][3] & DtFlag.OPTIONAL &&
      cursor.f.name !== info[0][2]
    )
      return { status: Status.OK, sub: null };
    const length = this.subtableLength(cursor.f, info);
    if (length < 0) return { status: Status.ERROR, sub: null };
    const sub = this.alloc(length);
    let field: Field | null = cursor.f;
    let at = 0;
    let flagAt = -1;
    let flagOffset = 0;
    for (const i of info) {
      if (field === null) {
        this.missing(i);
        return { status: Status.ERROR, sub: null };
      }
      field.tableOffset = this.tableOffset;
      const fieldLength = this.fieldLength(field, i);
      this.tableOffset += fieldLength;
      const type = fieldType(i);
      if (type !== FieldType.INLINE_SUBTABLE && i[2] !== field.name) {
        this.error(
          Msg.INVALID_LABEL,
          field,
          `found "${field.name}" expected "${i[2]}"`,
        );
      }
      switch (type) {
        case FieldType.FLAGS_INTEGER:
          field = field.next;
          cursor.f = field;
          flagAt = at;
          flagOffset = i[1];
          break;
        case FieldType.FLAG:
          if (flagAt >= 0) {
            flagAt += i[1] - flagOffset;
            flagOffset = i[1];
            this.flag(sub.buf, flagAt, field, i);
          }
          field = field.next;
          cursor.f = field;
          break;
        case FieldType.INLINE_SUBTABLE: {
          cursor.f = field;
          const inner =
            i[0] === Dmt.GAS
              ? INFO.Gas
              : i[0] === Dmt.HESTNTFY
                ? INFO.HestNotify
                : INFO.IortAcc;
          const r = this.table(cursor, inner);
          if (r.status !== Status.OK || r.sub === null)
            return {
              status: r.status === Status.OK ? Status.ERROR : r.status,
              sub: null,
            };
          setLength(r.sub);
          sub.buf.set(r.sub.buf.subarray(0, fieldLength), at);
          field = cursor.f;
          break;
        }
        case FieldType.LABEL:
          field = field.next;
          break;
        default:
          this.field(sub.buf, at, field, fieldLength, type, i[3]);
          field = field.next;
          if (i[3] & DtFlag.LENGTH) {
            sub.lengthAt = at;
            sub.lengthSize = fieldLength;
          }
      }
      at += fieldLength;
    }
    cursor.f = field;
    return { status: Status.OK, sub };
  }

  /** One field's value into `buf` at `at` (DtCompileOneField). */
  field(
    buf: Uint8Array,
    at: number,
    field: Field,
    length: number,
    type: FieldType,
    flags: number,
  ): void {
    switch (type) {
      case FieldType.INTEGER:
        this.integer(buf, at, field, length, flags);
        break;
      case FieldType.STRING:
        this.string(buf, at, field, length);
        break;
      case FieldType.UUID:
        if (UUID.test(field.value)) {
          buf.set(uuid(field.value), at);
          break;
        }
        this.error(Msg.INVALID_UUID, field, field.value, true);
        this.buffer(buf, at, field.value, field, length);
        break;
      case FieldType.BUFFER:
        this.buffer(buf, at, field.value, field, length);
        break;
      case FieldType.UNICODE:
        for (let k = 0; k <= field.value.length; k++) {
          // A char, signed, to 16 bits: what's past ASCII is 0xFFxx, as in iasl.
          const c =
            k < field.value.length ? field.value.charCodeAt(k) & 0xff : 0;
          const w = c & 0x80 ? 0xff00 | c : c;
          if (at + 2 * k + 1 < buf.length) {
            buf[at + 2 * k] = w & 0xff;
            buf[at + 2 * k + 1] = w >>> 8;
          }
        }
        break;
      case FieldType.DEVICE_PATH:
        break;
      default:
        this.error(Msg.COMPILER_INTERNAL, field, "Invalid field type");
    }
  }

  private string(
    buf: Uint8Array,
    at: number,
    field: Field,
    length: number,
  ): void {
    let n = field.value.length;
    if (n > length) {
      this.error(
        Msg.STRING_LENGTH,
        field,
        `Maximum ${length} characters, found ${n} characters [${field.value.slice(0, 128)}]`,
      );
      n = length;
    }
    for (let k = 0; k < n; k++) buf[at + k] = field.value.charCodeAt(k) & 0xff;
  }

  /** An integer field (DtCompileInteger). */
  integer(
    buf: Uint8Array,
    at: number,
    field: Field,
    length: number,
    flags: number,
  ): void {
    let v = this.expression(field);
    if (field.name === "Reserved") {
      if (flags & DtFlag.NON_ZERO) {
        if (!(v.hi === 0 && v.lo === 1)) {
          this.error(Msg.RESERVED_FIELD, field, "Must be one, setting to one");
          v = u64(1);
        }
      } else if (!isZero(v)) {
        this.error(Msg.RESERVED_FIELD, field, "Must be zero, setting to zero");
        v = ZERO;
      }
    } else if (flags & DtFlag.NON_ZERO && isZero(v)) {
      this.error(Msg.ZERO_VALUE, field, null);
    }
    if (length < 8 && !isZero(shr(v, length * 8))) {
      this.error(
        Msg.INTEGER_SIZE,
        field,
        `${hex(v.hi, 8)}${hex(v.lo, 8)} - max ${length} bytes`,
      );
    }
    buf.set(toBytes(v, length), at);
  }

  /** A list of hex bytes (DtCompileBuffer): how many fewer there were than `length`. */
  buffer(
    buf: Uint8Array,
    at: number,
    text: string,
    field: Field,
    length: number,
  ): number {
    const items = normalizeBuffer(text);
    const count = items.length;
    const all = items.join(" ");
    if (count !== length) {
      this.error(
        Msg.BUFFER_LIST,
        field,
        `Found ${count} values, must match expected count: ${length}`,
      );
      return length - count;
    }
    // Each item is taken to be two digits and a space, as iasl takes it.
    for (let k = 0; k < count; k++) {
      const rest = all.slice(3 * k);
      const byte = rest.slice(0, 2);
      if (
        (rest.length > 2 && rest[2] !== " ") ||
        !/^[0-9A-Fa-f]{2}$/.test(byte)
      ) {
        this.error(Msg.BUFFER_ELEMENT, field, rest);
        return length - count;
      }
      buf[at + k] = parseInt(byte, 16);
    }
    return length - count;
  }

  /** A flag's bits (DtCompileFlag). */
  private flag(buf: Uint8Array, at: number, field: Field, info: Info): void {
    let v = hexValue(field.value);
    const [position, bits] = FLAG_BITS[info[0]];
    if (bits < 64 && !isZero(shr(v, bits))) {
      this.error(Msg.FLAG_VALUE, field, `Maximum ${bits} bit`);
      v = ZERO;
    }
    // Into the byte only, as ACPICA's *Buffer |= (UINT8) does.
    buf[at] |= shl(v, position).lo & 0xff;
  }

  // Expressions (dtexpress.c, dtparser.y).

  /** An integer field's value: an expression of hex numbers and labels. */
  expression(field: Field): U64 {
    const tokens = exprTokens(field.value);
    let p = 0;
    let failed = false;
    const syntax = (): U64 => {
      if (!failed) this.error(Msg.SYNTAX, field, "syntax error");
      failed = true;
      return ZERO;
    };
    const primary = (): U64 => {
      const t = tokens[p];
      if (t.k === "num") {
        p++;
        return hexValue(t.text);
      }
      if (t.k === "label") {
        p++;
        return this.label(t.text, field);
      }
      if (t.k === "op" && (t.text === "!" || t.text === "~")) {
        p++;
        const v = primary();
        return t.text === "~" ? not(v) : u64(isZero(v) ? 1 : 0);
      }
      if (t.k === "op" && t.text === "(") {
        p++;
        const v = binary(1);
        if (tokens[p].k !== "op" || tokens[p].text !== ")") return syntax();
        p++;
        return v;
      }
      return syntax();
    };
    const binary = (min: number): U64 => {
      let left = primary();
      for (;;) {
        if (failed) return ZERO;
        const t = tokens[p];
        const prec = t.k === "op" ? PRECEDENCE[t.text] : undefined;
        if (prec === undefined || prec < min) return left;
        p++;
        const right = binary(prec + 1);
        if (failed) return ZERO;
        left = this.operate(left, t.text, right, field);
      }
    };
    const v = binary(1);
    if (!failed && tokens[p].k !== "eof") syntax();
    if (failed) return this.lastResult;
    this.lastResult = v;
    return v;
  }

  private operate(a: U64, op: string, b: U64, field: Field): U64 {
    const bool = (x: boolean) => u64(x ? 1 : 0);
    switch (op) {
      case "*":
        return mul(a, b);
      case "/":
      case "%":
        if (isZero(b)) {
          this.error(Msg.DIVIDE_BY_ZERO, field, null);
          return ZERO;
        }
        return op === "/" ? div(a, b) : mod(a, b);
      case "+":
        return add(a, b);
      case "-":
        return sub(a, b);
      case ">>":
        return shr(a, b.hi === 0 ? b.lo & 63 : 64);
      case "<<":
        return shl(a, b.hi === 0 ? b.lo & 63 : 64);
      case "<":
        return bool(cmp(a, b) < 0);
      case ">":
        return bool(cmp(a, b) > 0);
      case "<=":
        return bool(cmp(a, b) <= 0);
      case ">=":
        return bool(cmp(a, b) >= 0);
      case "==":
        return bool(cmp(a, b) === 0);
      case "!=":
        return bool(cmp(a, b) !== 0);
      case "&":
        return and(a, b);
      case "^":
        return xor(a, b);
      case "|":
        return or(a, b);
      case "&&":
        return bool(!isZero(a) && !isZero(b));
      default:
        return bool(!isZero(a) || !isZero(b));
    }
  }

  private label(text: string, field: Field): U64 {
    const name = text.slice(1);
    const l = this.labels.find((f) => f.value === name);
    if (l === undefined) {
      this.error(Msg.UNKNOWN_LABEL, field, text);
      return ZERO;
    }
    return u64(l.tableOffset);
  }

  /**
   * Whether an IVRS _HID or _CID is an integer: what it is as a string
   * (UtIsIdInteger) unless its first three characters are letters; then
   * it's compiled as one, as iasl compiles it, for its errors.
   */
  ivrsIdIsInteger(field: Field | null): boolean {
    if (field === null) return false;
    const b = new Uint8Array(16);
    this.field(b, 0, field, 16, FieldType.STRING, 0);
    const isInteger = !/^[A-Za-z]{3}/.test(field.value);
    if (isInteger) this.field(b, 0, field, 8, FieldType.INTEGER, 0);
    return isInteger;
  }

  /** The labels among generic fields, and where they'll be (DtDetectAllLabels). */
  private detectLabels(first: Field | null): void {
    let offset = this.tableOffset;
    for (let f = first; f !== null; f = f.next) {
      const info = genericInfo(f.name);
      if (info === undefined) continue;
      f.tableOffset = offset;
      offset += this.fieldLength(f, info[0]);
      if (info[0][0] === Dmt.LABEL) this.labels.unshift(f);
    }
  }

  /** Fields compiled by what their names say they are (DtCompileGeneric), up to one named `stop`. */
  generic(cursor: Cursor, stop: string | null = null): number {
    const parent = this.peek();
    this.detectLabels(cursor.f);
    let length = 0;
    while (cursor.f !== null) {
      if (stop !== null && cursor.f.name === stop) break;
      const info = genericInfo(cursor.f.name);
      if (info === undefined) {
        this.error(
          Msg.INVALID_FIELD_NAME,
          cursor.f,
          `Generic data type "${cursor.f.name}" not found`,
          true,
        );
        cursor.f = cursor.f.next;
        continue;
      }
      const r = this.table(cursor, info);
      if (r.status === Status.OK && r.sub !== null) {
        this.insert(parent, r.sub);
        length += r.sub.length;
      } else cursor.f = cursor.f?.next ?? null;
    }
    return length;
  }

  // The whole table (dtutils.c).

  /** Each subtable's length field: its length and its descendants' (DtSetTableLength). */
  setTableLength(): void {
    const total = (s: Subtable): number => {
      let n = s.length;
      for (let c = s.child; c !== null; c = c.peer) n += total(c);
      s.totalLength = n;
      setLength(s);
      return n;
    };
    if (this.root !== null) total(this.root);
  }

  /** The table's bytes: each subtable's, depth first. */
  bytes(): Uint8Array {
    const parts: Uint8Array[] = [];
    const walk = (s: Subtable) => {
      parts.push(s.buf);
      for (let c = s.child; c !== null; c = c.peer) walk(c);
    };
    if (this.root !== null) walk(this.root);
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }

  /** The checksum at `at` in `sub`'s bytes, of the whole table (DtSetTableChecksum). */
  setChecksum(sub: Subtable, at: number): void {
    let sum = 0;
    for (const b of this.bytes()) sum += b;
    sum = (sum - sub.buf[at]) & 0xff;
    sub.buf[at] = (0x100 - sum) & 0xff;
  }
}

const UUID =
  /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

/** A flag opcode's bit position and width. */
const FLAG_BITS: Record<number, [number, number]> = {
  [Dmt.FLAG0]: [0, 1],
  [Dmt.FLAG1]: [1, 1],
  [Dmt.FLAG2]: [2, 1],
  [Dmt.FLAG3]: [3, 1],
  [Dmt.FLAG4]: [4, 1],
  [Dmt.FLAG5]: [5, 1],
  [Dmt.FLAG6]: [6, 1],
  [Dmt.FLAG7]: [7, 1],
  [Dmt.FLAGS0]: [0, 2],
  [Dmt.FLAGS1]: [1, 2],
  [Dmt.FLAGS2]: [2, 2],
  [Dmt.FLAGS8_2]: [2, 8],
  [Dmt.FLAGS4]: [4, 2],
  [Dmt.FLAGS4_0]: [0, 4],
  [Dmt.FLAGS4_4]: [4, 4],
  [Dmt.FLAGS4_8]: [8, 4],
  [Dmt.FLAGS4_12]: [12, 4],
  [Dmt.FLAGS16_16]: [16, 16],
};

function fieldType(info: Info): FieldType {
  if (info[3] & DtFlag.FLAG) return FieldType.FLAGS_INTEGER;
  const op = info[0];
  if (op <= Dmt.FLAGS16_16) return FieldType.FLAG;
  switch (op) {
    case Dmt.NAME4:
    case Dmt.SIG:
    case Dmt.NAME6:
    case Dmt.NAME8:
    case Dmt.STRING:
    case Dmt.IVRS_UNTERMINATED_STRING:
      return FieldType.STRING;
    case Dmt.BUFFER:
    case Dmt.RAW_BUFFER:
    case Dmt.BUF7:
    case Dmt.BUF10:
    case Dmt.BUF11:
    case Dmt.BUF12:
    case Dmt.BUF16:
    case Dmt.BUF18:
    case Dmt.BUF24:
    case Dmt.BUF26:
    case Dmt.BUF32:
    case Dmt.BUF112:
    case Dmt.BUF128:
    case Dmt.PCI_PATH:
    case Dmt.PMTT_VENDOR:
      return FieldType.BUFFER;
    case Dmt.GAS:
    case Dmt.HESTNTFY:
    case Dmt.IORTMEM:
      return FieldType.INLINE_SUBTABLE;
    case Dmt.UNICODE:
    case Dmt.WPBT_UNICODE:
      return FieldType.UNICODE;
    case Dmt.UUID:
      return FieldType.UUID;
    case Dmt.DEVICE_PATH:
      return FieldType.DEVICE_PATH;
    case Dmt.LABEL:
      return FieldType.LABEL;
    default:
      return FieldType.INTEGER;
  }
}

/** A subtable's length field, set to its length with its descendants'. */
function setLength(s: Subtable): void {
  if (s.lengthAt < 0) return;
  for (let k = 0; k < s.lengthSize; k++) {
    s.buf[s.lengthAt + k] = k < 4 ? (s.totalLength >>> (8 * k)) & 0xff : 0;
  }
}

/** How many bytes a buffer's text has (DtGetBufferLength): one more than its runs of spaces. */
function bufferLength(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === " ") {
      n++;
      while (s[i] === " ") i++;
    }
  }
  return n + 1;
}

/** A buffer's items, split at brackets, spaces and commas (DtNormalizeBuffer); one, empty, at least. */
function normalizeBuffer(s: string): string[] {
  const items = s.split(/[[\] ,]+/).filter((x) => x !== "");
  return items.length === 0 ? [""] : items;
}

function hex(n: number, digits: number): string {
  return (n >>> 0).toString(16).toUpperCase().padStart(digits, "0");
}
