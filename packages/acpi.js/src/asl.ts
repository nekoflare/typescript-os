// AML to ASL: a definition block's bytes as the ASL source that compiles to
// them. It's ASL 1.0's syntax (Store (a, b), Add (a, b, c)), which every
// compiler takes, and it's written so that compiling it gives the same
// bytes again where ASL can say them: integers as hex, Zero, One and Ones
// as their opcodes were, reserved fields as their widths, names as they're
// written (prefixes and all), buffers as their bytes, LNot (LEqual ())
// as LNotEqual (). What it can't parse (bytes no term starts with, or a
// term that runs past its block) is a comment of the bytes, and the rest
// of that block is skipped.
//
// A method call is a name followed by its arguments, with nothing in the
// bytes to say how many: they're the method's argument count, which is
// found as AML finds the method, from the scope the call is in. Methods are
// known from the table itself (its Method and External terms), and from an
// interpreter's namespace, given one: one that has loaded every table, so
// a call into another table parses too. A name that's no method found takes
// no arguments.
import { resourceMacro, resourceTemplate } from "./aslres.js";
import type { Interpreter } from "./interpreter.js";
import { METHOD, Node } from "./objects.js";

/** What disassemble() is given besides the table. */
export type DisassembleOptions = {
  /** An interpreter that has loaded the machine's tables, to find methods in other tables by. */
  aml?: Interpreter;
};

/**
 * Which bytes of a table a statement of its ASL is: one for each
 * statement, a block's containing its statements', and one for the
 * header (the DefinitionBlock).
 */
export type AslSpan = {
  /** The bytes, from `start` up to `end`, from the table's first byte (header included). */
  start: number;
  end: number;
  /** The lines, from `first` up to `last`, counted from 0. */
  first: number;
  last: number;
};

/**
 * Which bytes of a table a term of its ASL is (an operand, a name, a
 * constant, an operator with its operands): its bytes, and its text,
 * from column `column` of line `first` up to column `endColumn` of line
 * `last - 1` (columns counted from 0).
 */
export type AslTermSpan = AslSpan & { column: number; endColumn: number };

/** A term parsed: its bytes, its text, and the terms in it. */
type TermRec = { start: number; end: number; text: string; kids: TermRec[] };

/** A span, while the output is entries: `first` and `last` are entries' indices, and for a term the lines in them. */
type EntrySpan = AslSpan & {
  sub?: number;
  subEnd?: number;
  column?: number;
  endColumn?: number;
};

class DisasmError extends Error {}

const NAME_LEAD = /[A-Z_]/;
const SPACES = [
  "SystemMemory",
  "SystemIO",
  "PCI_Config",
  "EmbeddedControl",
  "SMBus",
  "SystemCMOS",
  "PCIBARTarget",
  "IPMI",
  "GeneralPurposeIo",
  "GenericSerialBus",
  "PCC",
  "PlatformRtMechanism",
];
const ACCESS = [
  "AnyAcc",
  "ByteAcc",
  "WordAcc",
  "DWordAcc",
  "QWordAcc",
  "BufferAcc",
];
const UPDATE = ["Preserve", "WriteAsOnes", "WriteAsZeros"];
const MATCH = ["MTR", "MEQ", "MLE", "MLT", "MGE", "MGT"];
const OBJECT_TYPES = [
  "UnknownObj",
  "IntObj",
  "StrObj",
  "BuffObj",
  "PkgObj",
  "FieldUnitObj",
  "DeviceObj",
  "EventObj",
  "MethodObj",
  "MutexObj",
  "OpRegionObj",
  "PowerResObj",
  "ProcessorObj",
  "ThermalZoneObj",
  "BuffFieldObj",
  "DDBHandleObj",
];
const ACCESS_ATTRIBS: Record<number, string> = {
  0x02: "AttribQuick",
  0x04: "AttribSendReceive",
  0x06: "AttribByte",
  0x08: "AttribWord",
  0x0a: "AttribBlock",
  0x0c: "AttribProcessCall",
  0x0d: "AttribBlockProcessCall",
};
const EXTENDED_ATTRIBS: Record<number, string> = {
  0x0b: "AttribBytes",
  0x0e: "AttribRawBytes",
  0x0f: "AttribRawProcessBytes",
};

/** Operators of one operand and a target, two and a target, by opcode. */
const UNARY_TARGET: Record<number, string> = {
  0x80: "Not",
  0x81: "FindSetLeftBit",
  0x82: "FindSetRightBit",
  0x96: "ToBuffer",
  0x97: "ToDecimalString",
  0x98: "ToHexString",
  0x99: "ToInteger",
};
const BINARY_TARGET: Record<number, string> = {
  0x72: "Add",
  0x73: "Concatenate",
  0x74: "Subtract",
  0x77: "Multiply",
  0x79: "ShiftLeft",
  0x7a: "ShiftRight",
  0x7b: "And",
  0x7c: "NAnd",
  0x7d: "Or",
  0x7e: "NOr",
  0x7f: "XOr",
  0x84: "ConcatenateResTemplate",
  0x85: "Mod",
  0x88: "Index",
  0x9c: "ToString",
};
const BINARY: Record<number, string> = {
  0x90: "LAnd",
  0x91: "LOr",
  0x93: "LEqual",
  0x94: "LGreater",
  0x95: "LLess",
};
const CREATE_FIELD: Record<number, string> = {
  0x8a: "CreateDWordField",
  0x8b: "CreateWordField",
  0x8c: "CreateByteField",
  0x8d: "CreateBitField",
  0x8f: "CreateQWordField",
};
const EXT_UNARY_TARGET: Record<number, string> = {
  0x28: "FromBCD",
  0x29: "ToBCD",
};

/** A name as it's written: its prefix (\ or ^s) and segments. */
type NameString = { root: boolean; up: number; segs: string[] };

const hex = (n: number, digits = 2): string =>
  "0x" + n.toString(16).toUpperCase().padStart(digits, "0");

const nameText = (n: NameString): string =>
  (n.root ? "\\" : "^".repeat(n.up)) + n.segs.join(".");

/** An ASL string literal of bytes, escaped where they aren't printable ASCII. */
function stringLiteral(bytes: Uint8Array): string {
  let s = '"';
  for (const b of bytes) {
    if (b === 0x22) s += '\\"';
    else if (b === 0x5c) s += "\\\\";
    else if (b >= 0x20 && b < 0x7f) s += String.fromCharCode(b);
    else s += "\\x" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return s + '"';
}

type Mark = { lines: number; spans: number; terms: number };

class Disassembler {
  private pc = 0;
  /** The scope being disassembled, as absolute segments. */
  private scope: string[] = [];
  private readonly out: string[] = [];
  /** Statements' spans, with `first` and `last` indices into `out`, if they're kept. */
  readonly spans: EntrySpan[] | null;
  /** Terms' spans, `first` and `last` the entries of their first and last characters. */
  readonly termSpans: EntrySpan[] | null;
  /** The terms of the statement being parsed, outermost first, if spans are kept. */
  private frame: TermRec[] | null = null;
  /** Methods by absolute path ("\\_SB_.PCI0._DSM"): their argument counts. */
  readonly methods = new Map<string, number>([
    // What the interpreter has predefined, as every table may use it.
    ["\\_OSI", 1],
    ["\\_OS_", -1],
    ["\\_REV", -1],
    ["\\_GL_", -1],
  ]);
  /** Argument counts given to calls of names found nowhere, by where the name is. */
  private readonly guessed = new Map<number, number>();
  /** The last count guessed for each name found nowhere, as it's written: its other calls' too. */
  private readonly guessedByName = new Map<string, number>();
  /** Counts being tried for the statement being parsed, by where the name is. */
  private trying: Map<number, number> | null = null;
  /** The names found nowhere in the statement being parsed (not in its blocks): where, and as written. */
  private unknowns: { at: number; name: string }[] = [];
  /** The statement being parsed ended with a block: what follows isn't its head's arguments. */
  private endedBlock = false;
  /** That block's first term did nothing alone: its head's last operand, perhaps. */
  private blockOrphan = false;
  /** The indent of the statement being parsed, for what spans lines. */
  private indent = 0;
  /** Bytes that couldn't be disassembled. */
  failures = 0;

  constructor(
    private readonly b: Uint8Array,
    private readonly aml: Interpreter | undefined,
    /** Skip methods' bodies (the first pass, which only finds methods). */
    private readonly declarationsOnly: boolean,
    known: Map<string, number> | null,
    map = false,
  ) {
    if (known !== null) for (const [k, v] of known) this.methods.set(k, v);
    this.spans = map && !declarationsOnly ? [] : null;
    this.termSpans = this.spans === null ? null : [];
  }

  /** Where the output is: lines and spans. */
  private mark(): Mark {
    return {
      lines: this.out.length,
      spans: this.spans?.length ?? 0,
      terms: this.termSpans?.length ?? 0,
    };
  }

  /** The output as it was at `m`: what was parsed since goes, spans too. */
  private cut(m: Mark): void {
    this.out.length = m.lines;
    if (this.spans !== null) this.spans.length = m.spans;
    if (this.termSpans !== null) this.termSpans.length = m.terms;
  }

  /** The text's line each entry of `out` starts on, and where the text ends: an entry may be several. */
  private entryLines(): number[] {
    const at = [0];
    for (const l of this.out) {
      let n = 1;
      for (let i = l.indexOf("\n"); i >= 0; i = l.indexOf("\n", i + 1)) n++;
      at.push(at[at.length - 1] + n);
    }
    return at;
  }

  /** The statements' spans, with the text's lines. */
  lineSpans(): AslSpan[] {
    const at = this.entryLines();
    return (this.spans ?? []).map((s) => ({
      start: s.start,
      end: s.end,
      first: at[s.first],
      last: at[s.last],
    }));
  }

  /** The terms' spans, with the text's lines. */
  lineTermSpans(): AslTermSpan[] {
    const at = this.entryLines();
    return (this.termSpans ?? []).map((s) => ({
      start: s.start,
      end: s.end,
      first: at[s.first] + s.sub!,
      last: at[s.last] + s.subEnd! + 1,
      column: s.column!,
      endColumn: s.endColumn!,
    }));
  }

  /** A term, and the terms in it, recorded if spans are kept. */
  private term(end: number, statement = false): string {
    const parent = this.frame;
    if (parent === null) return this.termText(end, statement);
    const rec: TermRec = { start: this.pc, end: 0, text: "", kids: [] };
    this.frame = rec.kids;
    try {
      rec.text = this.termText(end, statement);
    } finally {
      this.frame = parent;
    }
    rec.end = this.pc;
    parent.push(rec);
    return rec.text;
  }

  /** `text`, a term from `start` to here that isn't parsed by term() (a name as a target). */
  private leaf(start: number, text: string): string {
    this.frame?.push({ start, end: this.pc, text, kids: [] });
    return text;
  }

  /**
   * The spans of the terms of the statement whose lines are the entries
   * from `first` on: each term's text is found in the statement's, and
   * the terms in it in its, in order.
   */
  private placeTerms(roots: TermRec[], first: number): void {
    if (roots.length === 0) return;
    const entries = this.out.slice(first);
    const joined = entries.join("\n");
    const starts: number[] = [];
    let o = 0;
    for (const e of entries) {
      starts.push(o);
      o += e.length + 1;
    }
    let e = 0;
    // The entry, the line in it, and the column of the character at `at`.
    const where = (at: number): [number, number, number] => {
      while (e + 1 < starts.length && starts[e + 1] <= at) e++;
      while (e > 0 && starts[e] > at) e--;
      const entry = entries[e];
      const within = at - starts[e];
      let sub = 0;
      let line = 0;
      for (
        let i = entry.indexOf("\n");
        i >= 0 && i < within;
        i = entry.indexOf("\n", i + 1)
      ) {
        sub++;
        line = i + 1;
      }
      return [first + e, sub, within - line];
    };
    const put = (recs: TermRec[], from: number, limit: number): void => {
      const low = from;
      for (const r of recs) {
        if (r.text === "") continue;
        let k = joined.indexOf(r.text, from);
        if (k < 0 || k + r.text.length > limit) k = joined.indexOf(r.text, low);
        if (k < 0 || k + r.text.length > limit) continue;
        const [fe, sub, column] = where(k);
        const [le, subEnd, endColumn] = where(k + r.text.length - 1);
        this.termSpans!.push({
          start: r.start,
          end: r.end,
          first: fe,
          last: le,
          sub,
          subEnd,
          column,
          endColumn: endColumn + 1,
        });
        put(r.kids, k, k + r.text.length);
        from = k + r.text.length;
      }
    };
    put(roots, 0, joined.length);
  }

  /** The header's span: the bytes before `pc`, the lines so far. */
  headerSpan(): void {
    this.spans?.push({
      start: 0,
      end: this.pc,
      first: 0,
      last: this.out.length,
    });
  }

  text(): string {
    return this.out.join("\n") + "\n";
  }

  /** Starts after the table's header. */
  skipHeader(): void {
    this.pc = 36;
  }

  /** A line as it is, at no indent. */
  raw(s: string): void {
    this.out.push(s);
  }

  private line(indent: number, s: string): void {
    if (!this.declarationsOnly) this.out.push("    ".repeat(indent) + s);
  }

  // Bytes.

  private byte(): number {
    if (this.pc >= this.b.length) throw new DisasmError("past the end");
    return this.b[this.pc++];
  }

  private word(): number {
    return this.byte() | (this.byte() << 8);
  }

  private dword(): number {
    return (this.word() | (this.word() << 16)) >>> 0;
  }

  /** A PkgLength's end: where what it measures ends. */
  private pkgEnd(limit: number): number {
    const start = this.pc;
    const lead = this.byte();
    const extra = lead >> 6;
    let len = extra === 0 ? lead & 0x3f : lead & 0x0f;
    for (let i = 0; i < extra; i++) len |= this.byte() << (4 + 8 * i);
    const end = start + len;
    if (end > limit || end < this.pc) {
      throw new DisasmError(`a length past its block (${hex(end, 4)})`);
    }
    return end;
  }

  /** A PkgLength that's a count (a field's bits), not an end. */
  private pkgCount(): number {
    const lead = this.byte();
    const extra = lead >> 6;
    let len = extra === 0 ? lead & 0x3f : lead & 0x0f;
    for (let i = 0; i < extra; i++) len |= this.byte() << (4 + 8 * i);
    return len >>> 0;
  }

  private seg(): string {
    if (this.pc + 4 > this.b.length) throw new DisasmError("past the end");
    let s = "";
    for (let i = 0; i < 4; i++) {
      const c = this.b[this.pc + i];
      const ok =
        (c >= 0x41 && c <= 0x5a) ||
        c === 0x5f ||
        (i > 0 && c >= 0x30 && c <= 0x39);
      if (!ok) throw new DisasmError(`not a name at ${hex(this.pc, 4)}`);
      s += String.fromCharCode(c);
    }
    this.pc += 4;
    return s;
  }

  /** Whether a NameString starts here. */
  private nameStarts(): boolean {
    const c = this.b[this.pc];
    return (
      c === 0x5c ||
      c === 0x5e ||
      c === 0x2e ||
      c === 0x2f ||
      (c !== undefined && NAME_LEAD.test(String.fromCharCode(c)))
    );
  }

  private nameString(): NameString {
    const n: NameString = { root: false, up: 0, segs: [] };
    if (this.b[this.pc] === 0x5c) {
      n.root = true;
      this.pc++;
    } else {
      while (this.b[this.pc] === 0x5e) {
        n.up++;
        this.pc++;
      }
    }
    const c = this.byte();
    if (c === 0x00) return n;
    if (c === 0x2e) {
      n.segs.push(this.seg(), this.seg());
    } else if (c === 0x2f) {
      const count = this.byte();
      for (let i = 0; i < count; i++) n.segs.push(this.seg());
    } else {
      this.pc--;
      n.segs.push(this.seg());
    }
    return n;
  }

  // Names.

  /** A name's absolute segments, from the scope it's written in (no search). */
  private absolute(n: NameString): string[] {
    if (n.root) return n.segs;
    return this.scope
      .slice(0, Math.max(0, this.scope.length - n.up))
      .concat(n.segs);
  }

  private key(segs: string[]): string {
    return "\\" + segs.join(".");
  }

  /** Records a definition, by its path: a method's argument count, -1 for any other object. */
  private define(n: NameString, args = -1): NameString {
    this.methods.set(this.key(this.absolute(n)), args);
    return n;
  }

  /** A NameString that's defined here (not a method). */
  /** A name, recorded as a term if spans are kept. */
  private named(): NameString {
    const start = this.pc;
    const n = this.nameString();
    if (this.frame !== null) this.leaf(start, nameText(n));
    return n;
  }

  private defined(): NameString {
    return this.define(this.named());
  }

  /** How many arguments a call of `n` here takes: the method AML's search finds, in the table and then in the interpreter's namespace; -1 if it's no method, -2 if it's found nowhere (with an interpreter). */
  private argsOf(n: NameString): number {
    const candidates: string[][] = [];
    if (!n.root && n.up === 0 && n.segs.length === 1) {
      for (let i = this.scope.length; i >= 0; i--) {
        candidates.push(this.scope.slice(0, i).concat(n.segs));
      }
    } else {
      candidates.push(this.absolute(n));
    }
    // What the table defines or declares (External) comes first, as the
    // table was compiled against it, though another table's object may be
    // nearer: the bytes are what they are for it.
    for (const c of candidates) {
      const k = this.methods.get(this.key(c));
      if (k !== undefined) return k;
    }
    if (this.aml === undefined) return -1;
    for (const c of candidates) {
      const node = this.lookup(c);
      if (node !== null)
        return node.obj.type === METHOD ? node.obj.argCount : -1;
    }
    return -2;
  }

  private lookup(segs: string[]): Node | null {
    let node: Node | undefined = this.aml!.root;
    for (const s of segs) {
      node = node.child(s);
      if (node === undefined) return null;
    }
    return node;
  }

  // Terms.

  /** A TermArg's ASL. */
  private termText(end: number, statement = false): string {
    if (this.pc >= end) throw new DisasmError("a term past its block");
    if (this.nameStarts()) {
      const at = this.pc;
      const n = this.nameString();
      let k = this.argsOf(n);
      if (k === -2) {
        // Found nowhere (a method CondRefOf guards, say): as many arguments as were guessed.
        this.unknowns.push({ at, name: nameText(n) });
        k = this.countAt(at, nameText(n));
      }
      // A name alone is a call where it's a statement, or names a method.
      if (k < 0 && !statement) return nameText(n);
      if (k <= 0) return `${nameText(n)} ()`;
      const args: string[] = [];
      // Its block ending first, it took fewer (a method that took fewer
      // where the table was compiled): what there is.
      for (let i = 0; i < k && this.pc < end; i++) args.push(this.term(end));
      return `${nameText(n)} (${args.join(", ")})`;
    }
    const op = this.byte();
    switch (op) {
      case 0x00:
        return "Zero";
      case 0x01:
        return "One";
      case 0xff:
        return "Ones";
      case 0x0a:
        return hex(this.byte());
      case 0x0b:
        return hex(this.word(), 4);
      case 0x0c:
        return hex(this.dword(), 8);
      case 0x0e: {
        const lo = this.dword();
        const hi = this.dword();
        return (
          "0x" +
          hi.toString(16).toUpperCase().padStart(8, "0") +
          lo.toString(16).toUpperCase().padStart(8, "0")
        );
      }
      case 0x0d: {
        const start = this.pc;
        while (this.byte() !== 0);
        return stringLiteral(this.b.subarray(start, this.pc - 1));
      }
      case 0x11:
        return this.buffer(end);
      case 0x12:
      case 0x13:
        return this.pkg(op, end);
      case 0x5b:
        return this.extTerm(end);
      case 0x70:
        return `Store (${this.term(end)}, ${this.target(end)})`;
      case 0x71:
        return `RefOf (${this.superName(end)})`;
      case 0x75:
        return `Increment (${this.superName(end)})`;
      case 0x76:
        return `Decrement (${this.superName(end)})`;
      case 0x78: {
        const a = this.term(end);
        const d = this.term(end);
        return this.call("Divide", [a, d, this.target(end), this.target(end)]);
      }
      case 0x83:
        return `DerefOf (${this.term(end)})`;
      case 0x86:
        return `Notify (${this.superName(end)}, ${this.term(end)})`;
      case 0x87:
        return `SizeOf (${this.superName(end)})`;
      case 0x89: {
        const p = this.term(end);
        const o1 = this.matchOp();
        const a = this.term(end);
        const o2 = this.matchOp();
        const c = this.term(end);
        return `Match (${p}, ${o1}, ${a}, ${o2}, ${c}, ${this.term(end)})`;
      }
      case 0x8e:
        return `ObjectType (${this.superName(end)})`;
      case 0x92: {
        const next = this.b[this.pc];
        if (next === 0x93 || next === 0x94 || next === 0x95) {
          this.pc++;
          const name = {
            0x93: "LNotEqual",
            0x94: "LLessEqual",
            0x95: "LGreaterEqual",
          }[next];
          return `${name} (${this.term(end)}, ${this.term(end)})`;
        }
        return `LNot (${this.term(end)})`;
      }
      case 0x9d:
        return `CopyObject (${this.term(end)}, ${this.superName(end)})`;
      case 0x9e: {
        const a = this.term(end);
        const i = this.term(end);
        const l = this.term(end);
        return this.call("Mid", [a, i, l, this.target(end)]);
      }
    }
    if (op >= 0x60 && op <= 0x67) return `Local${op - 0x60}`;
    if (op >= 0x68 && op <= 0x6e) return `Arg${op - 0x68}`;
    if (UNARY_TARGET[op] !== undefined) {
      return this.call(UNARY_TARGET[op], [this.term(end), this.target(end)]);
    }
    if (BINARY_TARGET[op] !== undefined) {
      const a = this.term(end);
      const c = this.term(end);
      return this.call(BINARY_TARGET[op], [a, c, this.target(end)]);
    }
    if (BINARY[op] !== undefined) {
      return `${BINARY[op]} (${this.term(end)}, ${this.term(end)})`;
    }
    this.pc--;
    throw new DisasmError(
      `no term starts with ${hex(op)} at ${hex(this.pc, 4)}`,
    );
  }

  /** `name (args)`, an empty last target left out. */
  private call(name: string, args: string[]): string {
    while (args.length > 0 && args[args.length - 1] === "") args.pop();
    return `${name} (${args.join(", ")})`;
  }

  private extTerm(end: number): string {
    const op = this.byte();
    switch (op) {
      case 0x12:
        return this.call("CondRefOf", [this.superName(end), this.target(end)]);
      case 0x1f: {
        const a: string[] = [];
        for (let i = 0; i < 6; i++) a.push(this.term(end));
        return `LoadTable (${a.join(", ")})`;
      }
      case 0x20: {
        const n = nameText(this.nameString());
        return this.call("Load", [n, this.target(end)]);
      }
      case 0x21:
        return `Stall (${this.term(end)})`;
      case 0x22:
        return `Sleep (${this.term(end)})`;
      case 0x23:
        return `Acquire (${this.superName(end)}, ${hex(this.word(), 4)})`;
      case 0x24:
        return `Signal (${this.superName(end)})`;
      case 0x25:
        return `Wait (${this.superName(end)}, ${this.term(end)})`;
      case 0x26:
        return `Reset (${this.superName(end)})`;
      case 0x27:
        return `Release (${this.superName(end)})`;
      case 0x2a:
        return `Unload (${this.superName(end)})`;
      case 0x30:
        return "Revision";
      case 0x31:
        return "Debug";
      case 0x32: {
        const type = this.byte();
        const code = this.dword();
        return `Fatal (${hex(type)}, ${hex(code, 8)}, ${this.term(end)})`;
      }
      case 0x33:
        return "Timer";
    }
    if (EXT_UNARY_TARGET[op] !== undefined) {
      return this.call(EXT_UNARY_TARGET[op], [
        this.term(end),
        this.target(end),
      ]);
    }
    this.pc -= 2;
    throw new DisasmError(
      `no term starts with 0x5B ${hex(op)} at ${hex(this.pc, 4)}`,
    );
  }

  private matchOp(): string {
    const m = this.byte();
    if (m >= MATCH.length) throw new DisasmError(`a match operator ${m}`);
    return MATCH[m];
  }

  /** A SuperName: a name (never a call), a local, an argument, Debug, or RefOf, DerefOf, Index. */
  private superName(end: number): string {
    const start = this.pc;
    if (this.nameStarts()) return this.leaf(start, nameText(this.nameString()));
    const op = this.b[this.pc];
    if (op === 0x5b && this.b[this.pc + 1] === 0x31) {
      this.pc += 2;
      return this.leaf(start, "Debug");
    }
    if (
      (op >= 0x60 && op <= 0x6e) ||
      op === 0x71 ||
      op === 0x83 ||
      op === 0x88
    ) {
      return this.term(end);
    }
    throw new DisasmError(`not a name at ${hex(this.pc, 4)}`);
  }

  /** A Target: a SuperName, or "" for none. */
  private target(end: number): string {
    if (this.b[this.pc] === 0x00) {
      this.pc++;
      return "";
    }
    return this.superName(end);
  }

  /** A Buffer's ASL; a resource template's, or a field's Connection's macro (`connection`), where iasl would compile it to the same bytes. */
  private buffer(limit: number, connection = false): string {
    const end = this.pkgEnd(limit);
    const sizeAt = this.pc;
    const size = this.term(end);
    const bytes = this.b.subarray(this.pc, end);
    // A resource template, if its size is its bytes' (as ACPICA checks).
    const n = bytes.length;
    const sb = this.b.subarray(sizeAt, this.pc);
    let declared = -1;
    if (sb.length === 2 && sb[0] === 0x0a) declared = sb[1];
    else if (sb.length === 3 && sb[0] === 0x0b) declared = sb[1] | (sb[2] << 8);
    else if (sb.length === 5 && sb[0] === 0x0c) {
      declared = (sb[1] | (sb[2] << 8) | (sb[3] << 16) | (sb[4] << 24)) >>> 0;
    }
    if (declared === n) {
      if (connection) {
        const m = resourceMacro(bytes);
        if (m !== null) {
          this.pc = end;
          return m;
        }
      }
      const lines = connection ? null : resourceTemplate(bytes);
      if (lines !== null) {
        this.pc = end;
        const pad = "    ".repeat(this.indent);
        return (
          lines[0] +
          lines
            .slice(1)
            .map((l) => "\n" + pad + l)
            .join("")
        );
      }
    }
    this.pc = end;
    if (bytes.length === 0) return `Buffer (${size}) {}`;
    const items: string[] = [];
    for (const x of bytes) items.push(hex(x));
    return `Buffer (${size}) {${items.join(", ")}}`;
  }

  private pkg(op: number, limit: number): string {
    const end = this.pkgEnd(limit);
    const count = op === 0x12 ? hex(this.byte()) : this.term(end);
    const items: string[] = [];
    while (this.pc < end) {
      // A name in a package is a reference to it, not a call.
      const start = this.pc;
      items.push(
        this.nameStarts()
          ? this.leaf(start, nameText(this.nameString()))
          : this.term(end),
      );
    }
    return `${op === 0x12 ? "Package" : "VarPackage"} (${count}) {${items.join(", ")}}`;
  }

  // Statements, and the terms that declare things.

  /** The argument count for a name found nowhere, at `at`: what's being tried, guessed, or guessed for its name; -1 for none. */
  private countAt(at: number, name: string): number {
    return (
      this.trying?.get(at) ??
      this.guessed.get(at) ??
      this.guessedByName.get(name) ??
      -1
    );
  }

  /** The statement at `start`, parsed with `trying`'s counts: what failed, and whether what follows does nothing alone. */
  private attempt(
    start: number,
    lines: Mark,
    end: number,
    indent: number,
    trying: Map<number, number>,
  ): {
    failure: DisasmError | null;
    orphaned: boolean;
    unknowns: { at: number; name: string }[];
  } {
    this.pc = start;
    this.cut(lines);
    if (this.spans !== null) this.frame = [];
    this.trying = trying;
    this.unknowns = [];
    this.endedBlock = false;
    this.blockOrphan = false;
    let failure: DisasmError | null = null;
    try {
      this.statement(end, indent);
      if (this.frame !== null) this.placeTerms(this.frame, lines.lines);
    } catch (e) {
      if (!(e instanceof DisasmError)) throw e;
      failure = e;
    }
    const unknowns = this.unknowns;
    // What's left alone is what follows, or a block's first term.
    const orphaned =
      failure === null &&
      (this.endedBlock ? this.blockOrphan : this.pc < end && this.orphan(end));
    return { failure, orphaned, unknowns };
  }

  /** The terms up to `end`, as lines; what can't be parsed is a comment, and the rest skipped. */
  statements(end: number, indent: number): void {
    const outer = {
      frame: this.frame,
      trying: this.trying,
      unknowns: this.unknowns,
      endedBlock: this.endedBlock,
      blockOrphan: this.blockOrphan,
    };
    while (this.pc < end) {
      const start = this.pc;
      const lines = this.mark();
      let r = this.attempt(start, lines, end, indent, new Map());
      // A call of a name found nowhere took too few arguments if the
      // statement didn't parse, or what follows it does nothing alone (an
      // argument, a local, a constant, an operator without a target). The
      // counts are searched for, one more argument for one name at a time,
      // fewest first, until it parses with nothing left alone.
      if ((r.failure !== null || r.orphaned) && r.unknowns.length > 0) {
        const queue: Map<number, number>[] = [];
        const seen = new Set<string>();
        const grow = (
          from: Map<number, number>,
          unknowns: { at: number; name: string }[],
        ): void => {
          for (const u of unknowns) {
            const k = Math.max(0, from.get(u.at) ?? this.countAt(u.at, u.name));
            if (k >= 7) continue;
            const next = new Map(from);
            next.set(u.at, k + 1);
            const key = [...next].sort((a, b) => a[0] - b[0]).join(";");
            if (!seen.has(key)) {
              seen.add(key);
              queue.push(next);
            }
          }
        };
        grow(new Map(), r.unknowns);
        let found: {
          trying: Map<number, number>;
          unknowns: { at: number; name: string }[];
        } | null = null;
        for (let tries = 0; tries < 32 && queue.length > 0; tries++) {
          const trying = queue.shift()!;
          const t = this.attempt(start, lines, end, indent, trying);
          if (t.failure === null && !t.orphaned) {
            found = { trying, unknowns: t.unknowns };
            break;
          }
          grow(trying, t.unknowns);
        }
        if (found !== null) {
          // What was found is what was parsed last: it stays.
          for (const u of found.unknowns) {
            const k = found.trying.get(u.at);
            if (k === undefined) continue;
            this.guessed.set(u.at, k);
            this.guessedByName.set(u.name, k);
          }
          r = { failure: null, orphaned: false, unknowns: found.unknowns };
        } else {
          // As at first.
          r = this.attempt(start, lines, end, indent, new Map());
        }
      }
      if (r.failure !== null) {
        this.failures++;
        this.pc = start;
        this.cut(lines);
        this.line(
          indent,
          `/* ${r.failure.message}: ${end - start} bytes skipped */`,
        );
        const bytes: string[] = [];
        for (let i = start; i < end; i++) bytes.push(hex(this.b[i]));
        this.line(indent, `/* ${bytes.join(" ")} */`);
        this.pc = end;
      }
      this.spans?.push({
        start,
        end: this.pc,
        first: lines.lines,
        last: this.out.length,
      });
    }
    this.frame = outer.frame;
    this.trying = outer.trying;
    this.unknowns = outer.unknowns;
    this.endedBlock = outer.endedBlock;
    this.blockOrphan = outer.blockOrphan;
  }

  /** Whether what's here does nothing as a statement: an argument, a local, a constant, a name that isn't a method, an operator whose result goes nowhere. */
  private orphan(end: number): boolean {
    const frame = this.frame;
    this.frame = null;
    try {
      return this.isOrphan(end);
    } finally {
      this.frame = frame;
    }
  }

  private isOrphan(end: number): boolean {
    const c = this.b[this.pc];
    if (
      (c >= 0x60 && c <= 0x6e) ||
      (c >= 0x0a && c <= 0x0e) ||
      c === 0x00 ||
      c === 0x01 ||
      c === 0xff
    ) {
      return true;
    }
    const pc = this.pc;
    if (this.nameStarts()) {
      // A name that's there and isn't a method (a field, say).
      try {
        return this.argsOf(this.nameString()) === -1;
      } catch (e) {
        if (!(e instanceof DisasmError)) throw e;
        return false;
      } finally {
        this.pc = pc;
      }
    }
    if (UNARY_TARGET[c] === undefined && BINARY_TARGET[c] === undefined) {
      return false;
    }
    const unknowns = this.unknowns;
    this.unknowns = [];
    try {
      this.term(end);
      // Its target, last, is a null name.
      return this.b[this.pc - 1] === 0x00;
    } catch (e) {
      if (!(e instanceof DisasmError)) throw e;
      return false;
    } finally {
      this.pc = pc;
      this.unknowns = unknowns;
    }
  }

  /** `head` then its block of terms, in `name`'s scope if it's given. */
  private block(
    head: string,
    end: number,
    indent: number,
    inner: NameString | null,
  ): void {
    this.line(indent, head);
    this.line(indent, "{");
    const saved = this.scope;
    if (inner !== null) this.scope = this.absolute(inner);
    let first = false;
    try {
      first = this.pc < end && this.orphan(end);
      this.statements(end, indent + 1);
    } finally {
      this.scope = saved;
    }
    // What follows a block isn't the arguments of a call in its head; its
    // first term may be.
    this.endedBlock = true;
    this.blockOrphan = first;
    this.line(indent, "}");
  }

  private statement(limit: number, indent: number): void {
    this.indent = indent;
    const op = this.b[this.pc];
    switch (op) {
      case 0x06: {
        this.pc++;
        const from = nameText(this.named());
        return this.line(
          indent,
          `Alias (${from}, ${nameText(this.defined())})`,
        );
      }
      case 0x08: {
        this.pc++;
        const n = this.defined();
        return this.line(indent, `Name (${nameText(n)}, ${this.term(limit)})`);
      }
      case 0x10: {
        this.pc++;
        const end = this.pkgEnd(limit);
        const n = this.named();
        return this.block(`Scope (${nameText(n)})`, end, indent, n);
      }
      case 0x14: {
        this.pc++;
        const end = this.pkgEnd(limit);
        const n = this.named();
        const flags = this.byte();
        const args = flags & 7;
        this.define(n, args);
        const ser = flags & 8 ? "Serialized" : "NotSerialized";
        const head = `Method (${nameText(n)}, ${args}, ${ser}, ${flags >> 4})`;
        if (this.declarationsOnly) {
          this.pc = end;
          return;
        }
        return this.block(head, end, indent, n);
      }
      case 0x15: {
        this.pc++;
        const n = this.named();
        const type = this.byte();
        const args = this.byte();
        if (type === 8) this.define(n, args & 7);
        else if (type !== 0) this.define(n);
        const t = OBJECT_TYPES[type] ?? hex(type);
        const note = type === 8 ? `    // ${args} Arguments` : "";
        return this.line(indent, `External (${nameText(n)}, ${t})${note}`);
      }
      case 0x8a:
      case 0x8b:
      case 0x8c:
      case 0x8d:
      case 0x8f: {
        this.pc++;
        const src = this.term(limit);
        const at = this.term(limit);
        const n = nameText(this.defined());
        return this.line(indent, `${CREATE_FIELD[op]} (${src}, ${at}, ${n})`);
      }
      case 0xa0: {
        this.pc++;
        const end = this.pkgEnd(limit);
        const pred = this.term(end);
        if (pred === "Zero" && this.b[end] !== 0xa1) {
          // iasl puts a table's Externals in an If (Zero) of their own, and
          // puts them there again when it compiles them: they're written
          // alone, if that's all it has.
          const pc = this.pc;
          const lines = this.mark();
          this.statements(end, indent);
          const added = this.out.slice(lines.lines);
          if (
            added.length > 0 &&
            added.every((l) => l.trimStart().startsWith("External ("))
          ) {
            return;
          }
          this.pc = pc;
          this.cut(lines);
        }
        return this.block(`If (${pred})`, end, indent, null);
      }
      case 0xa1: {
        this.pc++;
        const end = this.pkgEnd(limit);
        return this.block("Else", end, indent, null);
      }
      case 0xa2: {
        this.pc++;
        const end = this.pkgEnd(limit);
        const pred = this.term(end);
        return this.block(`While (${pred})`, end, indent, null);
      }
      case 0x9f:
        this.pc++;
        return this.line(indent, "Continue");
      case 0xa3:
        this.pc++;
        return this.line(indent, "Noop");
      case 0xa4:
        this.pc++;
        return this.line(indent, `Return (${this.term(limit)})`);
      case 0xa5:
        this.pc++;
        return this.line(indent, "Break");
      case 0xcc:
        this.pc++;
        return this.line(indent, "BreakPoint");
      case 0x5b:
        if (this.extStatement(limit, indent)) return;
    }
    this.line(indent, this.term(limit, true));
  }

  /** An extended opcode's declaration; false if it's an expression's. */
  private extStatement(limit: number, indent: number): boolean {
    const op = this.b[this.pc + 1];
    switch (op) {
      case 0x01: {
        this.pc += 2;
        const n = nameText(this.defined());
        this.line(indent, `Mutex (${n}, ${this.byte()})`);
        return true;
      }
      case 0x02:
        this.pc += 2;
        this.line(indent, `Event (${nameText(this.defined())})`);
        return true;
      case 0x13: {
        this.pc += 2;
        const src = this.term(limit);
        const bit = this.term(limit);
        const bits = this.term(limit);
        const n = nameText(this.defined());
        this.line(indent, `CreateField (${src}, ${bit}, ${bits}, ${n})`);
        return true;
      }
      case 0x80: {
        this.pc += 2;
        const n = nameText(this.defined());
        const space = this.byte();
        const sp =
          space < SPACES.length
            ? SPACES[space]
            : space === 0x7f
              ? "FFixedHW"
              : hex(space);
        const off = this.term(limit);
        this.line(
          indent,
          `OperationRegion (${n}, ${sp}, ${off}, ${this.term(limit)})`,
        );
        return true;
      }
      case 0x81:
      case 0x86:
      case 0x87:
        this.pc += 2;
        this.field(op, limit, indent);
        return true;
      case 0x82:
      case 0x85: {
        this.pc += 2;
        const end = this.pkgEnd(limit);
        const n = this.defined();
        const kind = op === 0x82 ? "Device" : "ThermalZone";
        this.block(`${kind} (${nameText(n)})`, end, indent, n);
        return true;
      }
      case 0x83: {
        this.pc += 2;
        const end = this.pkgEnd(limit);
        const n = this.defined();
        const id = this.byte();
        const addr = this.dword();
        const len = this.byte();
        const head = `Processor (${nameText(n)}, ${hex(id)}, ${hex(addr, 8)}, ${hex(len)})`;
        this.block(head, end, indent, n);
        return true;
      }
      case 0x84: {
        this.pc += 2;
        const end = this.pkgEnd(limit);
        const n = this.defined();
        const level = this.byte();
        const order = this.word();
        const head = `PowerResource (${nameText(n)}, ${hex(level)}, ${hex(order, 4)})`;
        this.block(head, end, indent, n);
        return true;
      }
      case 0x88: {
        this.pc += 2;
        const n = nameText(this.defined());
        const a = this.term(limit);
        const c = this.term(limit);
        this.line(
          indent,
          `DataTableRegion (${n}, ${a}, ${c}, ${this.term(limit)})`,
        );
        return true;
      }
    }
    return false;
  }

  private field(op: number, limit: number, indent: number): void {
    const end = this.pkgEnd(limit);
    let head: string;
    if (op === 0x81) {
      head = `Field (${nameText(this.named())}`;
    } else if (op === 0x86) {
      const index = nameText(this.named());
      head = `IndexField (${index}, ${nameText(this.named())}`;
    } else {
      const region = nameText(this.named());
      const bank = nameText(this.named());
      head = `BankField (${region}, ${bank}, ${this.term(end)}`;
    }
    const flags = this.byte();
    if (
      (flags & 0x0f) >= ACCESS.length ||
      flags & 0x80 ||
      ((flags >> 5) & 3) > 2
    ) {
      throw new DisasmError(`a field's flags ${hex(flags)}`);
    }
    head += `, ${ACCESS[flags & 0x0f]}, ${flags & 0x10 ? "Lock" : "NoLock"}, ${UPDATE[(flags >> 5) & 3]})`;
    this.line(indent, head);
    this.line(indent, "{");
    const items: string[] = [];
    while (this.pc < end) {
      const c = this.b[this.pc];
      if (c === 0x00) {
        this.pc++;
        items.push(`, ${this.pkgCount()}`);
      } else if (c === 0x01) {
        this.pc++;
        const type = this.byte();
        const attrib = this.byte();
        if ((type & 0x0f) >= ACCESS.length || type >> 4) {
          throw new DisasmError(`an access type ${hex(type)}`);
        }
        // An attribute that isn't SMBus's (IPMI's, say) is a byte.
        const name = ACCESS_ATTRIBS[attrib] ?? hex(attrib);
        items.push(
          `AccessAs (${ACCESS[type & 0x0f]}${attrib === 0 ? "" : ", " + name})`,
        );
      } else if (c === 0x03) {
        this.pc++;
        const type = this.byte();
        const attrib = this.byte();
        const len = this.byte();
        const name = EXTENDED_ATTRIBS[attrib];
        if ((type & 0x0f) >= ACCESS.length || name === undefined) {
          throw new DisasmError(
            `an extended access ${hex(type)} ${hex(attrib)}`,
          );
        }
        items.push(`AccessAs (${ACCESS[type & 0x0f]}, ${name} (${hex(len)}))`);
      } else if (c === 0x02) {
        this.pc++;
        if (this.b[this.pc] === 0x11) {
          this.pc++;
          items.push(`Connection (${this.buffer(end, true)})`);
        } else {
          items.push(`Connection (${nameText(this.named())})`);
        }
      } else {
        const at = this.pc;
        const n = this.leaf(at, this.seg());
        this.define({ root: false, up: 0, segs: [n] });
        items.push(`${n}, ${this.pkgCount()}`);
      }
    }
    for (let i = 0; i < items.length; i++) {
      const last = i === items.length - 1;
      // A reserved field is ", 4": its name left out.
      this.line(indent + 1, items[i] + (last ? "" : ","));
    }
    this.line(indent, "}");
  }
}

/** A table header's field as an ASL string. */
function headerText(b: Uint8Array, at: number, len: number): string {
  let end = at;
  while (end < at + len && b[end] !== 0) end++;
  return stringLiteral(b.subarray(at, end));
}

/**
 * A definition block (a DSDT's or an SSDT's bytes, header and all) as ASL:
 * text that compiles to the same AML, but where ASL can't say what the
 * bytes do (an integer encoded wider than it needs, say). What couldn't be
 * parsed is in comments, and makes it not compile.
 */
export function disassemble(
  table: Uint8Array,
  options: DisassembleOptions = {},
): string {
  return run(table, options, false).text();
}

/**
 * The table's ASL as disassemble() gives it, and which of its bytes each
 * statement is: an AslSpan for each, a block's (a Device's, a Method's)
 * from its first line to its closing brace, and the header's (bytes 0 to
 * 36) the DefinitionBlock's line and its brace. A statement that couldn't
 * be parsed is the comments its bytes are skipped in. The outermost spans
 * are the table's bytes, each once, in order; they're given as statements
 * end, a block's after its statements'.
 */
export function disassembleMapped(
  table: Uint8Array,
  options: DisassembleOptions = {},
): { text: string; spans: AslSpan[]; terms: AslTermSpan[] } {
  const d = run(table, options, true);
  return { text: d.text(), spans: d.lineSpans(), terms: d.lineTermSpans() };
}

function run(
  table: Uint8Array,
  options: DisassembleOptions,
  map: boolean,
): Disassembler {
  if (table.length < 36) throw new RangeError("a table is 36 bytes at least");
  const length = Math.min(
    table.length,
    (table[4] | (table[5] << 8) | (table[6] << 16) | (table[7] << 24)) >>> 0,
  );
  const body = table.subarray(0, length);
  // A first pass finds the table's methods, so a call before its method's
  // definition parses as one.
  const first = new Disassembler(body, options.aml, true, null);
  first.skipHeader();
  first.statements(length, 1);
  const d = new Disassembler(body, options.aml, false, first.methods, map);
  d.skipHeader();
  const oemRevision =
    (table[24] | (table[25] << 8) | (table[26] << 16) | (table[27] << 24)) >>>
    0;
  d.raw(
    `DefinitionBlock ("", ${headerText(table, 0, 4)}, ${table[8]}, ${headerText(table, 10, 6)}, ${headerText(table, 16, 8)}, ${hex(oemRevision, 8)})`,
  );
  d.raw("{");
  d.headerSpan();
  d.statements(length, 1);
  d.raw("}");
  return d;
}
