// iasl's parse of ASL, for its syntax errors: its lexer's tokens, and its
// grammar's tables run as bison's skeleton runs them, recovery and all.
// What recovery made of the source (the spans that became error nodes,
// the tokens it threw away) is given back, for the compiler to read the
// rest as iasl goes on to.

import {
  ABORTS,
  CLEARS,
  COMMA_ERRORS,
  FINAL,
  KEYWORDS,
  LAST,
  NTOKENS,
  PACKED,
  PACT_NINF,
  PUNCT,
  RANGES,
  ROOT,
  T,
} from "./aslgrammar.js";
import { iaslConstant } from "./aslparse.js";

/**
 * An error of iasl's parse, as it reports it: its parser's (or its
 * lexer's of a character it can't use), which it then aborts for, or its
 * lexer's of a constant, which it goes on past.
 */
export type SyntaxError = {
  line: number;
  column: number;
  reason: string;
  /** Whether it's the parser's. */
  syntax: boolean;
};

/** A part of the source, by offset: from start up to end. */
export type Span = { start: number; end: number };

export type SyntaxResult = {
  errors: SyntaxError[];
  /**
   * What of the source the tree is that iasl goes on to compile, or null
   * where the parse gave up before it had one.
   */
  tree: Span | null;
  /** What became error nodes, outermost only, in order. */
  nodes: Span[];
  /** Tokens recovery threw away, and characters the lexer passed over, outside those. */
  dropped: Span[];
};

type Tables = {
  pact: Int32Array;
  defact: Int16Array;
  pgoto: Int32Array;
  defgoto: Int16Array;
  r1: Int16Array;
  r2: Int8Array;
  table: Int16Array;
  check: Int16Array;
};

let tables: Tables | null = null;

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** The numbers PACKED's strings are (see scripts/asl-grammar.mjs). */
function unpack(s: string): number[] {
  const out: number[] = [];
  let z = 0;
  let scale = 1;
  for (let i = 0; i < s.length; i++) {
    const d = B64.indexOf(s[i]);
    z += (d & 31) * scale;
    if (d & 32) {
      scale *= 32;
      continue;
    }
    out.push(z % 2 === 0 ? z / 2 : -(z + 1) / 2);
    z = 0;
    scale = 1;
  }
  return out;
}

function load(): Tables {
  if (tables !== null) return tables;
  const [pact, defact, pgoto, defgoto, r1, r2, sparse] = PACKED.map(unpack);
  const table = new Int16Array(LAST + 1);
  const check = new Int16Array(LAST + 1).fill(-1);
  for (let k = 0, i = -1; k < sparse.length; k += 3) {
    i += sparse[k];
    check[i] = sparse[k + 1];
    table[i] = sparse[k + 2];
  }
  tables = {
    pact: Int32Array.from(pact),
    defact: Int16Array.from(defact),
    pgoto: Int32Array.from(pgoto),
    defgoto: Int16Array.from(defgoto),
    r1: Int16Array.from(r1),
    r2: Int8Array.from(r2),
    table,
    check,
  };
  return tables;
}

const isNameStart = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isNameChar = (c: number): boolean =>
  isNameStart(c) || (c >= 48 && c <= 57);
const isDigit = (c: number): boolean => c >= 48 && c <= 57;

/**
 * Operators by their first character, longest first, as flex's longest
 * match takes them.
 */
const PUNCTS: Map<number, string[]> = new Map();
for (const p of Object.keys(PUNCT).sort((a, b) => b.length - a.length)) {
  const c = p.charCodeAt(0);
  if (!PUNCTS.has(c)) PUNCTS.set(c, []);
  PUNCTS.get(c)!.push(p);
}

/** The longest keyword's length. */
let longest = 0;
for (const k of Object.keys(KEYWORDS)) longest = Math.max(longest, k.length);

/**
 * iasl's lexer (aslcompiler.l): its tokens, and the errors it reports.
 * The last token's where is in its fields.
 */
class Lexer {
  i = 0;
  line = 1;
  private col = 1;
  /** Whether it reached the end, or something it gave up at. */
  done = false;
  /** The last token's: where it starts and ends, its column, and its length. */
  start = 0;
  end = 0;
  column = 1;
  private n = 0;
  /** The characters it passed over. */
  readonly skipped: Span[] = [];

  constructor(
    private readonly s: string,
    private readonly error: (
      line: number,
      column: number,
      reason: string,
      syntax?: boolean,
    ) => void,
  ) {}

  private advance(n: number): void {
    const s = this.s;
    for (let k = 0; k < n; k++) {
      if (s.charCodeAt(this.i) === 10) {
        this.line++;
        this.col = 1;
      } else {
        this.col++;
      }
      this.i++;
    }
  }

  /** The next token's symbol. */
  next(): number {
    const sym = this.token();
    this.end = this.i;
    return sym;
  }

  private token(): number {
    const s = this.s;
    for (;;) {
      // Spaces and line ends.
      let c = s.charCodeAt(this.i);
      while (c === 32 || c === 9 || c === 10 || c === 13) {
        if (c === 10) {
          this.line++;
          this.col = 1;
        } else this.col++;
        c = s.charCodeAt(++this.i);
      }
      const start = this.i;
      this.start = start;
      this.column = this.col;
      if (this.done || start >= s.length) {
        // iasl's preprocessor ends every line, the last too.
        if (!this.done && s.length > 0 && s.charCodeAt(s.length - 1) !== 10) {
          this.line++;
          this.col = 1;
          this.column = 1;
        }
        this.done = true;
        return T.EOF;
      }
      if (c === 47 && s.charCodeAt(start + 1) === 42) {
        // A comment: its end, or the end of the input (an error).
        const end = s.indexOf("*/", start + 2);
        if (end < 0) {
          this.advance(s.length - start);
          this.error(
            this.line,
            this.col,
            "Premature end-of-file reached",
            false,
          );
          this.done = true;
          continue;
        }
        this.advance(end + 2 - start);
        continue;
      }
      if (c === 47 && s.charCodeAt(start + 1) === 47) {
        let end = s.indexOf("\n", start);
        if (end < 0) end = s.length;
        this.advance(end - start);
        continue;
      }
      if (c === 34) {
        // A string, to its quote; it may go on past lines. An escaped
        // quote doesn't end it.
        let j = start + 1;
        while (j < s.length && s.charCodeAt(j) !== 34) {
          if (s.charCodeAt(j) === 92) j++;
          j++;
        }
        if (j >= s.length) {
          this.advance(s.length - start);
          this.error(
            this.line,
            this.col,
            "Premature end-of-file reached",
            false,
          );
          this.done = true;
          continue;
        }
        this.advance(j + 1 - start);
        return T.STRING;
      }
      if (isDigit(c)) {
        let j = start + 1;
        for (;;) {
          const d = s.charCodeAt(j);
          if (!(isNameChar(d) && d !== 95)) break;
          j++;
        }
        this.advance(j - start);
        const error = iaslConstant(s.slice(start, j)).error;
        if (error !== null) this.error(this.line, this.col, error, false);
        return T.INTEGER;
      }
      if (isNameStart(c) || c === 92 || c === 94) {
        const sym = this.name(start, c);
        if (sym >= 0) {
          this.advance(this.n);
          return sym;
        }
      }
      const ps = PUNCTS.get(c);
      if (ps !== undefined) {
        for (const p of ps) {
          if (p.length === 1 || s.startsWith(p, start)) {
            this.advance(p.length);
            return PUNCT[p];
          }
        }
      }
      // Anything else is an error, and is passed over.
      this.advance(1);
      this.skipped.push({ start, end: start + 1 });
      this.error(
        this.line,
        this.col,
        c >= 0x20 && c < 0x7f
          ? `Invalid character (${s[start]}), expecting ASL keyword or name`
          : `Invalid character (0x${(c & 0xff).toString(16).toUpperCase().padStart(2, "0")}), expecting ASL keyword or name`,
      );
    }
  }

  /** A NameSeg's length at at: up to four characters. */
  private seg(at: number): number {
    const s = this.s;
    if (!isNameStart(s.charCodeAt(at))) return 0;
    let n = 1;
    while (n < 4 && isNameChar(s.charCodeAt(at + n))) n++;
    return n;
  }

  /** A NamePath's length: NameSegs with dots between them. */
  private path(at: number): number {
    const s = this.s;
    let n = this.seg(at);
    if (n === 0) return 0;
    for (;;) {
      if (s.charCodeAt(at + n) !== 46) return n;
      const m = this.seg(at + n + 1);
      if (m === 0) return n;
      n += 1 + m;
    }
  }

  /**
   * A keyword, NameSeg or NameString at start, the longest of them (a
   * keyword where one's as long as the name, as its rules come first): its
   * symbol, its length in n; or -1.
   */
  private name(start: number, c: number): number {
    const s = this.s;
    let keyword = 0;
    let keywordSym = 0;
    if (isNameStart(c)) {
      let j = start;
      while (j < s.length && j - start < longest && isNameChar(s.charCodeAt(j)))
        j++;
      const word = s.slice(start, j).toLowerCase();
      for (let n = word.length; n > 0; n--) {
        const sym = KEYWORDS[n === word.length ? word : word.slice(0, n)];
        if (sym !== undefined) {
          keyword = n;
          keywordSym = sym;
          break;
        }
      }
    }
    let string = 0;
    if (c === 92) string = 1 + this.path(start + 1);
    else if (c === 94) {
      let j = start;
      while (s.charCodeAt(j) === 94) j++;
      string = j - start + this.path(j);
    } else string = this.path(start);
    // `^ ` and `^=` are operators, longer than `^` alone.
    if (c === 94 && string === 1) {
      const d = s.charCodeAt(start + 1);
      if (d === 32 || d === 61) return -1;
    }
    if (keyword > 0 && keyword >= string) {
      this.n = keyword;
      return keywordSym;
    }
    if (string === 0) return -1;
    this.n = string;
    if (c !== 92 && c !== 94 && this.seg(start) === string) return T.NAMESEG;
    return T.NAMESTRING;
  }
}

/** bison's YYMAXDEPTH: a deeper stack is memory exhausted. */
const MAX_DEPTH = 10000;

/** iasl's parse of source: its syntax errors, and what recovery made of it. */
export function parseSyntax(source: string): SyntaxResult {
  const tb = load();
  const errors: SyntaxError[] = [];
  const lexer = new Lexer(source, (line, column, reason, syntax = true) =>
    errors.push({ line, column, reason, syntax }),
  );
  // The states, and what each's symbol spans of the source (empty, start
  // = end, where it has no tokens).
  const states = new Int32Array(MAX_DEPTH + 1);
  const starts = new Int32Array(MAX_DEPTH + 1);
  const ends = new Int32Array(MAX_DEPTH + 1);
  let top = 0;
  const nodes: Span[] = [];
  const dropped: Span[] = [];
  // The lookahead (-1: none), and where it is.
  let look = -1;
  let lookStart = 0;
  let lookEnd = 0;
  let lookColumn = 1;
  let status = 0;
  let tree: Span | null = null;
  // Errors of constants' ranges, by index, and where the constant is.
  const ranges = new Map<number, Span>();
  const drop = (): void => {
    if (look > T.EOF) dropped.push({ start: lookStart, end: lookEnd });
    look = -1;
  };
  // What symbols from..top span; if none has tokens, where the first is,
  // or the lookahead.
  let coverStart = 0;
  let coverEnd = 0;
  const cover = (from: number): void => {
    if (from > top) {
      coverStart = coverEnd = look >= 0 ? lookStart : lexer.end;
      return;
    }
    coverStart = starts[from];
    coverEnd = ends[from];
    let any = coverStart < coverEnd;
    for (let k = from + 1; k <= top; k++) {
      if (starts[k] === ends[k]) continue;
      if (!any) coverStart = starts[k];
      coverEnd = ends[k];
      any = true;
    }
  };
  for (;;) {
    const state = states[top];
    if (state === FINAL) break;
    let rule = 0;
    let n = tb.pact[state];
    if (n !== PACT_NINF) {
      if (look < 0) {
        look = lexer.next();
        lookStart = lexer.start;
        lookEnd = lexer.end;
        lookColumn = lexer.column;
      }
      n += look;
      if (n >= 0 && n <= LAST && tb.check[n] === look) {
        n = tb.table[n];
        if (n > 0) {
          // A shift.
          if (status > 0) status--;
          if (top === MAX_DEPTH) {
            errors.push({
              line: lexer.line,
              column: lookColumn,
              reason: "memory exhausted",
              syntax: true,
            });
            break;
          }
          top++;
          states[top] = n;
          starts[top] = lookStart;
          ends[top] = lookEnd;
          look = -1;
          continue;
        }
        rule = -n;
      }
    }
    if (rule === 0) rule = tb.defact[state];
    if (rule !== 0) {
      const len = tb.r2[rule];
      cover(top - len + 1);
      const start = coverStart;
      const end = coverEnd;
      if (CLEARS.has(rule)) {
        // An error node, of the whole rule but an argument's comma.
        if (COMMA_ERRORS.has(rule)) {
          cover(top - len + 2);
          nodes.push({ start: coverStart, end: coverEnd });
        } else nodes.push({ start, end });
        drop();
      }
      if (rule === ROOT) tree = { start, end };
      // A ByteConst, WordConst or DWordConst: its range is checked now.
      const max = RANGES[rule];
      if (max !== undefined) {
        const v = iaslConstant(source.slice(start, end)).v;
        if (v.hi !== 0 || v.lo > max) {
          const before = source.slice(0, start);
          const line = before.split("\n").length;
          ranges.set(
            errors.push({
              line,
              column: start - before.lastIndexOf("\n"),
              reason: `Constant out of range (0x${v.lo.toString(16).toUpperCase()}, allowable: 0x0-0x${max.toString(16).toUpperCase()})`,
              syntax: false,
            }) - 1,
            { start, end },
          );
        }
      }
      if (ABORTS.has(rule)) break;
      top -= len;
      const lhs = tb.r1[rule] - NTOKENS;
      const i = tb.pgoto[lhs] + states[top];
      const to =
        i >= 0 && i <= LAST && tb.check[i] === states[top]
          ? tb.table[i]
          : tb.defgoto[lhs];
      top++;
      states[top] = to;
      starts[top] = start;
      ends[top] = end;
      continue;
    }
    // A syntax error: report it unless recovering, and recover.
    if (status === 0) {
      errors.push({
        line: lexer.line,
        column: look >= 0 ? lookColumn : lexer.column,
        reason: "syntax error",
        syntax: true,
      });
    }
    if (status === 3) {
      if (look === T.EOF) break;
      drop();
    }
    status = 3;
    let from = top;
    let to = 0;
    for (;;) {
      let k = tb.pact[states[from]];
      if (k !== PACT_NINF) {
        k += T.error;
        if (k >= 0 && k <= LAST && tb.check[k] === T.error && tb.table[k] > 0) {
          to = tb.table[k];
          break;
        }
      }
      if (from === 0) break;
      from--;
    }
    if (to === 0) break;
    // The error token spans what was popped.
    cover(from + 1);
    top = from + 1;
    states[top] = to;
    starts[top] = coverStart;
    ends[top] = coverEnd;
  }
  // Only the outermost nodes, and what was dropped outside them.
  nodes.sort((a, b) => a.start - b.start || b.end - a.end);
  const outer: Span[] = [];
  for (const n of nodes) {
    const o = outer[outer.length - 1];
    if (
      o !== undefined &&
      n.start >= o.start &&
      n.end <= o.end &&
      n.start < o.end
    )
      continue;
    outer.push(n);
  }
  const inside = (d: Span): boolean =>
    outer.some((o) => d.start >= o.start && d.end <= o.end);
  // A constant's range is the compiler's to check, but where what's
  // compiled hasn't it.
  const lost = (d: Span): boolean =>
    tree === null ||
    d.start >= tree.end ||
    inside(d) ||
    dropped.some((x) => d.start >= x.start && d.end <= x.end);
  const kept = errors.filter((e, i) => {
    const d = ranges.get(i);
    return d === undefined || lost(d);
  });
  // iasl tells of an error on the line its lexer stopped on (which it
  // never finished) that it's at a premature end.
  for (const e of kept)
    if (e.line >= lexer.line) e.reason += " and premature End-Of-File";
  return {
    errors: kept,
    tree,
    nodes: outer,
    dropped: [...dropped, ...lexer.skipped]
      .filter((d) => !inside(d))
      .sort((a, b) => a.start - b.start),
  };
}
