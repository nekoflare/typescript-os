// compile()'s preprocessor: iasl's directives (#define, #undef, #if,
// #ifdef, #ifndef, #elif, #else, #endif, #include, #includebuffer, #line,
// #error, #warning, #pragma) and ASL's Include, with C's meaning. What
// they read is the host's (`include`). The output keeps where each of its
// lines came from, for errors.
import { AslError } from "./aslparse.js";
import {
  type U64,
  ONE,
  ZERO,
  add,
  and,
  cmp,
  div,
  eq,
  isZero,
  mod,
  mul,
  neg,
  not,
  num,
  or,
  shl,
  shr,
  sub,
  u64,
  xor,
} from "./u64.js";

/** Reads a file #include, #includebuffer or Include names (as written), from the file that names it (null: compile()'s source); null if there's none. */
export type IncludeReader = (
  path: string,
  from: string | null,
) => string | Uint8Array | null;

export type PreprocessOptions = {
  include?: IncludeReader;
  /** Names defined before the source starts, as iasl's -D defines them. */
  defines?: Record<string, string>;
};

/** A line of the output, and where it came from. */
export type Origin = { file: string | null; line: number };

type Macro = { params: string[] | null; body: string };

/** How deep includes nest: iasl's limit isn't documented; C's compilers allow 200. */
const MAX_INCLUDE_DEPTH = 64;
/** How many expansions a line may take: a bound on what macros can make of it. */
const MAX_EXPANSIONS = 10000;
/** How long a line may grow by its macros: a bound on what doubling ones can make. */
const MAX_LINE = 1 << 20;

const isIdStart = (c: string) =>
  (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_";
const isIdChar = (c: string) => isIdStart(c) || (c >= "0" && c <= "9");

export function preprocess(
  source: string,
  options: PreprocessOptions = {},
): { text: string; origins: Origin[] } {
  return new Preprocessor(options).run(source);
}

/** Whether a source has anything for the preprocessor: a directive, an Include, or names to define. */
export function needsPreprocessing(
  source: string,
  options: PreprocessOptions,
): boolean {
  if (options.defines !== undefined && Object.keys(options.defines).length > 0)
    return true;
  return /^[ \t]*#|\binclude\b/im.test(source);
}

type Cond = {
  /** Whether the group around this one is being kept. */
  outer: boolean;
  /** Whether this branch is. */
  on: boolean;
  /** Whether a branch has been taken. */
  done: boolean;
  /** Whether #else has been seen. */
  sawElse: boolean;
  at: Origin;
};

class Preprocessor {
  private readonly macros = new Map<string, Macro>();
  private readonly lines: string[] = [];
  private readonly origins: Origin[] = [];
  private expansions = 0;

  constructor(private readonly options: PreprocessOptions) {
    for (const [k, v] of Object.entries(options.defines ?? {}))
      this.macros.set(k, { params: null, body: v });
  }

  run(source: string): { text: string; origins: Origin[] } {
    this.file(source, null, 0);
    return { text: this.lines.join("\n"), origins: this.origins };
  }

  private fail(at: Origin, message: string, column = 1): never {
    throw new AslError(message, at.line, column, at.file);
  }

  private emit(text: string, at: Origin): void {
    this.lines.push(text);
    this.origins.push(at);
  }

  private read(path: string, from: Origin, depth: number): string | Uint8Array {
    if (depth >= MAX_INCLUDE_DEPTH)
      this.fail(from, "includes nested too deeply");
    const include = this.options.include;
    if (include === undefined)
      this.fail(
        from,
        `${path} can't be included: compile() was given no include()`,
      );
    const content = include(path, from.file);
    if (content === null) this.fail(from, `${path} can't be found`);
    return content;
  }

  private text(content: string | Uint8Array): string {
    if (typeof content === "string") return content;
    let s = "";
    for (let i = 0; i < content.length; i += 0x8000)
      s += String.fromCharCode(...content.subarray(i, i + 0x8000));
    return s;
  }

  /** A file, preprocessed: directives done, macros expanded. */
  private file(source: string, name: string | null, depth: number): void {
    const lines = source.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const conds: Cond[] = [];
    let inComment = false;
    let line = 0;
    for (const raw of lines) {
      line++;
      const at: Origin = { file: name, line };
      if (!inComment && /^[ \t]*#/.test(raw)) {
        const next = this.directive(raw, at, conds, depth);
        if (next !== null) line = next - 1;
        continue;
      }
      const keep = conds.length === 0 || conds[conds.length - 1].on;
      if (!keep) {
        inComment = this.commentAfter(raw, inComment);
        continue;
      }
      inComment = this.line(raw, at, inComment, depth, true);
    }
    if (conds.length > 0)
      this.fail(conds[conds.length - 1].at, "#if without #endif");
  }

  /** Whether a block comment is open at the end of a line, given whether one was at its start. */
  private commentAfter(s: string, inComment: boolean): boolean {
    let i = 0;
    while (i < s.length) {
      if (inComment) {
        const e = s.indexOf("*/", i);
        if (e < 0) return true;
        inComment = false;
        i = e + 2;
        continue;
      }
      const c = s[i];
      if (c === '"' || c === "'") {
        i = this.stringEnd(s, i);
      } else if (c === "/" && s[i + 1] === "/") {
        return false;
      } else if (c === "/" && s[i + 1] === "*") {
        inComment = true;
        i += 2;
      } else {
        i++;
      }
    }
    return inComment;
  }

  /** Where a quoted string that starts at `i` ends (after its quote, or the line's end). */
  private stringEnd(s: string, i: number): number {
    const q = s[i];
    for (i++; i < s.length; i++) {
      if (s[i] === "\\") i++;
      else if (s[i] === q) return i + 1;
    }
    return s.length;
  }

  /**
   * A line of text: its macros expanded, and an ASL Include put in its
   * place. `expand` is false in what Include brings, which iasl doesn't
   * preprocess. Gives whether a block comment is open at its end.
   */
  private line(
    s: string,
    at: Origin,
    inComment: boolean,
    depth: number,
    expand: boolean,
  ): boolean {
    let out = "";
    let i = 0;
    this.expansions = 0;
    while (i < s.length) {
      if (inComment) {
        const e = s.indexOf("*/", i);
        const end = e < 0 ? s.length : e + 2;
        out += s.slice(i, end);
        i = end;
        inComment = e < 0;
        continue;
      }
      const c = s[i];
      if (c === '"' || c === "'") {
        const e = this.stringEnd(s, i);
        out += s.slice(i, e);
        i = e;
      } else if (c === "/" && s[i + 1] === "/") {
        out += s.slice(i);
        i = s.length;
      } else if (c === "/" && s[i + 1] === "*") {
        out += "/*";
        inComment = true;
        i += 2;
      } else if (c >= "0" && c <= "9") {
        let e = i + 1;
        while (e < s.length && isIdChar(s[e])) e++;
        out += s.slice(i, e);
        i = e;
      } else if (isIdStart(c)) {
        let e = i + 1;
        while (e < s.length && isIdChar(s[e])) e++;
        const id = s.slice(i, e);
        const include =
          id.toLowerCase() === "include"
            ? /^\s*\(\s*"([^"]*)"\s*\)/.exec(s.slice(e))
            : null;
        if (include !== null) {
          // What's before it on its line, the file, then what's after.
          this.emit(out, at);
          const content = this.text(this.read(include[1], at, depth));
          this.raw(content, include[1], depth + 1);
          out = "";
          i = e + include[0].length;
          continue;
        }
        if (!expand || !this.macros.has(id)) {
          out += id;
          i = e;
          continue;
        }
        const [text, end] = this.invoke(s, i, id, e, new Set(), at);
        out += text;
        if (out.length > MAX_LINE)
          this.fail(at, "macros make the line too long");
        i = end;
      } else {
        out += c;
        i++;
      }
    }
    this.emit(out, at);
    return inComment;
  }

  /** What Include brings: not preprocessed (iasl takes a directive there for an error), but its own Includes are done. */
  private raw(source: string, name: string, depth: number): void {
    const lines = source.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    let inComment = false;
    lines.forEach((s, i) => {
      inComment = this.line(
        s,
        { file: name, line: i + 1 },
        inComment,
        depth,
        false,
      );
    });
  }

  /**
   * A macro's use at `start` (its name ends at `end`): what it expands to,
   * and where the text after it starts. A function-like macro not
   * followed by `(` is left alone, as C has it.
   */
  private invoke(
    s: string,
    start: number,
    id: string,
    end: number,
    hide: Set<string>,
    at: Origin,
  ): [string, number] {
    const m = this.macros.get(id)!;
    if (++this.expansions > MAX_EXPANSIONS)
      this.fail(at, "macros expand too far", start + 1);
    if (m.params === null)
      return [this.expand(m.body, new Set([...hide, id]), at), end];
    let i = end;
    while (s[i] === " " || s[i] === "\t") i++;
    if (s[i] !== "(") return [id, end];
    const args: string[] = [];
    let depth = 0;
    let arg = "";
    for (i++; ; i++) {
      if (i >= s.length)
        this.fail(at, `${id}'s arguments don't end on its line`, start + 1);
      const c = s[i];
      if (c === '"' || c === "'") {
        const e = this.stringEnd(s, i);
        arg += s.slice(i, e);
        i = e - 1;
        continue;
      }
      if (c === "(") depth++;
      if (c === ")" && depth-- === 0) break;
      if (c === "," && depth === 0) {
        args.push(arg.trim());
        arg = "";
        continue;
      }
      arg += c;
    }
    args.push(arg.trim());
    if (m.params.length === 0 && args.length === 1 && args[0] === "")
      args.length = 0;
    if (args.length !== m.params.length)
      this.fail(
        at,
        `${id} takes ${m.params.length} argument${m.params.length === 1 ? "" : "s"}, not ${args.length}`,
        start + 1,
      );
    // Arguments are expanded first, then put in the body, which is
    // expanded again without this macro.
    const values = new Map<string, string>();
    m.params.forEach((p, k) => values.set(p, this.expand(args[k], hide, at)));
    const body = this.replaceIds(m.body, (x) => values.get(x) ?? null, at);
    return [this.expand(body, new Set([...hide, id]), at), i + 1];
  }

  /** Text with its macros expanded, but those in `hide` (those it's in). */
  private expand(s: string, hide: Set<string>, at: Origin): string {
    let out = "";
    let i = 0;
    while (i < s.length) {
      const c = s[i];
      if (c === '"' || c === "'") {
        const e = this.stringEnd(s, i);
        out += s.slice(i, e);
        i = e;
      } else if (c >= "0" && c <= "9") {
        let e = i + 1;
        while (e < s.length && isIdChar(s[e])) e++;
        out += s.slice(i, e);
        i = e;
      } else if (isIdStart(c)) {
        let e = i + 1;
        while (e < s.length && isIdChar(s[e])) e++;
        const id = s.slice(i, e);
        if (hide.has(id) || !this.macros.has(id)) {
          out += id;
          i = e;
          continue;
        }
        const [text, end] = this.invoke(s, i, id, e, hide, at);
        out += text;
        if (out.length > MAX_LINE)
          this.fail(at, "macros make the line too long");
        i = end;
      } else {
        out += c;
        i++;
      }
    }
    return out;
  }

  /** Identifiers (outside strings) replaced by what `f` gives, where it gives one. */
  private replaceIds(
    s: string,
    f: (id: string) => string | null,
    at: Origin,
  ): string {
    let out = "";
    let i = 0;
    while (i < s.length) {
      const c = s[i];
      if (c === '"' || c === "'") {
        const e = this.stringEnd(s, i);
        out += s.slice(i, e);
        i = e;
      } else if (isIdChar(c)) {
        let e = i + 1;
        while (e < s.length && isIdChar(s[e])) e++;
        const id = s.slice(i, e);
        out += isIdStart(c) ? (f(id) ?? id) : id;
        i = e;
        if (out.length > MAX_LINE)
          this.fail(at, "macros make the line too long");
      } else {
        out += c;
        i++;
      }
    }
    return out;
  }

  /** A directive's text without its comments. */
  private stripComments(s: string): string {
    let out = "";
    for (let i = 0; i < s.length;) {
      const c = s[i];
      if (c === '"' || c === "'") {
        const e = this.stringEnd(s, i);
        out += s.slice(i, e);
        i = e;
      } else if (c === "/" && s[i + 1] === "/") {
        break;
      } else if (c === "/" && s[i + 1] === "*") {
        const e = s.indexOf("*/", i + 2);
        out += " ";
        i = e < 0 ? s.length : e + 2;
      } else {
        out += c;
        i++;
      }
    }
    return out.trim();
  }

  /** A directive; what the next line's number is, if #line says. */
  private directive(
    raw: string,
    at: Origin,
    conds: Cond[],
    depth: number,
  ): number | null {
    const s = this.stripComments(raw.replace(/^[ \t]*#[ \t]*/, ""));
    const m = /^([A-Za-z_]*)\s*([\s\S]*)$/.exec(s)!;
    const name = m[1];
    const rest = m[2];
    const top = conds[conds.length - 1];
    const on = top === undefined || top.on;
    switch (name) {
      case "if":
      case "ifdef":
      case "ifndef": {
        let v = false;
        if (on) {
          if (name === "if") v = !isZero(this.condition(rest, at));
          else {
            const id = this.identifier(rest, at, name);
            v = this.macros.has(id) === (name === "ifdef");
          }
        }
        conds.push({ outer: on, on: on && v, done: v, sawElse: false, at });
        return null;
      }
      case "elif": {
        if (top === undefined) this.fail(at, "#elif without #if");
        if (top.sawElse) this.fail(at, "#elif after #else");
        if (!top.outer || top.done) {
          top.on = false;
          return null;
        }
        top.on = !isZero(this.condition(rest, at));
        top.done = top.on;
        return null;
      }
      case "else":
        if (top === undefined) this.fail(at, "#else without #if");
        if (top.sawElse) this.fail(at, "a second #else");
        top.sawElse = true;
        top.on = top.outer && !top.done;
        top.done = true;
        return null;
      case "endif":
        if (top === undefined) this.fail(at, "#endif without #if");
        conds.pop();
        return null;
    }
    if (!on) return null;
    switch (name) {
      case "": // `#` alone: nothing.
        return null;
      case "define": {
        const d = /^([A-Za-z_][A-Za-z0-9_]*)(\(([^)]*)\))?\s*([\s\S]*)$/.exec(
          rest,
        );
        if (d === null) return this.fail(at, "#define takes a name");
        let params: string[] | null = null;
        if (d[2] !== undefined) {
          params =
            d[3].trim() === "" ? [] : d[3].split(",").map((p) => p.trim());
          for (const p of params)
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(p))
              this.fail(at, `${p || "nothing"} isn't a parameter's name`);
        }
        this.macros.set(d[1], { params, body: d[4] });
        return null;
      }
      case "undef":
        this.macros.delete(this.identifier(rest, at, name));
        return null;
      case "include": {
        const path = this.path(rest, at, name);
        const content = this.read(path, at, depth);
        this.file(this.text(content), path, depth + 1);
        return null;
      }
      case "includebuffer": {
        const b =
          /^("([^"]*)"|<([^>]*)>)\s*([A-Za-z_\\^][A-Za-z0-9_.\\^]*)$/.exec(
            rest,
          );
        if (b === null)
          return this.fail(at, "#includebuffer takes a file and a name");
        const content = this.read(b[2] ?? b[3], at, depth);
        const bytes =
          typeof content === "string"
            ? Array.from(content, (c) => c.charCodeAt(0) & 0xff)
            : [...content];
        const list = bytes.map(
          (x) => "0x" + x.toString(16).toUpperCase().padStart(2, "0"),
        );
        this.emit(`Name (${b[4]}, Buffer () {${list.join(", ")}})`, at);
        return null;
      }
      case "line": {
        const n = /^(\d+)(\s+"[^"]*")?$/.exec(rest);
        if (n === null) return this.fail(at, "#line takes a line number");
        return Number(n[1]);
      }
      case "error":
        return this.fail(at, `#error ${rest}`.trim());
      case "warning":
      case "pragma":
        return null;
    }
    return this.fail(at, `#${name} isn't a directive`);
  }

  private identifier(s: string, at: Origin, directive: string): string {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s))
      this.fail(at, `#${directive} takes a name`);
    return s;
  }

  private path(s: string, at: Origin, directive: string): string {
    const p = /^"([^"]*)"$|^<([^>]*)>$/.exec(s);
    if (p === null)
      return this.fail(at, `#${directive} takes "file" or <file>`);
    return p[1] ?? p[2];
  }

  /** An #if's or #elif's expression: C's, on 64-bit integers; `defined`, and names that aren't macros are 0. */
  private condition(s: string, at: Origin): U64 {
    const marked = s.replace(
      /\bdefined\s*(\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)|([A-Za-z_][A-Za-z0-9_]*))/g,
      (_, __, a, b) => (this.macros.has(a ?? b) ? " 1 " : " 0 "),
    );
    this.expansions = 0;
    const expanded = this.replaceIds(
      this.expand(marked, new Set(), at),
      () => "0",
      at,
    );
    return new Expression(expanded, (msg) => this.fail(at, msg)).value();
  }
}

/** C's operators, loosest first, as iasl's prparser.y has them. */
const BINARY: string[][] = [
  ["||"],
  ["&&"],
  ["|"],
  ["^"],
  ["&"],
  ["==", "!="],
  ["<", ">", "<=", ">="],
  ["<<", ">>"],
  ["+", "-"],
  ["*", "/", "%"],
];

class Expression {
  private readonly tokens: string[];
  private i = 0;

  constructor(
    s: string,
    private readonly fail: (message: string) => never,
  ) {
    this.tokens =
      s.match(/0[xX][0-9A-Fa-f]+|\d+|<<|>>|<=|>=|==|!=|&&|\|\||\S/g) ?? [];
  }

  value(): U64 {
    if (this.tokens.length === 0) this.fail("#if takes an expression");
    const v = this.binary(0);
    if (this.i < this.tokens.length)
      this.fail(`${this.tokens[this.i]} where #if's expression should end`);
    return v;
  }

  private binary(level: number): U64 {
    if (level === BINARY.length) return this.unary();
    let left = this.binary(level + 1);
    for (;;) {
      const op = this.tokens[this.i];
      if (op === undefined || !BINARY[level].includes(op)) return left;
      this.i++;
      const right = this.binary(level + 1);
      left = this.apply(op, left, right);
    }
  }

  private apply(op: string, a: U64, b: U64): U64 {
    const bool = (x: boolean) => (x ? ONE : ZERO);
    switch (op) {
      case "||":
        return bool(!isZero(a) || !isZero(b));
      case "&&":
        return bool(!isZero(a) && !isZero(b));
      case "|":
        return or(a, b);
      case "^":
        return xor(a, b);
      case "&":
        return and(a, b);
      case "==":
        return bool(eq(a, b));
      case "!=":
        return bool(!eq(a, b));
      case "<":
        return bool(cmp(a, b) < 0);
      case ">":
        return bool(cmp(a, b) > 0);
      case "<=":
        return bool(cmp(a, b) <= 0);
      case ">=":
        return bool(cmp(a, b) >= 0);
      case "<<":
        return b.hi !== 0 || b.lo >= 64 ? ZERO : shl(a, num(b));
      case ">>":
        return b.hi !== 0 || b.lo >= 64 ? ZERO : shr(a, num(b));
      case "+":
        return add(a, b);
      case "-":
        return sub(a, b);
      case "*":
        return mul(a, b);
      case "/":
      case "%":
        if (isZero(b)) this.fail("a division by zero in #if");
        return op === "/" ? div(a, b) : mod(a, b);
    }
    return this.fail(`${op} isn't an operator`);
  }

  private unary(): U64 {
    const t = this.tokens[this.i++];
    if (t === undefined) return this.fail("#if's expression ends early");
    if (t === "!") return isZero(this.unary()) ? ONE : ZERO;
    if (t === "~") return not(this.unary());
    if (t === "-") return neg(this.unary());
    if (t === "+") return this.unary();
    if (t === "(") {
      const v = this.binary(0);
      if (this.tokens[this.i++] !== ")") this.fail('")" expected in #if');
      return v;
    }
    if (/^\d/.test(t)) return this.number(t);
    return this.fail(`${t} isn't a term of #if`);
  }

  private number(t: string): U64 {
    const hex = /^0[xX]/.test(t);
    const base = hex ? 16 : t.length > 1 && t[0] === "0" ? 8 : 10;
    const digits = hex ? t.slice(2) : t;
    let v = ZERO;
    for (const d of digits) {
      const k = parseInt(d, 16);
      if (k >= base) this.fail(`${t} isn't a number`);
      const next = add(mul(v, u64(base)), u64(k));
      if (cmp(div(sub(next, u64(k)), u64(base)), v) !== 0)
        this.fail(`${t} doesn't fit in 64 bits`);
      v = next;
    }
    return v;
  }
}
