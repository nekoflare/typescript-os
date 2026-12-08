// ASL's text as a tree: the lexer and parser of compile(). The tree is
// generic, as ASL is: a term is a keyword or a name, perhaps with
// arguments in parentheses and a list in braces, or an ASL 2.0 operator
// (`a = b + c`, `x[i]`, `n++`) on terms. What a keyword means, and which of
// its arguments may be left out, is compile()'s to say.
import { U64 } from "./u64.js";

/** Where something is in the source: its line and column, from 1. */
import { BARE } from "./aslgrammar.js";
export type Pos = { line: number; column: number };

/** The deepest terms may nest (iasl has its parser's stack; real tables nest a few dozen deep). */
const MAX_DEPTH = 1000;

/** An error in ASL: what's wrong, and where (`file` is null in the source compile() was given). */
export class AslError extends Error {
  constructor(
    /** What's wrong, without where. */
    readonly reason: string,
    readonly line: number,
    readonly column: number,
    readonly file: string | null = null,
  ) {
    super(`${file === null ? "" : file + ":"}${line}:${column}: ${reason}`);
    this.name = "AslError";
  }

  /**
   * Every error the compilation found, as iasl lists them: by line (those
   * without one last), and on a line in the order they were found. This
   * error is the first.
   */
  errors: readonly AslError[] = [this];
}

/**
 * iasl stops at its 201st error (ASL_MAX_ERROR_COUNT is 200, and it
 * exits once there are more).
 */
const MAX_ERRORS = 201;

/**
 * `errors`, given in the order iasl finds them, as it lists them: those it
 * finds before it stops, by line. The first is thrown, with them all.
 */
export function byLine(errors: readonly AslError[]): AslError {
  const all = errors
    .slice(0, MAX_ERRORS)
    .sort(
      (a, b) =>
        (a.line === 0 ? Infinity : a.line) - (b.line === 0 ? Infinity : b.line),
    );
  all[0].errors = all;
  return all[0];
}

export const fail = (at: Pos, message: string): never => {
  throw new AslError(message, at.line, at.column);
};

/** A term of ASL. */
export type Term =
  | { k: "int"; v: U64; at: Pos }
  | { k: "str"; v: number[]; at: Pos }
  /** A keyword or a name, as written, without arguments or a list. */
  | { k: "id"; name: string; at: Pos }
  /** A keyword or a name, with its arguments (null where one's left out) or its list, or both. */
  | {
      k: "call";
      name: string;
      args: (Term | null)[] | null;
      body: (Term | null)[] | null;
      at: Pos;
      /** Where its list's closing brace is, if it has a list. */
      end?: Pos;
    }
  /** An ASL 2.0 operator: binary, unary (`!`, `~`), postfix (`++`, `--`), compound assignment. */
  | { k: "op"; op: string; a: Term; b: Term | null; at: Pos }
  | { k: "index"; a: Term; i: Term; at: Pos }
  /** What iasl's parser recovered from a syntax error at: a Noop to it. */
  | { k: "error"; at: Pos };

type Token =
  | { t: "int"; v: U64; at: Pos }
  | { t: "str"; v: number[]; at: Pos }
  | { t: "id"; v: string; at: Pos }
  | { t: "punct"; v: string; at: Pos }
  /** A repair's error node: a Noop, alone. */
  | { t: "error"; at: Pos }
  | { t: "end"; at: Pos };

const PUNCT = [
  "<<=",
  ">>=",
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "<<",
  ">>",
  "++",
  "--",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "(",
  ")",
  "{",
  "}",
  "[",
  "]",
  ",",
  "=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  "~",
  "!",
  "<",
  ">",
];

/** Binary operators' precedences, C's: the higher binds tighter. */
const BINARY: Record<string, number> = {
  "||": 2,
  "&&": 3,
  "|": 4,
  "^": 5,
  "&": 6,
  "==": 7,
  "!=": 7,
  "<": 8,
  ">": 8,
  "<=": 8,
  ">=": 8,
  "<<": 9,
  ">>": 9,
  "+": 10,
  "-": 10,
  "*": 11,
  "/": 11,
  "%": 11,
};

const ASSIGN = new Set([
  "=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "<<=",
  ">>=",
  "&=",
  "|=",
  "^=",
]);

const isDigit = (c: string): boolean => c >= "0" && c <= "9";
const isIdStart = (c: string): boolean =>
  (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_";
const isIdPart = (c: string): boolean => isIdStart(c) || isDigit(c);

/** ASL's integer constant: decimal, hex (0x), or octal (a leading 0). */
/**
 * An integer constant as iasl's lexer converts it (UtDoConstant, with
 * AcpiUtStrtoul64): `0x` hex, a leading 0 octal, else decimal; at a
 * character that isn't a digit, or a digit past 64 bits, the value so far,
 * and the error iasl reports (but goes on past).
 */
export function iaslConstant(text: string): { v: U64; error: string | null } {
  let base = 10;
  let i = 0;
  if (/^0[xX]/.test(text)) {
    base = 16;
    i = 2;
  } else if (text[0] === "0") {
    base = 8;
    i = 1;
  }
  const kind = base === 16 ? "Hex" : base === 8 ? "Octal" : "Decimal";
  // 16 bits a limb, the lowest first.
  const limbs = [0, 0, 0, 0];
  let error: string | null = null;
  for (; i < text.length; i++) {
    const d = parseInt(text[i], base);
    if (Number.isNaN(d)) {
      error = `Invalid character in ${base === 8 ? "an" : "a"} ${kind} constant`;
      break;
    }
    const next = [...limbs];
    let carry = d;
    for (let k = 0; k < 4; k++) {
      const x = next[k] * base + carry;
      next[k] = x & 0xffff;
      carry = Math.floor(x / 65536);
    }
    if (carry !== 0) {
      error = `Overflow during ASCII ${kind.toLowerCase()}-to-binary conversion`;
      break;
    }
    limbs.splice(0, 4, ...next);
  }
  return {
    v: new U64(
      (limbs[2] | (limbs[3] << 16)) >>> 0,
      (limbs[0] | (limbs[1] << 16)) >>> 0,
    ),
    error:
      error === null ? null : ` ${error} while converting to 64-bit integer`,
  };
}

/** Where the lexer gives iasl's warnings of what it reads. */
export type LexWarning = (at: Pos, id: number, reason: string) => void;

/**
 * What iasl's recovery from syntax errors made of a source (parseSyntax's):
 * spans that are error nodes, which iasl compiles as `Noop`s, and tokens it
 * threw away. Both by offset, in order.
 */
export type Repair = {
  nodes: readonly { start: number; end: number }[];
  dropped: readonly { start: number; end: number }[];
};

class Lexer {
  private i = 0;
  private line = 1;
  private col = 1;
  /** The next of repair's nodes and dropped tokens. */
  private node = 0;
  private drop = 0;
  constructor(
    private readonly s: string,
    private readonly warn: LexWarning | null = null,
    private readonly repair: Repair | null = null,
  ) {}

  private pos(): Pos {
    return { line: this.line, column: this.col };
  }

  private advance(n = 1): void {
    for (let k = 0; k < n; k++) {
      if (this.s[this.i] === "\n") {
        this.line++;
        this.col = 1;
      } else {
        this.col++;
      }
      this.i++;
    }
  }

  /** Spaces and comments, and the tokens a repair drops. */
  private skip(): void {
    for (;;) {
      const r = this.repair;
      if (r !== null) {
        while (r.dropped[this.drop]?.end <= this.i) this.drop++;
        const d = r.dropped[this.drop];
        if (d !== undefined && d.start <= this.i) {
          this.advance(d.end - this.i);
          continue;
        }
      }
      const c = this.s[this.i];
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\f") {
        this.advance();
      } else if (c === "/" && this.s[this.i + 1] === "/") {
        while (this.i < this.s.length && this.s[this.i] !== "\n")
          this.advance();
      } else if (c === "/" && this.s[this.i + 1] === "*") {
        const at = this.pos();
        this.advance(2);
        while (
          this.i < this.s.length &&
          !(this.s[this.i] === "*" && this.s[this.i + 1] === "/")
        )
          this.advance();
        if (this.i >= this.s.length) fail(at, "a comment that doesn't end");
        this.advance(2);
      } else {
        return;
      }
    }
  }

  /** Whether the last token ended a term (a constant, a name, `)` or `]`). */
  private afterTerm = false;

  private remember(t: Token): Token {
    this.afterTerm =
      t.t === "int" ||
      t.t === "str" ||
      t.t === "id" ||
      t.t === "error" ||
      (t.t === "punct" &&
        (t.v === ")" || t.v === "]" || t.v === "++" || t.v === "--"));
    return t;
  }

  /** Where the last token ends: just after it. */
  end: Pos = { line: 1, column: 1 };

  next(): Token {
    const t = this.remember(this.token());
    this.end = this.pos();
    return t;
  }

  private token(): Token {
    this.skip();
    const at = this.pos();
    // An error node of a repair's is a Noop, as iasl has it (aslmap.c).
    const node = this.repair?.nodes[this.node];
    if (node !== undefined && node.start <= this.i) {
      this.node++;
      this.advance(Math.max(0, node.end - this.i));
      return { t: "error", at };
    }
    if (this.i >= this.s.length) return { t: "end", at };
    const c = this.s[this.i];
    if (isDigit(c)) {
      // As iasl's lexer has it: digits and letters (its errors are its).
      let j = this.i;
      while (j < this.s.length && isIdPart(this.s[j]) && this.s[j] !== "_") j++;
      const text = this.s.slice(this.i, j);
      this.advance(j - this.i);
      return { t: "int", v: iaslConstant(text).v, at };
    }
    if (c === '"') return this.string(at);
    // `^` is a name's (`^^FOO`, as flex's longest match has it) where a
    // name follows it, and alone after a term it's XOr (`a ^ b`).
    const next = this.s[this.i + 1] ?? "";
    const parent =
      c === "^" && (next === "^" || isIdStart(next) || !this.afterTerm);
    if (isIdStart(c) || c === "\\" || parent)
      return this.remember(this.name(at));
    for (const p of PUNCT) {
      if (this.s.startsWith(p, this.i)) {
        this.advance(p.length);
        return { t: "punct", v: p, at };
      }
    }
    return fail(at, `"${c}" isn't ASL`);
  }

  /** A keyword or a name: a NameString (`\_SB.PCI0`, `^^FOO`, `ABC`). */
  private name(at: Pos): Token {
    let j = this.i;
    if (this.s[j] === "\\") j++;
    else while (this.s[j] === "^") j++;
    const segStart = j;
    for (;;) {
      if (!isIdStart(this.s[j] ?? "")) break;
      while (j < this.s.length && isIdPart(this.s[j])) j++;
      if (this.s[j] === "." && isIdStart(this.s[j + 1] ?? "")) j++;
      else break;
    }
    // A bare `\` is the root; `^` alone is nothing.
    const text = this.s.slice(this.i, j);
    this.advance(j - this.i);
    return { t: "id", v: text, at };
  }

  private invalidEscape(): void {
    this.warn?.(
      this.pos(),
      3055,
      "Invalid Hex/Octal Escape - Non-ASCII or NULL",
    );
  }

  /** A string literal: its bytes, escapes done as iasl does them. */
  private string(at: Pos): Token {
    this.advance();
    const out: number[] = [];
    for (;;) {
      if (this.i >= this.s.length) fail(at, "a string that doesn't end");
      const c = this.s[this.i];
      if (c === '"') {
        this.advance();
        return { t: "str", v: out, at };
      }
      if (c === "\n") fail(at, "a string that doesn't end on its line");
      if (c !== "\\") {
        const code = c.charCodeAt(0);
        if (code > 0xff)
          fail(this.pos(), "a character past Latin-1 in a string");
        out.push(code);
        this.advance();
        continue;
      }
      this.advance();
      const e = this.s[this.i];
      const simple: Record<string, number> = {
        a: 7,
        b: 8,
        f: 12,
        n: 10,
        r: 13,
        t: 9,
        v: 11,
        "'": 0x27,
        '"': 0x22,
        "\\": 0x5c,
      };
      if (simple[e] !== undefined) {
        out.push(simple[e]);
        this.advance();
      } else if (e === "x") {
        this.advance();
        let digits = "";
        while (digits.length < 2 && /[0-9A-Fa-f]/.test(this.s[this.i] ?? "")) {
          digits += this.s[this.i];
          this.advance();
        }
        const v = digits === "" ? 0 : parseInt(digits, 16);
        // As iasl: an escape of NUL (or nothing) or past ASCII is left
        // out, with a warning.
        if (v !== 0 && v <= 0x7f) out.push(v);
        else this.invalidEscape();
      } else if (e >= "0" && e <= "7") {
        let digits = "";
        while (digits.length < 3 && /[0-7]/.test(this.s[this.i] ?? "")) {
          digits += this.s[this.i];
          this.advance();
        }
        const v = parseInt(digits, 8) & 0xff;
        if (v !== 0 && v <= 0x7f) out.push(v);
        else this.invalidEscape();
      } else {
        // An unknown escape is the character, as iasl has it, with a
        // warning.
        this.warn?.(this.pos(), 3046, "Invalid or unknown escape sequence");
        out.push(e.charCodeAt(0));
        this.advance();
      }
    }
  }
}

/** Where a term the parser made ends: just after its last token. */
export const termEnds = new WeakMap<Term, Pos>();

/** Where a term starts: an operator's left side's start, if it has one. */
export function termStart(t: Term): Pos {
  if (t.k === "index") return termStart(t.a);
  if (t.k === "op" && t.op !== "!" && t.op !== "~") {
    const a = termStart(t.a);
    return a.line < t.at.line ||
      (a.line === t.at.line && a.column < t.at.column)
      ? a
      : t.at;
  }
  return t.at;
}
/** The line a call's list opens on: its brace's. */
export const braceLines = new WeakMap<Term, number>();

/** Parses ASL into its terms (a file's DefinitionBlocks, usually). */
export class Parser {
  private readonly lexer: Lexer;
  private tok: Token;
  /** Where the last token taken ends. */
  private lastEnd: Pos = { line: 1, column: 1 };
  /** The line of the last list's opening brace. */
  private listStart = 1;

  constructor(
    source: string,
    warn: LexWarning | null = null,
    repair: Repair | null = null,
    /** Whether where terms end is kept (termEnds), and lists' braces (braceLines). */
    private readonly ends = false,
  ) {
    this.lexer = new Lexer(source, warn, repair);
    this.tok = this.lexer.next();
  }

  private take(): Token {
    const t = this.tok;
    this.lastEnd = this.lexer.end;
    this.tok = this.lexer.next();
    return t;
  }

  private isPunct(v: string): boolean {
    return this.tok.t === "punct" && this.tok.v === v;
  }

  private expect(v: string): void {
    if (!this.isPunct(v)) fail(this.tok.at, `"${v}" expected`);
    this.take();
  }

  /** Every term to the end. */
  file(): Term[] {
    const out: Term[] = [];
    while (this.tok.t !== "end") {
      if (this.isPunct(",")) {
        this.take();
        continue;
      }
      out.push(this.expr(0));
    }
    return out;
  }

  /**
   * A list in braces: its terms, with or without commas between them (a
   * term list hasn't any, an initializer list has). An empty place between
   * commas (a reserved field's name) is null.
   */
  /** Where the last list's closing brace was. */
  private listEnd: Pos = { line: 1, column: 1 };

  private list(): (Term | null)[] {
    const brace = this.tok.at.line;
    this.expect("{");
    const out: (Term | null)[] = [];
    let afterComma = true;
    while (!this.isPunct("}")) {
      if (this.tok.t === "end") fail(this.tok.at, '"}" expected');
      if (this.isPunct(",")) {
        if (afterComma) out.push(null);
        this.take();
        afterComma = true;
        continue;
      }
      out.push(this.expr(0));
      afterComma = false;
    }
    this.listEnd = this.tok.at;
    this.listStart = brace;
    this.take();
    return out;
  }

  /** Arguments in parentheses; a place left empty is null. `()` is none. */
  private args(): (Term | null)[] {
    this.expect("(");
    const out: (Term | null)[] = [];
    if (this.isPunct(")")) {
      this.take();
      return out;
    }
    for (;;) {
      if (this.isPunct(",") || this.isPunct(")")) out.push(null);
      else out.push(this.expr(0));
      if (this.isPunct(")")) {
        this.take();
        return out;
      }
      this.expect(",");
    }
  }

  /** An expression: terms and ASL 2.0's operators, at least `min`'s precedence. */
  private expr(min: number): Term {
    this.nest(1);
    try {
      return this.ended(this.binary(min));
    } finally {
      this.depth--;
    }
  }

  /** `t`, which ends with the last token taken. */
  private ended(t: Term): Term {
    if (this.ends && !termEnds.has(t)) termEnds.set(t, this.lastEnd);
    return t;
  }

  /**
   * How deep terms are: more than MAX_DEPTH is an error, not a stack that
   * overflows here or in the compiler. Operators in a row count, as their
   * tree is as deep as they're many.
   */
  private depth = 0;

  private nest(n: number): void {
    this.depth += n;
    if (this.depth > MAX_DEPTH) fail(this.tok.at, "terms nested too deeply");
  }

  private binary(min: number): Term {
    const depth = this.depth;
    try {
      return this.binaryChain(min);
    } finally {
      this.depth = depth;
    }
  }

  private binaryChain(min: number): Term {
    let left = this.unary();
    for (;;) {
      this.nest(1);
      if (this.tok.t !== "punct") return left;
      const op = this.tok.v;
      if (ASSIGN.has(op)) {
        // Right-associative, and lowest.
        if (min > 1) return left;
        const at = this.tok.at;
        this.take();
        const right = this.expr(1);
        // `!x = y` is `!(x = y)`, as iasl's grammar (and disassembler) has
        // it; `~x |= y` is `(~x) |= y`, as a compound assignment's left side.
        if (
          op === "=" &&
          left.k === "op" &&
          (left.op === "!" || left.op === "~") &&
          left.b === null
        ) {
          const inner: Term = { k: "op", op, a: left.a, b: right, at };
          left = { ...left, a: this.ended(inner) };
        } else {
          left = { k: "op", op, a: left, b: right, at };
        }
        this.ended(left);
        continue;
      }
      const p = BINARY[op];
      if (p === undefined || p < min) return left;
      const at = this.tok.at;
      this.take();
      const right = this.expr(p + 1);
      left = this.ended({ k: "op", op, a: left, b: right, at });
    }
  }

  private unary(): Term {
    if (this.isPunct("!") || this.isPunct("~")) {
      const t = this.take() as { v: string; at: Pos };
      this.nest(1);
      try {
        const a = this.unary();
        return this.ended({ k: "op", op: t.v, a, b: null, at: t.at });
      } finally {
        this.depth--;
      }
    }
    return this.postfix(this.ended(this.primary()));
  }

  private postfix(t: Term): Term {
    const depth = this.depth;
    try {
      return this.postfixChain(t);
    } finally {
      this.depth = depth;
    }
  }

  private postfixChain(t: Term): Term {
    for (;;) {
      if (this.isPunct("[")) {
        this.nest(1);
        const at = this.tok.at;
        this.take();
        const i = this.expr(0);
        this.expect("]");
        t = this.ended({ k: "index", a: t, i, at });
      } else if (this.isPunct("++") || this.isPunct("--")) {
        const tok = this.take() as { v: string; at: Pos };
        t = this.ended({ k: "op", op: tok.v, a: t, b: null, at: tok.at });
      } else {
        return t;
      }
    }
  }

  private primary(): Term {
    const t = this.tok;
    if (t.t === "int") {
      this.take();
      return { k: "int", v: t.v, at: t.at };
    }
    if (t.t === "str") {
      this.take();
      return { k: "str", v: t.v, at: t.at };
    }
    if (t.t === "punct" && t.v === "(") {
      this.take();
      const e = this.expr(0);
      this.expect(")");
      return e;
    }
    if (t.t === "id") {
      this.take();
      // A keyword iasl's grammar never gives arguments isn't given any
      // (`Local0` before a parenthesis on the next line).
      if (BARE.has(t.v.toLowerCase())) return { k: "id", name: t.v, at: t.at };
      const args = this.isPunct("(") ? this.args() : null;
      const body = this.isPunct("{") ? this.list() : null;
      if (args === null && body === null)
        return { k: "id", name: t.v, at: t.at };
      if (body === null) return { k: "call", name: t.v, args, body, at: t.at };
      const call: Term = {
        k: "call",
        name: t.v,
        args,
        body,
        at: t.at,
        end: this.listEnd,
      };
      if (this.ends) braceLines.set(call, this.listStart);
      return call;
    }
    if (t.t === "error") {
      this.take();
      return { k: "error", at: t.at };
    }
    if (t.t === "end") return fail(t.at, "the source ends too soon");
    return fail(t.at, `"${t.v}" isn't where a term can be`);
  }
}
