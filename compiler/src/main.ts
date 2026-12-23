#!/usr/bin/env node
// jsosc: an ahead-of-time compiler from JavaScript to C.
//
// Usage: jsosc [--arch x86_64|aarch64|riscv64|loongarch64] [-g] [--hot FILE]
//              [--module-id ID [--entry] [--dynamic] [--interface FILE] [-MF FILE]]
//              <input.js> [-o <output.c> [--split BYTES]]
//        jsosc --sdk [-g] <input.js> [-o <output.c>]
//
// With `--module-id`, the input is one module of a program of several (ES
// modules importing each other by relative paths, IDs being their paths
// without `.js`, so the input is ROOT/ID.js); `--entry` marks the one the
// program starts with, `--dynamic` one that `import()` may evaluate (the
// modules it's asked for, and all they import). `--interface` writes the
// module's interface (interface.ts), only if it changed; `-MF` a make
// depfile: the output depends on ROOT/DEP.jsi, the interface of each
// module it imports. `-g` gives the C `#line`s of the sources
// `<input.js>.map` names if there is one (the TypeScript), else of the
// input. `--split` writes the C as several files, about BYTES of functions
// each, for compilers that can't take a big module in one: <output.c>,
// then <output>.1.c, .2.c and so on
// (cbuild.ts, finishParts, says how they make one object). `--sdk`: the input
// is a driver made with the driver SDK, one module (sdk.ts).
import * as fs from "node:fs";
import * as path from "node:path";
import { lineCol, parse } from "./ast.ts";
import { ARCHS, type Arch, archFromName } from "./arch.ts";
import { CompileError, Compiler } from "./codegen.ts";
import { Locator, parseSourceMap } from "./debug.ts";
import { toText } from "./interface.ts";
import "./stmt.ts";
import "./expr.ts";
import "./asm.ts";
import "./numeric.ts";
import "./typed.ts";
import "./inline.ts";
import "./purity.ts";

const USAGE =
  "usage: jsosc [--arch x86_64|aarch64|riscv64|loongarch64] [-g] [--hot FILE] [--module-id ID [--entry] [--dynamic] [--interface FILE] [-MF FILE]] <input.js> [-o <output.c> [--split BYTES]]\n       jsosc --sdk [-g] <input.js> [-o <output.c>]";

function fail(message: string, code = 1): never {
  process.stderr.write(message + "\n");
  process.exit(code);
}

function main(argv: string[]): void {
  const args = [...argv];
  const take = (flag: string): string | null => {
    const i = args.indexOf(flag);
    if (i < 0) return null;
    if (i + 1 >= args.length) fail(USAGE, 2);
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const flag = (f: string): boolean => {
    const i = args.indexOf(f);
    if (i < 0) return false;
    args.splice(i, 1);
    return true;
  };
  let arch: Arch = "x86_64";
  const archName = take("--arch");
  if (archName !== null) {
    const a = archFromName(archName);
    if (!a) fail(`jsosc: unknown architecture \`${archName}\` (known: ${ARCHS.join(", ")})`, 2);
    arch = a;
  }
  const moduleId = take("--module-id");
  const interfaceFile = take("--interface");
  const depfile = take("-MF");
  const hotFile = take("--hot");
  const output = take("-o");
  const split = take("--split");
  const debug = flag("-g");
  const entry = flag("--entry");
  const dynamic = flag("--dynamic");
  const sdk = flag("--sdk");
  if (sdk && (arch !== "x86_64" || moduleId !== null || hotFile !== null || split !== null)) fail("jsosc: --sdk is x86_64's, and goes with -g and -o only", 2);
  if (moduleId === null && (entry || dynamic || interfaceFile !== null || depfile !== null)) fail("jsosc: --entry, --dynamic, --interface and -MF need --module-id", 2);
  if (split !== null && (output === null || !output.endsWith(".c") || !(Number(split) > 0))) fail("jsosc: --split needs a size in bytes, and -o FILE.c", 2);
  if (args.length !== 1 || args[0].startsWith("-")) fail(USAGE, 2);
  const input = args[0];

  let source: string;
  try {
    source = fs.readFileSync(input, "utf8");
  } catch (e) {
    fail(`jsosc: cannot read ${input}: ${(e as Error).message}`);
  }

  // The parser's errors, early errors included (redeclarations, labels,
  // `break` targets, ...).
  const parsed = parse(input, source);
  if (parsed.errors.length) {
    let out = "";
    for (const d of parsed.errors) {
      if (d.at === null) out += `${input}: error: ${d.message}\n`;
      else {
        const [line, col] = lineCol(source, d.at);
        out += `${input}:${line}:${col}: error: ${d.message}\n`;
      }
    }
    fail(out.trimEnd());
  }

  const compiler = new Compiler(source, parsed.program, arch);
  if (sdk) compiler.forSdk();
  let root = ".";
  if (moduleId !== null) {
    if (!input.endsWith(`${moduleId}.js`)) fail(`jsosc: module ${moduleId} must be in ROOT/${moduleId}.js (got ${input})`, 2);
    const r = input.slice(0, input.length - `${moduleId}.js`.length);
    root = r === "" ? "." : r;
    compiler.asModule(moduleId, entry, root, dynamic);
  }
  // Where the input's offsets came from (its source map's sources, if it
  // has one), for `#line`s and for --hot's names.
  const locate = (): [string[], Locator] => {
    const abs = path.resolve(input);
    const dir = path.dirname(abs);
    const files = [abs];
    const mapPath = `${input}.map`;
    let text: string | null = null;
    try {
      text = fs.readFileSync(mapPath, "utf8");
    } catch {
      text = null;
    }
    if (text === null) return [files, Locator.plain(source)];
    let map;
    try {
      map = parseSourceMap(text);
    } catch (e) {
      fail(`jsosc: ${mapPath}: ${(e as Error).message}`);
    }
    const sourceRoot = map.sourceRoot || dir;
    for (const s of map.sources) files.push(path.resolve(sourceRoot, s));
    return [files, Locator.mapped(source, map, map.sources.map((_, i) => i + 1))];
  };
  if (debug || hotFile !== null) {
    const [files, locator] = locate();
    if (debug) compiler.withDebug(locator, files);
    compiler.withTypes(files, locator);
    if (hotFile !== null) {
      let list: string;
      try {
        list = fs.readFileSync(hotFile, "utf8");
      } catch (e) {
        fail(`jsosc: cannot read ${hotFile}: ${(e as Error).message}`);
      }
      compiler.withHot(list, files, locator);
    }
  }

  let compiled;
  try {
    compiled = compiler.compile();
  } catch (e) {
    if (!(e instanceof CompileError)) throw e;
    if (sdk) {
      // Where it was written: the input is what a bundler made of it.
      const [files, locator] = locate();
      const at = locator.locate(e.at);
      if (at) fail(`${path.relative(".", files[at.file])}:${at.line}:${at.col}: error: ${e.message}`);
    }
    const [line, col] = lineCol(source, e.at);
    fail(`${input}:${line}:${col}: error: ${e.message}`);
  }

  if (interfaceFile !== null) {
    const text = toText(compiled.interface);
    let old: string | null = null;
    try {
      old = fs.readFileSync(interfaceFile, "utf8");
    } catch {
      old = null;
    }
    if (old !== text) {
      fs.writeFileSync(interfaceFile, text);
      // As old as the source it's of: modules that import this one may be
      // compiled already (they read the source), and aren't out of date.
      const { atime, mtime } = fs.statSync(input);
      fs.utimesSync(interfaceFile, atime, mtime);
    }
  }
  if (depfile !== null) {
    const target = output ?? "-";
    const deps = compiled.deps.map((d) => path.join(root, `${d}.jsi`));
    fs.writeFileSync(depfile, `${target}: ${deps.join(" ")}\n`);
  }
  if (split !== null) {
    // FILE.c, then FILE.1.c, FILE.2.c, ...; old ones of a bigger split go.
    const files = compiled.parts(Number(split));
    const name = (i: number) => (i === 0 ? output! : output!.replace(/\.c$/, `.${i}.c`));
    files.forEach((text, i) => fs.writeFileSync(name(i), text));
    for (let i = files.length; fs.existsSync(name(i)); i++) fs.rmSync(name(i));
  } else if (output !== null) fs.writeFileSync(output, compiled.c);
  else process.stdout.write(compiled.c);
}

main(process.argv.slice(2));
