// node scripts/asl-grammar.mjs ACPICA/source/compiler: writes src/aslgrammar.ts,
// iasl's parser tables and its lexer's keywords, from ACPICA's grammar as
// its build makes it (m4 -P, then bison -y). Needs m4 and bison.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const src = process.argv[2];
if (!src)
  throw new Error("usage: node scripts/asl-grammar.mjs ACPICA/source/compiler");
const tmp = mkdtempSync(join(tmpdir(), "asl-grammar-"));
const y = join(tmp, "aslcompiler.y");
writeFileSync(
  y,
  execFileSync("m4", ["-P", "-I", src, join(src, "aslparser.y")]),
);
execFileSync("bison", [
  "-y",
  "-v",
  "-d",
  "-Wno-yacc",
  "-Wno-other",
  "-paslcompiler",
  "-o",
  join(tmp, "aslcompiler.y.c"),
  y,
]);
const c = readFileSync(join(tmp, "aslcompiler.y.c"), "utf8");
const version = execFileSync("bison", ["--version"], {
  encoding: "utf8",
}).split("\n")[0];

const define = (name) =>
  Number(c.match(new RegExp(`#define ${name}\\s+\\(?(-?\\d+)\\)?`))[1]);
const table = (name) => {
  const m = c.match(
    new RegExp(`static const [a-z_0-9]+ ${name}\\[\\] =\\s*\\{([^}]*)\\}`),
  );
  return m[1]
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x !== "")
    .map(Number);
};
const YYNTOKENS = define("YYNTOKENS");
const YYLAST = define("YYLAST");
const YYFINAL = define("YYFINAL");
const PACT_NINF = define("YYPACT_NINF");
const TABLE_NINF = define("YYTABLE_NINF");
const pact = table("yypact");
const defact = table("yydefact");
const pgoto = table("yypgoto");
const defgoto = table("yydefgoto");
const ytable = table("yytable");
const check = table("yycheck");
const r1 = table("yyr1");
const r2 = table("yyr2");
if (ytable.length !== YYLAST + 1 || check.length !== YYLAST + 1)
  throw new Error("YYLAST");

// Token names, by their symbol number.
const tname = c
  .match(/static const char \*const yytname\[\] =\s*\{([^]*?)\};/)[1]
  .match(/"(?:[^"\\]|\\.)*"|YY_NULLPTR/g)
  .map((s) => (s === "YY_NULLPTR" ? null : JSON.parse(s)));
const symbol = (name) => {
  const i = tname.indexOf(name);
  if (i < 0 || i >= YYNTOKENS) throw new Error("no token " + name);
  return i;
};

// What the rules' actions do to the parse: clear the lookahead (every
// error rule's AslDoError), or abort (AslCode's error).
const actions = c.slice(c.indexOf("yyreduce:"), c.indexOf("yyerrlab:"));
const clears = new Set(),
  aborts = new Set();
// The rule whose action makes the tree's root (AslCode's), which iasl goes
// on to compile though the parse is aborted after.
let root = 0;
for (const m of actions.matchAll(/case (\d+):[^]*?break;/g)) {
  if (/yyclearin/.test(m[0])) clears.add(Number(m[1]));
  if (/YYABORT/.test(m[0])) aborts.add(Number(m[1]));
  if (/PARSEOP_ASL_CODE/.test(m[0])) {
    if (root !== 0) throw new Error("two roots");
    root = Number(m[1]);
  }
  if (/YYACCEPT|YYERROR|YYBACKUP/.test(m[0]))
    throw new Error("an action bison's skeleton isn't followed in: " + m[1]);
}
// Error rules, by what of theirs becomes the error node: all of it, or all
// but a leading comma (an argument's).
const output = readFileSync(join(tmp, "aslcompiler.y.output"), "utf8");
const grammar = output.slice(
  output.search(/^Grammar$/m),
  output.search(/^Terminals, with rules/m),
);
const comma = new Set();
let errorRules = 0;
for (const line of grammar.split("\n")) {
  const m = line.match(/^\s*(\d+) (?:\S+:|\s*\|) (.*)$/);
  if (!m || !/\berror\b/.test(m[2])) continue;
  errorRules++;
  // The listing numbers rules from 0, the tables from 1.
  const rule = Number(m[1]) + 1;
  if (!clears.has(rule) && !aborts.has(rule))
    throw new Error("error rule without AslDoError: " + rule);
  if (/^',' error$/.test(m[2])) comma.add(rule);
}

// The lexer's keywords: `"Text" { count (n); return (PARSEOP_X); }`, and
// its operators.
const lex = readFileSync(join(src, "aslcompiler.l"), "latin1");
const keywords = {};
const punct = {};
for (const m of lex.matchAll(/^"((?:[^"\\]|\\.)+)"\s+\{([^\n]*)\}/gm)) {
  const r = m[2].match(/return\s*\((PARSEOP_[A-Z0-9_]+|'.')\)/);
  if (!r) continue;
  const text = m[1].replace(/\\(.)/g, "$1");
  // A character the grammar has no use for (\`;\`) is bison's undefined token.
  const sym = r[1].startsWith("'") && !tname.includes(r[1]) ? 2 : symbol(r[1]);
  if (/^[A-Za-z0-9_]+$/.test(text)) {
    if (/^[0-9]/.test(text)) throw new Error(text);
    // iasl's lexer is made with flex -i: its keywords are any case.
    const k = text.toLowerCase();
    if (keywords[k] !== undefined && keywords[k] !== sym) throw new Error(text);
    keywords[k] = sym;
  } else if (text !== '"') punct[text] = sym;
}

// Keywords that take arguments or a list somewhere in the grammar: what
// follows them in a rule can start with a parenthesis or a brace. The rest
// never do.
const rules = [];
for (const line of grammar.split("\n")) {
  const m = line.match(/^\s*\d+ (?:(\S+):|\s*\|) (.*)$/);
  if (!m) continue;
  const lhs = m[1] ?? rules[rules.length - 1].lhs;
  const rhs = m[2] === "%empty" || m[2] === "ε" ? [] : m[2].split(/\s+/);
  rules.push({ lhs, rhs });
}
const terminal = (x) => tname.indexOf(x) >= 0 && tname.indexOf(x) < YYNTOKENS;
const first = new Map();
const nullable = new Set();
for (const r of rules) first.set(r.lhs, new Set());
for (let changed = true; changed;) {
  changed = false;
  for (const r of rules) {
    const f = first.get(r.lhs);
    let all = true;
    for (const x of r.rhs) {
      const add = terminal(x) ? [x] : [...(first.get(x) ?? [])];
      for (const t of add)
        if (!f.has(t)) {
          f.add(t);
          changed = true;
        }
      if (terminal(x) || !nullable.has(x)) {
        all = false;
        break;
      }
    }
    if (all && !nullable.has(r.lhs)) {
      nullable.add(r.lhs);
      changed = true;
    }
  }
}
const opens = new Set();
for (const r of rules) {
  for (let i = 0; i < r.rhs.length; i++) {
    if (!terminal(r.rhs[i])) continue;
    for (let j = i + 1; j < r.rhs.length; j++) {
      const x = r.rhs[j];
      const f = terminal(x) ? new Set([x]) : first.get(x);
      if (f.has("PARSEOP_OPEN_PAREN") || f.has("'{'"))
        opens.add(tname.indexOf(r.rhs[i]));
      if (terminal(x) || !nullable.has(x)) break;
    }
  }
}
const bare = Object.keys(keywords).filter((k) => !opens.has(keywords[k]));

// Rules that make an integer a ByteConst, WordConst or DWordConst, which
// iasl range-checks as it reduces them (TrSetOpIntegerValue): their
// maximums.
const ranges = {};
const listed = new Map();
for (const line of grammar.split("\n")) {
  const m = line.match(/^\s*(\d+) (?:\S+:|\s*\|) (.*)$/);
  if (m) listed.set(Number(m[1]) + 1, m[2].trim());
}
for (const m of actions.matchAll(/case (\d+):[^]*?break;/g)) {
  const r = m[0].match(/TrSetOpIntegerValue \(PARSEOP_(BYTE|WORD|DWORD)CONST/);
  if (r && listed.get(Number(m[1])) === "Integer")
    ranges[m[1]] = { BYTE: 0xff, WORD: 0xffff, DWORD: 0xffffffff }[r[1]];
}
if (Object.keys(ranges).length !== 3) throw new Error("ranges");

// Numbers, packed: each a run of base-64 digits, 5 bits a digit and the
// sixth that more follow, signed by its low bit (zigzag).
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const pack = (nums) => {
  let s = "";
  for (const n of nums) {
    let z = n < 0 ? -2 * n - 1 : 2 * n;
    do {
      const d = z & 31;
      z = Math.floor(z / 32);
      s += B64[d | (z > 0 ? 32 : 0)];
    } while (z > 0);
  }
  return s;
};
// yytable and yycheck, where yycheck isn't -1: the gap to the next such
// index, its check and its table.
const sparse = [];
let last = -1;
for (let i = 0; i <= YYLAST; i++) {
  if (check[i] === -1) continue;
  sparse.push(i - last, check[i], ytable[i]);
  last = i;
}
const wrap = (s) =>
  `[\n${s
    .match(/.{1,76}/g)
    .map((l) => `    "${l}",`)
    .join("\n")}\n  ].join("")`;

const out = `// Generated by scripts/asl-grammar.mjs from ACPICA's iasl (its grammar,
// aslparser.y and what it includes, and its lexer, aslcompiler.l), with
// ${version}. Don't edit.
//
// iasl's grammar is Copyright (C) 2000 - 2025, Intel Corp., under ACPICA's
// licenses (its own, BSD-3-Clause or GPL-2.0); its parser's tables are
// what bison computes of it.

/** Its symbols: tokens below NTOKENS, then nonterminals. */
export const NTOKENS = ${YYNTOKENS};
export const LAST = ${YYLAST};
export const FINAL = ${YYFINAL};
export const PACT_NINF = ${PACT_NINF};
export const TABLE_NINF = ${TABLE_NINF};
export const STATES = ${pact.length};
export const RULES = ${r1.length};

/** Tokens' symbols, by name. */
export const T = {
  EOF: 0,
  error: 1,
  UNDEF: 2,
  NAMESEG: ${symbol("PARSEOP_NAMESEG")},
  NAMESTRING: ${symbol("PARSEOP_NAMESTRING")},
  INTEGER: ${symbol("PARSEOP_INTEGER")},
  STRING: ${symbol("PARSEOP_STRING_LITERAL")},
  INCLUDE: ${symbol("PARSEOP_INCLUDE")},
} as const;

/** The lexer's keywords, in lower case (they're any case), and their symbols. */
export const KEYWORDS: Record<string, number> = ${JSON.stringify(keywords)};

/** Its operators and punctuation (\`"^ "\` is XOr's), and their symbols. */
export const PUNCT: Record<string, number> = ${JSON.stringify(punct)};

/** Keywords (in lower case) that never take arguments or a list. */
export const BARE = new Set(${JSON.stringify(bare)});

/** Rules that make an integer a ByteConst, WordConst or DWordConst: their maximums. */
export const RANGES: Record<number, number> = ${JSON.stringify(ranges)};

/** Rules whose action clears the lookahead (AslDoError's). */
export const CLEARS = new Set(${JSON.stringify([...clears])});

/** The rule that makes the tree's root. */
export const ROOT = ${root};

/** Rules whose action aborts the parse. */
export const ABORTS = new Set(${JSON.stringify([...aborts])});

/** Error rules that are an argument's (\`',' error\`): the comma isn't the error. */
export const COMMA_ERRORS = new Set(${JSON.stringify([...comma])});

/**
 * The tables, packed (see unpack): pact, defact, pgoto, defgoto, r1, r2,
 * and table and check where check isn't -1 (the gap from the last such
 * index, check, table).
 */
export const PACKED = [
${[pact, defact, pgoto, defgoto, r1, r2, sparse].map((a) => wrap(pack(a))).join(",\n")},
];
`;
writeFileSync(new URL("../src/aslgrammar.ts", import.meta.url), out);
console.log(
  `${pact.length} states, ${r1.length} rules (${errorRules} with error), ${Object.keys(keywords).length} keywords, ${out.length} bytes`,
);
