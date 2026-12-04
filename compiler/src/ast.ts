// The JavaScript jsosc compiles, as oxc's parser gives it: ESTree, with
// offsets in UTF-16 code units (`start`, `end`), and its early errors
// (redeclarations, labels, `break` targets, ...).
import { parseSync } from "oxc-parser";

/** An ESTree node (oxc's). Codegen tells them apart by `type`. */
// deno-lint-ignore no-explicit-any
export type Node = any;

export interface Diagnostic {
  message: string;
  /** Where it points (its last label's start), if anywhere. */
  at: number | null;
}

export interface Parsed {
  program: Node;
  errors: Diagnostic[];
}

/** Parses `source` as a module (strict mode), with its early errors. */
export function parse(file: string, source: string): Parsed {
  const r = parseSync(file.replace(/\.[cm]?[jt]sx?$/, "") + ".mjs", source, {
    sourceType: "module",
    lang: "js",
    preserveParens: false,
    showSemanticErrors: true,
  });
  const errors = r.errors.map((e) => {
    const label = e.labels.length ? e.labels[e.labels.length - 1] : null;
    return { message: e.message, at: label ? label.start : null };
  });
  return { program: r.program, errors };
}

/** Line and column (1-based, columns in code units) of `offset` in `source`. */
export function lineCol(source: string, offset: number): [number, number] {
  let line = 1;
  let lineStart = 0;
  for (let i = source.indexOf("\n"); i !== -1 && i < offset; i = source.indexOf("\n", i + 1)) {
    line++;
    lineStart = i + 1;
  }
  return [line, offset - lineStart + 1];
}

const SKIP = new Set(["type", "start", "end", "parent", "range", "loc"]);

/** The child nodes of `n`, in source order (as their keys come). */
export function children(n: Node): Node[] {
  const out: Node[] = [];
  for (const key in n) {
    if (SKIP.has(key)) continue;
    const v = n[key];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c === "object" && typeof c.type === "string") out.push(c);
    } else if (v && typeof v === "object" && typeof v.type === "string") {
      out.push(v);
    }
  }
  return out;
}

/**
 * Walks `n` depth first: `visit` is called on each node, and its children
 * are walked unless it returns false.
 */
export function walk(n: Node | null, visit: (n: Node) => boolean | void): void {
  if (!n) return;
  if (visit(n) === false) return;
  for (const c of children(n)) walk(c, visit);
}

export function isFunction(n: Node): boolean {
  return n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression";
}

/** `e` without the wrappers that don't change its value (TS's, parentheses). */
export function strip(e: Node): Node {
  while (
    e &&
    (e.type === "ParenthesizedExpression" ||
      e.type === "TSAsExpression" ||
      e.type === "TSSatisfiesExpression" ||
      e.type === "TSNonNullExpression" ||
      e.type === "TSTypeAssertion")
  ) {
    e = e.expression;
  }
  return e;
}

/** A literal's kind: oxc's ESTree `Literal`s by their value. */
export function literalKind(e: Node): "number" | "string" | "boolean" | "null" | "regexp" | "bigint" | null {
  if (e.type !== "Literal") return null;
  if (e.regex) return "regexp";
  if (e.bigint !== undefined && e.bigint !== null) return "bigint";
  if (e.value === null) return "null";
  switch (typeof e.value) {
    case "number":
      return "number";
    case "string":
      return "string";
    case "boolean":
      return "boolean";
  }
  return null;
}

export function isNumberLiteral(e: Node): boolean {
  return literalKind(e) === "number";
}

export function isStringLiteral(e: Node): boolean {
  return literalKind(e) === "string";
}

/** The code units of a string. */
export function units(s: string): number[] {
  const out: number[] = new Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
