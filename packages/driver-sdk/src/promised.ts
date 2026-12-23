// What a driver might use by mistake that no kernel promises it: names that
// aren't bound and aren't ECMAScript's as api/builtins.txt has it. The driver's
// types miss them in packages of npm's, which are JavaScript, and where a
// project adds others' types (@types/node); and ES2022's own types have what no
// kernel has yet (Proxy). What a kernel has and doesn't promise isn't there when a
// driver runs (kernel/src/hw/sdk/hide.ts), so what's missed here fails at the first
// try, and on every kernel.
import fs from "node:fs";
import path from "node:path";
import { children, lineCol, parse } from "../../../compiler/src/ast.ts";
import type { Node } from "../../../compiler/src/ast.ts";
import { Locator, parseSourceMap } from "../../../compiler/src/debug.ts";
import { Symbols } from "../../../compiler/src/scope.ts";

/** Globals that are ES2022's, so that a message can say whose fault it is. */
const ECMASCRIPT = new Set(
  "Atomics BigInt64Array BigUint64Array FinalizationRegistry Intl Proxy WeakRef decodeURI decodeURIComponent encodeURI encodeURIComponent escape eval unescape".split(
    " ",
  ),
);
/** Methods that ES2022's types have, or a kernel, or later versions of ECMAScript, and nothing of api/builtins.txt's. */
const METHODS = new Set(
  (
    "getOwnPropertyDescriptors localeCompare toExponential toPrecision trimLeft trimRight " +
    "anchor big blink fixed fontcolor fontsize italics strike " +
    "getYear setYear toGMTString findLast findLastIndex toReversed toSorted toSpliced groupBy withResolvers isWellFormed toWellFormed"
  ).split(" "),
);

/** api/builtins.txt as interface `version` has it: globals, and all their properties' names. */
export function builtins(
  text: string,
  version: number,
): { globals: Set<string>; properties: Set<string> } {
  const globals = new Set<string>();
  const properties = new Set<string>();
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const [since, name, ...of] = line.split(" ");
    if (Number(since) > version) continue;
    if (/^\w+$/.test(name)) globals.add(name);
    for (const p of of) properties.add(p);
  }
  return { globals, properties };
}

/**
 * What's wrong with the module in `file` (the bundler's, with its source map),
 * a line each: `src/main.ts:3:7: error: ...`. `dir`: what paths are relative to.
 */
export function unpromised(
  file: string,
  dir: string,
  text: string,
  version: number,
): string[] {
  const source = fs.readFileSync(file, "utf8");
  const { program, errors } = parse(file, source);
  // (jsosc says what's wrong with those.)
  if (errors.length > 0) return [];
  const map = parseSourceMap(fs.readFileSync(`${file}.map`, "utf8"));
  const locator = Locator.mapped(
    source,
    map,
    map.sources.map((_, i) => i),
  );
  const symbols = new Symbols(program);
  const has = builtins(text, version);

  /** The global's name that `n` is: `name`, or `globalThis.name`. */
  const isGlobal = (n: Node): boolean =>
    n?.type === "Identifier" && symbols.ref(n.start)?.sym === null;
  const ofGlobalThis = (n: Node): string | null =>
    n?.type === "MemberExpression" &&
    !n.computed &&
    isGlobal(n.object) &&
    n.object.name === "globalThis"
      ? n.property.name
      : null;

  /** Those that the code looks for before it uses them, as `typeof process`. */
  const lookedFor = new Set<string>();
  const uses: { name: string; at: number }[] = [];
  const calls: { name: string; at: number }[] = [];
  /** What the module defines itself, as a method or a property. */
  const defined = new Set<string>();
  const visit = (n: Node, parent: Node | null): void => {
    const known = ofGlobalThis(n);
    if (known !== null) {
      const used =
        (parent?.type === "MemberExpression" && parent.object === n) ||
        ((parent?.type === "CallExpression" ||
          parent?.type === "NewExpression") &&
          parent.callee === n);
      if (used && !parent.optional) uses.push({ name: known, at: n.start });
      else lookedFor.add(known);
    } else if (isGlobal(n) && n.name !== "arguments") {
      if (parent?.type === "UnaryExpression" && parent.operator === "typeof")
        lookedFor.add(n.name);
      else uses.push({ name: n.name, at: n.start });
    }
    if (
      n.type === "CallExpression" &&
      n.callee.type === "MemberExpression" &&
      !n.callee.computed &&
      !n.optional
    )
      calls.push({
        name: n.callee.property.name,
        at: n.callee.property.start,
      });
    if (
      (n.type === "Property" ||
        n.type === "MethodDefinition" ||
        n.type === "PropertyDefinition") &&
      !n.computed
    )
      defined.add(n.key.name ?? String(n.key.value));
    for (const c of children(n)) visit(c, n);
  };
  visit(program, null);

  const out: string[] = [];
  const said = new Set<string>();
  const wrong = (at: number, own: boolean, message: string): void => {
    const loc = locator.locate(at);
    const [line, col] = loc ? [loc.line, loc.col] : lineCol(source, at);
    const from = loc
      ? path.resolve(path.dirname(file), map.sources[loc.file])
      : file;
    if (own && from.split(path.sep).includes("node_modules")) return;
    // (Once a file: the first place says enough.)
    if (said.has(`${from} ${message}`)) return;
    said.add(`${from} ${message}`);
    out.push(`${path.relative(dir, from)}:${line}:${col}: error: ${message}`);
  };
  for (const { name, at } of uses)
    if (!has.globals.has(name) && !lookedFor.has(name))
      wrong(
        at,
        false,
        ECMASCRIPT.has(name)
          ? `driver interface ${version} has no ${name}`
          : `${name} is no part of driver interface ${version}: a driver has ECMAScript's built-ins and tsos:driver`,
      );
  // (A package may have such a call where a driver never comes.)
  for (const { name, at } of calls)
    if (METHODS.has(name) && !has.properties.has(name) && !defined.has(name))
      wrong(at, true, `driver interface ${version} has no ${name}()`);
  return out;
}
