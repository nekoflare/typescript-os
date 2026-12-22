// WGSL's text to a syntax tree: the grammar alone, of the part of the
// language @/gfx's shaders are written in. What names mean and whether types
// agree is wgsl-check.ts's. Types are parsed as expressions are (a name,
// perhaps with a template's arguments), as WGSL's own grammar has them.

/** What's wrong with a shader, or what of WGSL isn't taken, and where. */
export class WgslError extends Error {
  constructor(line: number, what: string) {
    super(`WGSL, line ${line}: ${what}`);
    this.name = "WgslError";
  }
}

/** A name; `args` are its template's, if it has any. */
export type AstName = {
  k: "name";
  name: string;
  args: Ast[] | null;
  line: number;
};
export type Ast =
  | AstName
  /** `suffix`: "i", "u", "f", or "" and "." for a whole number and one with a fraction that are of no type yet. */
  | { k: "number"; value: number; suffix: string; line: number }
  | { k: "bool"; value: boolean; line: number }
  | { k: "call"; callee: AstName; args: Ast[]; line: number }
  | { k: "member"; a: Ast; name: string; line: number }
  | { k: "index"; a: Ast; index: Ast; line: number }
  | { k: "unary"; op: string; a: Ast; line: number }
  | { k: "binary"; op: string; a: Ast; b: Ast; line: number };

export type Declared = {
  how: "let" | "var" | "const";
  name: string;
  type: AstName | null;
  init: Ast | null;
  line: number;
};
export type AstStatement =
  | ({ k: "declare" } & Declared)
  /** `to` is null for `_ = value`; `op` is "" for a plain assignment. */
  | { k: "assign"; to: Ast | null; op: string; value: Ast; line: number }
  | { k: "call"; call: Ast; line: number }
  | {
      k: "if";
      test: Ast;
      then: AstStatement[];
      else: AstStatement[];
      line: number;
    }
  /** Every loop: `test` before each turn, `next` after it, and then it's over if `until`. */
  | {
      k: "loop";
      init: AstStatement | null;
      test: Ast | null;
      body: AstStatement[];
      next: AstStatement[];
      until: Ast | null;
      line: number;
    }
  | { k: "block"; body: AstStatement[]; line: number }
  | { k: "return"; value: Ast | null; line: number }
  | { k: "break" | "continue" | "discard"; line: number };

export type Attribute = { name: string; args: Ast[]; line: number };
export type AstMember = {
  name: string;
  type: AstName;
  attributes: Attribute[];
  line: number;
};
export type AstFunction = {
  k: "function";
  name: string;
  attributes: Attribute[];
  params: AstMember[];
  result: AstName | null;
  resultAttributes: Attribute[];
  body: AstStatement[];
  line: number;
};
export type AstGlobal =
  | AstFunction
  | { k: "struct"; name: string; members: AstMember[]; line: number }
  | { k: "alias"; name: string; type: AstName; line: number }
  | { k: "const"; name: string; type: AstName | null; init: Ast; line: number }
  | {
      k: "var";
      name: string;
      space: string;
      type: AstName | null;
      init: Ast | null;
      attributes: Attribute[];
      line: number;
    };

// ---------------------------------------------------------------- tokens

const NAME = 0;
const NUMBER = 1;
const SIGN = 2;
const END = 3;

type Tokens = {
  kinds: number[];
  texts: string[];
  lines: number[];
  /** Where each begins, as `>` `>` is a shift only if there's nothing between them. */
  places: number[];
};

const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isLetter = (c: number): boolean =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c > 127;
const isHex = (c: number): boolean =>
  isDigit(c) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);

// (Those that begin with `>` aren't here: they're put together by the parser, as a template's end is one, too.)
const SIGNS = new Set(
  "<<= << <= -> && || == != += -= *= /= %= &= |= ^= ++ --".split(" "),
);

function tokenize(s: string): Tokens {
  const t: Tokens = { kinds: [], texts: [], lines: [], places: [] };
  const add = (kind: number, from: number, to: number, line: number): void => {
    t.kinds.push(kind);
    t.texts.push(s.slice(from, to));
    t.lines.push(line);
    t.places.push(from);
  };
  let line = 1;
  let i = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 10) line++;
    if (c <= 32) {
      i++;
      continue;
    }
    const next = s.charCodeAt(i + 1);
    if (c === 47 && next === 47) {
      while (i < s.length && s.charCodeAt(i) !== 10) i++;
      continue;
    }
    if (c === 47 && next === 42) {
      // (These nest.)
      const begun = line;
      let depth = 0;
      do {
        if (i >= s.length)
          throw new WgslError(begun, "a comment that doesn't end");
        const two = s.slice(i, i + 2);
        if (two === "/*") depth++;
        else if (two === "*/") depth--;
        if (two === "/*" || two === "*/") i += 2;
        else if (s.charCodeAt(i++) === 10) line++;
      } while (depth > 0);
      continue;
    }
    const from = i;
    if (isLetter(c)) {
      while (isLetter(s.charCodeAt(i)) || isDigit(s.charCodeAt(i))) i++;
      add(NAME, from, i, line);
    } else if (isDigit(c) || (c === 46 && isDigit(next))) {
      if (c === 48 && (next === 120 || next === 88)) {
        i += 2;
        while (isHex(s.charCodeAt(i))) i++;
        if (s[i] === "." || s[i] === "p" || s[i] === "P")
          throw new WgslError(line, "hexadecimal floats aren't supported");
      } else {
        while (isDigit(s.charCodeAt(i))) i++;
        if (s[i] === ".") {
          i++;
          while (isDigit(s.charCodeAt(i))) i++;
        }
        if (s[i] === "e" || s[i] === "E") {
          i++;
          if (s[i] === "+" || s[i] === "-") i++;
          while (isDigit(s.charCodeAt(i))) i++;
        }
      }
      if (s[i] === "u" || s[i] === "i" || s[i] === "f" || s[i] === "h") i++;
      add(NUMBER, from, i, line);
    } else {
      if (SIGNS.has(s.slice(i, i + 3))) i += 3;
      else if (SIGNS.has(s.slice(i, i + 2))) i += 2;
      else i++;
      add(SIGN, from, i, line);
    }
  }
  add(END, i, i, line);
  return t;
}

// ---------------------------------------------------------------- the grammar

/** The names a `<` after which begins a template's arguments, and isn't "less than". */
const isTemplate = (name: string): boolean =>
  name === "array" ||
  name === "ptr" ||
  name === "bitcast" ||
  name === "atomic" ||
  name === "vec2" ||
  name === "vec3" ||
  name === "vec4" ||
  name.startsWith("texture_") ||
  (name.length === 6 && name.startsWith("mat") && name[4] === "x");

const PRECEDENCE: Record<string, number> = {
  "||": 1,
  "&&": 2,
  "|": 3,
  "^": 4,
  "&": 5,
  "==": 6,
  "!=": 6,
  "<": 7,
  "<=": 7,
  ">": 7,
  ">=": 7,
  "<<": 8,
  ">>": 8,
  "+": 9,
  "-": 9,
  "*": 10,
  "/": 10,
  "%": 10,
};
const ASSIGNMENTS = new Set("= += -= *= /= %= &= |= ^= <<= >>=".split(" "));

class Parser {
  private readonly t: Tokens;
  private at = 0;
  /** In a template's arguments a `>` is their end. */
  private inTemplate = false;

  constructor(source: string) {
    this.t = tokenize(source);
  }

  private get line(): number {
    return this.t.lines[this.at];
  }
  private fail(what: string): never {
    throw new WgslError(this.line, what);
  }
  /** Whether that's what comes next: a sign or a word. */
  private is(text: string): boolean {
    return this.t.texts[this.at] === text;
  }
  private take(text: string): boolean {
    if (this.t.texts[this.at] !== text) return false;
    this.at++;
    return true;
  }
  private need(text: string): void {
    if (!this.take(text))
      this.fail(`${text} expected, not ${this.t.texts[this.at] || "the end"}`);
  }
  private word(): string {
    if (this.t.kinds[this.at] !== NAME)
      this.fail(`a name expected, not ${this.t.texts[this.at] || "the end"}`);
    return this.t.texts[this.at++];
  }

  /** The operator that comes next, and how many tokens it is: what begins with `>` is several. */
  private operator(): [string, number] {
    const { texts, places } = this.t;
    const i = this.at;
    if (texts[i] !== ">") return [texts[i], 1];
    const near = (n: number): boolean => places[i + n] === places[i] + n;
    if (near(1) && texts[i + 1] === ">") {
      if (near(2) && texts[i + 2] === "=") return [">>=", 3];
      return [">>", 2];
    }
    if (near(1) && texts[i + 1] === "=") return [">=", 2];
    return [">", 1];
  }

  private list(end: string): Ast[] {
    const list: Ast[] = [];
    while (!this.take(end)) {
      list.push(this.expression());
      if (!this.take(",")) {
        this.need(end);
        break;
      }
    }
    return list;
  }

  private named(): AstName {
    const { line } = this;
    const name = this.word();
    let args: Ast[] | null = null;
    if (isTemplate(name) && this.take("<")) {
      const before = this.inTemplate;
      this.inTemplate = true;
      args = this.list(">");
      this.inTemplate = before;
    }
    return { k: "name", name, args, line };
  }

  private number(): Ast {
    const { line } = this;
    const text = this.t.texts[this.at++];
    const hex = text.length > 1 && (text[1] === "x" || text[1] === "X");
    const last = text[text.length - 1];
    if (last === "h") throw new WgslError(line, "f16 isn't supported");
    let suffix = "";
    if (last === "u" || last === "i" || (last === "f" && !hex)) suffix = last;
    const digits = suffix === "" ? text : text.slice(0, -1);
    const value = Number(digits);
    if (value !== value) throw new WgslError(line, `not a number: ${text}`);
    if (
      suffix === "" &&
      !hex &&
      (text.includes(".") || text.includes("e") || text.includes("E"))
    )
      suffix = ".";
    return { k: "number", value, suffix, line };
  }

  private primary(): Ast {
    const { line } = this;
    const kind = this.t.kinds[this.at];
    if (kind === NUMBER) return this.number();
    if (this.take("(")) {
      const before = this.inTemplate;
      this.inTemplate = false;
      const e = this.expression();
      this.inTemplate = before;
      this.need(")");
      return e;
    }
    if (kind !== NAME)
      this.fail(
        `an expression expected, not ${this.t.texts[this.at] || "the end"}`,
      );
    if (this.take("true")) return { k: "bool", value: true, line };
    if (this.take("false")) return { k: "bool", value: false, line };
    const callee = this.named();
    if (!this.take("(")) return callee;
    const before = this.inTemplate;
    this.inTemplate = false;
    const args = this.list(")");
    this.inTemplate = before;
    return { k: "call", callee, args, line };
  }

  private postfix(): Ast {
    let a = this.primary();
    for (;;) {
      const { line } = this;
      if (this.take(".")) a = { k: "member", a, name: this.word(), line };
      else if (this.take("[")) {
        const before = this.inTemplate;
        this.inTemplate = false;
        const index = this.expression();
        this.inTemplate = before;
        this.need("]");
        a = { k: "index", a, index, line };
      } else return a;
    }
  }

  private unary(): Ast {
    const { line } = this;
    const op = this.t.texts[this.at];
    if (op === "-" || op === "!" || op === "~" || op === "&" || op === "*") {
      this.at++;
      return { k: "unary", op, a: this.unary(), line };
    }
    return this.postfix();
  }

  private expression(least = 1): Ast {
    let a = this.unary();
    for (;;) {
      const { line } = this;
      if (this.inTemplate && this.is(">")) return a;
      const [op, tokens] = this.operator();
      const p = PRECEDENCE[op];
      if (p === undefined || p < least) return a;
      this.at += tokens;
      a = { k: "binary", op, a, b: this.expression(p + 1), line };
    }
  }

  private attributes(): Attribute[] {
    const list: Attribute[] = [];
    while (this.is("@")) {
      const { line } = this;
      this.at++;
      const name = this.word();
      list.push({ name, args: this.take("(") ? this.list(")") : [], line });
    }
    return list;
  }

  private declared(how: Declared["how"], line: number): Declared {
    if (how === "var" && this.take("<")) {
      if (!this.take("function"))
        this.fail("a variable in a function is <function>");
      this.need(">");
    }
    const name = this.word();
    const type = this.take(":") ? this.named() : null;
    const init = this.take("=") ? this.expression() : null;
    if (init === null && (how !== "var" || type === null))
      throw new WgslError(line, `${name} has no value`);
    return { how, name, type, init, line };
  }

  /** What may be in a for's head, too: no `;` after it. */
  private simple(): AstStatement {
    const { line } = this;
    if (this.is("let") || this.is("var") || this.is("const")) {
      const how = this.word() as Declared["how"];
      return { k: "declare", ...this.declared(how, line) };
    }
    if (this.is("_") && this.t.texts[this.at + 1] === "=") {
      this.at += 2;
      return { k: "assign", to: null, op: "", value: this.expression(), line };
    }
    const to = this.unary();
    if (this.is("++") || this.is("--")) {
      const op = this.t.texts[this.at++][0];
      const value: Ast = { k: "number", value: 1, suffix: "", line };
      return { k: "assign", to, op, value, line };
    }
    const [op, tokens] = this.operator();
    if (ASSIGNMENTS.has(op)) {
      this.at += tokens;
      const value = this.expression();
      return { k: "assign", to, op: op.slice(0, -1), value, line };
    }
    if (to.k !== "call") this.fail("a statement expected");
    return { k: "call", call: to, line };
  }

  private block(): AstStatement[] {
    this.need("{");
    const body: AstStatement[] = [];
    while (!this.take("}")) this.statement(body);
    return body;
  }

  private if(): AstStatement {
    const { line } = this;
    this.need("if");
    const test = this.expression();
    const then = this.block();
    let other: AstStatement[] = [];
    if (this.take("else")) other = this.is("if") ? [this.if()] : this.block();
    return { k: "if", test, then, else: other, line };
  }

  private loop(): AstStatement {
    const { line } = this;
    const how = this.word();
    let init: AstStatement | null = null;
    let test: Ast | null = null;
    let until: Ast | null = null;
    let next: AstStatement[] = [];
    let body: AstStatement[];
    if (how === "loop") {
      this.need("{");
      body = [];
      while (!this.is("}") && !this.is("continuing")) this.statement(body);
      if (this.take("continuing")) {
        this.need("{");
        while (!this.is("}")) {
          if (this.is("break") && this.t.texts[this.at + 1] === "if") {
            this.at += 2;
            until = this.expression();
            this.need(";");
            break;
          }
          this.statement(next);
        }
        this.need("}");
      }
      this.need("}");
      return { k: "loop", init, test, body, next, until, line };
    }
    if (how === "while") test = this.expression();
    else {
      this.need("(");
      if (!this.is(";")) init = this.simple();
      this.need(";");
      if (!this.is(";")) test = this.expression();
      this.need(";");
      if (!this.is(")")) next = [this.simple()];
      this.need(")");
    }
    body = this.block();
    return { k: "loop", init, test, body, next, until, line };
  }

  private statement(to: AstStatement[]): void {
    const { line } = this;
    switch (this.t.texts[this.at]) {
      case ";":
        this.at++;
        return;
      case "{":
        to.push({ k: "block", body: this.block(), line });
        return;
      case "if":
        to.push(this.if());
        return;
      case "for":
      case "while":
      case "loop":
        to.push(this.loop());
        return;
      case "switch":
        return this.fail("switch isn't supported");
      case "return": {
        this.at++;
        const value = this.is(";") ? null : this.expression();
        to.push({ k: "return", value, line });
        break;
      }
      case "break":
      case "continue":
      case "discard":
        to.push({
          k: this.word() as "break" | "continue" | "discard",
          line,
        });
        break;
      default:
        to.push(this.simple());
    }
    this.need(";");
  }

  private members(end: string): AstMember[] {
    const list: AstMember[] = [];
    while (!this.take(end)) {
      const attributes = this.attributes();
      const { line } = this;
      const name = this.word();
      this.need(":");
      list.push({ name, type: this.named(), attributes, line });
      if (!this.take(",")) {
        this.need(end);
        break;
      }
    }
    return list;
  }

  private function(attributes: Attribute[], line: number): AstFunction {
    const name = this.word();
    this.need("(");
    const params = this.members(")");
    let result: AstName | null = null;
    let resultAttributes: Attribute[] = [];
    if (this.take("->")) {
      resultAttributes = this.attributes();
      result = this.named();
    }
    const body = this.block();
    return {
      k: "function",
      name,
      attributes,
      params,
      result,
      resultAttributes,
      body,
      line,
    };
  }

  private global(): AstGlobal | null {
    if (this.take(";")) return null;
    const attributes = this.attributes();
    const { line } = this;
    const word = this.word();
    switch (word) {
      case "fn":
        return this.function(attributes, line);
      case "struct": {
        const name = this.word();
        this.need("{");
        return { k: "struct", name, members: this.members("}"), line };
      }
      case "alias": {
        const name = this.word();
        this.need("=");
        const type = this.named();
        this.need(";");
        return { k: "alias", name, type, line };
      }
      case "const": {
        const d = this.declared("const", line);
        this.need(";");
        return { k: "const", name: d.name, type: d.type, init: d.init!, line };
      }
      case "var": {
        let space = "";
        if (this.take("<")) {
          space = this.word();
          if (this.take(",") && this.word() !== "read")
            this.fail("storage is only read here");
          this.need(">");
        }
        const name = this.word();
        const type = this.take(":") ? this.named() : null;
        const init = this.take("=") ? this.expression() : null;
        this.need(";");
        return { k: "var", name, space, type, init, attributes, line };
      }
      case "diagnostic":
        while (!this.is(";") && this.t.kinds[this.at] !== END) this.at++;
        return null;
    }
    throw new WgslError(line, `${word} isn't supported`);
  }

  module(): AstGlobal[] {
    const all: AstGlobal[] = [];
    while (this.t.kinds[this.at] !== END) {
      const g = this.global();
      if (g !== null) all.push(g);
    }
    return all;
  }
}

export const parse = (source: string): AstGlobal[] =>
  new Parser(source).module();
