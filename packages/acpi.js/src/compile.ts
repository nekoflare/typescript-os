// ASL to AML: compile() turns a DefinitionBlock's source into the table
// iasl makes of it. Both ASL 1.0's forms (Store (a, b), Add (a, b, c)) and
// ASL 2.0's operators (a = b + c, x[i], n++) are taken, and what iasl does
// besides encoding is done as iasl does it: a Switch becomes a While of
// Ifs on a temporary name (_T_0, ...) and makes its method Serialized,
// Externals are put in an If (Zero) at the start, a method's only if it's
// called (with as many arguments as its first call has), and constant
// expressions are folded and 0, 1 and Ones written as Zero, One and Ones
// unless `optimize` is false (iasl's -of and -oi).
//
// A DSDT's names are shortened as iasl shortens them, where the
// namespace's search finds the same object (unless optimizeNames is
// false, iasl's -on). iasl's checks of names, arguments, locals, constant
// expressions and reserved names (predefined.ts) are made, unless forced;
// its checks of operands' types and its warnings aren't: what compiles is
// what iasl would compile, but not everything iasl refuses is refused.
import {
  BTYPE_ANY,
  BTYPE_BUFFER,
  BTYPE_INTEGER,
  BTYPE_PACKAGE,
  BTYPE_STRING,
  KEYWORDS,
  argBtype,
  etypeBtype,
  formatBtype,
  nameEtype,
} from "./btypes.js";
import {
  AslError,
  Parser,
  type Pos,
  type Term,
  braceLines,
  byLine,
  fail,
  termEnds,
  termStart,
} from "./aslparse.js";
import type { AslSpan, AslTermSpan } from "./asl.js";
import { compileDataTable } from "./dttables.js";
import { parseSyntax } from "./aslsyntax.js";
import {
  type IncludeReader,
  type Origin,
  needsPreprocessing,
  preprocess,
} from "./aslpre.js";
import {
  descriptorName,
  descriptorTags,
  resourceDescriptor,
  type ResourceContext,
  checkDescriptor,
  type Tag,
} from "./compileres.js";
import {
  type Element,
  ROOT_ONLY,
  checkId,
  checkPredefined,
  isEventMethod,
  predefined,
} from "./predefined.js";
import {
  U64,
  ONES,
  ZERO,
  add,
  and,
  cmp,
  div,
  eq,
  isZero,
  mod,
  mul,
  not,
  or,
  shl,
  shr,
  sub,
  u64,
  xor,
} from "./u64.js";

export { AslError };

/** One of iasl's warnings or remarks: its level, its number and its message. */
export type AslWarning = {
  level: "warning" | "remark";
  /** iasl's number for it (3168 for a Processor, ...). */
  id: number;
  /** What it says, without where. */
  reason: string;
  line: number;
  column: number;
  /** The file it's in, where it's an included one. */
  file: string | null;
};

/** What compile() is given besides the source. */
export type CompileOptions = {
  /** Fold constant expressions, and write 0, 1 and Ones as Zero, One and Ones, as iasl does unless told not to (-of, -oi). Default true. */
  optimize?: boolean;
  /**
   * Shorten names in a DSDT as iasl does (`\_SB.PCI0.DEV0` to `DEV0` or
   * `^DEV0` where that finds the same object); false is iasl's -on.
   * Default: `optimize`.
   */
  optimizeNames?: boolean;
  /**
   * Compile what iasl's checks refuse (a name that doesn't exist, a
   * method's call with as many arguments as it doesn't take, a name
   * declared twice, a local read before it's set), as iasl's -f does.
   * Default false.
   */
  force?: boolean;
  /**
   * Given iasl's warnings and remarks (those it makes), by line, once the
   * compilation is over, whether it succeeded or not.
   */
  warn?: (warning: AslWarning) => void;
  /** The table's compiler ID: 4 characters. Default "ACJS". */
  creatorId?: string;
  /** The table's compiler revision. Default 1. */
  creatorRevision?: number;
  /**
   * Reads what #include, #includebuffer and Include name: their path as
   * written, and the file that names it (null for the source itself). A
   * string is the file's text; null, that there's none. Without it,
   * including is an error.
   */
  include?: IncludeReader;
  /** Names #defined before the source starts, as iasl's -D defines them. */
  defines?: Record<string, string>;
};

type Bytes = number[];

const ACCESS = [
  "anyacc",
  "byteacc",
  "wordacc",
  "dwordacc",
  "qwordacc",
  "bufferacc",
];
const UPDATE = ["preserve", "writeasones", "writeaszeros"];
/** An access type's width in bytes, as iasl takes it for its checks. */
const ACCESS_BYTES = [1, 1, 2, 4, 8, 1];

const SPACES: Record<string, number> = {
  systemmemory: 0,
  systemio: 1,
  pci_config: 2,
  embeddedcontrol: 3,
  smbus: 4,
  systemcmos: 5,
  pcibartarget: 6,
  ipmi: 7,
  generalpurposeio: 8,
  genericserialbus: 9,
  pcc: 0x0a,
  platformrtmechanism: 0x0b,
  ffixedhw: 0x7f,
};
const OBJECT_TYPES = [
  "unknownobj",
  "intobj",
  "strobj",
  "buffobj",
  "pkgobj",
  "fieldunitobj",
  "deviceobj",
  "eventobj",
  "methodobj",
  "mutexobj",
  "opregionobj",
  "powerresobj",
  "processorobj",
  "thermalzoneobj",
  "bufffieldobj",
  "ddbhandleobj",
];
const MATCH = ["mtr", "meq", "mle", "mlt", "mge", "mgt"];
const ATTRIBS: Record<string, number> = {
  attribquick: 0x02,
  attribsendreceive: 0x04,
  attribbyte: 0x06,
  attribword: 0x08,
  attribblock: 0x0a,
  attribprocesscall: 0x0c,
  attribblockprocesscall: 0x0d,
};
const EXTENDED_ATTRIBS: Record<string, number> = {
  attribbytes: 0x0b,
  attribrawbytes: 0x0e,
  attribrawprocessbytes: 0x0f,
};

/** Operators of one operand and a target, two and a target, two: their opcodes. */
const UNARY_TARGET: Record<string, Bytes> = {
  not: [0x80],
  findsetleftbit: [0x81],
  findsetrightbit: [0x82],
  tobuffer: [0x96],
  todecimalstring: [0x97],
  tohexstring: [0x98],
  tointeger: [0x99],
  frombcd: [0x5b, 0x28],
  tobcd: [0x5b, 0x29],
};
const BINARY_TARGET: Record<string, Bytes> = {
  add: [0x72],
  concatenate: [0x73],
  subtract: [0x74],
  multiply: [0x77],
  shiftleft: [0x79],
  shiftright: [0x7a],
  and: [0x7b],
  nand: [0x7c],
  or: [0x7d],
  nor: [0x7e],
  xor: [0x7f],
  concatenaterestemplate: [0x84],
  mod: [0x85],
  index: [0x88],
};
const BINARY: Record<string, Bytes> = {
  land: [0x90],
  lor: [0x91],
  lequal: [0x93],
  lgreater: [0x94],
  lless: [0x95],
  lnotequal: [0x92, 0x93],
  llessequal: [0x92, 0x94],
  lgreaterequal: [0x92, 0x95],
};
const CREATE_FIELD: Record<string, number> = {
  createdwordfield: 0x8a,
  createwordfield: 0x8b,
  createbytefield: 0x8c,
  createbitfield: 0x8d,
  createqwordfield: 0x8f,
};

/** The width of the field each Create*Field makes, in bits. */
const CREATE_FIELD_BITS: Record<string, number> = {
  createbitfield: 1,
  createbytefield: 8,
  createwordfield: 16,
  createdwordfield: 32,
  createqwordfield: 64,
};

/** ASL 2.0's operators, as the ASL 1.0 operators they are. */
const OPERATORS: Record<string, string> = {
  "+": "Add",
  "-": "Subtract",
  "*": "Multiply",
  "/": "Divide",
  "%": "Mod",
  "<<": "ShiftLeft",
  ">>": "ShiftRight",
  "&": "And",
  "|": "Or",
  "^": "XOr",
  "==": "LEqual",
  "!=": "LNotEqual",
  "<": "LLess",
  ">": "LGreater",
  "<=": "LLessEqual",
  ">=": "LGreaterEqual",
  "&&": "LAnd",
  "||": "LOr",
};
/** The operators `a = op (...)` gives its target to, as iasl does (TrCreateAssignmentOp): where their target is. */
const ASSIGNABLE: Record<string, number> = {
  add: 2,
  and: 2,
  divide: 3,
  index: 2,
  mod: 2,
  multiply: 2,
  not: 1,
  or: 2,
  shiftleft: 2,
  shiftright: 2,
  subtract: 2,
  xor: 2,
};

const lower = (s: string): string => s.toLowerCase();

/** What declare() walks into itself, scopes and blocks; it looks for templates in the rest. */
const BLOCKS = new Set([
  "definitionblock",
  "scope",
  "device",
  "thermalzone",
  "processor",
  "powerresource",
  "method",
  "if",
  "elseif",
  "else",
  "while",
  "switch",
  "case",
  "default",
  "field",
  "indexfield",
  "bankfield",
]);

/** Appends `more` to `out` (not by push's spread, which a large table overflows the stack with). */
function append(out: number[], more: ArrayLike<number>): void {
  for (let i = 0; i < more.length; i++) out.push(more[i]);
}

/** A list's statements' spans and their terms', relative to its bytes. */
type Mapped = { spans: AslSpan[]; terms: AslTermSpan[] };

/** A term compiled: the source's, its bytes, and the terms compiled for it. */
type TermRec = { t: Term; bytes: Bytes; kids: TermRec[] };

/** Where `part` is first in `b`, from `from` on and ending by `limit`; -1 if it isn't. */
function indexIn(b: Bytes, part: Bytes, from: number, limit: number): number {
  outer: for (let o = from; o + part.length <= limit; o++) {
    for (let i = 0; i < part.length; i++)
      if (b[o + i] !== part[i]) continue outer;
    return o;
  }
  return -1;
}

/** Where `part` is last in `b`, starting at `from` or before; -1 if it isn't. */
function lastIndexIn(b: Bytes, part: Bytes, from: number): number {
  outer: for (let o = Math.min(from, b.length - part.length); o >= 0; o--) {
    for (let i = 0; i < part.length; i++)
      if (b[o + i] !== part[i]) continue outer;
    return o;
  }
  return -1;
}

/** Where what a PkgLength at `at` measures ends. */
function pkgEndAt(b: Bytes, at: number): number {
  const lead = b[at];
  const n = lead >> 6;
  let v = n === 0 ? lead & 0x3f : lead & 0x0f;
  for (let i = 1; i <= n; i++) v += b[at + i] * 2 ** (4 + 8 * (i - 1));
  return at + v;
}

/** The line a statement starts on. */
function firstLine(t: Term): number {
  return termStart(t).line;
}

/** The line after a statement's last, as the parser saw it, from 0: the line of its end, from 1. */
function afterLast(t: Term): number {
  return Math.max(termEnds.get(t)?.line ?? t.at.line, firstLine(t));
}

/** The bytes of a PkgLength of `value`, its own bytes not counted, in `n` bytes. */
function lengthBytes(value: number, n: number): Bytes {
  if (n === 1) return [value];
  const out = [((n - 1) << 6) | (value & 0x0f)];
  for (let i = 1; i < n; i++) out.push((value >>> (4 + 8 * (i - 1))) & 0xff);
  return out;
}

/** How many bytes iasl gives a PkgLength of `value` (CgGetPackageLenByteCount). */
function lengthSize(value: number, at: Pos): number {
  if (value <= 0x3f - 1) return 1;
  if (value <= 0xfff - 2) return 2;
  if (value <= 0xfffff - 3) return 3;
  if (value <= 0xfffffff - 4) return 4;
  return fail(at, "Package length too long to encode");
}

/** A PkgLength and what it measures. */
function pkg(content: Bytes, at: Pos): Bytes {
  const n = lengthSize(content.length, at);
  return [...lengthBytes(content.length + n, n), ...content];
}

/** A field's width, as a PkgLength. */
function fieldLength(bits: number, at: Pos): Bytes {
  return lengthBytes(bits, lengthSize(bits, at));
}

const isId = (t: Term | null, ...names: string[]): boolean =>
  t !== null && t.k === "id" && names.includes(lower(t.name));

/** A name's ASL as its parts: root, parent prefixes, segments (padded, upper case). */
type Path = { root: boolean; up: number; segs: string[] };

function parsePath(text: string, at: Pos): Path {
  let i = 0;
  const p: Path = { root: false, up: 0, segs: [] };
  if (text[0] === "\\") {
    p.root = true;
    i = 1;
  } else {
    while (text[i] === "^") {
      p.up++;
      i++;
    }
  }
  const rest = text.slice(i);
  if (rest === "") {
    if (!p.root && p.up === 0) fail(at, "an empty name");
    return p;
  }
  // A NameSeg alone that's a keyword iasl's lexer has is that keyword,
  // in any case (but IO, DMA, IRQ and For, which its grammar takes as
  // names too): a syntax error there.
  if (!p.root && p.up === 0 && RESERVED_SEGS.has(rest.toUpperCase()))
    fail(at, `${text} is a keyword, not a name`);
  for (const s of rest.split(".")) {
    if (s.length === 0 || s.length > 4 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(s))
      fail(at, `"${text}" isn't a name`);
    p.segs.push(s.toUpperCase().padEnd(4, "_"));
  }
  return p;
}

/** The keywords of iasl's lexer (aslcompiler.l) that a NameSeg could spell. */
const RESERVED_SEGS = new Set(
  (
    "ADD AND ARG0 ARG1 ARG2 ARG3 ARG4 ARG5 ARG6 CASE EDGE ELSE HZ IF IPMI " +
    "KHZ LAND LNOT LOAD LOCK LOR MEQ MGE MGT MHZ MID MLE MLT MOD MTR NAME " +
    "NAND NOOP NOR NOT ONE ONES OR PCC WAIT XOR ZERO"
  ).split(" "),
);

/** The keywords of iasl's lexer (aslcompiler.l, which is case sensitive) that are as short as a NameSeg, as they're spelled. */
const LEXER_KEYWORDS = new Set(
  (
    "Add And Arg0 Arg1 Arg2 Arg3 Arg4 Arg5 Arg6 Case DMA Edge Else For Hz IO " +
    "IPMI IRQ If KHz LAnd LNot LOr Load Lock MEQ MGE MGT MHz MLE MLT MTR Mid " +
    "Mod NAnd NOr Name Noop Not One Ones Or PCC Wait XOr Zero"
  ).split(" "),
);

/** How long a name's AML is, without the NUL of a name of no segments: what iasl compares (strlen). */
function internalLength(p: Path): number {
  const n = p.segs.length;
  return (
    (p.root ? 1 : 0) +
    p.up +
    (n === 0 ? 0 : n === 1 ? 4 : n === 2 ? 9 : 2 + 4 * n)
  );
}

function pathBytes(p: Path): Bytes {
  const out: Bytes = [];
  if (p.root) out.push(0x5c);
  for (let i = 0; i < p.up; i++) out.push(0x5e);
  const seg = (s: string) => {
    for (let i = 0; i < 4; i++) out.push(s.charCodeAt(i));
  };
  if (p.segs.length === 0) out.push(0x00);
  else if (p.segs.length === 1) seg(p.segs[0]);
  else if (p.segs.length === 2) {
    out.push(0x2e);
    seg(p.segs[0]);
    seg(p.segs[1]);
  } else {
    out.push(0x2f, p.segs.length);
    for (const s of p.segs) seg(s);
  }
  return out;
}

/** An object the table declares or defines: whether it's a method, and its External if it's one. */
type Entry = {
  method: boolean;
  /** A method's argument count, where the table defines it. */
  args?: number;
  /** Whether a method the table defines never returns a value (no Return of its has one). */
  noValue?: boolean;
  /** Where the table declares it. */
  at?: Pos;
  /** A Name's value, as written. */
  value?: Term;
  /** Its ACPICA type as iasl's load gives it (an Alias's is its own, a field's a field unit's). */
  etype?: number;
  /** Whether a name in the table refers to it (iasl's ANOBJ_IS_REFERENCED). */
  referenced?: boolean;
  /** A method's body, where the table defines it. */
  body?: (Term | null)[];
  /** Whether it returns a value on some paths and none on others (iasl's OP_METHOD_SOME_NO_RETVAL). */
  someNoValue?: boolean;
  /** Where a method's body ends: iasl knows what it returns once its method analysis is past there. */
  end?: Pos;
  /** Its type, as ACPICA names it (Device, Method, Mutex, Region, ...); "Data" for a Name of an Integer, String or Buffer. */
  type?: string;
  /** Whether the table defines it (after an External of it, too). */
  defined?: boolean;
  /** Its Btype, for iasl's operand type checks (undefined: not known). */
  btype?: number;
  /** An Alias's target, and the scope it's found from. */
  alias?: [Path, string[]];
  external: External | null;
  /** A resource descriptor's name: its tags, by name, in its template. */
  tags?: Map<string, Tag>;
  /** An OperationRegion's space, and its length as iasl keeps it (a
   * literal's low 32 bits, or 0xFFFFFFFF), for its fields' checks. */
  region?: { space: number; length: number };
};

type External = {
  path: string[];
  type: number;
  /** A method's: the arguments its first call gives; -1 until it's called. */
  args: number;
  at: Pos;
  /** The External, and its name. */
  stmt: Term;
  name: Term;
};

/** The method being compiled: its Switches' temporary names. */
/** The Names of Switches' temporaries: a method's, or the table's for those outside one. */
type MethodState = {
  names: Bytes[];
  /** Which locals and arguments have been set, in the text's order (iasl's MtMethodAnalysisWalkBegin); null outside a method. */
  set: boolean[] | null;
  /** The method's NameSeg, whose Returns iasl checks if it's predefined. */
  seg?: string;
  /** Its name as written, as iasl's messages show it. */
  text?: string;
  /**
   * Locals 0-7 and arguments 0-6 as iasl's cross reference sees them
   * (XfNamespaceLocateBegin): set (1) or used (2), and where last.
   */
  uses?: { flags: number; at: Pos | null }[];
  /** The method's path's key. */
  key?: string;
  /** Whether it has created named objects so far, in the text's order (a Switch's temporary is first). */
  createsNamed?: boolean;
  /** Where it's declared, and whether it's Serialized (or a Switch makes it so), as iasl's method analysis has it. */
  at?: Pos;
  serialized?: boolean;
  /** How many arguments it's declared with. */
  args?: number;
};

/** What a name is to the operator it's an operand of: what's read, a target (what's set), or ObjectType's (which may be unset). */
type Role = "read" | "target" | "objecttype";

class Compiler {
  /**
   * The term lists compiled for the statement being compiled, with their
   * statements' spans (relative to the list's bytes), when they're kept.
   */
  private nested: ({ bytes: Bytes } & Mapped)[] | null = null;
  /** The terms compiled for the statement being compiled, outermost first, when spans are kept. */
  private termFrame: TermRec[] | null = null;
  /** The table's statements' and terms' spans, with the source's lines (as preprocessed), if they're wanted. */
  mapped: Mapped | null = null;
  private readonly optimize: boolean;
  /** Whether iasl's checks of names, arguments and locals are made (not with `force`). */
  private readonly check: boolean;
  /** The table's revision: integers are 32 bits below 2. */
  private revision = 2;
  private scope: string[] = [];
  private readonly ns = new Map<string, Entry>();
  private externals: External[] = [];
  private method: MethodState | null = null;
  /** iasl's warnings and remarks, as they're found. */
  private readonly found: AslWarning[] = [];
  /** How many Whiles (and Switches, iasl's Whiles) enclose what's compiled. */
  private loops = 0;
  /** The errors, as they're found: iasl goes on past them, and so does this. */
  readonly errors: AslError[] = [];
  /** Whether the table's being declared (iasl's load) or compiled: its errors come first on a line. */
  private declaring = false;
  /** Where each error comes in iasl's passes, for those on one line. */
  private readonly ranks = new Map<AslError, number>();

  /** An error, kept with its pass. */
  private keep(e: AslError): void {
    this.errors.push(e);
    this.ranks.set(e, this.declaring ? PASS_LOAD : passOf(e.reason));
  }

  /**
   * The errors, by line, and on a line in the order of iasl's passes
   * (CmDoCompile: constants folded, the namespace loaded, names
   * resolved, methods analysed, types checked), and in each in the order
   * they were found.
   */
  sortedErrors(): AslError[] {
    const rank = (e: AslError) => this.ranks.get(e) ?? PASS_XREF;
    // Nor the method analysis's past where it stopped (see warnings).
    const stop = this.methodWalkStop;
    const errors =
      stop === null
        ? this.errors
        : this.errors.filter(
            (e) =>
              (rank(e) !== PASS_METHOD ||
                e.line < stop.line ||
                (e.line === stop.line && e.column <= stop.column)) &&
              this.walkPast(this.afterWalk.get(e)),
          );
    return [...errors].sort((a, b) => rank(a) - rank(b));
  }

  /** Whether e is one of iasl's parse's errors. */
  isSyntaxError(e: AslError): boolean {
    return this.ranks.get(e) === PASS_PARSE;
  }

  /** A syntax error of iasl's parser's, which comes first on its line. */
  syntaxError(e: AslError): void {
    this.errors.push(e);
    this.ranks.set(e, PASS_PARSE);
  }

  /** An error that the compilation goes on past, as iasl does. */
  private report(at: Pos, reason: string): void {
    this.keep(new AslError(reason, at.line, at.column));
  }

  /**
   * What `f` gives, or `fallback` where it fails: its error is kept, and
   * the compilation goes on with the next term, as iasl goes on past it.
   */
  private recover<T>(f: () => T, fallback: T): T {
    const { scope, method, inCondRefOf } = this;
    try {
      return f();
    } catch (e) {
      if (!(e instanceof AslError)) throw e;
      this.keep(e);
      this.scope = scope;
      this.method = method;
      this.inCondRefOf = inCondRefOf;
      return fallback;
    }
  }
  /**
   * Where a local or an argument is first used outside a method: iasl's
   * method analysis (MtMethodAnalysisWalk) stops there, and its warnings
   * of what follows aren't given.
   */
  private methodWalkStop: Pos | null = null;

  /** The warnings, but those iasl's method analysis doesn't get to. */
  get warnings(): AslWarning[] {
    const stop = this.methodWalkStop;
    if (stop === null) return this.found;
    return this.found.filter(
      (w) =>
        (!METHOD_WALK_WARNINGS.has(w.id) ||
          w.line < stop.line ||
          (w.line === stop.line && w.column <= stop.column)) &&
        this.walkPast(this.afterWalk.get(w)),
    );
  }
  /** The table's own Switch temporaries (Switches outside methods). */
  private readonly tableTemps: MethodState = { names: [], set: null };
  /** The next Switch temporary's number: iasl's is global, and a Method starts it again. */
  private temps = 0;

  constructor(options: CompileOptions) {
    this.optimize = options.optimize ?? true;
    this.check = !(options.force ?? false);
  }

  // Integers.

  get ones(): U64 {
    return this.revision < 2 ? new U64(0, 0xffffffff) : ONES;
  }

  /** A constant expression iasl can't evaluate: its error (AslError), or not folded if forced. */
  foldError(at: Pos, status: string): null {
    if (this.check)
      fail(at, `Could not evaluate constant expression (${status})`);
    return null;
  }

  /**
   * iasl's remarks of names written with a lower case letter (its
   * parser's, TrCreateValuedLeafOp), wherever they are: a token is a
   * name unless it spells one of the lexer's keywords exactly (they're
   * case sensitive to it). The name is in upper case from then on, as
   * iasl has it.
   */
  private caseRemarks(t: Term | null): void {
    if (t === null) return;
    switch (t.k) {
      case "op":
        this.caseRemarks(t.a);
        this.caseRemarks(t.b);
        return;
      case "index":
        this.caseRemarks(t.a);
        this.caseRemarks(t.i);
        return;
      case "id":
      case "call": {
        const s = t.name;
        if (/[a-z]/.test(s)) {
          if (/[\\^.]/.test(s)) {
            t.name = s.toUpperCase();
            this.warning(
              t.at,
              2183,
              `At least one lower case letter found in NamePath, ASL is case insensitive - converting to upper case (${s.toUpperCase()})`,
              "remark",
            );
          } else if (
            /^[A-Za-z_][A-Za-z0-9_]{0,3}$/.test(s) &&
            !LEXER_KEYWORDS.has(s)
          ) {
            t.name = s.toUpperCase();
            this.warning(
              t.at,
              2182,
              `At least one lower case letter found in NameSeg, ASL is case insensitive - converting to upper case (${s.toUpperCase().padEnd(4, "_")})`,
              "remark",
            );
          }
        }
        if (t.k === "call") {
          for (const x of t.args ?? []) this.caseRemarks(x);
          for (const x of t.body ?? []) this.caseRemarks(x);
        }
        return;
      }
    }
  }

  /** iasl's warning of an integer that a 32-bit table can't hold (OpcSetOptimalIntegerSize). */
  private checkWidth(t: Term): void {
    if (this.revision < 2 && t.k === "int" && t.v.hi !== 0)
      this.warning(
        t.at,
        3038,
        "Truncating 64-bit constant found in 32-bit table",
      );
  }

  private truncate(v: U64): U64 {
    return this.revision < 2 ? new U64(0, v.lo) : v;
  }

  /** An integer's AML: as iasl sizes it. */
  integer(v: U64): Bytes {
    if (this.optimize) {
      if (isZero(v)) return [0x00];
      if (v.hi === 0 && v.lo === 1) return [0x01];
      if (eq(v, this.ones)) return [0xff];
    }
    if (v.hi === 0) {
      if (v.lo <= 0xff) return [0x0a, v.lo];
      if (v.lo <= 0xffff) return [0x0b, v.lo & 0xff, v.lo >>> 8];
      return [0x0c, ...le(v.lo, 4)];
    }
    return [0x0e, ...le(v.lo, 4), ...le(v.hi, 4)];
  }

  /** A constant argument: an integer (or Zero, One, Ones), as a number. */
  number(
    t: Term | null,
    what: string,
    max: number,
    limit?: [number, string],
  ): number {
    if (t === null) return fail(this.at, `${what} is needed`);
    // Ones is all ones of a ByteConst's, WordConst's or DWordConst's width.
    const v = isId(t, "ones")
      ? u64(max <= 0xff ? 0xff : max <= 0xffff ? 0xffff : 0xffffffff)
      : this.constantOf(t);
    if (v === null) return fail(t.at, `${what} must be an integer`);
    // As iasl checks a ByteConst, WordConst or DWordConst (UtCheckIntegerRange).
    if (v.hi !== 0 || v.lo > max)
      return fail(
        t.at,
        `Constant out of range (0x${v.lo.toString(16).toUpperCase()}, allowable: 0x0-0x${max.toString(16).toUpperCase()})`,
      );
    if (limit !== undefined && v.lo > limit[0]) return fail(t.at, limit[1]);
    return v.lo;
  }

  /** A term's value if it's a constant integer (folded, if optimizing). */
  constantOf(t: Term): U64 | null {
    if (t.k === "int") return t.v;
    if (t.k === "id") {
      const n = lower(t.name);
      if (n === "zero") return ZERO;
      if (n === "one") return u64(1);
      if (n === "ones") return this.ones;
      return null;
    }
    return null;
  }

  private at: Pos = { line: 1, column: 1 };

  // Names.

  private absolute(p: Path): string[] {
    if (p.root) return p.segs;
    return this.scope
      .slice(0, Math.max(0, this.scope.length - p.up))
      .concat(p.segs);
  }

  private key(segs: string[]): string {
    return "\\" + segs.join(".");
  }

  /** What a name written here finds, by AML's search: the table's own objects only. */
  private find(p: Path): Entry | null {
    if (!p.root && p.up === 0 && p.segs.length === 1) {
      for (let i = this.scope.length; i >= 0; i--) {
        const e = this.ns.get(this.key(this.scope.slice(0, i).concat(p.segs)));
        if (e !== undefined) return e;
      }
      return null;
    }
    return this.ns.get(this.key(this.absolute(p))) ?? null;
  }

  /**
   * A reference's bytes; a call of a method with `args` arguments if args
   * isn't null (for Externals). Shortened as iasl does, when optimizing.
   */
  name(text: string, at: Pos, args: number | null = null): Bytes {
    const p = parsePath(text, at);
    const found = this.lookup(p, this.scope, true);
    if (found !== null) {
      const e = this.ns.get(found);
      if (e !== undefined) e.referenced = true;
    }
    if (args !== null) {
      const e = this.find(p);
      // A method the table defines has its own count, External or not.
      const defined = e !== null && e.defined === true && e.args !== undefined;
      const first =
        e !== null && e.external !== null && e.method && e.external.args < 0;
      if (first) e.external!.args = args;
      if (
        (defined || !first) &&
        this.check &&
        e !== null &&
        e.method &&
        !this.inCondRefOf
      ) {
        const want = defined
          ? e.args!
          : e.external !== null
            ? e.external.args
            : (e.args ?? 0);
        if (args !== want) {
          const name = shownName(text);
          const what = !defined
            ? `according to previous use, ${name} requires ${want}`
            : `${name} requires ${want}`;
          this.report(
            at,
            `${args < want ? "Too few" : "Too many"} arguments (${what})`,
          );
        }
      }
    }
    if (
      this.check &&
      !this.inCondRefOf &&
      this.lookup(p, this.scope, true) === null
    )
      this.report(at, this.notFound(p, text));
    if (this.check) this.checkOwner(p, text, at);
    if (
      this.check &&
      found !== null &&
      this.forward.has(`${at.line}:${at.column}`)
    )
      this.checkForward(found, text, at);
    if (this.optimizeNames && !this.inCondRefOf) {
      const target = this.lookup(p, this.scope, true);
      if (target !== null) return pathBytes(this.shortReference(p, target));
    }
    return pathBytes(p);
  }

  /** A declaration's name (`scope` is Scope's own): shortened as iasl does, when optimizing. */
  private declName(text: string, at: Pos, scope = false): Bytes {
    const p = parsePath(text, at);
    if (this.optimizeNames && p.root && this.scope.length === 0) {
      // At the root, the root prefix goes (OptOptimizeNameDeclaration).
      const relative: Path = { root: false, up: 0, segs: p.segs };
      if (
        internalLength(p) > 4 &&
        this.lookup(relative, [], false) === this.key(p.segs)
      )
        return pathBytes(relative);
    }
    if (this.optimizeNames) {
      const short = this.shortest(p, this.absolute(p), true, scope);
      if (short !== null) return pathBytes(short);
    }
    return pathBytes(p);
  }

  // iasl's name optimization (aslopt.c), on the table's namespace.

  /** Every node of the table's namespace: what it declares, what's above that, and the root's own. */
  private nodes: Set<string> | null = null;
  /** Where the names are that iasl's load didn't find when it met them (OP_NOT_FOUND_DURING_LOAD), as `line:column`. */
  private readonly forward = new Set<string>();
  /** Whether a reference is CondRefOf's, which iasl doesn't shorten. */
  private inCondRefOf = false;
  private optimizeNames = false;

  private nodeSet(): Set<string> {
    if (this.nodes !== null) return this.nodes;
    const nodes = new Set<string>(["\\"]);
    for (const n of ROOT_OBJECTS) nodes.add("\\" + n);
    for (const k of this.ns.keys()) {
      const segs = k.slice(1).split(".");
      for (let i = 1; i <= segs.length; i++)
        nodes.add(this.key(segs.slice(0, i)));
    }
    this.nodes = nodes;
    return nodes;
  }

  /** The node a name finds from `scope` (AcpiNsLookup): searching toward the root if it's one NameSeg and `search` says. */
  /** iasl's remark of a reserved name's package longer than it needs. */
  private readonly tooLarge = (at: Pos, reason: string): void =>
    this.warning(at, 2106, reason, "remark");

  /**
   * A check whose errors `force` passes over, but whose warnings it gives,
   * as iasl -f does: run, its errors dropped unless they're checked.
   */
  private quietly(f: () => void): void {
    if (this.check) return f();
    try {
      f();
    } catch (e) {
      if (!(e instanceof AslError)) throw e;
    }
  }

  /** The lexer's warnings. */
  lexWarning(at: Pos, id: number, reason: string): void {
    this.warning(at, id, reason);
  }

  private warning(
    at: Pos,
    id: number,
    reason: string,
    level: "warning" | "remark" = "warning",
  ): void {
    this.found.push({
      level,
      id,
      reason,
      line: at.line,
      column: at.column,
      file: null,
    });
  }

  /**
   * iasl's remark of a name declared in a method that nothing refers to
   * (LkIsObjectUsed), but a Device's, a Processor's, a PowerResource's, a
   * ThermalZone's and a resource descriptor's (which aren't declared).
   */
  unreferencedRemarks(): void {
    for (const [key, e] of this.ns) {
      if (e.referenced === true || e.defined !== true || e.at === undefined)
        continue;
      // Nor, as iasl 20251212 has it, a field's (though an alias of one
      // is). An alias has its target's type, and one of a method's isn't
      // looked at, as it has no locals; one of a resource descriptor's is
      // left out as the descriptor is.
      if (e.type === "RegionField") continue;
      let type = e.type;
      if (e.alias !== undefined) {
        const target = this.lookup(e.alias[0], e.alias[1], true);
        const te = target === null ? undefined : this.ns.get(target);
        if (te?.method === true || te?.tags !== undefined) continue;
        type = te?.type;
      }
      if (["Device", "Processor", "Power", "Thermal"].includes(type ?? ""))
        continue;
      const segs = key.slice(1).split(".");
      for (let i = segs.length - 1; i > 0; i--) {
        if (this.ns.get(this.key(segs.slice(0, i)))?.method !== true) continue;
        this.warning(
          e.at,
          2089,
          `Object is not referenced (Name [${segs[segs.length - 1]}] is within a method [${segs[i - 1]}])`,
          "remark",
        );
        break;
      }
    }
  }

  /** Whether a method is being compiled (not the table's top level). */
  private get inMethod(): boolean {
    return this.method?.key !== undefined;
  }

  /**
   * iasl's warnings of a declared reserved name (ApCheckForPredefinedName):
   * one that isn't known, and one of the compiler's (_T_x); and a reserved
   * method's argument count.
   */
  private reservedWarnings(x: Term, method: number | null): void {
    if (x.k !== "id") return;
    const seg = lastSeg(x.name, x.at);
    const kind = reservedKind(seg);
    if (kind === "unknown")
      this.warning(x.at, 3133, `Unknown reserved name (${shownName(x.name)})`);
    else if (kind === "compiler")
      this.warning(
        x.at,
        2011,
        `Use of compiler reserved name (${shownName(x.name)})`,
        "remark",
      );
    if (method === null) return;
    if (kind === "event" && method !== 0)
      this.warning(
        x.at,
        3101,
        `Reserved method has too many arguments (${shownName(x.name)} requires 0)`,
      );
    const p = kind === "predefined" ? predefined(seg) : null;
    if (p === null) return;
    const want = p[0].replace("+", "").length;
    if (method < want)
      this.warning(
        x.at,
        3102,
        `Reserved method has too few arguments (${seg} requires ${want})`,
      );
    else if (method > want && !p[0].endsWith("+"))
      this.warning(
        x.at,
        3101,
        `Reserved method has too many arguments (${seg} requires ${want})`,
      );
  }

  /**
   * iasl's error for a call (with parentheses) of what isn't a method
   * (XfNamespaceLocateBegin): the type of what the name finds, through
   * aliases.
   */
  private checkInvoked(text: string, at: Pos): void {
    if (!this.check || this.inCondRefOf) return;
    let k = this.lookup(parsePath(text, at), this.scope, true);
    for (let hops = 0; k !== null && hops < 8; hops++) {
      const e = this.ns.get(k);
      if (e === undefined || e.method) return;
      if (e.alias !== undefined) {
        k = this.lookup(e.alias[0], e.alias[1], true);
        continue;
      }
      const type =
        e.external !== null && e.defined !== true
          ? (EXTERNAL_TYPES[e.external.type] ?? "Untyped")
          : e.type === "Data" || e.type === "Package"
            ? (EXTERNAL_TYPES[e.etype ?? 0] ?? "Untyped")
            : (e.type ?? "Untyped");
      this.report(
        at,
        `Not a control method, cannot invoke (${shownName(text)} is a ${type})`,
      );
      return;
    }
  }

  /** iasl's message for a name that isn't found (XfNamespaceLocateBegin). */
  private notFound(p: Path, text: string): string {
    if (!p.root && p.up === 0 && p.segs.length === 1) {
      // A NameSeg: whether there's one anywhere at all.
      const seg = p.segs[0];
      for (const key of this.ns.keys())
        if (key.endsWith("." + seg) || key === "\\" + seg)
          return `Object is not accessible from this scope (${seg})`;
      return `Object does not exist (${seg})`;
    }
    if (p.root) return `Object does not exist (${text})`;
    return text.length === 4
      ? `Object not found or not accessible from current scope (${text})`
      : `One or more objects within the Pathname do not exist (${text})`;
  }

  private lookup(p: Path, scope: string[], search: boolean): string | null {
    const nodes = this.nodeSet();
    if (search && !p.root && p.up === 0 && p.segs.length === 1) {
      for (let i = scope.length; i >= 0; i--) {
        const k = this.key(scope.slice(0, i).concat(p.segs));
        if (nodes.has(k)) return k;
      }
      return null;
    }
    if (!p.root && p.up > scope.length) return null;
    const segs = p.root
      ? p.segs
      : scope.slice(0, scope.length - p.up).concat(p.segs);
    const k = this.key(segs);
    return nodes.has(k) ? k : null;
  }

  /** A reference, shortened: its last NameSeg if a search finds the same node from here, else with carets (OptSearchToRoot, OptBuildShortestPath). */
  private shortReference(p: Path, target: string): Path {
    if (internalLength(p) <= 4) return p;
    const segs = target === "\\" ? [] : target.slice(1).split(".");
    if (segs.length > 0) {
      const last: Path = { root: false, up: 0, segs: [segs[segs.length - 1]] };
      if (this.lookup(last, this.scope, true) === target) return last;
    }
    return this.shortest(p, segs, false, false) ?? p;
  }

  /** OptBuildShortestPath: the target from the current scope with carets, if it's shorter and finds the target. */
  private shortest(
    p: Path,
    target: string[],
    declaration: boolean,
    scopeOp: boolean,
  ): Path | null {
    if (internalLength(p) <= 4) return null;
    const current = this.scope;
    const max = Math.min(current.length, target.length);
    let common = 0;
    while (common < max && current[common] === target[common]) common++;
    if (common === 0) return null;
    let subPath = false;
    if (common === max) {
      if (current.length === target.length) return null;
      subPath = true;
    }
    let up = current.length - common;
    let from = common;
    if (declaration && subPath && current.length > target.length) {
      from--;
      if (scopeOp) up++;
    }
    const short: Path = { root: false, up, segs: target.slice(from) };
    if (internalLength(short) >= internalLength(p)) return null;
    const key = this.key(target);
    if (this.lookup(short, current, false) !== key) return null;
    return short;
  }

  // The first pass: what the table declares and defines, by path.

  private declare(t: Term | null): void {
    if (this.check && t !== null && t.k !== "id") this.forwardRefs(t, false);
    if (t === null || t.k !== "call") return;
    const n = lower(t.name);
    const a = t.args ?? [];
    if (!BLOCKS.has(n)) {
      this.templates(t);
    }
    const define = (
      x: Term | null,
      method = false,
      type?: string,
      btype?: number,
      etype?: number,
    ): string[] | null => {
      if (x === null || x.k !== "id") return null;
      const p = parsePath(x.name, x.at);
      const path = this.absolute(p);
      if (
        this.check &&
        ((!p.root && p.up > this.scope.length) ||
          (path.length > 1 && this.existing(path.slice(0, -1)) === null))
      )
        fail(x.at, `One or more prefix Scopes do not exist (${x.name})`);
      this.checkRootOnly(path, x);
      const k = this.key(path);
      const old = this.ns.get(k);
      if (old === undefined)
        this.ns.set(k, {
          method,
          external: null,
          type,
          defined: true,
          btype,
          at: x.at,
          etype: etype ?? DECLARED_ETYPES[type ?? ""],
        });
      else if (old.external === null && this.check)
        this.report(x.at, `Name already exists in scope (${shownPath(k)})`);
      else if (old.external !== null && old.defined !== true) {
        // iasl's LdAnalyzeExternals, but for fields, which it doesn't
        // compare with an External before them.
        const actual = etype ?? DECLARED_ETYPES[type ?? ""];
        if (
          actual !== undefined &&
          type !== "RegionField" &&
          !externalTypeMatches(old.external.type, actual)
        )
          this.warning(
            old.external.at,
            3176,
            "Type mismatch between external declaration and actual object declaration detected",
          );
        old.etype = actual;
        // The definition's type is what it is, whatever the External said.
        old.type = type;
        old.btype = btype;
        old.defined = true;
      }
      return path;
    };
    const inside = (path: string[] | null) => {
      if (path === null || t.body === null) return;
      const saved = this.scope;
      this.scope = path;
      for (const x of t.body) this.recover(() => this.declare(x), undefined);
      this.scope = saved;
    };
    switch (n) {
      case "definitionblock":
        for (const x of t.body ?? [])
          this.recover(() => this.declare(x), undefined);
        return;
      case "scope": {
        const x = a[0];
        if (x === null || x === undefined || x.k !== "id") return;
        inside(this.scopeTarget(x, true));
        return;
      }
      case "device":
      case "thermalzone":
      case "processor":
      case "powerresource":
        inside(
          define(a[0] ?? null, false, DECLARED_TYPES[n], DECLARED_BTYPES[n]),
        );
        return;
      case "method": {
        const path = define(a[0] ?? null, true, "Method");
        const count = a[1] ?? null;
        if (path !== null) {
          const e = this.ns.get(this.key(path))!;
          if (e.defined === true) {
            e.args = count !== null && count.k === "int" ? count.v.lo & 7 : 0;
            e.noValue = !returnsValue(t.body ?? []);
            e.end = t.k === "call" ? (t.end ?? t.at) : undefined;
            e.body = t.body ?? [];
            const r = returnCounts(t.body ?? []);
            e.someNoValue = r.withValue > 0 && r.noValue > 0;
          }
        }
        inside(path);
        return;
      }
      case "name": {
        const v = a[1] ?? null;
        const pkg =
          v !== null &&
          v.k === "call" &&
          ["package", "varpackage"].includes(lower(v.name));
        const path = define(
          a[0] ?? null,
          false,
          pkg ? "Package" : "Data",
          etypeBtype(nameEtype(v === null ? 0 : this.valueBtype(v))),
          nameEtype(v === null ? 0 : this.valueBtype(v)),
        );
        if (path !== null && v !== null) {
          const e = this.ns.get(this.key(path));
          if (e !== undefined && e.defined === true && e.value === undefined)
            e.value = v;
        }
        // A Processor's _UID is an Integer (LdCheckSpecialNames).
        if (
          this.check &&
          path !== null &&
          path[path.length - 1] === "_UID" &&
          v !== null &&
          v.k === "str" &&
          this.ns.get(this.key(path.slice(0, -1)))?.type === "Processor"
        )
          fail(
            a[0]!.at,
            "_UID inside processor declaration must be an integer (found a string)",
          );
        return;
      }
      case "mutex":
      case "event":
      case "operationregion":
      case "datatableregion":
        define(a[0] ?? null, false, DECLARED_TYPES[n], DECLARED_BTYPES[n]);
        return;
      case "alias": {
        const path = define(a[1] ?? null, false, "Alias");
        const from = a[0] ?? null;
        if (path !== null && from !== null && from.k === "id")
          this.ns.get(this.key(path))!.alias = [
            parsePath(from.name, from.at),
            this.scope,
          ];
        return;
      }
      case "createfield":
        define(a[3] ?? null, false, "BufferField", etypeBtype(14));
        return;
      case "external": {
        const x = a[0];
        if (x === null || x === undefined || x.k !== "id") return;
        const type = a[1] ?? null;
        const typeIndex =
          type === null
            ? 0
            : type.k === "int"
              ? type.v.lo
              : OBJECT_TYPES.indexOf(type.k === "id" ? lower(type.name) : "");
        if (type !== null && isId(type, "ddbhandleobj"))
          this.warning(
            type.at,
            3185,
            "DDBHandleObj has been deprecated along with the Unload operator. DDBHandlObj objects are only used in Unload",
          );
        const path = this.absolute(parsePath(x.name, x.at));
        this.checkRootOnly(path, x);
        const k = this.key(path);
        const old = this.ns.get(k);
        if (old !== undefined) {
          // iasl's LdAnalyzeExternals: against another External, or what
          // the table declares (a field as a FieldUnit).
          const ext = typeIndex < 0 ? 0 : typeIndex;
          const first = old.external !== null && old.defined !== true;
          const actual = first ? old.external!.type : old.etype;
          if (actual !== undefined && !externalTypeMatches(ext, actual))
            this.warning(
              x.at,
              first ? 3178 : 3176,
              first
                ? "Type mismatch between multiple external declarations detected"
                : "Type mismatch between external declaration and actual object declaration detected",
            );
          // A duplicate: the first stays (iasl's ExDoExternal).
          return;
        }
        const ext: External = {
          path,
          type: typeIndex < 0 ? 0 : typeIndex,
          args: -1,
          at: x.at,
          stmt: t,
          name: x,
        };
        this.ns.set(k, {
          method: ext.type === 8,
          external: ext,
          type: EXTERNAL_TYPES[ext.type] ?? "Untyped",
          btype: ext.type <= 16 ? etypeBtype(ext.type) : undefined,
        });
        this.externals.push(ext);
        // Its path's scopes exist from now on, if untyped.
        for (let i = 1; i < path.length; i++)
          this.implied.add(this.key(path.slice(0, i)));
        return;
      }
      case "field":
      case "indexfield":
      case "bankfield":
        for (let i = 0; i < (t.body ?? []).length; i++) {
          const x = t.body![i];
          const next = t.body![i + 1];
          if (
            x !== null &&
            x.k === "id" &&
            next !== undefined &&
            next !== null &&
            next.k === "int"
          )
            define(x, false, "RegionField", etypeBtype(5));
        }
        return;
      case "if":
      case "elseif":
      case "else":
      case "while":
      case "switch":
      case "case":
      case "default":
        for (const x of t.body ?? []) this.declare(x);
        return;
    }
    if (CREATE_FIELD[n] !== undefined)
      define(a[2] ?? null, false, "BufferField", etypeBtype(14));
  }

  /**
   * The names in a term's operands that aren't there yet, in the order
   * iasl's load meets them (LdNamespace1Begin), and that may be forward
   * references, by where they are: a name that's a named object's
   * operand isn't (but a method's call is), nor is a Package's element;
   * a Field's region is. A term's own declarations are made after.
   */
  private forwardRefs(t: Term | null, exempt: boolean): void {
    if (t === null) return;
    const missing = (name: string, at: Pos) => {
      let p: Path;
      try {
        p = parsePath(name, at);
      } catch {
        return;
      }
      let found: boolean;
      if (!p.root && p.up === 0 && p.segs.length === 1) {
        found = false;
        for (let i = this.scope.length; i >= 0 && !found; i--)
          found = this.existing(this.scope.slice(0, i).concat(p.segs)) !== null;
      } else
        found =
          (p.root || p.up <= this.scope.length) &&
          this.existing(this.absolute(p)) !== null;
      if (!found) this.forward.add(`${at.line}:${at.column}`);
    };
    switch (t.k) {
      case "id":
        if (!exempt) missing(t.name, t.at);
        return;
      case "op":
        this.forwardRefs(t.a, false);
        this.forwardRefs(t.b, false);
        return;
      case "index":
        this.forwardRefs(t.a, false);
        this.forwardRefs(t.i, false);
        return;
      case "call": {
        const n = lower(t.name);
        if (n === "resourcetemplate") return;
        if (t.args !== null || t.body === null) missing(t.name, t.at);
        const named = NAMED_CLASS.has(n);
        const args = t.args ?? [];
        // A Create*Field's name is there by the time iasl looks at it.
        const created =
          CREATE_FIELD[n] !== undefined ? 2 : n === "createfield" ? 3 : -1;
        for (let i = 0; i < args.length; i++) {
          if (i === created) continue;
          const field =
            i === 0 && ["field", "indexfield", "bankfield"].includes(n);
          this.forwardRefs(args[i], named && !field);
        }
        return;
      }
    }
  }

  /** The ResourceTemplates in a term: their descriptors' names, with their tags. */
  private templates(t: Term | null): void {
    if (t === null) return;
    if (t.k === "op") {
      this.templates(t.a);
      this.templates(t.b);
      return;
    }
    if (t.k === "index") {
      this.templates(t.a);
      this.templates(t.i);
      return;
    }
    if (t.k !== "call") return;
    if (lower(t.name) !== "resourcetemplate") {
      for (const x of t.args ?? []) this.templates(x);
      for (const x of t.body ?? []) this.templates(x);
      return;
    }
    let offset = 0;
    const ctx = this.resourceContext();
    const walk = (items: (Term | null)[]) => {
      for (const x of items) {
        if (x === null) continue;
        const n = x.k === "call" || x.k === "id" ? lower(x.name) : "";
        if (n === "startdependentfn" || n === "startdependentfnnopri") {
          offset += n === "startdependentfn" ? 2 : 1;
          walk(x.k === "call" ? (x.body ?? []) : []);
          continue;
        }
        if (n === "enddependentfn") {
          offset += 1;
          continue;
        }
        let bytes: Bytes;
        try {
          bytes = resourceDescriptor(x, ctx);
        } catch {
          // Its error is the code generator's to report.
          return;
        }
        const name = descriptorName(x);
        if (name !== null) {
          const tags = new Map<string, Tag>();
          for (const [k, v] of descriptorTags(x, bytes))
            tags.set(k, { bit: v.bit + offset * 8, bits: v.bits });
          const path = this.absolute(parsePath(name.name, name.at));
          this.ns.set(this.key(path), { method: false, external: null, tags });
        }
        offset += bytes.length;
      }
    };
    walk(t.body ?? []);
  }

  /** A resource tag a name is (`_Y00._MIN`, `\_SB.DEV.RES0._INT`); null if it's none. */
  private tag(text: string, at: Pos): Tag | null {
    if (!/\.[A-Za-z_][A-Za-z0-9_]*$/.test(text)) return null;
    const p = parsePath(text, at);
    if (p.segs.length < 2) return null;
    const prefix: Path = { ...p, segs: p.segs.slice(0, -1) };
    // A path of segments isn't searched for, as AML has it.
    const e = this.ns.get(this.key(this.absolute(prefix))) ?? null;
    return e?.tags?.get(p.segs[p.segs.length - 1]) ?? null;
  }

  private tagBytes(tag: Tag, at: Pos): number {
    if (tag.bit % 8 !== 0)
      fail(at, "a resource tag that isn't a byte's, where a byte offset is");
    return tag.bit / 8;
  }

  /** A Create*Field's index: a resource tag is its offset, in bits for CreateBitField and CreateField. */
  /**
   * iasl's warning of a resource descriptor's tag used as the offset of a
   * field of another size (XfNamespaceLocateBegin): a Create*Field's, or
   * Index's, whose element is a byte. Gives nothing to compile.
   */
  private tagSizeWarning(t: Term | null, fieldBits: number): Bytes {
    if (t === null || t.k !== "id" || fieldBits === 0) return [];
    const tag = this.tag(t.name, t.at);
    if (tag === null || tag.bits === fieldBits) return [];
    const bits = (n: number) => `${n} bit${n > 1 ? "s" : ""}`;
    this.warning(
      t.at,
      tag.bits < fieldBits ? 3129 : 3128,
      `ResourceTag ${tag.bits < fieldBits ? "smaller" : "larger"} than Field (Size mismatch, Tag: ${bits(tag.bits)}, Field: ${bits(fieldBits)})`,
    );
    return [];
  }

  /**
   * iasl's warnings of a Create*Field past the end of a Name's Buffer, or
   * of none at all (AnValidateCreateBufferField): of a Buffer whose
   * length is a constant (as OpnDoBuffer leaves it: its initializers' if
   * a number is less, but Zero, One, and what folds to them, as they are),
   * and an index and a width that are, in 32 bits. Gives nothing to
   * compile.
   */
  private bufferFieldWarning(n: string, a: (Term | null)[]): Bytes {
    const constant = (t: Term | null): U64 | null => {
      if (t === null) return null;
      if (isId(t, "ones")) return null;
      if (t.k === "id") {
        const tag = this.tag(t.name, t.at);
        if (tag !== null)
          return u64(
            n === "createfield" || n === "createbitfield"
              ? tag.bit
              : this.tagBytes(tag, t.at),
          );
      }
      return this.constantOf(this.foldTerm(t));
    };
    const target = a[0] ?? null;
    if (
      target === null ||
      target.k !== "id" ||
      this.isConstantKeyword(target.name) ||
      RESERVED_SEGS.has(target.name.toUpperCase())
    )
      return [];
    const k = this.lookup(parsePath(target.name, target.at), this.scope, true);
    const value = k === null ? undefined : this.ns.get(k)?.value;
    if (
      value === undefined ||
      value.k !== "call" ||
      lower(value.name) !== "buffer"
    )
      return [];
    const size = value.args?.[0] ?? null;
    let length: number;
    {
      const list = value.body ?? [];
      const count =
        list.length === 1 && list[0]?.k === "str"
          ? list[0].v.length + 1
          : list.length;
      if (size === null) length = count;
      else {
        const c = constant(size);
        if (c === null) return [];
        // Zero and One (or what folds to them) stay as they are; a
        // larger number is the length, a smaller the initializers'.
        const keyword =
          isId(size, "zero") ||
          isId(size, "one") ||
          (size.k !== "int" && c.hi === 0 && c.lo <= 1);
        length = keyword || c.hi !== 0 || c.lo > count ? c.lo : count;
      }
    }
    const index = constant(a[1] ?? null);
    if (index === null) return [];
    let last = index.lo;
    let at = a[1]!.at;
    switch (n) {
      case "createbitfield":
        last >>>= 3;
        break;
      case "createwordfield":
        last = (last + 1) >>> 0;
        break;
      case "createdwordfield":
        last = (last + 3) >>> 0;
        break;
      case "createqwordfield":
        last = (last + 7) >>> 0;
        break;
      case "createfield": {
        const width = constant(a[2] ?? null);
        if (width === null) return [];
        at = a[2]!.at;
        if (width.lo === 0) {
          this.warning(at, 3083, "Field length must be non-zero");
          return [];
        }
        last = ((last + width.lo - 1) >>> 0) >>> 3;
        break;
      }
    }
    if (length === 0 || last >= length)
      this.warning(
        at,
        3165,
        "Buffer field extends beyond end of target buffer",
      );
    return [];
  }

  private indexArg(t: Term, bits: boolean): Bytes {
    if (t.k === "id") {
      const tag = this.tag(t.name, t.at);
      if (tag !== null)
        return this.integer(u64(bits ? tag.bit : this.tagBytes(tag, t.at)));
    }
    return this.termArg(t);
  }

  // Tables.

  /** The DefinitionBlock's position, and whether a Switch outside a method has "serialized" it. */
  private blockAt: Pos | null = null;
  private blockSerialized = false;

  definitionBlock(t: Term, options: CompileOptions): Uint8Array {
    this.blockAt = t.at;
    if (
      t.k !== "call" ||
      lower(t.name) !== "definitionblock" ||
      t.args === null ||
      t.body === null
    )
      return fail(t.at, "a DefinitionBlock expected");
    const a = t.args;
    const text = (
      x: Term | null | undefined,
      what: string,
      max: number,
    ): number[] => {
      if (x === null || x === undefined || x.k !== "str")
        return fail(t.at, `${what}: a string expected`);
      if (x.v.length > max) fail(x.at, `${what} is ${max} characters at most`);
      return x.v;
    };
    text(a[0], "the AML file name", 1 << 16);
    // iasl's checks (OpnDoDefinitionBlock): its length, and that its
    // characters (and the NUL after a shorter one) are letters and digits.
    const written = text(a[1], "the signature", 1 << 16);
    if (this.check) {
      const at = a[1]!.at;
      if (written.length !== 4)
        this.report(
          at,
          "Invalid Table Signature (Length must be exactly 4 characters)",
        );
      for (let i = 0; i < Math.min(4, written.length + 1); i++) {
        const c = String.fromCharCode(written[i] ?? 0);
        if (!/^[A-Za-z0-9]$/.test(c))
          this.report(
            at,
            "Invalid Table Signature (Contains non-alphanumeric characters)",
          );
      }
    }
    const signature = [0, 1, 2, 3].map((i) => written[i] ?? 0);
    // Only a DSDT is known to be loaded at the root: iasl shortens names in
    // it alone (TrDoDefinitionBlock).
    this.optimizeNames =
      (options.optimizeNames ?? this.optimize) &&
      String.fromCharCode(...signature) === "DSDT";
    this.revision = this.number(a[2] ?? null, "the revision", 0xff);
    const oemId = text(a[3], "the OEM ID", 6);
    const tableId = text(a[4], "the OEM table ID", 8);
    const oemRevision = this.number(
      a[5] ?? null,
      "the OEM revision",
      0xffffffff,
    );
    this.caseRemarks(t);
    this.declaring = true;
    this.declare(t);
    this.declaring = false;
    this.scope = [];
    const mapping = this.mapped !== null;
    if (mapping) this.nested = [];
    const body = this.terms(t.body);
    const top = mapping ? this.nested![0] : null;
    this.nested = null;
    const ext = this.externalBlock();
    // Switches' temporaries outside methods: first, after the Externals.
    const temps: Bytes = [];
    for (let i = this.tableTemps.names.length - 1; i >= 0; i--)
      append(temps, this.tableTemps.names[i]);
    const aml = [...ext, ...temps, ...body];
    const creator = (options.creatorId ?? "ACJS").padEnd(4, " ").slice(0, 4);
    const out = new Uint8Array(36 + aml.length);
    out.set(signature, 0);
    out.set(le(out.length, 4), 4);
    out[8] = this.revision;
    out.set(oemId, 10);
    out.set(tableId, 16);
    out.set(le(oemRevision, 4), 24);
    for (let i = 0; i < 4; i++) out[28 + i] = creator.charCodeAt(i) & 0xff;
    out.set(le((options.creatorRevision ?? 1) >>> 0, 4), 32);
    out.set(aml, 36);
    let sum = 0;
    for (const b of out) sum = (sum + b) & 0xff;
    out[9] = (0x100 - sum) & 0xff;
    if (top !== null) {
      const at = 36 + ext.length + temps.length;
      const m = this.mapped!;
      m.spans.push({
        start: 0,
        end: 36,
        first: t.at.line - 1,
        last: braceLines.get(t) ?? t.at.line,
      });
      for (const x of top.spans)
        m.spans.push({ ...x, start: at + x.start, end: at + x.end });
      for (const x of top.terms)
        m.terms.push({ ...x, start: at + x.start, end: at + x.end });
    }
    return out;
  }

  /** The If (Zero) of Externals iasl puts first: those that aren't methods, and methods that are called. */
  private externalBlock(): Bytes {
    const inner: Bytes = [];
    const at: { e: External; start: number; end: number }[] = [];
    for (const e of this.externals) {
      if (e.type === 8 && e.args < 0) continue;
      const start = inner.length;
      inner.push(
        0x15,
        ...pathBytes({ root: true, up: 0, segs: e.path }),
        e.type,
        e.type === 8 ? e.args : 0,
      );
      at.push({ e, start, end: inner.length });
    }
    if (inner.length === 0) return [];
    const out = [0xa0, ...pkg([0x00, ...inner], { line: 0, column: 0 })];
    const m = this.mapped;
    if (m !== null) {
      // Each External's span is its entry; its name's, the entry's path.
      const o = 36 + out.length - inner.length;
      for (const { e, start, end } of at) {
        m.spans.push({
          start: o + start,
          end: o + end,
          first: firstLine(e.stmt) - 1,
          last: afterLast(e.stmt),
        });
        const from = termStart(e.name);
        const to = termEnds.get(e.name);
        if (to !== undefined)
          m.terms.push({
            start: o + start + 1,
            end: o + end - 2,
            first: from.line - 1,
            last: to.line,
            column: from.column - 1,
            endColumn: to.column - 1,
          });
      }
    }
    return out;
  }

  // Term lists.

  /**
   * A term list. `unused` says whether what a statement gives back is
   * thrown away (as in a method, an If, an Else, a While or a Case, and at
   * the table's top level), which iasl doesn't let an operator do unless it
   * has a target (AnIsResultUsed); in a Scope's or a Device's it isn't.
   */
  terms(list: (Term | null)[], unused = true): Bytes {
    const out: Bytes = [];
    const outer = this.nested;
    const mapped: Mapped | null =
      outer === null ? null : { spans: [], terms: [] };
    const frame = this.termFrame;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (t === null) return fail(this.at, "a comma where a term was expected");
      this.at = t.at;
      const n = t.k === "call" || t.k === "id" ? lower(t.name) : "";
      this.termWarnings(list, i, unused);
      if (n === "if") {
        // Its ElseIfs and Else, which follow it.
        let j = i + 1;
        const chain: Term[] = [t];
        while (j < list.length) {
          const x = list[j];
          if (x === null || (x.k !== "call" && x.k !== "id")) break;
          const xn = lower(x.name);
          if (xn === "elseif") chain.push(x);
          else if (xn === "else") {
            chain.push(x);
            j++;
            break;
          } else break;
          j++;
        }
        if (mapped !== null) {
          this.nested = [];
          this.termFrame = [];
        }
        const b = this.recover(() => this.ifChain(chain, 0), []);
        if (mapped !== null) this.mapStatement(mapped, out.length, b, chain);
        append(out, b);
        i = j - 1;
        continue;
      }
      if (n === "else" || n === "elseif")
        fail(
          t.at,
          `${t.k === "call" || t.k === "id" ? t.name : ""} without an If`,
        );
      if (mapped !== null) {
        this.nested = [];
        this.termFrame = [];
      }
      const b = this.recover(() => {
        if (this.check) this.checkStatement(t, unused);
        return this.statement(t);
      }, []);
      if (mapped !== null) this.mapStatement(mapped, out.length, b, [t]);
      append(out, b);
    }
    this.nested = outer;
    this.termFrame = frame;
    if (outer !== null) outer.push({ bytes: out, ...mapped! });
    return out;
  }

  /**
   * The spans of a statement (an If's chain is its If, ElseIfs and Else)
   * whose bytes `b` are at `at` in its list's, and of the statements of
   * the lists compiled for it, found in its bytes.
   */
  private mapStatement(
    mapped: Mapped,
    at: number,
    b: Bytes,
    chain: Term[],
  ): void {
    const { spans, terms } = mapped;
    const inner = this.nested!;
    // Its terms, each in its bytes, in order, and those in it in its.
    const place = (recs: TermRec[], from: number, limit: number): void => {
      const low = from;
      for (const r of recs) {
        if (r.bytes.length === 0) continue;
        let k = indexIn(b, r.bytes, from, limit);
        if (k < 0) k = indexIn(b, r.bytes, low, limit);
        if (k < 0) continue;
        const start = termStart(r.t);
        const end = termEnds.get(r.t)!;
        terms.push({
          start: at + k,
          end: at + k + r.bytes.length,
          first: start.line - 1,
          last: end.line,
          column: start.column - 1,
          endColumn: end.column - 1,
        });
        place(r.kids, k, k + r.bytes.length);
        from = k + r.bytes.length;
      }
    };
    place(this.termFrame!, 0, b.length);
    // Lists are in a statement's bytes in the order they were compiled,
    // last at the end, mostly.
    let limit = b.length;
    for (let g = inner.length - 1; g >= 0; g--) {
      const { bytes, spans: s, terms: ts } = inner[g];
      if (bytes.length === 0) continue;
      let o = lastIndexIn(b, bytes, limit - bytes.length);
      if (o < 0) o = lastIndexIn(b, bytes, b.length);
      if (o < 0) continue;
      limit = o;
      for (const x of s)
        spans.push({ ...x, start: at + o + x.start, end: at + o + x.end });
      for (const x of ts)
        terms.push({ ...x, start: at + o + x.start, end: at + o + x.end });
    }
    const last = afterLast(chain[chain.length - 1]);
    const head = chain[0];
    // An External's bytes are its entry in the If (Zero) of them, if any.
    if (b.length === 0 && head.k === "call" && lower(head.name) === "external")
      return;
    if (chain.length === 1 || b.length === 0) {
      spans.push({
        start: at,
        end: at + b.length,
        first: firstLine(chain[0]) - 1,
        last,
      });
      return;
    }
    // If's bytes, then an Else's: the Else, or an Else of an If (an ElseIf).
    let pc = 0;
    for (let i = 0; i < chain.length && pc < b.length; i++) {
      const first = firstLine(chain[i]) - 1;
      const elseIf =
        i > 0 &&
        b[pc] === 0xa1 &&
        lower((chain[i] as { name: string }).name) === "elseif";
      const end = pkgEndAt(b, pc + 1);
      spans.push({
        start: at + pc,
        end: at + end,
        first,
        last: i === 0 || !elseIf ? afterLast(chain[i]) : last,
      });
      pc = elseIf ? pc + 1 + (b[pc + 1] >> 6) + 1 : end;
      if (elseIf) pc = pkgEndAt(b, pc + 1);
    }
  }

  /**
   * iasl's warnings of a Device's objects (MtMethodAnalysisWalkBegin):
   * its _HID and _ADR, and _CRS, _DIS, _PRS and _SRS, wherever they are
   * in it but in a Device, Scope, Field or OperationRegion in it. Without
   * a _HID or an _ADR is an error of iasl 20251212's and a warning since.
   */
  private deviceWarnings(t: Term & { k: "call" }): void {
    const found = new Set<string>();
    const walk = (list: (Term | null)[]) => {
      for (const x of list) {
        if (x === null || x.k !== "call") continue;
        const seg = declaredSeg(x, ["name", "method"]);
        if (seg !== null) {
          found.add(seg);
          continue;
        }
        const n = lower(x.name);
        if (["device", "scope", "field", "operationregion"].includes(n))
          continue;
        if (x.body !== null) walk(x.body);
      }
    };
    walk(t.body ?? []);
    const has = (seg: string) => found.has(seg);
    const missing = (what: string, level: "warning" | "remark" = "warning") =>
      this.warning(
        t.at,
        level === "warning" ? 3141 : 2141,
        `Missing dependency (${what})`,
        level,
      );
    if (!has("_HID") && !has("_ADR"))
      missing("Device object requires a _HID or _ADR");
    else if (has("_HID") && has("_ADR"))
      this.warning(
        t.at,
        3073,
        "Multiple types (Device object requires either a _HID or _ADR, but not both)",
      );
    if (has("_PRS")) {
      if (!has("_CRS")) missing("Device has a _PRS, missing a _CRS, required");
      if (!has("_SRS")) missing("Device has a _PRS, missing a _SRS, required");
    }
    if (has("_SRS") && !has("_PRS"))
      missing("Device has a _SRS, missing a _PRS, required");
    if (has("_DIS") && !has("_SRS"))
      missing("Device has a _DIS, missing a _SRS, required");
    if (has("_SRS") && !has("_DIS"))
      missing("Device has a _SRS, no corresponding _DIS", "remark");
  }

  /** iasl's warnings of a term in a term list that its siblings decide. */
  private termWarnings(list: (Term | null)[], i: number, unused: boolean) {
    const t = list[i]!;
    const before = i > 0 ? list[i - 1] : null;
    if (
      before !== null &&
      (before.k === "call" || before.k === "id") &&
      lower(before.name) === "return"
    )
      this.warning(t.at, 3134, "Statement is unreachable");
    if (t.k !== "call" && t.k !== "id") return;
    const n = lower(t.name);
    const a = t.k === "call" ? (t.args ?? []) : [];
    // A _REG without an OperationRegion among its siblings.
    if (
      n === "method" &&
      a[0]?.k === "id" &&
      lastSeg(a[0].name, a[0].at) === "_REG" &&
      !list.some((x) => x?.k === "call" && lower(x.name) === "operationregion")
    )
      this.warning(t.at, 3079, "_REG has no corresponding Operation Region");
    // _PS0 and _PS1-_PS3 without each other among their siblings, as
    // Names or Methods (iasl's ApFindNameInScope).
    if (n === "method" && a[0]?.k === "id") {
      const seg = lastSeg(a[0].name, a[0].at);
      const has = (want: string) =>
        list.some((x) => declaredSeg(x, ["name", "method"]) === want);
      if (seg === "_PS0" && !["_PS1", "_PS2", "_PS3"].some(has))
        this.warning(
          t.at,
          3141,
          "Missing dependency (_PS0 requires one of _PS1/_PS2/_PS3 in same scope)",
        );
      if (["_PS1", "_PS2", "_PS3"].includes(seg) && !has("_PS0"))
        this.warning(
          t.at,
          3141,
          `Missing dependency (${seg} requires _PS0 in same scope)`,
        );
    }
    if (n === "device" && t.k === "call") this.deviceWarnings(t);
    // An Acquire or a Wait whose result (whether it timed out) goes
    // nowhere, but one that waits for ever (AnIsResultUsed).
    if (unused && (n === "acquire" || n === "wait")) {
      const timeout = a[1] ?? null;
      if (
        timeout !== null &&
        !(
          timeout.k === "int" &&
          (timeout.v.hi !== 0 || timeout.v.lo >= 0xffff)
        ) &&
        // Acquire's is a WordConst: Ones is 0xFFFF.
        !(n === "acquire" && isId(timeout, "ones"))
      )
        this.warning(
          timeout.at,
          3130,
          "Result is not used, possible operator timeout will be missed",
        );
    }
  }

  /**
   * What iasl refuses as a statement: data, a local, an argument or a name
   * (its grammar's), and an operator whose result goes nowhere (an error
   * of its semantic analysis), unless it's folded to a constant.
   */
  private checkStatement(t: Term, unused: boolean): void {
    if (t.k === "error") return;
    const data = (what: string): never =>
      fail(t.at, `${what} is data, not a statement`);
    if (t.k === "int" || t.k === "str") data("A constant");
    if (t.k === "id") {
      const n = lower(t.name);
      if (/^(local[0-7]|arg[0-6])$/.test(n) || this.isConstantKeyword(t.name)) {
        if (n !== "timer") data(t.name);
      } else if (!STATEMENT_KEYWORDS.has(n))
        fail(
          t.at,
          `${t.name} is a name, not a statement (a method's call has parentheses)`,
        );
    }
    if (t.k === "call" && DATA_OBJECTS.has(lower(t.name))) data(t.name);
    if (!unused) return;
    const x = this.foldTerm(t);
    if (x.k !== "call" && x.k !== "id") return;
    const n = lower(x.name);
    const targets = RESULT_TARGETS[n];
    const args = x.k === "call" ? (x.args ?? []) : [];
    const none = (i: number) => (args[i] ?? null) === null;
    // ASL+'s `!=`, `<=` and `>=` aren't checked, as iasl has it.
    if (t.k === "op" && (t.op === "!=" || t.op === "<=" || t.op === ">="))
      return;
    if (
      targets === undefined ? RESULT_ONLY.has(n) : targets.every((i) => none(i))
    )
      this.report(t.at, "Result is not used, operator has no effect");
  }

  /** If, its ElseIfs (an Else's If) and its Else, from `i` in the chain. */
  private ifChain(chain: Term[], i: number): Bytes {
    const t = chain[i] as Extract<Term, { k: "call" }>;
    if (i > 0 && lower(t.name) === "else") {
      if (t.args !== null && t.args.length > 0)
        fail(t.at, "Else takes no arguments");
      return [0xa1, ...pkg(this.block(t), t.at)];
    }
    if (t.args === null || t.args.length !== 1 || t.args[0] === null)
      fail(t.at, `${t.name} takes a predicate`);
    const head = [
      0xa0,
      ...pkg([...this.termArg(t.args![0]!), ...this.block(t)], t.at),
    ];
    if (i + 1 >= chain.length) return head;
    const next = chain[i + 1];
    if (lower((next as { name: string }).name) === "else")
      return [...head, ...this.ifChain(chain, i + 1)];
    // ElseIf: an Else of the rest.
    return [...head, 0xa1, ...pkg(this.ifChain(chain, i + 1), next.at)];
  }

  private block(t: Term): Bytes {
    if (t.k !== "call" || t.body === null) {
      if (t.k === "id" || (t.k === "call" && t.body === null))
        return fail(t.at, `${(t as { name: string }).name} needs its block`);
    }
    const c = t as Extract<Term, { k: "call" }>;
    return this.terms(c.body!, !SCOPES.has(lower(c.name)));
  }

  /** A term in a term list: a declaration, a statement or an expression. */
  private statement(t: Term): Bytes {
    if (t.k === "error") return [0xa3];
    if (t.k !== "call" && t.k !== "id") return this.termArg(t);
    const n = lower(t.name);
    const a = t.k === "call" ? (t.args ?? []) : [];
    if (RESERVED_CHECKED.has(n) && a[0] != null) {
      const count = a[1] ?? null;
      this.reservedWarnings(
        a[0],
        n !== "method"
          ? null
          : count === null
            ? 0
            : count.k === "int"
              ? count.v.lo
              : null,
      );
    }
    if (n === "processor")
      this.warning(
        t.at,
        3168,
        "Legacy Processor() keyword detected. Use Device() keyword instead.",
      );
    // MtCheckStaticOperationRegionInMethod: an address and a length that
    // are literals.
    if (
      n === "operationregion" &&
      this.inMethod &&
      a[2]?.k === "int" &&
      a[3]?.k === "int"
    )
      this.warning(
        t.at,
        3175,
        "Static OperationRegion should be declared outside control method",
      );
    const arg = (i: number): Term | null => a[i] ?? null;
    const need = (i: number, what: string): Term => {
      const x = arg(i);
      if (x === null) return fail(t.at, `${t.name} needs ${what}`);
      return x;
    };
    const defName = (i: number): Bytes => {
      const x = need(i, "a name");
      if (x.k !== "id") return fail(x.at, "a name expected");
      return this.recorded(x, () => this.declName(x.name, x.at, n === "scope"));
    };
    const inScope = (i: number, f: () => Bytes): Bytes => {
      const x = need(i, "a name");
      if (x.k !== "id") return fail(x.at, "a name expected");
      const saved = this.scope;
      this.scope =
        n === "scope"
          ? this.scopeTarget(x, false)
          : this.absolute(parsePath(x.name, x.at));
      try {
        return f();
      } finally {
        this.scope = saved;
      }
    };
    if (this.method !== null && NAMED_OBJECTS.has(n)) {
      this.method.createsNamed = true;
      // iasl's MtCheckNamedObjectInMethod; its test of compiler names
      // (_T_x) leaves out any whose first, second or third character
      // is theirs, and a field has no name of its own.
      const m = this.method;
      const x = n === "alias" ? arg(1) : arg(0);
      const seg =
        n === "indexfield" || n === "bankfield" || x === null || x.k !== "id"
          ? ""
          : lastSeg(x.name, x.at).padEnd(4, "_");
      const path = shownPath(m.key!);
      if (seg[0] !== "_" && seg[1] !== "T" && seg[2] !== "_")
        this.warning(
          t.at,
          2173,
          `Creation of named objects within a method is highly inefficient, use globals or method local variables instead (${path})`,
          "remark",
        );
      if (m.serialized !== true) {
        m.serialized = true;
        this.warning(
          m.at!,
          2120,
          `Control Method should be made Serialized due to creation of named objects within (${path})`,
          "remark",
        );
      }
    }
    if (this.check && RESERVED_USE.has(n)) {
      const x = arg(0);
      if (
        x !== null &&
        x.k === "id" &&
        predefined(lastSeg(x.name, x.at)) !== null
      )
        fail(x.at, `Invalid use of reserved name (${shownName(x.name)})`);
    }
    switch (n) {
      case "name": {
        const x = need(0, "a name");
        const value = need(1, "a value");
        if (x.k === "id") this.quietly(() => this.checkReservedName(x, value));
        return [0x08, ...defName(0), ...this.data(value)];
      }
      case "alias": {
        const src = need(0, "a source");
        if (src.k !== "id") return fail(src.at, "a name expected");
        // iasl's load pass looks for what it names, with messages of its own.
        if (
          this.check &&
          this.lookup(parsePath(src.name, src.at), this.scope, true) === null
        ) {
          const shown = shownName(src.name);
          fail(
            src.at,
            shown.length === 4
              ? `Object not found or not accessible from current scope (${shown})`
              : `One or more objects within the Pathname do not exist (${shown})`,
          );
        }
        return [0x06, ...this.name(src.name, src.at), ...defName(1)];
      }
      case "scope":
        return [
          0x10,
          ...pkg([...defName(0), ...inScope(0, () => this.block(t))], t.at),
        ];
      case "device":
        return [
          0x5b,
          0x82,
          ...pkg([...defName(0), ...inScope(0, () => this.block(t))], t.at),
        ];
      case "thermalzone":
        return [
          0x5b,
          0x85,
          ...pkg([...defName(0), ...inScope(0, () => this.block(t))], t.at),
        ];
      case "processor": {
        const id = this.number(arg(1), "Processor's ID", 0xff);
        const address = this.number(arg(2), "Processor's address", 0xffffffff);
        const length = this.number(arg(3), "Processor's length", 0xff);
        return [
          0x5b,
          0x83,
          ...pkg(
            [
              ...defName(0),
              id,
              ...le(address, 4),
              length,
              ...inScope(0, () => this.block(t)),
            ],
            t.at,
          ),
        ];
      }
      case "powerresource": {
        const level = this.number(arg(1), "PowerResource's level", 0xff);
        const order = this.number(arg(2), "PowerResource's order", 0xffff);
        return [
          0x5b,
          0x84,
          ...pkg(
            [
              ...defName(0),
              level,
              ...le(order, 2),
              ...inScope(0, () => this.block(t)),
            ],
            t.at,
          ),
        ];
      }
      case "method":
        return this.methodDef(t, a);
      case "mutex":
        return [
          0x5b,
          0x01,
          ...defName(0),
          arg(1) === null
            ? 0
            : this.number(arg(1), "Mutex's sync level", 0xff, SYNC_LEVEL),
        ];
      case "event":
        return [0x5b, 0x02, ...defName(0)];
      case "operationregion": {
        if (this.check) this.typecheck(t, n);
        const space = need(1, "an address space");
        let s: number;
        if (space.k === "id" && SPACES[lower(space.name)] !== undefined)
          s = SPACES[lower(space.name)];
        else s = this.number(space, "the address space", 0xff);
        const name = defName(0);
        // iasl knows a length that's a literal (not Zero, One or Ones, nor
        // what folds), and refuses one of 0 of a space ACPI defines.
        const length = need(3, "a length");
        if (this.check && length.k === "int") {
          if (isZero(this.truncate(length.v)) && s < 12)
            fail(t.at, "Operation Region declared with zero length");
        }
        const x = a[0]!;
        if (x.k === "id") {
          const e = this.ns.get(
            this.key(this.absolute(parsePath(x.name, x.at))),
          );
          if (e !== undefined)
            e.region = {
              space: s,
              length: length.k === "int" ? length.v.lo : 0xffffffff,
            };
        }
        return [
          0x5b,
          0x80,
          ...name,
          s,
          ...this.termArg(need(2, "an offset")),
          ...this.termArg(length),
        ];
      }
      case "datatableregion":
        if (this.check) this.typecheck(t, n);
        return [
          0x5b,
          0x88,
          ...defName(0),
          ...this.termArg(need(1, "a signature")),
          ...this.termArg(need(2, "an OEM ID")),
          ...this.termArg(need(3, "an OEM table ID")),
        ];
      case "field":
      case "indexfield":
      case "bankfield":
        if (this.check && n === "bankfield") this.typecheck(t, n);
        return this.field(t, n, a);
      case "createfield":
        if (this.check) this.typecheck(t, n);
        return [
          0x5b,
          0x13,
          ...this.termArg(need(0, "a source")),
          ...this.indexArg(need(1, "a bit index"), true),
          ...this.termArg(need(2, "a width")),
          ...this.bufferFieldWarning(n, a),
          ...this.tagSizeWarning(
            a[1] ?? null,
            a[2]?.k === "int" && a[2].v.hi === 0 ? a[2].v.lo : 0,
          ),
          ...defName(3),
        ];
      case "external": {
        // Not of another method's object, either.
        const x = a[0] ?? null;
        if (this.check && x !== null && x.k === "id")
          this.checkOwner(parsePath(x.name, x.at), x.name, x.at);
        // In the If (Zero) at the start.
        return [];
      }
      case "while": {
        if (a.length !== 1 || a[0] === null)
          fail(t.at, "While takes a predicate");
        this.loops++;
        try {
          return [
            0xa2,
            ...pkg([...this.termArg(a[0]!), ...this.block(t)], t.at),
          ];
        } finally {
          this.loops--;
        }
      }
      case "switch":
        // Outside a method, iasl's TrDoSwitch takes the DefinitionBlock
        // for it, and its third argument for the method's SerializeRule:
        // the remark is the DefinitionBlock's, once.
        if (this.method === null && !this.blockSerialized) {
          this.blockSerialized = true;
          this.warning(
            this.blockAt!,
            2119,
            "Control Method marked Serialized (Due to use of Switch operator)",
            "remark",
          );
        }
        // A While, to iasl.
        this.loops++;
        try {
          return this.switch(t);
        } finally {
          this.loops--;
        }
      case "case":
      case "default":
        return fail(t.at, `${t.name} outside a Switch`);
      case "break":
      case "continue":
        if (this.loops === 0 && this.check)
          this.report(t.at, "No enclosing While statement");
        return [n === "break" ? 0xa5 : 0x9f];
      case "noop":
        return [0xa3];
      case "breakpoint":
        return [0xcc];
      case "return": {
        const x = arg(0);
        const seg = this.method?.seg;
        // Outside a method, iasl's method analysis stops, without a word.
        if (!this.inMethod) this.methodWalkStop ??= t.at;
        // A value from a reserved method that returns none (but Zero,
        // which is Return ()'s).
        if (seg !== undefined && x !== null && !isId(x, "zero")) {
          const kind = reservedKind(seg);
          if (
            kind === "event" ||
            (kind === "predefined" && predefined(seg)![1] === "")
          )
            this.warning(
              t.at,
              3104,
              `Reserved method should not return a value (${shownName(this.method!.text!)})`,
            );
        }
        // Return () returns Zero, which iasl checks too.
        if (seg !== undefined)
          this.quietly(() => {
            const p = predefined(seg);
            const v =
              p === null || p[1] === ""
                ? null
                : x === null
                  ? ({ k: "id", name: "Zero", at: t.at } as Term)
                  : this.foldTerm(x);
            if (v !== null && isLiteral(v))
              checkPredefined(seg, this.checked(v), this.tooLarge);
          });
        return [0xa4, ...(x === null ? [0x00] : this.termArg(x))];
      }
      case "printf":
      case "fprintf": {
        if (t.k !== "call") return fail(t.at, `${t.name} takes a format`);
        const store = this.printf(t, n === "fprintf");
        return store === null ? [0xa3] : this.statement(store);
      }
      case "include":
        return fail(
          t.at,
          "Include isn't supported: give compile() the whole source",
        );
    }
    if (CREATE_FIELD[n] !== undefined) {
      const b = [
        CREATE_FIELD[n],
        ...this.termArg(need(0, "a source")),
        ...this.indexArg(need(1, "an index"), n === "createbitfield"),
        ...this.tagSizeWarning(a[1] ?? null, CREATE_FIELD_BITS[n]),
        ...this.bufferFieldWarning(n, a),
        ...defName(2),
      ];
      if (this.check) this.typecheck(t, n);
      return b;
    }
    this.statementTerm = t;
    return this.termArg(t);
  }

  /** The term that's a statement of its own, which iasl folds differently (ToBuffer with a target it doesn't). */
  private statementTerm: Term | null = null;

  private methodDef(t: Term, a: (Term | null)[]): Bytes {
    const x = a[0] ?? null;
    if (x === null || x.k !== "id") return fail(t.at, "Method needs a name");
    const args =
      a[1] === null || a[1] === undefined
        ? 0
        : this.number(a[1], "Method's argument count", 7);
    let serialized = false;
    const ser = a[2] ?? null;
    if (ser !== null) {
      if (isId(ser, "serialized")) serialized = true;
      else if (!isId(ser, "notserialized"))
        fail(ser.at, "Serialized or NotSerialized expected");
    }
    const sync =
      a[3] === null || a[3] === undefined
        ? 0
        : this.number(a[3], "Method's sync level", 0xff, SYNC_LEVEL);
    const saved = this.method;
    // Locals 0-7, then arguments 0-6: the method's own are set.
    const set = new Array<boolean>(15).fill(false);
    for (let i = 0; i < args; i++) set[8 + i] = true;
    this.method = {
      names: [],
      set,
      seg: lastSeg(x.name, x.at),
      text: x.name,
      uses: Array.from({ length: 15 }, () => ({ flags: 0, at: null })),
      key: this.key(this.absolute(parsePath(x.name, x.at))),
      createsNamed: hasSwitch(t.k === "call" ? (t.body ?? []) : []),
      at: t.at,
      serialized,
      args,
    };
    // A Switch makes its method Serialized (iasl's TrDoSwitch).
    if (!serialized && this.method.createsNamed === true) {
      this.method.serialized = true;
      this.warning(
        t.at,
        2119,
        "Control Method marked Serialized (Due to use of Switch operator)",
        "remark",
      );
    }
    this.temps = 0;
    const savedScope = this.scope;
    this.scope = this.absolute(parsePath(x.name, x.at));
    let body: Bytes;
    try {
      body = this.block(t);
    } finally {
      this.scope = savedScope;
    }
    const m = this.method;
    this.method = saved;
    // Locals set but not used, and arguments not used (but a reserved
    // method's), as iasl tells (LkIsObjectUsed).
    for (let k = 0; k < 8; k++) {
      const u = m.uses![k];
      if (u.flags === 1)
        this.warning(
          u.at!,
          3144,
          `Method Local is set but never used (Local${k})`,
        );
    }
    if (!m.seg!.startsWith("_"))
      for (let k = 0; k < args; k++)
        if ((m.uses![8 + k].flags & 2) === 0)
          this.warning(
            t.at,
            2146,
            `Method Argument is never used (Arg${k})`,
            "remark",
          );
    // iasl's analysis of the method's Returns (MtMethodAnalysisWalkEnd).
    const r = returnCounts(t.k === "call" ? (t.body ?? []) : []);
    if (r.withValue > 0 && r.noValue > 0)
      this.warning(
        t.at,
        3115,
        `Not all control paths return a value (${shownPath(m.key!)})`,
      );
    const p = reservedKind(m.seg!) === "predefined" ? predefined(m.seg!) : null;
    if (p !== null && p[1] !== "" && r.noValue > 0)
      this.warning(
        t.at,
        3107,
        `Reserved method must return a value (${[...p[1].replace("N", "")].map((c) => RETURN_TYPE_NAMES[c]).join("/")} required for ${m.seg})`,
      );
    // A Switch's temporary names, the last first, before the rest; they
    // make the method Serialized.
    if (m.names.length > 0) serialized = true;
    const names: Bytes = [];
    for (let i = m.names.length - 1; i >= 0; i--) append(names, m.names[i]);
    const flags = args | (serialized ? 8 : 0) | (sync << 4);
    return [
      0x14,
      ...pkg(
        [
          ...this.recorded(x, () => this.declName(x.name, x.at)),
          flags,
          ...names,
          ...body,
        ],
        t.at,
      ),
    ];
  }

  // Switch, as iasl turns it into While (One) { Store; If ... Else ...; Break }.

  private switch(t: Term): Bytes {
    if (
      t.k !== "call" ||
      t.args === null ||
      t.args.length !== 1 ||
      t.args[0] === null ||
      t.body === null
    )
      return fail(t.at, "Switch takes a value and a block");
    const m = this.method ?? this.tableTemps;
    if (this.temps >= 36) fail(t.at, "too many Switches");
    const temp =
      "_T_" +
      (this.temps < 10
        ? String(this.temps)
        : String.fromCharCode(0x41 + this.temps - 10));
    this.temps++;
    const value = t.args[0];
    // The temporary's type is the value's, if it says (iasl's Btype).
    const kind = this.switchType(value);
    // iasl's TrDoSwitch warns unless the keyword's type in its table is
    // just one of those: not a name's, a local's or a method's.
    const v = this.lowerOps(value);
    if (
      v.k !== "int" &&
      v.k !== "str" &&
      !(
        (v.k === "id" || v.k === "call") &&
        [BTYPE_INTEGER, BTYPE_STRING, BTYPE_BUFFER].includes(
          KEYWORDS[lower(v.name)]?.[0] ?? 0,
        )
      )
    )
      this.warning(
        value.at,
        3124,
        "Switch expression is not a static Integer/Buffer/String data type, defaulting to Integer",
      );
    const tempBytes = pathBytes({ root: false, up: 0, segs: [temp] });
    m.names.push([
      0x08,
      ...tempBytes,
      ...(kind === "string"
        ? [0x0d, 0x00]
        : kind === "buffer"
          ? [0x11, 0x02, 0x00]
          : [0x00]),
    ]);
    const cases: {
      value: Term;
      body: (Term | null)[];
      at: Pos;
      term: Term;
    }[] = [];
    let fallback: (Term | null)[] | null = null;
    let fallbackTerm: Term | null = null;
    for (const c of t.body) {
      if (c === null) continue;
      const n = c.k === "call" || c.k === "id" ? lower(c.name) : "";
      if (
        n === "case" &&
        c.k === "call" &&
        c.args !== null &&
        c.args.length === 1 &&
        c.args[0] !== null
      ) {
        if (
          this.check &&
          cases.some((x) => sameCaseValue(x.value, c.args![0]!))
        )
          fail(c.at, "Case value already specified");
        cases.push({ value: c.args[0], body: c.body ?? [], at: c.at, term: c });
      } else if (n === "default") {
        if (fallback !== null) fail(c.at, "a second Default");
        fallback = c.k === "call" ? (c.body ?? []) : [];
        fallbackTerm = c;
      } else {
        fail(c.at, "only Case and Default are in a Switch");
      }
    }
    if (cases.length === 0) fail(t.at, "a Switch without a Case");
    const chain = (i: number): Bytes => {
      const c = cases[i];
      let predicate: Bytes;
      if (
        c.value.k === "call" &&
        ["package", "varpackage"].includes(lower(c.value.name))
      ) {
        // LNot (LEqual (Match (Package () {...}, MEQ, _T_x, MTR, Zero, Zero), Ones))
        predicate = [
          0x92,
          0x93,
          0x89,
          ...this.termArg(c.value),
          0x01,
          ...tempBytes,
          0x00,
          0x00,
          0x00,
          0xff,
        ];
      } else {
        predicate = [0x93, ...tempBytes, ...this.termArg(c.value)];
      }
      const head = [0xa0, ...pkg([...predicate, ...this.terms(c.body)], c.at)];
      if (i + 1 < cases.length)
        return [...head, 0xa1, ...pkg(chain(i + 1), cases[i + 1].at)];
      if (fallback !== null)
        return [...head, 0xa1, ...pkg(this.terms(fallback), t.at)];
      return head;
    };
    const store = [0x70, ...this.termArg(value), ...tempBytes];
    const out = [0xa2, ...pkg([0x01, ...store, ...chain(0), 0xa5], t.at)];
    if (this.nested !== null) {
      // Each Case is its If, the Default the last Else: found by their
      // PkgLengths, after the While's One and the Store.
      const spans: AslSpan[] = [];
      let pc = 1 + (out[1] >> 6) + 1 + 1 + store.length;
      for (let i = 0; i < cases.length; i++) {
        const end = pkgEndAt(out, pc + 1);
        const c = cases[i].term;
        spans.push({
          start: pc,
          end,
          first: firstLine(c) - 1,
          last: afterLast(c),
        });
        if (i + 1 < cases.length) pc = end + 1 + (out[end + 1] >> 6) + 1;
        else if (fallbackTerm !== null)
          spans.push({
            start: end,
            end: pkgEndAt(out, end + 1),
            first: firstLine(fallbackTerm) - 1,
            last: afterLast(fallbackTerm),
          });
      }
      // First, as the lists in it are found after it, before it.
      this.nested.unshift({ bytes: out, spans, terms: [] });
    }
    return out;
  }

  private switchType(t: Term): "integer" | "string" | "buffer" {
    if (t.k === "str") return "string";
    if (t.k === "call") {
      const n = lower(t.name);
      if (["tostring", "todecimalstring", "tohexstring"].includes(n))
        return "string";
      if (
        [
          "buffer",
          "tobuffer",
          "resourcetemplate",
          "touuid",
          "unicode",
        ].includes(n)
      )
        return "buffer";
    }
    return "integer";
  }

  // Fields.

  private field(t: Term, n: string, a: (Term | null)[]): Bytes {
    if (t.k !== "call" || t.body === null)
      return fail(t.at, `${t.k === "call" ? t.name : ""} needs its list`);
    // iasl finds a backwards Offset before it looks names up.
    if (this.check) {
      let bit = 0;
      const list = t.body;
      for (let k = 0; k < list.length; k++) {
        const x = list[k];
        if (x === null || x.k === "id") {
          const w = list[k + 1] ?? null;
          if (w !== null && w.k === "int" && w.v.hi === 0) bit += w.v.lo;
          k++;
        } else if (x.k === "call" && lower(x.name) === "offset") {
          const b = (x.args ?? [])[0] ?? null;
          if (b === null || b.k !== "int" || b.v.hi !== 0) continue;
          if (b.v.lo * 8 < bit) fail(b.at, "Invalid backwards offset");
          bit = b.v.lo * 8;
        }
      }
    }
    let head: Bytes;
    let i: number;
    const nameAt = (k: number): Bytes => {
      const x = a[k] ?? null;
      if (x === null || x.k !== "id") return fail(t.at, "a name expected");
      return this.name(x.name, x.at);
    };
    if (n === "field") {
      head = nameAt(0);
      i = 1;
    } else if (n === "indexfield") {
      head = [...nameAt(0), ...nameAt(1)];
      i = 2;
    } else {
      const v = a[2] ?? null;
      if (v === null) return fail(t.at, "BankField needs a bank value");
      head = [...nameAt(0), ...nameAt(1), ...this.termArg(v)];
      i = 3;
    }
    const access = this.keyword(a[i] ?? null, ACCESS, "an access type", 0);
    const lockArg = a[i + 1] ?? null;
    let lock = 0;
    if (lockArg !== null) {
      if (isId(lockArg, "lock")) lock = 1;
      else if (!isId(lockArg, "nolock"))
        fail(lockArg.at, "Lock or NoLock expected");
    }
    const update = this.keyword(a[i + 2] ?? null, UPDATE, "an update rule", 0);
    const flags = access | (lock << 4) | (update << 5);
    // iasl checks a Field's or BankField's region (not an IndexField's):
    // its length against the access, its space's access, and that each
    // unit fits, where the length is a literal (XfNamespaceLocateBegin).
    let regionBits = 0;
    const r = a[0] ?? null;
    if (this.check && n !== "indexfield" && r !== null && r.k === "id") {
      const key = this.lookup(parsePath(r.name, r.at), this.scope, true);
      const region = key === null ? undefined : this.ns.get(key)?.region;
      if (region !== undefined) {
        const min = ACCESS_BYTES[access];
        if (region.length !== 0 && region.length < min)
          fail(r.at, "Access width is greater than region size");
        // EmbeddedControl, SystemCMOS and GeneralPurposeIo; SMBus, IPMI
        // and GenericSerialBus.
        if ([3, 5, 8].includes(region.space) && access !== 1)
          fail(r.at, "Host Operation Region requires ByteAcc access");
        if ([4, 7, 9].includes(region.space) && access !== 5)
          fail(r.at, "Host Operation Region requires BufferAcc access");
        regionBits = (region.length * 8) % 2 ** 32;
      }
    }
    const list = this.fieldList(t.body, regionBits, access);
    const op = n === "field" ? 0x81 : n === "indexfield" ? 0x86 : 0x87;
    return [0x5b, op, ...pkg([...head, flags, ...list], t.at)];
  }

  /** A keyword of `words` (lower case) as its index; `fallback` where it's left out. */
  private keyword(
    t: Term | null,
    words: string[],
    what: string,
    fallback: number,
  ): number {
    if (t === null) return fallback;
    const k = t.k === "id" ? words.indexOf(lower(t.name)) : -1;
    if (k < 0) return fail(t.at, `${what} expected`);
    return k;
  }

  private fieldList(list: (Term | null)[], regionBits = 0, access = 0): Bytes {
    const out: Bytes = [];
    let bit = 0;
    for (let i = 0; i < list.length; i++) {
      const x = list[i];
      if (x === null || x.k === "id") {
        // A unit (a name, or none: reserved) and its width.
        const w = list[i + 1];
        if (w === undefined || w === null)
          return fail(x?.at ?? this.at, "a field's width expected");
        const bits = this.number(w, "a field's width", 0xfffffff);
        i++;
        if (x === null) {
          // A reserved field of no bits is left out when optimizing, as iasl does.
          if (bits > 0 || !this.optimize)
            out.push(0x00, ...fieldLength(bits, w.at));
        } else {
          const p = parsePath(x.name, x.at);
          if (p.root || p.up > 0 || p.segs.length !== 1)
            fail(x.at, "a field's name is one NameSeg");
          append(
            out,
            this.recorded(x, () => pathBytes(p)),
          );
          append(out, fieldLength(bits, w.at));
          if (regionBits !== 0) {
            // XfCheckFieldRange.
            const end = bit + bits;
            const width = ACCESS_BYTES[access] * 8;
            if (end > regionBits)
              fail(x.at, "Field Unit extends beyond region limit");
            if (Math.ceil(end / width) * width > regionBits)
              fail(
                x.at,
                "Access width of Field Unit extends beyond region limit",
              );
          }
        }
        bit += bits;
        continue;
      }
      // What iasl's parser recovered from is no unit, to its field walk.
      if (x.k === "error") continue;
      if (x.k !== "call") return fail(x.at, "a field unit expected");
      const n = lower(x.name);
      const a = x.args ?? [];
      if (n === "offset") {
        const byte = this.number(a[0] ?? null, "Offset's byte", 0xfffffff);
        const bits = byte * 8 - bit;
        if (bits < 0) fail(a[0]!.at, "Invalid backwards offset");
        // Even of no bits, as iasl has it.
        out.push(0x00, ...fieldLength(bits, x.at));
        bit = byte * 8;
      } else if (n === "accessas") {
        const type = this.keyword(a[0] ?? null, ACCESS, "an access type", 0);
        access = type;
        const attr = a[1] ?? null;
        if (attr === null) out.push(0x01, type, 0);
        else if (
          attr.k === "call" &&
          EXTENDED_ATTRIBS[lower(attr.name)] !== undefined
        ) {
          const len = this.number(
            (attr.args ?? [])[0] ?? null,
            "the access length",
            0xff,
          );
          out.push(0x03, type, EXTENDED_ATTRIBS[lower(attr.name)], len);
        } else if (attr.k === "id" && ATTRIBS[lower(attr.name)] !== undefined) {
          out.push(0x01, type, ATTRIBS[lower(attr.name)]);
        } else {
          out.push(0x01, type, this.number(attr, "an access attribute", 0xff));
        }
      } else if (n === "connection") {
        const c = a[0] ?? null;
        if (c === null)
          return fail(x.at, "Connection needs a resource or a name");
        if (c.k === "id") out.push(0x02, ...this.name(c.name, c.at));
        else {
          // One descriptor, as a Buffer, without an end tag.
          const d = resourceDescriptor(c, this.resourceContext());
          out.push(
            0x02,
            0x11,
            ...pkg([...this.integer(u64(d.length)), ...d], x.at),
          );
        }
      } else {
        fail(x.at, `${x.name} isn't a field unit`);
      }
    }
    return out;
  }

  resourceContext(): ResourceContext {
    return {
      number: (t, what, max, limit) => this.number(t, what, max, limit),
      constant: (t) => this.constantOf(t),
      check: this.check,
      warning: (at, id, reason) => this.warning(at, id, reason),
    };
  }

  // Data.

  /** A Name's value: a DataRefObject (folded, if optimizing). */
  private data(t: Term): Bytes {
    if (this.check) {
      // A Name's value is data: a constant, an object that's data, or (as
      // iasl folds them) an expression that comes to a constant.
      const x = this.foldTerm(t);
      const n = x.k === "call" || x.k === "id" ? lower(x.name) : "";
      if (x.k === "id" && !["zero", "one", "ones", "revision"].includes(n))
        fail(
          x.at,
          "Name's value is data, not a name, local, argument or the like",
        );
      if (x.k === "call" && !DATA_OBJECTS.has(n)) {
        if (
          this.optimize &&
          (FOLD[n] !== undefined ||
            FOLD_TYPED[n] !== undefined ||
            n === "index" ||
            n === "match")
        )
          fail(
            x.at,
            "Non-reducible expression (Constant is required for Name operator)",
          );
        if (
          FOLD[n] === undefined &&
          FOLD_TYPED[n] === undefined &&
          n !== "index" &&
          n !== "match"
        )
          fail(x.at, `Name's value is data, not ${x.name}`);
      }
    }
    return this.termArg(t);
  }

  /** The scopes an External's path implies, which exist (untyped) once it's declared. */
  private readonly implied = new Set<string>();

  /** Whether the table has declared an object at a path so far (or it's the root's), or only an External's path implies it. */
  private existing(segs: string[]): "object" | "implied" | null {
    const k = this.key(segs);
    if (segs.length === 0 || this.ns.has(k)) return "object";
    if (segs.length === 1 && ROOT_OBJECTS.includes(segs[0])) return "object";
    return this.implied.has(k) ? "implied" : null;
  }

  /**
   * The object a Scope opens: a NameSeg alone is found by the search
   * toward the root, as AML finds it; a path is where it says. Checked
   * (as iasl does, in the text's order) while declaring.
   */
  private scopeTarget(x: Term & { k: "id" }, checking: boolean): string[] {
    const p = parsePath(x.name, x.at);
    const check = checking && this.check;
    if (!p.root && p.up > this.scope.length) {
      if (check)
        fail(x.at, `One or more prefix Scopes do not exist (${x.name})`);
      return this.absolute(p);
    }
    let path: string[] | null = null;
    if (!p.root && p.up === 0 && p.segs.length === 1) {
      for (let i = this.scope.length; i >= 0 && path === null; i--) {
        const segs = this.scope.slice(0, i).concat(p.segs);
        if (this.existing(segs) !== null) path = segs;
      }
      if (path === null) {
        if (check)
          return this.missingScope(
            x,
            `Object not found or not accessible from current scope (${shownName(x.name)})`,
          );
        return this.absolute(p);
      }
    } else path = this.absolute(p);
    if (check) {
      const e = this.existing(path);
      if (e === null)
        return this.missingScope(
          x,
          `One or more objects within the Pathname do not exist (${x.name})`,
        );
      const entry = this.ns.get(this.key(path));
      const type = e === "implied" ? "Untyped" : entry?.type;
      // Data becomes a scope, with a remark (LdNamespace1Begin).
      if (
        entry !== undefined &&
        entry.external === null &&
        (type === "Data" ||
          type === "Integer" ||
          type === "String" ||
          type === "Buffer")
      ) {
        const name = EXTERNAL_TYPES[entry.etype ?? 0] ?? "Untyped";
        this.warning(
          x.at,
          2117,
          `Existing object has invalid type for Scope operator (${shownName(x.name)} [${name}], changing type to [Scope])`,
          "remark",
        );
        entry.type = "Scope";
        entry.btype = 0;
      } else if (type !== undefined && !SCOPE_TYPES.has(type))
        this.report(
          x.at,
          `Existing object has invalid type for Scope operator (${shownName(x.name)} [${type}])`,
        );
    }
    return path;
  }

  /**
   * A Scope of what doesn't exist: an error, and the scope made, as iasl
   * makes it (LdNamespace1Begin), so that what's declared in it is there.
   */
  private missingScope(x: Term & { k: "id" }, reason: string): string[] {
    this.report(x.at, reason);
    const path = this.absolute(parsePath(x.name, x.at));
    this.ns.set(this.key(path), {
      method: false,
      external: null,
      type: "Scope",
      defined: true,
    });
    this.nodes = null;
    return path;
  }

  /** _PTS, _WAK, _S0_ to _S5_ and _TTS are declared only at the root. */
  private checkRootOnly(path: string[], x: Term & { k: "id" }): void {
    if (this.check && path.length > 1 && ROOT_ONLY.has(path[path.length - 1]))
      fail(
        x.at,
        `declaration of this named object outside root scope is illegal (${shownName(x.name)})`,
      );
  }

  /** iasl's checks of a Name that's a reserved name: what it must be, and its _HID's or _CID's IDs. */
  private checkReservedName(x: Term & { k: "id" }, value: Term): void {
    const seg = lastSeg(x.name, x.at);
    if (seg[0] !== "_") return;
    if (isEventMethod(seg))
      fail(
        x.at,
        "Reserved name must be a control method (with zero arguments)",
      );
    const p = predefined(seg);
    if (p === null) return;
    if (p[0].replace("+", "") !== "")
      fail(x.at, "Reserved name must be a control method (with arguments)");
    if (p[1] === "")
      fail(
        x.at,
        "Reserved name must be a control method (with zero arguments)",
      );
    const v = this.foldTerm(value);
    checkPredefined(seg, this.checked(v), this.tooLarge);
    if (seg === "_HID" || seg === "_CID") {
      const ids =
        seg === "_CID" && v.k === "call" && lower(v.name) === "package"
          ? (v.body ?? [])
          : [v];
      for (const id of ids)
        if (id !== null && id.k === "str")
          checkId(
            { v: String.fromCharCode(...id.v), at: id.at },
            seg === "_HID",
          );
    }
  }

  /** A value as iasl's checks of reserved names see it. */
  private checked(t: Term): Element {
    const at = t.at;
    switch (t.k) {
      case "int":
        return { kind: "I", at, value: t.v.hi === 0 ? t.v.lo : Infinity };
      case "str":
        return { kind: "S", at };
      case "id": {
        const n = lower(t.name);
        if (n === "zero") return { kind: "I", at, value: 0, keyword: "Zero" };
        if (n === "one") return { kind: "I", at, value: 1, keyword: "One" };
        if (n === "ones")
          return { kind: "I", at, value: Infinity, keyword: "Ones" };
        if (this.isConstantKeyword(t.name))
          return { kind: t.name.toUpperCase(), at };
        return { kind: "R", at };
      }
      case "call": {
        const n = lower(t.name);
        if (BUFFER_DATA.has(n)) return { kind: "B", at };
        if (n === "eisaid") {
          const id = t.args?.[0] ?? null;
          return { kind: "I", at, value: id === null ? 0 : eisaId(id) };
        }
        if (n === "package" || n === "varpackage") {
          const xs = (t.body ?? []).filter((x): x is Term => x !== null);
          let lengthTerm = t.args?.[0] ?? null;
          if (lengthTerm !== null && isKeywordConstant(lengthTerm))
            lengthTerm = null;
          const declared =
            lengthTerm === null
              ? null
              : this.constantOf(this.foldTerm(lengthTerm));
          // Its own error comes first; of the count as the table's integers
          // have it.
          if (
            n === "package" &&
            declared !== null &&
            this.truncate(declared).hi === 0 &&
            this.truncate(declared).lo < xs.length
          )
            fail(at, "Initializer list longer than declared package length");
          return {
            kind: "P",
            at,
            length:
              declared === null
                ? xs.length
                : declared.hi === 0
                  ? declared.lo
                  : Infinity,
            elements: xs.map((x) => this.checked(this.foldTerm(x))),
          };
        }
        return { kind: t.name.toUpperCase(), at };
      }
    }
    return { kind: "EXPRESSION", at };
  }

  /**
   * iasl's error of a reference that its load met before what it refers
   * to (XfNamespaceLocateBegin): where neither is in a method, or both
   * are in the same one.
   */
  private checkForward(key: string, text: string, at: Pos): void {
    const segs = key.slice(1).split(".");
    let owner: string | null = null;
    for (let i = segs.length - 1; i >= 1 && owner === null; i--) {
      const k = this.key(segs.slice(0, i));
      if (this.ns.get(k)?.method === true) owner = k;
    }
    const from = this.method?.key ?? null;
    if ((from === null && owner === null) || (from !== null && from === owner))
      this.report(at, `Illegal forward reference (${shownName(text)})`);
  }

  /**
   * iasl's check that what's referred to isn't another method's object,
   * which exists only while it runs (XfValidateCrossReference): one
   * declared in a method may be referred to only from that method (not a
   * method in it). A method's call isn't checked.
   */
  private checkOwner(p: Path, text: string, at: Pos): void {
    const k = this.lookup(p, this.scope, true);
    if (k === null || k === "\\") return;
    if (this.ns.get(k)?.method === true) return;
    const segs = k.slice(1).split(".");
    let owner: string | null = null;
    for (let i = segs.length - 1; i >= 1 && owner === null; i--) {
      const e = this.ns.get(this.key(segs.slice(0, i)));
      if (e !== undefined && e.type === "Method" && e.defined === true)
        owner = this.key(segs.slice(0, i));
    }
    if (owner !== null && owner !== (this.method?.key ?? null))
      fail(
        at,
        `Object is created temporarily in another method and cannot be accessed (${shownName(text)})`,
      );
  }

  /** The Btype iasl gives a Name's value (its op's AcpiBtype): what its keyword gives. */
  private valueBtype(v: Term): number {
    v = this.lowerOps(v);
    if (v.k === "int") return BTYPE_INTEGER;
    if (v.k === "str") return BTYPE_STRING;
    if (v.k === "id" || v.k === "call")
      return KEYWORDS[lower(v.name)]?.[0] ?? 0;
    return 0;
  }

  /** Whether methods' Btypes are being worked out (no errors then). */
  private typing = false;
  /** Each method's Btype, once worked out: null where it can't be (unknown, or not yet). */
  private readonly methodBtypes = new Map<string, number | null>();

  /** The method the table defines that a term calls, by its key, or null. */
  private calledMethod(x: Term): string | null {
    if (x.k === "call") {
      if (KEYWORDS[lower(x.name)] !== undefined || x.body !== null) return null;
    } else if (x.k !== "id" || this.isConstantKeyword(x.name)) return null;
    let k: string | null;
    try {
      k = this.lookup(parsePath(x.name, x.at), this.scope, true);
    } catch {
      return null;
    }
    const e = k === null ? undefined : this.ns.get(k);
    return e?.method === true && e.body !== undefined ? k : null;
  }

  /**
   * A method's Btype, as iasl's method typing gives it
   * (AnMethodTypingWalkEnd): what its Returns' values may be, a method's
   * call among them what that method returns. Null where one of them
   * can't be told.
   */
  private methodBtype(key: string): number | null {
    if (this.methodBtypes.has(key)) return this.methodBtypes.get(key)!;
    this.methodBtypes.set(key, null);
    const e = this.ns.get(key);
    if (e?.body === undefined) return null;
    const { scope, typing } = this;
    this.scope = key.slice(1).split(".");
    this.typing = true;
    let btype: number | null = 0;
    const walk = (list: (Term | null)[]) => {
      for (const t of list) {
        if (btype === null) return;
        if (t === null || t.k !== "call") continue;
        const n = lower(t.name);
        if (n === "method") continue;
        if (n === "return") {
          const x = t.args?.[0] ?? null;
          if (x === null) continue;
          const method = this.calledMethod(x);
          const b =
            method !== null ? this.methodBtype(method) : this.operandBtype(x);
          btype = b === null ? null : btype | b;
          continue;
        }
        if (t.body !== null) walk(t.body);
      }
    };
    try {
      walk(e.body);
    } finally {
      this.scope = scope;
      this.typing = typing;
    }
    this.methodBtypes.set(key, btype);
    return btype;
  }

  /** An operand's Btype, as iasl's AnGetBtype has it; null where it isn't checked (a method's call, a name it can't type). */
  private operandBtype(t: Term): number | null {
    t = this.lowerOps(t);
    if (t.k === "error") return 0;
    if (t.k === "int") return BTYPE_INTEGER;
    if (t.k === "str") return BTYPE_STRING;
    if (t.k === "call") {
      const k = KEYWORDS[lower(t.name)];
      return k === undefined ? null : k[0];
    }
    if (t.k !== "id") return null;
    const n = lower(t.name);
    if (/^(local[0-7]|arg[0-6])$/.test(n)) return BTYPE_ANY;
    if (this.isConstantKeyword(t.name) || n === "debug")
      return KEYWORDS[n]?.[0] ?? null;
    // Match's MTR and the like: Integers.
    if (MATCH.includes(n)) return BTYPE_INTEGER;
    if (RESERVED_SEGS.has(t.name.toUpperCase())) return null;
    if (this.tag(t.name, t.at) !== null) return null;
    let k = this.lookup(parsePath(t.name, t.at), this.scope, true);
    for (let hops = 0; k !== null && hops < 8; hops++) {
      const e = this.ns.get(k);
      // The root's own objects, as ACPICA's predefined names have them
      // (AcpiGbl_PreDefinedNames), unless the table declares them.
      const root = e === undefined ? ROOT_ETYPES[k] : undefined;
      if (root !== undefined) {
        if (root !== null) return etypeBtype(root);
        if (!this.typing)
          this.report(t.at, "Internal compiler error (could not map type)");
        return 0;
      }
      if (e === undefined || e.method) return null;
      // A scope made for a Scope of what didn't exist has no type iasl can
      // map to a Btype (AnMapEtypeToBtype).
      if (e.type === "Scope") {
        if (!this.typing)
          this.report(t.at, "Internal compiler error (could not map type)");
        return 0;
      }
      if (e.alias === undefined) return e.btype ?? null;
      k = this.lookup(e.alias[0], e.alias[1], true);
    }
    return null;
  }

  /**
   * iasl's operand type checks (AnOperandTypecheckWalkEnd): each operand
   * of an operator has a type its operand may have, or something in
   * common with it; then Store's (AnAnalyzeStoreOperator).
   */
  private typecheck(t: Term, n: string): void {
    if (t.k !== "call") return;
    // LNotEqual, LLessEqual and LGreaterEqual are LNot of LEqual, LGreater
    // and LLess to iasl, which checks those, but not the names among their
    // operands (copies, that it hasn't looked up).
    const inverse = INVERSE_COMPARISONS[n];
    if (inverse !== undefined) n = inverse;
    const k = KEYWORDS[n];
    if (k === undefined || k[2] === null) return;
    const a = t.args ?? [];
    // Whose operands are checked from which (iasl skips the names and
    // keywords before them).
    const first = TYPECHECK_FROM[n] ?? 0;
    // A Buffer's or a Package's constant length isn't.
    if (BUFFER_DATA.has(n) || n === "package" || n === "varpackage") {
      const len = a[0] ?? null;
      if (len === null || len.k === "int") return;
    }
    if (n === "store" && isId(a[1] ?? null, "debug")) return;
    const args = k[2];
    for (let i = 0; i < args.length; i++) {
      const x = a[first + i] ?? null;
      if (x === null) continue;
      // A new name (a CreateField's) has no type yet.
      if (args[i] === 0x0e) continue;
      if (args[i] === 0x0f && isId(x, "zero")) continue;
      if (
        inverse !== undefined &&
        x.k === "id" &&
        !this.isConstantKeyword(x.name) &&
        !isId(x, "debug")
      )
        continue;
      const required = argBtype(args[i]);
      // A method's call: what its Returns give (AnCheckMethodReturnValue),
      // a warning since ACPICA 20251212's source (its binary's an error).
      // A method's name is a reference, not a call, to some operators.
      const method =
        x.k === "id" && NOT_INVOKED.has(n) ? null : this.calledMethod(x);
      if (method !== null) {
        const e = this.ns.get(method)!;
        const returns = this.methodBtype(method);
        if (
          returns !== null &&
          returns !== 0 &&
          e.noValue !== true &&
          e.someNoValue !== true &&
          (returns & required) === 0
        )
          this.warning(
            x.at,
            3058,
            `Invalid type (Method returns [${formatBtype(returns)}], ${k[1]} operator requires [${formatBtype(required)}])`,
          );
        continue;
      }
      const actual = this.operandBtype(x);
      if (actual === null) continue;
      if ((actual & required) === 0)
        this.report(
          x.at,
          `Invalid type ([${formatBtype(actual)}] found, ${k[1]} operator requires [${formatBtype(required)}])`,
        );
    }
    if (n === "store") this.checkStore(a[0] ?? null, a[1] ?? null);
  }

  /** AnAnalyzeStoreOperator: a package is stored only to a package, and only a package to one. */
  private checkStore(source: Term | null, target: Term | null): void {
    if (source === null || target === null) return;
    source = this.lowerOps(source);
    target = this.lowerOps(target);
    const opName = (x: Term) =>
      x.k === "call" || x.k === "id" ? lower(x.name) : "";
    const s = opName(source);
    if (["derefof", "store", "copyobject", "index", "refof"].includes(s))
      return;
    if (source.k === "call" && KEYWORDS[s] === undefined) return;
    if (
      ["debug", "derefof", "refof", "index", "store"].includes(opName(target))
    )
      return;
    const local = (x: Term) =>
      x.k === "id" && /^(local[0-7]|arg[0-6])$/i.test(x.name);
    if (local(source) || local(target)) return;
    // An External that's UnknownObj, or a name that isn't there.
    const node = (x: Term): string | null | undefined => {
      if (
        x.k !== "id" ||
        this.isConstantKeyword(x.name) ||
        RESERVED_SEGS.has(x.name.toUpperCase())
      )
        return undefined;
      const key = this.lookup(parsePath(x.name, x.at), this.scope, true);
      if (key === null) return null;
      const e = this.ns.get(key);
      if (
        e !== undefined &&
        e.external !== null &&
        e.external.type === 0 &&
        e.defined !== true
      )
        return null;
      return key;
    };
    const sn = node(source);
    const tn = node(target);
    if (sn === null || tn === null) return;
    // The same object both: a warning of iasl's.
    if (sn !== undefined && sn === tn) {
      this.warning(
        target.at,
        3023,
        "Duplicate value in list (Source is the same as Target)",
      );
      return;
    }
    const sb = this.operandBtype(source) ?? 0xfffffffe;
    const tb = this.operandBtype(target) ?? 0xfffffffe;
    if ((sb & BTYPE_PACKAGE) !== 0) {
      if ((tb & BTYPE_PACKAGE) === 0)
        fail(
          target.at,
          "Invalid type (Source is [Package], Target must be a package also)",
        );
    } else if ((tb & BTYPE_PACKAGE) !== 0)
      fail(
        source.at,
        "Invalid type (Target is [Package], Source must be a package also)",
      );
  }

  /** A method's call's arguments, whose values iasl doesn't check are returned. */
  private readonly callArgs = new WeakSet<Term>();

  /** iasl's check of a call whose value is used: that the method returns one (AnCheckMethodReturnValue). */
  private checkReturnsValue(t: Term & { k: "call" }): void {
    const p = parsePath(t.name, t.at);
    const k = this.lookup(p, this.scope, true);
    // Reported, and the compilation goes on (what it's stored to is set);
    // given only if iasl's method analysis gets past the method's end,
    // where it marks the method so.
    const e = k === null ? undefined : this.ns.get(k);
    if (e?.noValue === true && this.check) {
      this.report(t.at, `Called method returns no value (${shownPath(k!)})`);
      this.afterWalk.set(this.errors[this.errors.length - 1], e.end ?? t.at);
    }
    if (e?.someNoValue === true) {
      this.warning(
        t.at,
        3122,
        `Called method may not always return a value (${shownPath(k!)})`,
      );
      this.afterWalk.set(this.found[this.found.length - 1], e.end ?? t.at);
    }
  }

  /**
   * Errors and warnings that iasl gives only if its method analysis gets
   * past where (a method's end, where it marks what the method returns).
   */
  private readonly afterWalk = new Map<object, Pos>();

  /** Whether iasl's method analysis gets past at. */
  private walkPast(at: Pos | undefined): boolean {
    const stop = this.methodWalkStop;
    return (
      at === undefined ||
      stop === null ||
      at.line < stop.line ||
      (at.line === stop.line && at.column < stop.column)
    );
  }

  /** CondRefOf's name, which iasl doesn't shorten. */
  private condRefOfName(t: Term): Bytes {
    const saved = this.inCondRefOf;
    this.inCondRefOf = t.k === "id";
    try {
      return this.superName(t);
    } finally {
      this.inCondRefOf = saved;
    }
  }

  /** A Package's or VarPackage's element: a name is a reference to it, not a call. */
  private element(t: Term): Bytes {
    if (t.k === "id" && !this.isConstantKeyword(t.name))
      return this.recorded(t, () => this.name(t.name, t.at));
    return this.termArg(t);
  }

  private isConstantKeyword(name: string): boolean {
    return (
      ["zero", "one", "ones", "revision", "debug", "timer"].includes(
        lower(name),
      ) || /^(local[0-7]|arg[0-6])$/i.test(name)
    );
  }

  private bufferOf(t: Extract<Term, { k: "call" }>): Bytes {
    const a = t.args ?? [];
    const list = t.body ?? [];
    let init: Bytes;
    if (list.length === 1 && list[0] !== null && list[0].k === "str") {
      init = [...list[0].v, 0];
    } else {
      init = list.map((x) => {
        if (x === null) return fail(t.at, "an empty byte in a Buffer");
        return this.number(x, "a Buffer's byte", 0xff);
      });
    }
    const size = a[0] ?? null;
    // iasl's remark (OpnDoBuffer) is of a number or nothing, not Zero or
    // an expression.
    if (
      init.length === 0 &&
      (size === null || (size.k === "int" && eq(size.v, u64(0))))
    )
      this.warning(
        size?.at ?? t.at,
        2008,
        "Effective AML buffer length is zero",
        "remark",
      );
    // A number smaller than the initializers is their length, as iasl has
    // it; anything else (Zero, One, an expression) is the size as it is.
    const sizeBytes =
      size === null ||
      (size.k === "int" && size.v.hi === 0 && size.v.lo < init.length)
        ? this.integer(u64(init.length))
        : this.termArg(size);
    return [0x11, ...pkg([...sizeBytes, ...init], t.at)];
  }

  /**
   * iasl's remarks of a Package's count (OpnDoPackage): one larger than
   * the initializers, if there are any, and a package of none. Its count
   * is a number's, an expression's that folds (to Zero, if it's 0) or
   * none, Zero too for the second; not One's or Ones', nor what doesn't
   * fold.
   */
  private packageRemarks(t: Term, count: Term | null, n: number): void {
    let declared: U64 | null;
    if (count === null || isId(count, "zero")) declared = u64(0);
    else if (isKeywordConstant(count)) return;
    else {
      const c =
        count.k === "int" ? count.v : this.constantOf(this.foldTerm(count));
      if (c === null) return;
      declared = this.truncate(c);
    }
    const larger = declared.hi !== 0 || declared.lo > n;
    if (larger && n > 0)
      this.warning(
        count!.at,
        2063,
        "Initializer list shorter than declared package length",
        "remark",
      );
    // iasl 20251212 keeps a larger count in 32 bits.
    if ((larger ? declared.lo : n) === 0)
      this.warning(
        count?.at ?? t.at,
        2095,
        "Effective AML package length is zero",
        "remark",
      );
  }

  private packageOf(t: Extract<Term, { k: "call" }>, variable: boolean): Bytes {
    // An empty place between commas is nothing, to iasl.
    const list = (t.body ?? []).filter((x): x is Term => x !== null);
    const elements: Bytes = [];
    for (const x of list) append(elements, this.element(x));
    let count = (t.args ?? [])[0] ?? null;
    if (!variable) this.packageRemarks(t, count, list.length);
    // iasl takes no count from Zero, One or Ones: the initializers'.
    if (!variable && count !== null && isKeywordConstant(count)) count = null;
    if (!variable) {
      let n = list.length;
      if (count !== null) {
        this.checkWidth(count);
        const c = this.constantOf(this.foldTerm(count));
        const v = c === null ? null : this.truncate(c);
        if (v === null || v.hi !== 0 || v.lo > 0xff) {
          // Not a constant byte: a VarPackage.
          return [0x13, ...pkg([...this.termArg(count), ...elements], t.at)];
        }
        n = v.lo;
        if (n < list.length)
          fail(t.at, "Initializer list longer than declared package length");
      }
      return [0x12, ...pkg([n, ...elements], t.at)];
    }
    const sizeBytes =
      count === null ? this.integer(u64(list.length)) : this.termArg(count);
    return [0x13, ...pkg([...sizeBytes, ...elements], t.at)];
  }

  // Expressions.

  /** ASL 2.0's operators as ASL 1.0's calls. */
  private lowerOps(t: Term): Term {
    if (t.k === "index")
      return {
        k: "call",
        name: "Index",
        args: [t.a, t.i, null],
        body: null,
        at: t.at,
      };
    if (t.k !== "op") return t;
    const op = t.op;
    if (op === "!")
      return { k: "call", name: "LNot", args: [t.a], body: null, at: t.at };
    if (op === "~")
      return {
        k: "call",
        name: "Not",
        args: [t.a, null],
        body: null,
        at: t.at,
      };
    if (op === "++")
      return {
        k: "call",
        name: "Increment",
        args: [t.a],
        body: null,
        at: t.at,
      };
    if (op === "--")
      return {
        k: "call",
        name: "Decrement",
        args: [t.a],
        body: null,
        at: t.at,
      };
    const b = t.b!;
    if (op === "=") {
      const source = this.lowerOps(b);
      if (source.k === "call" && source.args !== null) {
        const k = ASSIGNABLE[lower(source.name)];
        if (k !== undefined) {
          const args = source.args.slice();
          while (args.length <= k) args.push(null);
          const old = args[k];
          if (old !== null && isId(old, "zero") && this.check)
            fail(old.at, "Zero isn't a target: leave it out");
          if (old === null || isId(old, "zero")) {
            args[k] = t.a;
            return { ...source, args };
          }
        }
      }
      return { k: "call", name: "Store", args: [b, t.a], body: null, at: t.at };
    }
    if (
      op.endsWith("=") &&
      op.length >= 2 &&
      !["==", "!=", "<=", ">="].includes(op)
    ) {
      const name = OPERATORS[op.slice(0, -1)];
      const args = name === "Divide" ? [t.a, b, null, t.a] : [t.a, b, t.a];
      return { k: "call", name, args, body: null, at: t.at };
    }
    const name = OPERATORS[op];
    if (name === undefined) return fail(t.at, `"${op}" isn't an operator here`);
    if (name === "Divide")
      return {
        k: "call",
        name,
        args: [t.a, b, null, null],
        body: null,
        at: t.at,
      };
    if (name.startsWith("L")) {
      const call: Term = {
        k: "call",
        name,
        args: [t.a, b],
        body: null,
        at: t.at,
      };
      // iasl doesn't fold ASL 2.0's !=, <= and >= (it does LNotEqual and the like).
      if (op === "!=" || op === "<=" || op === ">=") this.unfolded.add(call);
      return call;
    }
    return { k: "call", name, args: [t.a, b, null], body: null, at: t.at };
  }

  /** What iasl doesn't fold, though it's constant. */
  private readonly unfolded = new WeakSet<Term>();

  /** A term with its constant subexpressions folded, as iasl folds them (if optimizing). */
  private foldTerm(t: Term): Term {
    t = this.lowerOps(t);
    if (
      !this.optimize ||
      t.k !== "call" ||
      t.args === null ||
      t.body !== null ||
      this.unfolded.has(t)
    )
      return t;
    const n = lower(t.name);
    const r = this.fold(n, t.args, t.at, t);
    if (r === null) return t;
    const value = valueTerm(r.value, t.at);
    // With a target, a Store of the result there, or for a conversion a
    // CopyObject (aslfold.c), which converts nothing.
    if (r.target !== null)
      return {
        k: "call",
        name: CONVERSIONS.has(n) ? "CopyObject" : "Store",
        args: [value, r.target],
        body: null,
        at: t.at,
      };
    return value;
  }

  /** The value of an operator on constant integers, and its target (null: none); null if it isn't one iasl folds. */
  private fold(
    n: string,
    args: (Term | null)[],
    at: Pos,
    call: Term,
  ): { value: Value; target: Term | null } | null {
    const typed = FOLD_TYPED[n];
    if (typed !== undefined) {
      const values: (Value | null)[] = [];
      for (let i = 0; i < typed.operands; i++) {
        const x = args[i] ?? null;
        if (x === null && typed.optional === i) {
          values.push(null);
          continue;
        }
        if (x === null) return null;
        const v = this.valueOf(this.foldTerm(x));
        if (v === null) return null;
        values.push(v);
      }
      const target = args[typed.operands] ?? null;
      if (target !== null && !isId(target, "zero")) {
        // iasl's folder takes Mid's length for its target, and fails; and
        // a ToBuffer that's a statement of its own it leaves alone.
        if (n === "mid") return null;
        if (n === "tobuffer" && this.statementTerm === call) return null;
      }
      const r = typed.f(values, this, at);
      if (r === null) return null;
      return {
        value: r,
        target: target === null || isId(target, "zero") ? null : target,
      };
    }
    const arity = FOLD[n];
    if (arity === undefined) return null;
    const values: U64[] = [];
    for (let i = 0; i < arity.operands; i++) {
      const x = args[i] ?? null;
      if (x === null) return null;
      this.checkWidth(x);
      const v = this.valueOf(this.foldTerm(x));
      if (v === null || v.k === "buf") return null;
      // A string is an integer by implicit conversion: hex.
      values.push(
        v.k === "str" ? this.toInteger(v.v, true) : this.truncate(v.v),
      );
    }
    let target: Term | null = null;
    for (let i = arity.operands; i < arity.operands + arity.targets; i++) {
      const x = args[i] ?? null;
      if (x === null || isId(x, "zero")) continue;
      // Divide's remainder, if it's wanted: not folded.
      if (n === "divide" && i === 2) return null;
      target = x;
    }
    const r = arity.f(values, this, at);
    if (r === null) return null;
    return { value: { k: "int", v: this.truncate(r) }, target };
  }

  /** A folded term's value: an integer (truncated to the table's width) or a string; null if it's neither. */
  private valueOf(t: Term): Value | null {
    if (t.k === "str") return { k: "str", v: t.v };
    // EISAID is an integer to iasl's folder.
    if (t.k === "call" && lower(t.name) === "eisaid" && t.args?.length === 1)
      return { k: "int", v: this.truncate(u64(eisaId(t.args[0]!))) };
    const v = this.constantOf(t);
    return v === null ? null : { k: "int", v: this.truncate(v) };
  }

  /** How many bytes an integer is: 4 below revision 2. */
  get integerBytes(): number {
    return this.revision < 2 ? 4 : 8;
  }

  /**
   * A string as an integer, as ACPICA converts it (AcpiUtStrtoul64):
   * whitespace first is skipped; implicitly it's hex, with or without
   * 0x; explicitly (ToInteger) it's hex after 0x and decimal otherwise.
   * It ends at a character that isn't a digit, or before it would
   * overflow, with what it has.
   */
  toInteger(s: number[], implicit: boolean): U64 {
    let i = 0;
    while (i < s.length && (s[i] === 0x20 || (s[i] >= 0x09 && s[i] <= 0x0d)))
      i++;
    let base = implicit ? 16 : 10;
    if (s[i] === 0x30 && (s[i + 1] === 0x78 || s[i + 1] === 0x58)) {
      base = 16;
      i += 2;
    }
    const bits = this.integerBytes * 8;
    let v = ZERO;
    for (; i < s.length; i++) {
      const d = parseInt(String.fromCharCode(s[i]), base);
      if (Number.isNaN(d)) break;
      const next = add(mul(v, u64(base)), u64(d));
      // Overflow: what it has.
      if (cmp(div(sub(next, u64(d)), u64(base)), v) !== 0) break;
      if (bits === 32 && next.hi !== 0) break;
      v = next;
    }
    return v;
  }

  /**
   * `f`'s bytes for `t`, recorded with the terms compiled for it when
   * spans are kept; a term the parser didn't make (an operator lowered to
   * a call) isn't, but what's in it is.
   */
  private recorded(t: Term, f: () => Bytes): Bytes {
    const parent = this.termFrame;
    if (parent === null) return f();
    const kids: TermRec[] = [];
    this.termFrame = kids;
    let b: Bytes;
    try {
      b = f();
    } finally {
      this.termFrame = parent;
    }
    if (termEnds.has(t)) parent.push({ t, bytes: b, kids });
    else parent.push(...kids);
    return b;
  }

  /** A TermArg's AML. */
  termArg(t: Term): Bytes {
    if (this.termFrame === null) return this.termArgBytes(t);
    return this.recorded(t, () => this.termArgBytes(t));
  }

  private termArgBytes(t: Term): Bytes {
    this.at = t.at;
    this.checkWidth(t);
    t = this.foldTerm(t);
    switch (t.k) {
      case "int":
        return this.integer(this.truncate(t.v));
      case "str":
        return [0x0d, ...t.v, 0x00];
      case "id": {
        // The Debug object is a SuperName only: a syntax error here to iasl.
        if (isId(t, "debug")) fail(t.at, "Debug isn't a value (a TermArg)");
        const tag = this.tag(t.name, t.at);
        if (tag !== null) return this.integer(u64(this.tagBytes(tag, t.at)));
        return this.simple(t.name, t.at, true);
      }
      case "call":
        return this.call(t);
      case "error":
        // A Noop, to iasl, which has no value.
        return [0xa3];
    }
    return fail(t.at, "an expression expected");
  }

  /** A keyword that's a term alone, or a name (an invocation, if it's an External's method). */
  private simple(
    name: string,
    at: Pos,
    invocation: boolean,
    role: Role = "read",
  ): Bytes {
    const n = lower(name);
    switch (n) {
      case "zero":
        return [0x00];
      case "one":
        return [0x01];
      case "ones":
        return [0xff];
      case "revision":
        return [0x5b, 0x30];
      case "debug":
        return [0x5b, 0x31];
      case "timer":
        if (this.revision < 2)
          this.warning(
            at,
            2132,
            "64-bit return value will be truncated to 32 bits (DSDT or SSDT version < 2)",
            "remark",
          );
        return [0x5b, 0x33];
    }
    const m = /^(local|arg)([0-7])$/.exec(n);
    if (m !== null) {
      const k = Number(m[2]);
      const local = m[1] === "local";
      if (local || k <= 6) {
        const set = this.method?.set;
        const i = local ? k : 8 + k;
        // Outside a method: iasl's remark, and its method analysis stops.
        if (!this.inMethod) {
          this.warning(
            at,
            2067,
            "Local or Arg used outside a control method",
            "remark",
          );
          this.methodWalkStop ??= at;
        }
        const uses = this.method?.uses;
        if (uses !== undefined) {
          uses[i].at = at;
          // An argument is used whatever it's being.
          if (role !== "target" || !local) uses[i].flags |= 2;
          if (role === "target") uses[i].flags |= 1;
        }
        if (set !== null && set !== undefined) {
          if (role === "target") set[i] = true;
          else if (!set[i] && role === "read" && this.check)
            this.report(
              at,
              local
                ? `Method local variable is not initialized (Local${k})`
                : `Method argument is not initialized (Arg${k})`,
            );
        }
        // An argument the method isn't declared with (MtMethodAnalysisWalkBegin).
        if (
          !local &&
          set !== null &&
          set !== undefined &&
          k >= (this.method?.args ?? 7)
        )
          this.warning(
            at,
            2087,
            `Not a parameter, used as local only (Arg${k})`,
            "remark",
          );
        return [local ? 0x60 + k : 0x68 + k];
      }
    }
    return this.name(name, at, invocation ? 0 : null);
  }

  /** A SuperName: a name (no invocation), a local or argument, Debug, or RefOf, DerefOf, Index, a method's call. */
  private superName(t: Term, role: Role = "read"): Bytes {
    if (this.termFrame === null) return this.superNameBytes(t, role);
    return this.recorded(t, () => this.superNameBytes(t, role));
  }

  private superNameBytes(t: Term, role: Role): Bytes {
    t = this.lowerOps(t);
    if (role === "target" && isId(t, "zero") && this.check)
      fail(t.at, "Zero isn't a target: leave it out");
    if (t.k === "id") return this.simple(t.name, t.at, false, role);
    if (t.k === "call") return this.call(t);
    // What iasl recovered from: a Noop, which its type check refuses.
    if (t.k === "error") return [0xa3];
    return fail(t.at, "a name expected");
  }

  /** A Target: a SuperName, or nothing (0). */
  private target(t: Term | null): Bytes {
    if (t !== null && isId(t, "zero") && this.check)
      fail(t.at, "Zero isn't a target: leave it out");
    if (t === null || isId(t, "zero")) return [0x00];
    return this.superName(t, "target");
  }

  /** An operator's call, its operands checked as iasl's walk up the tree checks them: after theirs. */
  private call(t: Extract<Term, { k: "call" }>): Bytes {
    const b = this.callBytes(t);
    if (this.check) this.typecheck(t, lower(t.name));
    else if (lower(t.name) === "store")
      this.quietly(() =>
        this.checkStore(t.args?.[0] ?? null, t.args?.[1] ?? null),
      );
    return b;
  }

  private callBytes(t: Extract<Term, { k: "call" }>): Bytes {
    const n = lower(t.name);
    const a = t.args ?? [];
    const need = (i: number): Term => {
      const x = a[i] ?? null;
      if (x === null)
        return fail(t.at, `${t.name}'s operand ${i + 1} is needed`);
      return x;
    };
    const opt = (i: number): Term | null => a[i] ?? null;
    if (UNARY_TARGET[n] !== undefined)
      return [
        ...UNARY_TARGET[n],
        ...this.termArg(need(0)),
        ...this.target(opt(1)),
      ];
    if (n === "index") this.tagSizeWarning(opt(1), 8);
    if (BINARY_TARGET[n] !== undefined)
      return [
        ...BINARY_TARGET[n],
        ...this.termArg(need(0)),
        ...this.termArg(need(1)),
        ...this.target(opt(2)),
      ];
    if (BINARY[n] !== undefined)
      return [...BINARY[n], ...this.termArg(need(0)), ...this.termArg(need(1))];
    switch (n) {
      case "store":
        return [
          0x70,
          ...this.termArg(need(0)),
          ...this.superName(need(1), "target"),
        ];
      case "copyobject": {
        // Its target is a SimpleName: a name, a local or an argument.
        const to = this.lowerOps(need(1));
        if (to.k !== "id" || isId(to, "debug"))
          fail(to.at, "CopyObject's target is a name, a local or an argument");
        return [
          0x9d,
          ...this.termArg(need(0)),
          ...this.superName(need(1), "target"),
        ];
      }
      case "refof":
        return [0x71, ...this.superName(need(0), "target")];
      case "condrefof":
        return [
          0x5b,
          0x12,
          ...this.condRefOfName(need(0)),
          ...this.target(opt(1)),
        ];
      case "derefof":
        return [0x83, ...this.termArg(need(0))];
      case "increment":
        return [0x75, ...this.superName(need(0))];
      case "decrement":
        return [0x76, ...this.superName(need(0))];
      case "sizeof":
        return [0x87, ...this.superName(need(0))];
      case "objecttype":
        return [0x8e, ...this.superName(need(0), "objecttype")];
      case "lnot":
        return [0x92, ...this.termArg(need(0))];
      case "notify":
        return [0x86, ...this.superName(need(0)), ...this.termArg(need(1))];
      case "divide":
        return [
          0x78,
          ...this.termArg(need(0)),
          ...this.termArg(need(1)),
          ...this.target(opt(2)),
          ...this.target(opt(3)),
        ];
      case "mid":
        return [
          0x9e,
          ...this.termArg(need(0)),
          ...this.termArg(need(1)),
          ...this.termArg(need(2)),
          ...this.target(opt(3)),
        ];
      case "tostring":
        return [
          0x9c,
          ...this.termArg(need(0)),
          ...(opt(1) === null ? [0xff] : this.termArg(opt(1)!)),
          ...this.target(opt(2)),
        ];
      case "match": {
        const m1 = this.keyword(need(1), MATCH, "a match operator", 0);
        const m2 = this.keyword(need(3), MATCH, "a match operator", 0);
        return [
          0x89,
          ...this.termArg(need(0)),
          m1,
          ...this.termArg(need(2)),
          m2,
          ...this.termArg(need(4)),
          ...this.termArg(need(5)),
        ];
      }
      case "acquire":
        return [
          0x5b,
          0x23,
          ...this.superName(need(0)),
          ...le(this.number(need(1), "Acquire's timeout", 0xffff), 2),
        ];
      case "release":
        return [0x5b, 0x27, ...this.superName(need(0))];
      case "signal":
        return [0x5b, 0x24, ...this.superName(need(0))];
      case "wait":
        return [
          0x5b,
          0x25,
          ...this.superName(need(0)),
          ...this.termArg(need(1)),
        ];
      case "reset":
        return [0x5b, 0x26, ...this.superName(need(0))];
      case "sleep": {
        // iasl's remark reads the argument's integer, which for a name, a
        // method's call or a string is where its text is: always long.
        const x = need(0);
        if (
          x.k === "int"
            ? x.v.hi !== 0 || x.v.lo > 1000
            : x.k === "id"
              ? isId(x, "ones") || !this.isConstantKeyword(x.name)
              : x.k === "str" ||
                (x.k === "call" && KEYWORDS[lower(x.name)] === undefined)
        )
          this.warning(
            t.at,
            2159,
            "Very long Sleep, greater than 1 second",
            "remark",
          );
        return [0x5b, 0x22, ...this.termArg(x)];
      }
      case "stall": {
        // iasl's range check: of an integer, folded, but not of Ones.
        const x = this.foldTerm(need(0));
        if (this.check && x.k === "int" && (x.v.hi !== 0 || x.v.lo > 0xff))
          fail(t.at, "Time parameter too long (255 max)");
        return [0x5b, 0x21, ...this.termArg(need(0))];
      }
      case "load": {
        // What it loads is a NameString to iasl's grammar.
        const x = need(0);
        if (
          x.k !== "id" ||
          /^(local[0-7]|arg[0-6]|debug)$/i.test(x.name) ||
          this.isConstantKeyword(x.name)
        )
          fail(x.at, "Load's object is a name");
        return [0x5b, 0x20, ...this.superName(x), ...this.target(opt(1))];
      }
      case "unload":
        this.warning(
          t.at,
          3157,
          "Unload is not supported by all operating systems",
        );
        return [0x5b, 0x2a, ...this.superName(need(0))];
      case "loadtable": {
        const out = [0x5b, 0x1f];
        for (let i = 0; i < 3; i++) append(out, this.termArg(need(i)));
        append(out, opt(3) === null ? [0x0d, 0x00] : this.termArg(opt(3)!));
        append(out, opt(4) === null ? [0x0d, 0x00] : this.termArg(opt(4)!));
        append(out, opt(5) === null ? [0x00] : this.termArg(opt(5)!));
        return out;
      }
      case "fatal":
        return [
          0x5b,
          0x32,
          this.number(need(0), "Fatal's type", 0xff),
          ...le(this.number(need(1), "Fatal's code", 0xffffffff), 4),
          ...this.termArg(need(2)),
        ];
      case "buffer":
        return this.bufferOf(t);
      case "package":
        return this.packageOf(t, false);
      case "varpackage":
        return this.packageOf(t, true);
      case "resourcetemplate":
        return this.resourceTemplate(t);
      case "eisaid":
        return this.integer(u64(eisaId(need(0))));
      case "topld":
        return this.toPld(t);
      case "touuid": {
        const s = need(0);
        const bytes = uuidBytes(s);
        if (
          s.k === "str" &&
          !KNOWN_UUIDS.has(String.fromCharCode(...s.v).toLowerCase())
        )
          this.warning(t.at, 2184, "Unknown UUID string", "remark");
        return [0x11, ...pkg([0x0a, 0x10, ...bytes], t.at)];
      }
      case "unicode": {
        const s = need(0);
        if (s.k !== "str") return fail(s.at, "Unicode takes a string");
        const init: Bytes = [];
        for (const c of s.v) init.push(c, 0);
        init.push(0, 0);
        return [
          0x11,
          ...pkg([...this.integer(u64(init.length)), ...init], t.at),
        ];
      }
    }
    // Timer () is Timer, to iasl's grammar.
    if (lower(t.name) === "timer" && a.length === 0 && t.body === null)
      return this.simple(t.name, t.at, false);
    if (this.isConstantKeyword(t.name))
      return fail(t.at, `${t.name} takes no arguments`);
    if (t.body !== null)
      return fail(t.at, `${t.name} isn't a keyword with a block`);
    // A method's invocation.
    this.checkInvoked(t.name, t.at);
    const out = this.name(t.name, t.at, a.length);
    if (
      this.method !== null &&
      this.lookup(parsePath(t.name, t.at), this.scope, true) === this.method.key
    ) {
      if (this.method.createsNamed !== true)
        this.warning(
          t.at,
          2098,
          `Recursive method call (${shownName(t.name)})`,
          "remark",
        );
      else if (this.check)
        fail(
          t.at,
          `Illegal recursive call to method that creates named objects (${internalText(parsePath(t.name, t.at))})`,
        );
    }
    if (t !== this.statementTerm && !this.callArgs.has(t))
      this.quietly(() => this.checkReturnsValue(t));
    for (let i = 0; i < a.length; i++) {
      this.callArgs.add(need(i));
      append(out, this.termArg(need(i)));
    }
    return out;
  }

  /**
   * Printf (format, args...) and Fprintf (target, format, args...), as
   * iasl's OpcParsePrintf makes them: a Store of Concatenates of the
   * format's text and the arguments (`%o`, `%x` and `%X` any; `%s` a string
   * literal) to Debug or the target. Nothing to print is a Noop.
   */
  private printf(
    t: Extract<Term, { k: "call" }>,
    toTarget: boolean,
  ): Term | null {
    const a = [...(t.args ?? [])];
    let dest: Term = { k: "id", name: "Debug", at: t.at };
    if (toTarget) {
      const d = a.shift();
      if (d === undefined || d === null)
        return fail(t.at, "Fprintf takes a target");
      dest = d;
    }
    const format = a.shift();
    if (format === undefined || format === null || format.k !== "str")
      return fail(t.at, `${t.name} takes a format string`);
    let acc: Term | null = null;
    const add = (x: Term) => {
      acc =
        acc === null
          ? x
          : {
              k: "call",
              name: "Concatenate",
              args: [acc, x, null],
              body: null,
              at: t.at,
            };
    };
    const text = (v: number[]) => add({ k: "str", v, at: format.at });
    const f = format.v;
    let start = 0;
    for (let i = 0; i < f.length; i++) {
      if (f[i] !== 0x25) continue;
      if (i > start) text(f.slice(start, i));
      const spec = f[++i];
      start = i + 1;
      const arg = a.shift() ?? null;
      if (arg === null)
        return fail(format.at, `${t.name} has fewer arguments than its format`);
      if (spec === 0x73) {
        if (arg.k !== "str") return fail(arg.at, "%s takes a string literal");
        add(arg);
      } else if (spec === 0x6f || spec === 0x78 || spec === 0x58) {
        // An integer's Concatenate is a Buffer's: a string goes first.
        if (acc === null) text([]);
        add(arg);
      } else {
        return fail(
          format.at,
          "a format specifier that isn't %o, %x, %X or %s",
        );
      }
    }
    if (start < f.length) text(f.slice(start));
    // iasl's warnings (OpcDoPrintf): an empty format, then arguments past it.
    if (acc === null) {
      this.warning(
        t.at,
        3091,
        "Invalid zero-length (null) string (Converted to NOOP)",
      );
      return null;
    }
    const extra = a[0] ?? null;
    if (extra !== null)
      this.warning(
        extra.at,
        3004,
        "Too many arguments (Extra arguments ignored)",
      );
    return {
      k: "call",
      name: "Store",
      args: [acc, dest],
      body: null,
      at: t.at,
    };
  }

  /** ToPLD (PLD_Panel = "FRONT", ...): a _PLD's buffer, 20 bytes, as iasl's OpcEncodePldBuffer lays it out. */
  private toPld(t: Extract<Term, { k: "call" }>): Bytes {
    const dwords = [0, 0, 0, 0, 0];
    for (const x of t.args ?? []) {
      if (x === null) continue;
      if (x.k !== "op" || x.op !== "=" || x.a.k !== "id" || x.b === null)
        return fail(x.at, "PLD_Name = value expected");
      const key = lower(x.a.name);
      const field = PLD[key];
      if (field === undefined)
        return fail(x.a.at, `${x.a.name} isn't a PLD field`);
      if (key === "pld_reserved") continue;
      const [dword, bit, width, words] = field;
      let v: number;
      if (x.b.k === "str" && words !== undefined) {
        // The first word it begins (iasl's OpcFindName): "" is the first.
        const w = String.fromCharCode(...x.b.v).toUpperCase();
        v = words.findIndex((word) => word.startsWith(w));
        if (v < 0) fail(x.b.at, `${x.a.name} is one of ${words.join(", ")}`);
      } else if (key === "pld_rotation") {
        // 0 to 7, or 45 to 315 degrees.
        v = this.number(x.b, x.a.name, 315);
        if (v > 7) {
          if (v % 45 !== 0)
            fail(x.b.at, `${x.a.name} is 0 to 7, or a multiple of 45 degrees`);
          v /= 45;
        }
      } else {
        v = this.number(
          x.b,
          x.a.name,
          words !== undefined ? words.length - 1 : 2 ** width - 1,
        );
      }
      dwords[dword] = (dwords[dword] | (v << bit)) >>> 0;
    }
    // Revision 2's fifth dword is there whatever the revision; it's zero below 2.
    if ((dwords[0] & 0x7f) < 2) dwords[4] = 0;
    const init: Bytes = [];
    for (const d of dwords) append(init, le(d, 4));
    return [0x11, ...pkg([0x0a, 20, ...init], t.at)];
  }

  private resourceTemplate(t: Extract<Term, { k: "call" }>): Bytes {
    // iasl's warning (RsDoResourceTemplate), where the empty list ends.
    if ((t.body ?? []).every((x) => x === null))
      this.warning(
        t.end ?? t.at,
        3150,
        "Empty Resource Template (END_TAG only)",
      );
    const bytes: Bytes = [];
    const ctx = this.resourceContext();
    // StartDependentFn and EndDependentFn as iasl pairs them
    // (RsDoOneResourceDescriptor's states).
    let dependent = false;
    for (const x of t.body ?? []) {
      if (x === null) continue;
      const n = x.k === "call" || x.k === "id" ? lower(x.name) : "";
      if (this.check && n === "enddependentfn" && !dependent)
        fail(
          x.at,
          "Missing StartDependentFn() macro in dependent resource list",
        );
      if (n === "enddependentfn") dependent = false;
      if (n === "startdependentfn" || n === "startdependentfnnopri")
        dependent = true;
      append(bytes, resourceTemplateItem(x, ctx));
    }
    if (this.check && dependent)
      fail(
        t.end ?? t.at,
        "Missing EndDependentFn() macro in dependent resource list",
      );
    // The end tag, its checksum zero.
    bytes.push(0x79, 0x00);
    return [0x11, ...pkg([...this.integer(u64(bytes.length)), ...bytes], t.at)];
  }
}

/** A descriptor, or StartDependentFn's group, in a ResourceTemplate. */
function resourceTemplateItem(x: Term, ctx: ResourceContext): Bytes {
  // What iasl's parser recovered from is no descriptor, to its resource
  // walk.
  if (x.k === "error") return [];
  if (x.k === "call") {
    const n = lower(x.name);
    if (n === "startdependentfn" || n === "startdependentfnnopri") {
      const a = x.args ?? [];
      const head =
        n === "startdependentfnnopri"
          ? [0x30]
          : [
              0x31,
              ctx.number(a[0] ?? null, "the compatibility priority", 0xff, [
                2,
                "Invalid priority value",
              ]) |
                (ctx.number(a[1] ?? null, "the performance priority", 0xff, [
                  2,
                  "Invalid performance/robustness value",
                ]) <<
                  2),
            ];
      const out = [...head];
      for (const y of x.body ?? []) {
        if (y === null) continue;
        const m = y.k === "call" || y.k === "id" ? lower(y.name) : "";
        if (
          ctx.check === true &&
          [
            "startdependentfn",
            "startdependentfnnopri",
            "enddependentfn",
          ].includes(m)
        )
          fail(y.at, "Dependent function macros cannot be nested");
        append(out, resourceTemplateItem(y, ctx));
      }
      return out;
    }
    if (n === "enddependentfn") return [0x38];
  }
  const b = resourceDescriptor(x, ctx);
  if (ctx.check === true) checkDescriptor(x, b);
  // A pin group's empty label (RsDoPinGroup*Descriptor).
  const label = x.k === "call" ? PIN_GROUP_LABELS[lower(x.name)] : undefined;
  if (label !== undefined) {
    const s = x.k === "call" ? (x.args?.[label] ?? null) : null;
    if (s !== null && s.k === "str" && s.v.length === 0)
      ctx.warning?.(s.at, 3091, "Invalid zero-length (null) string");
  }
  // A FixedIO's address past ISA's 10 bits (RsDoFixedIoDescriptor).
  if (
    x.k === "call" &&
    lower(x.name) === "fixedio" &&
    (b[1] | (b[2] << 8)) > 0x3ff
  )
    ctx.warning?.(
      x.args?.[0]?.at ?? x.at,
      3060,
      "Maximum 10-bit ISA address (0x3FF)",
    );
  return b;
}

/** Which of a pin group descriptor's operands is its label (PinGroup's) or its resource source's. */
const PIN_GROUP_LABELS: Record<string, number> = {
  pingroup: 0,
  pingroupfunction: 4,
  pingroupconfig: 5,
};

/** The explicit conversions, whose folds with a target are CopyObjects. */
const CONVERSIONS = new Set([
  "tointeger",
  "tostring",
  "tobuffer",
  "todecimalstring",
  "tohexstring",
  "tobcd",
  "frombcd",
]);

/** What opens a scope, whose term list's results are used (iasl's AnIsResultUsed). */
const SCOPES = new Set([
  "scope",
  "device",
  "thermalzone",
  "processor",
  "powerresource",
]);

/** The keywords that are a statement alone. */
const STATEMENT_KEYWORDS = new Set([
  "noop",
  "break",
  "continue",
  "breakpoint",
  "return",
  "else",
  "default",
  "timer",
]);

/**
 * The operators that give back a value and have a target (where the
 * targets are): as a statement, one of those must be given.
 */
const RESULT_TARGETS: Record<string, number[]> = {
  add: [2],
  subtract: [2],
  multiply: [2],
  divide: [2, 3],
  mod: [2],
  shiftleft: [2],
  shiftright: [2],
  and: [2],
  or: [2],
  xor: [2],
  nand: [2],
  nor: [2],
  not: [1],
  findsetleftbit: [1],
  findsetrightbit: [1],
  concatenate: [2],
  concatenaterestemplate: [2],
  index: [2],
  tobcd: [1],
  frombcd: [1],
  tobuffer: [1],
  todecimalstring: [1],
  tohexstring: [1],
  tointeger: [1],
  tostring: [2],
  mid: [3],
  condrefof: [1],
};

/** The operators that give back a value and have no target: as a statement, nothing (but Acquire, Wait and LoadTable, which do something). */
const RESULT_ONLY = new Set([
  "land",
  "lor",
  "lnot",
  "lequal",
  "lgreater",
  "lless",
  "lnotequal",
  "llessequal",
  "lgreaterequal",
  "refof",
  "derefof",
  "sizeof",
  "objecttype",
  "match",
  "timer",
]);

/** The declarations a predefined name isn't (iasl's MtMethodAnalysisWalkBegin). */
const RESERVED_USE = new Set([
  "event",
  "mutex",
  "operationregion",
  "powerresource",
  "processor",
  "thermalzone",
]);

/** What's a Buffer to iasl's checks. */
const BUFFER_DATA = new Set([
  "buffer",
  "touuid",
  "unicode",
  "resourcetemplate",
  "topld",
]);

/** What iasl checks the type of in a Return: data written as it is. */
function isLiteral(t: Term): boolean {
  if (t.k === "int" || t.k === "str") return true;
  if (t.k === "id") return ["zero", "one", "ones"].includes(lower(t.name));
  if (t.k !== "call") return false;
  const n = lower(t.name);
  return BUFFER_DATA.has(n) || n === "eisaid" || n === "package";
}

/** What the root has before any table is loaded. */
const ROOT_OBJECTS = [
  "_GPE",
  "_PR_",
  "_SB_",
  "_SI_",
  "_TZ_",
  "_GL_",
  "_OS_",
  "_OSI",
  "_REV",
];

/**
 * The ACPI types of the root's objects but `_OSI` (a method), by key; null
 * for a local scope, which iasl can't map to a Btype.
 */
const ROOT_ETYPES: Record<string, number | null> = {
  "\\_GPE": null,
  "\\_PR_": null,
  "\\_SB_": 6, // Device
  "\\_SI_": null,
  "\\_TZ_": 6, // Device, as ACPICA defines it
  "\\_GL_": 9, // Mutex
  "\\_OS_": 2, // String
  "\\_REV": 1, // Integer
};

/** A name as its AML's characters print, as iasl shows a call's: prefixes, then a dual name's `.` or a multiple name's `/` and count, and the NameSegs. */
function internalText(p: Path): string {
  const prefix = p.root ? "\\" : "^".repeat(p.up);
  const segs = p.segs.join("");
  if (p.segs.length <= 1) return prefix + segs;
  if (p.segs.length === 2) return prefix + "." + segs;
  return prefix + "/" + String.fromCharCode(p.segs.length) + segs;
}

const SYNC_LEVEL: [number, string] = [
  15,
  "SyncLevel must be in the range 0-15",
];

/** Where iasl's type checks of a declaration's operands start (AnOperandTypecheckWalkEnd's special cases). */
const INVERSE_COMPARISONS: Record<string, string> = {
  lnotequal: "lequal",
  llessequal: "lgreater",
  lgreaterequal: "lless",
};

const TYPECHECK_FROM: Record<string, number> = {
  operationregion: 2,
  datatableregion: 1,
  bankfield: 2,
};

/** The Btypes of what declarations make (AnMapEtypeToBtype of their types). */
const DECLARED_BTYPES: Record<string, number> = {
  device: 0x20,
  thermalzone: 0x1000,
  processor: 0x800,
  powerresource: 0x400,
  mutex: 0x100,
  event: 0x40,
  operationregion: 0x200,
  datatableregion: 0x200,
};

/** ACPICA's names of the types of what declarations make. */
const DECLARED_TYPES: Record<string, string> = {
  device: "Device",
  thermalzone: "Thermal",
  processor: "Processor",
  powerresource: "Power",
  mutex: "Mutex",
  event: "Event",
  operationregion: "Region",
  datatableregion: "Region",
};

/** The ACPICA types iasl's load gives declarations, by our names of them (a field's is local, and compares as a FieldUnit's; an Alias's is local, and compares with nothing). */
const DECLARED_ETYPES: Record<string, number> = {
  Device: 6,
  Event: 7,
  Method: 8,
  Mutex: 9,
  Region: 10,
  Power: 11,
  Processor: 12,
  Thermal: 13,
  BufferField: 14,
  RegionField: 5,
  Alias: 0x15,
};

/** iasl's LdMatchExternType, of an External's type and another's, neither Any. */
function externalTypeMatches(external: number, actual: number): boolean {
  return external === 0 || actual === 0 || external === actual;
}

/** ACPICA's names of External's ObjectTypes, by their number. */
const EXTERNAL_TYPES = [
  "Untyped",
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
];

/** What a Scope may open: what opens a scope, and data (which iasl makes a scope, with a remark). */
const SCOPE_TYPES = new Set([
  "Scope",
  "Device",
  "Thermal",
  "Processor",
  "Power",
  "Data",
  "Integer",
  "String",
  "Buffer",
]);

/** iasl's passes, in their order, as far as their errors are told apart. */
const PASS_PARSE = -1;
const PASS_FOLD = 0;
const PASS_LOAD = 1;
const PASS_XREF = 2;
const PASS_METHOD = 3;
const PASS_TYPE = 4;
const PASS_OTHER = 5;

/** The pass of iasl's that gives an error of the code generator's, by its message. */
function passOf(reason: string): number {
  if (reason.startsWith("Could not evaluate constant expression"))
    return PASS_FOLD;
  if (
    reason.startsWith("Method local variable is not initialized") ||
    reason.startsWith("Method argument is not initialized") ||
    reason === "No enclosing While statement"
  )
    return PASS_METHOD;
  if (reason === "Result is not used, operator has no effect")
    return PASS_OTHER;
  if (
    reason.startsWith("Invalid type") ||
    reason.startsWith("Internal compiler error") ||
    reason.startsWith("Called method returns no value")
  )
    return PASS_TYPE;
  return PASS_XREF;
}

/** The operators a method's name is a reference to, not a call of (XfNamespaceLocateBegin). */
const NOT_INVOKED = new Set([
  "refof",
  "condrefof",
  "objecttype",
  "package",
  "varpackage",
  "alias",
]);

/** The operators of iasl's AML_CLASS_NAMED_OBJECT, whose operands its load doesn't look up. */
const NAMED_CLASS = new Set([
  "alias",
  "name",
  "scope",
  "method",
  "mutex",
  "event",
  "operationregion",
  "field",
  "device",
  "processor",
  "powerresource",
  "thermalzone",
  "indexfield",
  "bankfield",
  "datatableregion",
  "external",
  "package",
  "varpackage",
]);

/** The declarations that create named objects, which a method that calls itself mustn't (iasl's AML_CLASS_NAMED_OBJECT but Field, Method and Scope). */
const NAMED_OBJECTS = new Set([
  "name",
  "alias",
  "device",
  "thermalzone",
  "processor",
  "powerresource",
  "mutex",
  "event",
  "operationregion",
  "datatableregion",
  "indexfield",
  "bankfield",
]);

/** Whether a method's term list has a Switch (whose temporary it declares first), not counting a method's in it. */
function hasSwitch(list: (Term | null)[]): boolean {
  for (const t of list) {
    if (t === null || t.k !== "call") continue;
    const n = lower(t.name);
    if (n === "method") continue;
    if (n === "switch") return true;
    if (t.body !== null && hasSwitch(t.body)) return true;
  }
  return false;
}

/** The UUIDs iasl 20251212 knows (acpihelp -u), whose ToUUID gets no remark. */
const KNOWN_UUIDS = new Set([
  "4f248f40-d5e2-499f-834c-27758ea1cd3f", // GPIO Controller
  "ce2ee385-00e6-48cb-9f05-2edb927c4899", // USB Controller
  "e4db149b-fcfe-425b-a6d8-92357d78fc7f", // SATA Controller
  "33db4d5b-1ff7-401c-9657-7441c03dd766", // PCI Host Bridge Device
  "3cdff6f7-4267-4555-ad05-b30a3d8938de", // HID I2C Device
  "dfbcf3c5-e7a5-44e6-9c1f-29c76f6e059c", // Power Button Device
  "03b19910-f473-11dd-87af-0800200c9a66", // Memory Device
  "fa6bd625-9ce8-470d-a2c7-b3ca36c4282e", // Generic Buttons Device
  "2f10e7a4-9e91-11e4-89d3-123b93f75cba", // NVDIMM Root Device
  "f18fc78b-0f15-4978-b793-53f833a1d35b", // Control Method Battery
  "e5c937d0-3553-4d7a-9117-ea4d19c3434d", // Device Labeling Interface
  "3dddfaa6-361b-4eb4-a424-8d10089d1653", // Physical Presence Interface
  "cf8e16a5-c1e8-4e25-b712-4f54a96702c8", // TPM Hardware Information
  "6bbf6cab-5463-4714-b7cd-f0203c0368d4", // TPM Start Method
  "376054ed-cc13-4675-901c-4756d7f2d45d", // TPM Memory Clear
  "4309ac30-0d11-11e4-9191-0800200c9a66", // NVDIMM Device
  "7305944f-fdda-44e3-b16c-3f22d252e5d0", // Volatile Memory Region
  "66f0d379-b4f3-4074-ac43-0d3318b78cdb", // Persistent Memory Region
  "92f701f6-13b4-405d-910b-299367e8234c", // NVDIMM Control Region
  "91af0530-5d86-470e-a6b0-0a2db9408249", // NVDIMM Data Region
  "77ab535a-45fc-624b-5560-f7b281d1f96e", // Volatile Virtual Disk
  "3d5abd30-4175-87ce-6d64-d2ade523c4bb", // Volatile Virtual CD
  "5cea02c9-4d07-69d3-269f-4496fbe096f9", // Persistent Virtual Disk
  "08018188-42cd-bb48-100f-5387d53ded3d", // Persistent Virtual CD
  "1ee68b36-d4bd-4a1a-9a16-4f8e53d46e05", // Microsoft NVDIMM Command set
  "9002c334-acf3-4c0e-9642-a235f0d53bc6", // HP NDIMM HPE1
  "5008664b-b758-41a0-a03c-27c2f2d04f7e", // HP NDIMM HPE2
  "5746c5f2-a9a2-4264-ad0e-e4ddc9e09e80", // Virtual NVDIMM
  "0811b06e-4a27-44f9-8d60-3cbbc22e7b48", // Platform-wide Capabilities
  "d8c1a3a6-be9b-4c9b-91bf-c3cb81fc5daf", // Dynamic Enumeration
  "4c2067e3-887d-475c-9720-4af1d3ed602e", // Battery Thermal Limit
  "14d399cd-7a27-4b18-8fb4-7cb7b9f4e500", // Thermal Extensions
  "daffd814-6eba-4d8c-8a91-bc9bbf4aa301", // Device Properties for _DSD
  "ab02a46b-74c7-45a2-bd68-f7d344ef2153", // Device Graphs for _DSD
  "dbb8e3e6-5886-4ba6-8795-1319f52a966b", // Hierarchical Data Extension
  "3ecbc8b6-1d0e-4fb3-8107-e627f805c6cd", // ARM Coresight Graph
  "23a0d13a-26ab-486c-9c5f-0ffa525a575a", // USB4 Capabilities
  "893f00a6-660c-494e-bcfd-3043f4fb67c0", // First Function ID for _DSM
  "107ededd-d381-4fd7-8da9-08e9a6c79644", // Second Function ID for _DSM
  "a7611840-99fe-41ae-a488-35c75926c8eb", // Fan Trip Points
]);

const RETURN_TYPE_NAMES: Record<string, string> = {
  I: "Integer",
  S: "String",
  B: "Buffer",
  P: "Package",
  R: "Reference",
};

/**
 * A method's Returns as iasl counts them (MtMethodAnalysisWalk): those
 * with a value and those without, and its end, if it can be reached
 * without a Return, as one without. A Return makes the block it's in one
 * that doesn't exit, and so its parent, but for an If, which is one only
 * with an Else that's one too; a Switch is iasl's While of Ifs.
 */
function returnCounts(body: (Term | null)[]): {
  withValue: number;
  noValue: number;
} {
  let withValue = 0;
  let noValue = 0;
  const count = (list: (Term | null)[]) => {
    for (const t of list) {
      // A Return without parentheses: one without a value.
      if (t !== null && t.k === "id" && lower(t.name) === "return") noValue++;
      if (t === null || t.k !== "call") continue;
      const n = lower(t.name);
      if (n === "method") continue;
      if (n === "return") {
        if ((t.args?.[0] ?? null) !== null) withValue++;
        else noValue++;
      }
      if (t.body !== null) count(t.body);
    }
  };
  count(body);
  const last = body[body.length - 1] ?? null;
  const lastReturns =
    last !== null &&
    (last.k === "call" || last.k === "id") &&
    lower(last.name) === "return";
  if (!lastReturns && !noExit(body)) noValue++;
  return { withValue, noValue };
}

/** Whether a term list doesn't exit (iasl's OP_HAS_NO_EXIT of its parent). */
function noExit(list: (Term | null)[]): boolean {
  const name = (t: Term | null) =>
    t !== null && (t.k === "call" || t.k === "id") ? lower(t.name) : "";
  const body = (t: Term) => (t.k === "call" ? (t.body ?? []) : []);
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (t === null) continue;
    const n = name(t);
    if (n === "return") return true;
    if (n === "if") {
      const chain: Term[] = [t];
      while (i + 1 < list.length && name(list[i + 1]) === "elseif")
        chain.push(list[++i]!);
      if (i + 1 < list.length && name(list[i + 1]) === "else")
        chain.push(list[++i]!);
      const chainNoExit = (k: number): boolean => {
        const next = chain[k + 1];
        if (next === undefined || !noExit(body(chain[k]))) return false;
        return name(next) === "else" ? noExit(body(next)) : chainNoExit(k + 1);
      };
      if (chainNoExit(0)) return true;
      continue;
    }
    if (n === "method" || t.k !== "call" || t.body === null) continue;
    if (n === "switch") {
      const cases = t.body.filter((x) => name(x) === "case");
      const other = t.body.find((x) => name(x) === "default");
      if (other === undefined) continue;
      if (
        cases.every((x) => noExit(body(x as Term))) &&
        noExit(body(other as Term))
      )
        return true;
      continue;
    }
    if (noExit(t.body)) return true;
  }
  return false;
}

/** The NameSeg a declaration of one of those kinds declares, or null. */
function declaredSeg(t: Term | null, kinds: string[]): string | null {
  if (t === null || t.k !== "call" || !kinds.includes(lower(t.name)))
    return null;
  const x = t.args?.[0] ?? null;
  return x !== null && x.k === "id" ? lastSeg(x.name, x.at) : null;
}

/** Whether a method's term list has a Return of a value (its own, not a method's in it). */
function returnsValue(list: (Term | null)[]): boolean {
  for (const t of list) {
    if (t === null || t.k !== "call") continue;
    const n = lower(t.name);
    if (n === "method") continue;
    if (n === "return" && (t.args?.[0] ?? null) !== null) return true;
    if (t.body !== null && returnsValue(t.body)) return true;
  }
  return false;
}

/**
 * Whether two Cases' values are the same, as iasl tells
 * (TrCheckForDuplicateCase): the same integer written as one, the same of
 * Zero, One or Ones, the same string, or Buffers TrCheckForBufferMatch
 * matches. Expressions and Packages aren't compared.
 */
function sameCaseValue(a: Term, b: Term): boolean {
  if (a.k === "int" && b.k === "int") return eq(a.v, b.v);
  if (a.k === "id" && b.k === "id") {
    const n = lower(a.name);
    return ["zero", "one", "ones"].includes(n) && n === lower(b.name);
  }
  if (a.k === "str" && b.k === "str")
    return a.v.length === b.v.length && a.v.every((c, i) => c === b.v[i]);
  if (
    a.k === "call" &&
    b.k === "call" &&
    lower(a.name) === "buffer" &&
    lower(b.name) === "buffer"
  )
    return sameBuffer(a, b);
  return false;
}

/** TrCheckForBufferMatch, as it is: lengths that are both numbers differ, or buffers of zeros one of which has a length and the other not match, or else their initializers do, byte by byte. */
function sameBuffer(a: Term & { k: "call" }, b: Term & { k: "call" }): boolean {
  const la = a.args?.[0] ?? null;
  const lb = b.args?.[0] ?? null;
  if (
    la !== null &&
    lb !== null &&
    la.k === "int" &&
    lb.k === "int" &&
    !eq(la.v, lb.v)
  )
    return false;
  const xa = (a.body ?? []).filter((x): x is Term => x !== null);
  const xb = (b.body ?? []).filter((x): x is Term => x !== null);
  const zero = (xs: Term[]) =>
    xs.every((x) => (x.k === "int" && isZero(x.v)) || isId(x, "zero"));
  const kind = (l: Term | null) =>
    l === null ? "default" : l.k === "int" ? "int" : "other";
  if (kind(la) !== kind(lb) && zero(xa) && zero(xb)) return true;
  let i = 0;
  for (; i < xa.length && i < xb.length; i++) {
    const p = xa[i];
    const q = xb[i];
    if (p.k === "str" && q.k === "str") return sameCaseValue(p, q);
    const byte = (x: Term) =>
      x.k === "int"
        ? x.v.lo & 0xff
        : isId(x, "one")
          ? 1
          : isId(x, "ones")
            ? 0xff
            : 0;
    if (byte(p) !== byte(q)) return false;
  }
  return i === xa.length && i === xb.length;
}

/** Zero, One or Ones. */
function isKeywordConstant(t: Term): boolean {
  return t.k === "id" && ["zero", "one", "ones"].includes(lower(t.name));
}

/** A path as ACPICA shows it: its NameSegs without the _ that pads them. */
function shownPath(key: string): string {
  return key.replace(/([A-Z0-9_][A-Z0-9]*?)_+(?=\.|$)/g, (m, s: string) =>
    s.length > 0 ? s : m,
  );
}

/** A name's last NameSeg, as it's stored (upper case, padded with _). */
function lastSeg(text: string, at: Pos): string {
  const p = parsePath(text, at);
  return p.segs.length === 0 ? "" : p.segs[p.segs.length - 1];
}

/** A name as iasl's messages show it: as written, but a single NameSeg padded. */
function shownName(text: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]{0,3}$/.test(text)
    ? text.toUpperCase().padEnd(4, "_")
    : text;
}

/** The warnings iasl's method analysis (MtMethodAnalysisWalk) gives. */
const METHOD_WALK_WARNINGS = new Set([
  2011, 2067, 2087, 2120, 2141, 2173, 3073, 3079, 3101, 3102, 3104, 3107, 3115,
  3133, 3134, 3141, 3175,
]);

/** The declarations whose names iasl checks against the reserved ones (MtMethodAnalysisWalkBegin). */
const RESERVED_CHECKED = new Set([
  "method",
  "name",
  "event",
  "mutex",
  "operationregion",
  "powerresource",
  "processor",
  "thermalzone",
]);

/** Resource descriptors' tags and the predefined scopes: reserved names iasl knows, but not predefined objects. */
const RESOURCE_AND_SCOPE_NAMES = new Set(
  (
    "_ALN _ASI _ASZ _ATT _BAS _BM_ _DBT _DEC _DMA _DPL _DRS _END _FLC _GRA " +
    "_HE_ _INT _IOR _LEN _LIN _LL_ _MAF _MAX _MEM _MIF _MIN _MOD _MTP _PAR " +
    "_PHA _PIN _PPI _POL _RBO _RBW _RNG _RT_ _RW_ _RXL _SHR _SIZ _SLV _SPE " +
    "_STB _TRA _TRS _TSF _TTP _TXL _TYP _VEN _GPE _PR_ _SB_ _SI_ _TZ_"
  ).split(" "),
);

/** What a NameSeg is to iasl's ApCheckForPredefinedName. */
function reservedKind(
  seg: string,
): "none" | "predefined" | "known" | "event" | "compiler" | "unknown" {
  if (seg[0] !== "_") return "none";
  if (predefined(seg) !== null) return "predefined";
  if (RESOURCE_AND_SCOPE_NAMES.has(seg)) return "known";
  const hex = /^[0-9A-Fa-f]{2}$/.test(seg.slice(2));
  if ("LEWQ".includes(seg[1]) && hex) return "event";
  if (seg[1] === "T" && seg[2] === "_") return "compiler";
  return "unknown";
}

/** What a Name's value may be besides constants and expressions: objects that are data. */
const DATA_OBJECTS = new Set([
  "buffer",
  "package",
  "varpackage",
  "resourcetemplate",
  "touuid",
  "unicode",
  "eisaid",
  "topld",
]);

/** A constant a fold makes or takes. */
type Value =
  { k: "int"; v: U64 } | { k: "str"; v: number[] } | { k: "buf"; v: number[] };

/** A folded value as a term: an integer, a string, or a Buffer of its bytes. */
function valueTerm(v: Value, at: Pos): Term {
  if (v.k === "int") return { k: "int", v: v.v, at };
  if (v.k === "str") return { k: "str", v: v.v, at };
  return {
    k: "call",
    name: "Buffer",
    args: [{ k: "int", v: u64(v.v.length), at }],
    body: v.v.map((b) => ({ k: "int", v: u64(b), at })),
    at,
  };
}

const ascii = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));

/** An integer's bytes, little-endian, as many as the table's integers have. */
function intBytes(v: U64, c: Compiler): number[] {
  const out: number[] = [];
  for (let i = 0; i < c.integerBytes; i++)
    out.push(
      i < 4 ? (v.lo >>> (8 * i)) & 0xff : (v.hi >>> (8 * (i - 4))) & 0xff,
    );
  return out;
}

/** An integer in hex, upper case: as many digits as it needs, or `width`. */
function hexOf(v: U64, width = 0): string {
  const s =
    v.hi !== 0
      ? v.hi.toString(16) + v.lo.toString(16).padStart(8, "0")
      : v.lo.toString(16);
  return s.toUpperCase().padStart(width, "0");
}

function decimalOf(v: U64): string {
  if (v.hi === 0) return String(v.lo);
  let s = "";
  let x = v;
  const ten = u64(10);
  while (!isZero(x)) {
    s = String(mod(x, ten).lo) + s;
    x = div(x, ten);
  }
  return s;
}

/**
 * What iasl folds of strings and conversions (through ACPICA's
 * interpreter, whose conversions these are): the operators, with their
 * operands (`optional` the one that may be left out) and a target after
 * them. Buffers it doesn't fold (iasl refuses to), and neither do these.
 */
const FOLD_TYPED: Record<
  string,
  {
    operands: number;
    optional?: number;
    f: (v: (Value | null)[], c: Compiler, at: Pos) => Value | null;
  }
> = {
  tobcd: {
    operands: 1,
    f: ([a], c, at) => {
      if (a!.k === "buf") return null;
      const digits = decimalOf(a!.k === "int" ? a!.v : c.toInteger(a!.v, true));
      if (digits.length > c.integerBytes * 2)
        return c.foldError(at, "AE_AML_NUMERIC_OVERFLOW");
      let v = ZERO;
      for (const d of digits) v = or(shl(v, 4), u64(Number(d)));
      return { k: "int", v };
    },
  },
  frombcd: {
    operands: 1,
    f: ([a], c, at) => {
      if (a!.k === "buf") return null;
      const digits = hexOf(a!.k === "int" ? a!.v : c.toInteger(a!.v, true));
      if (/[A-F]/.test(digits))
        return c.foldError(at, "AE_AML_NUMERIC_OVERFLOW");
      let v = ZERO;
      for (const d of digits) v = add(mul(v, u64(10)), u64(Number(d)));
      return { k: "int", v };
    },
  },
  tohexstring: {
    operands: 1,
    f: ([a]) =>
      a!.k === "int" ? { k: "str", v: ascii("0x" + hexOf(a!.v)) } : a,
  },
  todecimalstring: {
    operands: 1,
    f: ([a]) => (a!.k === "int" ? { k: "str", v: ascii(decimalOf(a!.v)) } : a),
  },
  tobuffer: {
    operands: 1,
    f: ([a], c) => {
      if (a!.k === "int") return { k: "buf", v: intBytes(a!.v, c) };
      if (a!.k === "str") return { k: "buf", v: [...a!.v, 0] };
      return null;
    },
  },
  tointeger: {
    operands: 1,
    f: ([a], c) =>
      a!.k === "str" ? { k: "int", v: c.toInteger(a!.v, false) } : a,
  },
  tostring: {
    operands: 2,
    optional: 1,
    // An integer's is its bytes' up to a NUL; a string length is hex.
    f: ([a, n], c) => {
      if (a!.k === "buf" || (n !== null && n.k === "buf")) return null;
      let s = a!.v as number[];
      if (a!.k === "int") {
        s = intBytes(a!.v, c);
        const nul = s.indexOf(0);
        if (nul >= 0) s = s.slice(0, nul);
      }
      const length =
        n === null ? c.ones : n.k === "int" ? n.v : c.toInteger(n.v, true);
      const k =
        eq(length, c.ones) || length.hi !== 0
          ? s.length
          : Math.min(length.lo, s.length);
      return { k: "str", v: s.slice(0, k) };
    },
  },
  mid: {
    operands: 3,
    // An integer's is its bytes', a buffer's isn't folded; the index and
    // length are integers, a string's hex.
    f: ([a, i, n], c) => {
      if (a!.k === "buf" || i!.k === "buf" || n!.k === "buf") return null;
      const num = (x: Value): U64 =>
        x.k === "int" ? x.v : c.toInteger(x.v as number[], true);
      const bytes = a!.k === "int" ? intBytes(a!.v, c) : a!.v;
      const index = num(i!);
      const length = num(n!);
      const from =
        index.hi !== 0 ? bytes.length : Math.min(index.lo, bytes.length);
      const k = length.hi !== 0 ? bytes.length : length.lo;
      return {
        k: a!.k === "int" ? "buf" : "str",
        v: bytes.slice(from, from + k),
      };
    },
  },
  lequal: compare((x) => x === 0),
  lnotequal: compare((x) => x !== 0),
  lgreater: compare((x) => x > 0),
  lless: compare((x) => x < 0),
  lgreaterequal: compare((x) => x >= 0),
  llessequal: compare((x) => x <= 0),
  concatenate: {
    operands: 2,
    f: ([a, b], c) => {
      // The second is converted to the first's type.
      if (a!.k === "int") {
        if (b!.k === "buf") return null;
        const second = b!.k === "int" ? b!.v : c.toInteger(b!.v, true);
        return { k: "buf", v: [...intBytes(a!.v, c), ...intBytes(second, c)] };
      }
      if (a!.k === "str") {
        if (b!.k === "buf") return null;
        const second =
          b!.k === "str" ? b!.v : ascii(hexOf(b!.v, c.integerBytes * 2));
        return { k: "str", v: [...a!.v, ...second] };
      }
      return null;
    },
  },
};

/**
 * A comparison, as iasl folds it: never of a buffer; the second operand is
 * converted to the first's type (an integer to a string of its hex digits),
 * and strings are compared a byte at a time, the shorter first where one
 * begins the other.
 */
function compare(test: (c: number) => boolean) {
  return {
    operands: 2,
    f: ([a, b]: (Value | null)[], c: Compiler): Value | null => {
      if (a!.k === "buf" || b!.k === "buf") return null;
      let r: number;
      if (a!.k === "int")
        r = cmp(a!.v, b!.k === "int" ? b!.v : c.toInteger(b!.v, true));
      else {
        const x = a!.v;
        const y =
          b!.k === "str" ? b!.v : ascii(hexOf(b!.v, c.integerBytes * 2));
        r = x.length - y.length;
        for (let i = 0; i < x.length && i < y.length; i++)
          if (x[i] !== y[i]) {
            r = x[i] - y[i];
            break;
          }
      }
      return { k: "int", v: bool(test(r), c) };
    },
  };
}

/** ToPLD's fields: their dword, bit, width, and the words a string may be. */
const PLD: Record<string, [number, number, number, string[]?]> = {
  pld_revision: [0, 0, 7],
  pld_ignorecolor: [0, 7, 1],
  pld_red: [0, 8, 8],
  pld_green: [0, 16, 8],
  pld_blue: [0, 24, 8],
  pld_width: [1, 0, 16],
  pld_height: [1, 16, 16],
  pld_uservisible: [2, 0, 1],
  pld_dock: [2, 1, 1],
  pld_lid: [2, 2, 1],
  pld_panel: [
    2,
    3,
    3,
    ["TOP", "BOTTOM", "LEFT", "RIGHT", "FRONT", "BACK", "UNKNOWN"],
  ],
  pld_verticalposition: [2, 6, 2, ["UPPER", "CENTER", "LOWER"]],
  pld_horizontalposition: [2, 8, 2, ["LEFT", "CENTER", "RIGHT"]],
  pld_shape: [
    2,
    10,
    4,
    [
      "ROUND",
      "OVAL",
      "SQUARE",
      "VERTICALRECTANGLE",
      "HORIZONTALRECTANGLE",
      "VERTICALTRAPEZOID",
      "HORIZONTALTRAPEZOID",
      "UNKNOWN",
      "CHAMFERED",
    ],
  ],
  pld_grouporientation: [2, 14, 1],
  pld_grouptoken: [2, 15, 8],
  pld_groupposition: [2, 23, 8],
  pld_bay: [2, 31, 1],
  pld_ejectable: [3, 0, 1],
  pld_ejectrequired: [3, 1, 1],
  pld_cabinetnumber: [3, 2, 8],
  pld_cardcagenumber: [3, 10, 8],
  pld_reference: [3, 18, 1],
  pld_rotation: [3, 19, 4],
  pld_order: [3, 23, 5],
  pld_reserved: [0, 0, 32],
  pld_verticaloffset: [4, 0, 16],
  pld_horizontaloffset: [4, 16, 16],
};

/** How iasl folds an operator: its operands, its targets, and the value. */
const FOLD: Record<
  string,
  {
    operands: number;
    targets: number;
    f: (v: U64[], c: Compiler, at: Pos) => U64 | null;
  }
> = {
  add: { operands: 2, targets: 1, f: ([a, b]) => add(a, b) },
  subtract: { operands: 2, targets: 1, f: ([a, b]) => sub(a, b) },
  multiply: { operands: 2, targets: 1, f: ([a, b]) => mul(a, b) },
  divide: {
    operands: 2,
    targets: 2,
    f: ([a, b], c, at) =>
      isZero(b) ? c.foldError(at, "AE_AML_DIVIDE_BY_ZERO") : div(a, b),
  },
  mod: {
    operands: 2,
    targets: 1,
    f: ([a, b], c, at) =>
      isZero(b) ? c.foldError(at, "AE_AML_DIVIDE_BY_ZERO") : mod(a, b),
  },
  shiftleft: {
    operands: 2,
    targets: 1,
    f: ([a, b]) => (b.hi !== 0 || b.lo >= 64 ? ZERO : shl(a, b.lo)),
  },
  shiftright: {
    operands: 2,
    targets: 1,
    f: ([a, b]) => (b.hi !== 0 || b.lo >= 64 ? ZERO : shr(a, b.lo)),
  },
  and: { operands: 2, targets: 1, f: ([a, b]) => and(a, b) },
  or: { operands: 2, targets: 1, f: ([a, b]) => or(a, b) },
  xor: { operands: 2, targets: 1, f: ([a, b]) => xor(a, b) },
  nand: { operands: 2, targets: 1, f: ([a, b]) => not(and(a, b)) },
  nor: { operands: 2, targets: 1, f: ([a, b]) => not(or(a, b)) },
  not: { operands: 1, targets: 1, f: ([a]) => not(a) },
  lnot: { operands: 1, targets: 0, f: ([a], c) => bool(isZero(a), c) },
  land: {
    operands: 2,
    targets: 0,
    f: ([a, b], c) => bool(!isZero(a) && !isZero(b), c),
  },
  lor: {
    operands: 2,
    targets: 0,
    f: ([a, b], c) => bool(!isZero(a) || !isZero(b), c),
  },
  findsetleftbit: {
    operands: 1,
    targets: 1,
    f: ([a]) =>
      u64(
        a.hi !== 0
          ? 64 - Math.clz32(a.hi)
          : a.lo !== 0
            ? 32 - Math.clz32(a.lo)
            : 0,
      ),
  },
  findsetrightbit: {
    operands: 1,
    targets: 1,
    f: ([a]) => {
      if (a.lo !== 0) return u64(32 - Math.clz32(a.lo & -a.lo));
      if (a.hi !== 0) return u64(64 - Math.clz32(a.hi & -a.hi));
      return ZERO;
    },
  },
};

/** A logical result, as the interpreter iasl folds with gives it: Ones or Zero. */
const bool = (b: boolean, c: Compiler): U64 => (b ? c.ones : ZERO);

function le(v: number, n: number): Bytes {
  const out: Bytes = [];
  for (let i = 0; i < n; i++) out.push(Math.floor(v / 2 ** (8 * i)) & 0xff);
  return out;
}

/** EISAID ("PNP0C0A"): the compressed ID, as an integer. */
function eisaId(t: Term): number {
  if (t.k !== "str") return fail(t.at, "EISAID takes a string");
  const s = String.fromCharCode(...t.v);
  if (!/^[A-Z]{3}[0-9A-Fa-f]{4}$/.test(s))
    return fail(
      t.at,
      `EISAID string must be of the form "UUUXXXX" (3 uppercase, 4 hex digits) (${s})`,
    );
  const c = (i: number) => s.charCodeAt(i) - 0x40;
  const hex = parseInt(s.slice(3), 16);
  const id = (c(0) << 26) | (c(1) << 21) | (c(2) << 16) | hex;
  // Stored big-endian in a little-endian integer.
  return (
    (((id >>> 24) & 0xff) |
      (((id >>> 16) & 0xff) << 8) |
      (((id >>> 8) & 0xff) << 16) |
      ((id & 0xff) << 24)) >>>
    0
  );
}

/** ToUUID ("aabbccdd-eeff-gghh-iijj-kkllmmnnoopp"): its 16 bytes, in ACPI's (Microsoft's) order. */
function uuidBytes(t: Term): Bytes {
  if (t.k !== "str") return fail(t.at, "ToUUID takes a string");
  const s = String.fromCharCode(...t.v);
  if (
    !/^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/.test(
      s,
    )
  )
    return fail(t.at, `"${s}" isn't a UUID`);
  const h = s.replace(/-/g, "");
  const byte = (i: number) => parseInt(h.slice(i * 2, i * 2 + 2), 16);
  const order = [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15];
  return order.map(byte);
}

/**
 * Compiles ASL's source (one DefinitionBlock) to its table: header (its
 * checksum too) and AML. Throws an AslError, with the line and column,
 * for what isn't ASL or can't be compiled.
 */
export function compile(
  source: string,
  options: CompileOptions = {},
): Uint8Array {
  return run(source, options, null);
}

/**
 * The table compile() gives, and which of its bytes each statement of the
 * source is: an AslSpan for each, with the source's lines, a block's (a
 * Device's, a Method's) from its first line to its closing brace and
 * containing its statements'; an If, each ElseIf and the Else each have
 * one, an ElseIf's containing what follows it; a Case is its If, a
 * Default the last Else, an External its entry in the If (Zero) of them.
 * The header (bytes 0 to 36) is the DefinitionBlock's lines to its brace.
 * What the compiler adds of its own (that If (Zero)'s own bytes,
 * Switches' temporaries) and statements in included files have none, nor
 * has a data table. `terms` are the terms' (operands, names, constants),
 * with their columns, but on lines the preprocessor changed.
 */
export function compileMapped(
  source: string,
  options: CompileOptions = {},
): { table: Uint8Array; spans: AslSpan[]; terms: AslTermSpan[] } {
  const mapped: Mapped = { spans: [], terms: [] };
  const table = run(source, options, mapped);
  return { table, ...mapped };
}

function run(
  source: string,
  options: CompileOptions,
  mapped: Mapped | null,
): Uint8Array {
  const written = source;
  let origins: Origin[] | null = null;
  let compiler: Compiler | null = null;
  // iasl's error once its parser has found syntax errors: it has no line.
  let aborting: AslError | null = null;
  const warnings: AslWarning[] = [];
  // A data table's source, as iasl tells it from ASL's.
  const dataTable = !/DEFINITIONBLOCK/i.test(source);
  if (needsPreprocessing(source, options)) {
    const out = preprocess(source, options);
    source = out.text;
    origins = out.origins;
  }
  try {
    if (dataTable) return compileDataTable(source, options, warnings);
    compiler = new Compiler(options);
    const c = compiler;
    // iasl's parse: its syntax errors, and what it recovered from them,
    // which it goes on to compile, as far as it had a tree.
    const syntax = parseSyntax(source);
    const broken = syntax.errors.some((e) => e.syntax);
    for (const e of syntax.errors)
      c.syntaxError(new AslError(e.reason, e.line, e.column));
    if (broken) {
      aborting = new AslError(
        "Compiler aborting due to parser-detected syntax error(s)",
        0,
        0,
      );
    }
    if (syntax.tree === null) throw c.errors[0] ?? aborting;
    const terms = new Parser(
      broken ? source.slice(0, syntax.tree.end) : source,
      (at, id, reason) => c.lexWarning(at, id, reason),
      broken ? syntax : null,
      mapped !== null,
    ).file();
    if (terms.length !== 1) {
      return fail(
        terms[1]?.at ?? { line: 1, column: 1 },
        "one DefinitionBlock expected",
      );
    }
    if (mapped !== null) compiler.mapped = { spans: [], terms: [] };
    const aml = compiler.definitionBlock(terms[0], options);
    compiler.unreferencedRemarks();
    const errors = compiler.sortedErrors();
    if (errors.length > 0) throw errors[0];
    if (mapped !== null) {
      // The source's lines, where it was preprocessed.
      const line = (n: number): number | null => {
        if (origins === null) return n;
        const at = origins[n - 1];
        return at === undefined || at.file !== null ? null : at.line;
      };
      for (const x of compiler.mapped!.spans) {
        const first = line(x.first + 1);
        const last = line(Math.max(x.last, x.first + 1));
        if (first === null || last === null) continue;
        mapped.spans.push({
          ...x,
          first: first - 1,
          last: Math.max(last, first),
        });
      }
      // A term's columns are the source's where its lines are as written.
      const was = origins === null ? null : written.split(/\r?\n/);
      const now = origins === null ? null : source.split("\n");
      const same = (n: number): number | null => {
        const l = line(n);
        if (l === null || was === null) return l;
        return was[l - 1] === now![n - 1] ? l : null;
      };
      for (const x of compiler.mapped!.terms) {
        let ok = true;
        for (let n = x.first + 1; n <= x.last && ok; n++) ok = same(n) !== null;
        if (!ok) continue;
        mapped.terms.push({
          ...x,
          first: same(x.first + 1)! - 1,
          last: same(x.last)!,
        });
      }
    }
    return aml;
  } catch (e) {
    if (!(e instanceof AslError)) throw e;
    // Those the compiler went on past, and this.
    const all = compiler === null ? [e] : compiler.sortedErrors();
    if (!all.includes(e)) all.push(e);
    // iasl logs it once it's parsed (its errors come first here), and
    // counts it toward the 201 it stops at.
    if (aborting !== null)
      all.splice(
        all.filter((x) => compiler?.isSyntaxError(x)).length,
        0,
        aborting,
      );
    const errors = e.errors.length > 1 ? e.errors : all;
    // Where each is in what was preprocessed: the line it came from.
    throw byLine(
      errors.map((x) => {
        const at = origins?.[x.line - 1];
        return at === undefined
          ? x
          : new AslError(x.reason, at.line, x.column, at.file);
      }),
    );
  } finally {
    if (compiler !== null) warnings.push(...compiler.warnings);
    if (options.warn !== undefined) {
      // By line, as iasl's log has them, each once.
      const seen = new Set<string>();
      const all = warnings
        .map((w) => {
          const at = origins?.[w.line - 1];
          return at === undefined ? w : { ...w, line: at.line, file: at.file };
        })
        .filter((w) => {
          const k = `${w.file}:${w.line}:${w.column}:${w.id}:${w.reason}`;
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      all.sort((a, b) => a.line - b.line);
      for (const w of all) options.warn(w);
    }
  }
}
