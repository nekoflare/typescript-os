// Cuts the kernel into its modules, for jsosc to compile one at a time:
//   node tools/modules.mjs OUT_DIR ARCH PACKAGES_JSON JS_DIR
// JS_DIR is what tsc made of the repository's sources (GNUmakefile: obj-js),
// src/'s in its kernel/src/. esbuild bundles main.js there with every module it reaches as an entry
// point too, and code splitting: so each module's code lands in a chunk of
// its own (an import cycle's modules share one), with esbuild still doing
// what bundling does (resolving packages, CommonJS interop, the injected
// globals, the defines). The chunks are named after the module they hold
// rather than by a hash of their contents, so a change to one module
// changes only the files that import what changed.
//
// What a chunk evaluates before itself is what the module's source imports,
// in that order. (esbuild has it say only what it uses names of, and leaves
// the rest to a list of everything in each entry point, which would change
// with whatever module anywhere comes or goes. The order of what's left is
// that of all entry points, too: it's put in the order of the paths, `tidied`.)
//
// Workers: `new Worker(new URL("./w.js", import.meta.url), ...)` (the
// URL's string a literal, relative to the file; ".ts" means the ".js" tsc
// made of it) makes w.js an entry point too, and becomes
// `new Worker("ID", ...)`, its module ID, which the runtime starts an agent
// with (globals.ts Worker, agentSpawn). A worker's entry imports globals.js
// first, whatever it references: that gives it its event loop.
//
// Libraries: what libraries.json lists that's in files for ARCH, which the
// kernel loads while it runs: drivers (/boot/drivers, drivers.mjs), whose
// entries nothing in the kernel may import, but for a `new Worker` of one,
// and DLLs (/System32, system32.mjs), whose modules are imported as any
// others. A library has besides the modules only it needs; what the kernel
// needs too, or another library, is the kernel's (graph.mjs).
//
// A DLL's module that something outside the DLL imports is bound late
// (compiler/src/late.ts): the last line of an importer says which of its
// imports are, that of the module which of its exports they use, and the
// kernel has these exports' variables, and a record of the module, in
// OUT_DIR/../late.c. The kernel's first stage, which brings the root up, may
// import nothing of a DLL.
//
// `import("./x")` (a literal) stays one, of the ID of a module that exports
// what x does: x's own output, or, where other modules share x's chunk
// (whose exports are as esbuild names them), its entry point, which only
// exports them again and is `import/ID`. What import() can evaluate, those
// and all they import, is DYNAMIC_MODULES, which jsosc compiles with
// --dynamic.
//
// Writes OUT_DIR/ID.js for each module (ID: its path without .js, in src/, or
// drivers/NAME/FILE; the entry is "main"), only when its contents change (make goes by mtimes),
// removes modules that are gone, and writes OUT_DIR.mk with MODULES := IDs,
// the kernel's; DYNAMIC_MODULES := those of all that import() can evaluate;
// LIBRARIES := their files' paths in bin-ARCH/ (drivers/NAME.sys,
// System32/NAME.dll), and for each LIBRARY_PATH := IDs, its
// modules, and LIBRARY_IMPORTS_PATH := IDs, the kernel's that they import.
// Those modules' exports are in OUT_DIR/../exports.list, a line for each: its
// ID, and its exports' names (libraries.mjs has the kernel export them all,
// so that a library may use another without the kernel being linked again).
// OUT_DIR/../libraries/PATH.list is a library's modules, a line each: it's
// linked again when these change.
//
// Each module's source map goes next to it (ID.js.map), through tsc's to
// the TypeScript: jsosc -g reads it for the debug information's lines. Its
// sources are relative to the kernel's directory (its sourceRoot). The code
// stays on its lines, but for those taken out before it, which the map is told.
import esbuild from "esbuild";
import fs from "fs";
import path from "path";
import { linksLine, programSide } from "../../compiler/src/late.ts";
import { eagerUses, firstChain, moduleGraph } from "./graph.mjs";
import { SYSTEM32, listedDlls } from "./system32.mjs";

const [outDir, arch, packagesFile, jsDir] = process.argv.slice(2);

const packages = fs.readFileSync(packagesFile, "utf8").trim();
const graph = await moduleGraph(jsDir, arch, packages, listedDlls(arch));
const { options, inputs, importsOf, idOf } = graph;
const { entries, libraryEntries, libraries: LIBRARIES } = graph;
const ENTRY = graph.entry;

// What the first stage may not have.
for (const [f] of graph.first) {
  const l = graph.libraryOf.get(f);
  if (l !== undefined)
    throw new Error(
      `the kernel's first stage, which brings the root up, needs ${idOf(f)}, which is in ${l.file}: ${firstChain(graph, f).join(" > ")}`,
    );
}
for (const l of LIBRARIES)
  if (l.dll?.used)
    for (const [by, f] of eagerUses(graph, l))
      throw new Error(
        `${l.file} is loaded when it's used, but ${idOf(by)} imports ${idOf(f)} otherwise than by import()`,
      );

const split = await esbuild.build({
  ...options,
  entryPoints: inputs,
  sourcemap: "external",
  sourcesContent: false,
  splitting: true,
  outdir: "/split",
  outbase: ".",
  write: false,
  metafile: true,
});

// Output path -> module ID. Chunks hold the code; the entry points other
// than main are only re-exports of chunks, which nothing imports, except a
// worker's when nothing else imports it: its code is in its entry's output.
const ids = new Map();
const files = new Map(split.outputFiles.map((f) => [f.path, f.text]));
const outputs = Object.entries(split.metafile.outputs).filter(([out]) =>
  out.endsWith(".js"),
);
for (const [out, info] of outputs) {
  const abs = path.resolve(out);
  if (info.entryPoint === ENTRY) ids.set(abs, "main");
  else if (!info.entryPoint) {
    const own = Object.keys(info.inputs).filter((f) => !f.startsWith("<"));
    ids.set(abs, own.length ? idOf(own[0]) : "esbuild-runtime");
  }
}
const taken = new Set(ids.values());
for (const [out, info] of outputs) {
  if (
    info.entryPoint &&
    info.entryPoint !== ENTRY &&
    (entries.includes(info.entryPoint) ||
      libraryEntries.includes(info.entryPoint)) &&
    !taken.has(idOf(info.entryPoint))
  )
    ids.set(path.resolve(out), idOf(info.entryPoint));
}

// The entry points of what's imported by import() (not workers', done).
const importedOutputs = new Set(
  outputs.flatMap(([, info]) =>
    info.imports
      .filter((i) => i.kind === "dynamic-import" && !i.external)
      .map((i) => path.resolve(i.path)),
  ),
);
for (const [out, info] of outputs) {
  const abs = path.resolve(out);
  if (!importedOutputs.has(abs) || ids.has(abs)) continue;
  const id = idOf(info.entryPoint);
  ids.set(abs, taken.has(id) ? "import/" + id : id);
}

// Which module's output has each input's code, and the library each module
// is in; the kernel's have none.
const outputOf = new Map();
const libraryOf = new Map();
for (const [out, info] of outputs) {
  const id = ids.get(path.resolve(out));
  if (id === undefined) continue;
  const own = Object.keys(info.inputs).filter((f) => !f.startsWith("<"));
  for (const f of own)
    if (!outputOf.has(f) || info.inputs[f].bytesInOutput > 0)
      outputOf.set(f, id);
  // (An entry point that only exports a chunk's again goes with its module.)
  const from = own.length ? own : [info.entryPoint].filter(Boolean);
  const [l, ...others] = new Set(from.map((f) => graph.libraryOf.get(f)));
  if (others.length)
    throw new Error(
      `modules that import each other in a circle are compiled as one, and these are in different libraries: ${from
        .map((f) => `${idOf(f)} (${graph.libraryOf.get(f)?.file ?? "kernel"})`)
        .join(", ")}`,
    );
  if (l !== undefined) libraryOf.set(id, l);
}

/** The modules that have the code of what `f` imports, in that order; through those that have none (which only export others' again). */
function evaluatedBy(f, seen = new Set()) {
  if (seen.has(f)) return [];
  seen.add(f);
  return importsOf(f)
    .filter((i) => i.kind !== "dynamic-import")
    .flatMap((i) => outputOf.get(i.path) ?? evaluatedBy(i.path, seen));
}

// What import() can evaluate: those, and what they import; and all there is
// in libraries.
const dynamic = new Set();
const evaluates = (abs) => {
  if (!ids.has(abs) || dynamic.has(ids.get(abs))) return;
  dynamic.add(ids.get(abs));
  for (const i of split.metafile.outputs[path.relative(".", abs)].imports)
    if (!i.external && i.kind === "import-statement")
      evaluates(path.resolve(i.path));
};
importedOutputs.forEach(evaluates);
for (const id of libraryOf.keys()) dynamic.add(id);

// Each module's imports, by the IDs' paths, and what's late of them.
const NAMED = /\bimport\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g;
const infoOf = new Map(outputs.map(([out, info]) => [path.resolve(out), info]));
const links = new Map(
  [...ids.values()].map((id) => [id, { late: new Set(), outward: new Set() }]),
);
const imports = new Map();
const texts = new Map();
/**
 * A chunk whose imports of others, which come first (esbuild's, not the
 * source's: no line of theirs is in the map), are in the order of what `pathOf`
 * says, without those that only have something evaluated; and how many lines
 * that took out.
 */
function tidied(text, pathOf) {
  const statement = /import\s*(?:\{[^}]*\}\s*from\s*)?"(\.[^"]*)";\n/y;
  const kept = [];
  let end = 0;
  let lines = 0;
  for (let m; (m = statement.exec(text)) !== null; end = statement.lastIndex)
    if (m[0].startsWith('import "')) lines++;
    else kept.push([pathOf(m[1]), m[0]]);
  kept.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return [kept.map(([, s]) => s).join("") + text.slice(end), lines];
}
for (const [abs, id] of ids) {
  const own = libraryOf.get(id);
  const needed = new Set();
  imports.set(id, needed);
  const needs = (target) => {
    needed.add(target);
    const owner = libraryOf.get(target);
    if (owner === undefined || owner === own) return false;
    if (owner.dll === null)
      throw new Error(`${id}: imports ${target}, driver ${owner.name}'s`);
    links.get(id).late.add(target);
    return true;
  };
  const targetOf = (spec) => {
    const target = ids.get(path.resolve(path.dirname(abs), spec));
    if (target === undefined)
      throw new Error(`${id}: imports ${spec}, which isn't a module`);
    return target;
  };
  const byPath = (target) => {
    const rel = path.relative(path.dirname(id), target);
    return `"${rel.startsWith(".") ? "" : "./"}${rel}.js"`;
  };
  let [text, dropped] = tidied(files.get(abs), targetOf);
  for (const [, names, spec] of text.matchAll(NAMED)) {
    if (!spec.startsWith(".")) continue;
    const target = targetOf(spec);
    if (needs(target))
      for (const n of names.split(",").map((n) => n.trim()))
        if (n) links.get(target).outward.add(n.split(/\s+as\s+/)[0]);
  }
  text = text.replace(
    /(\bfrom\s*|\bimport\s*\(\s*)"(\.[^"]+)"/g,
    (_, kw, spec) => {
      const target = targetOf(spec);
      needs(target);
      return kw + byPath(target);
    },
  );
  // The entry point of a CommonJS module, which jsosc has no syntax for.
  text = text.replace(
    /^export default (require_\w+\(\));$/m,
    (_, call) => `var cjs = ${call}; export { cjs as default };`,
  );
  const { inputs: held, entryPoint } = infoOf.get(abs);
  const sources = Object.keys(held).filter((f) => outputOf.get(f) === id);
  const before = sources.length
    ? sources.flatMap((f) => evaluatedBy(f))
    : entryPoint !== undefined
      ? [outputOf.get(entryPoint) ?? evaluatedBy(entryPoint)].flat()
      : [];
  const evaluated = [...new Set(before)].filter((d) => d !== id);
  evaluated.forEach(needs);
  // (On the first line, as ever.)
  texts.set(id, [
    abs,
    evaluated.map((d) => `import ${byPath(d)}; `).join("") + text,
    dropped,
  ]);
}

const wanted = new Set();
for (const [id, [abs, text, dropped]] of texts) {
  const { late, outward } = links.get(id);
  const file = path.join(outDir, id + ".js");
  wanted.add(path.resolve(file));
  const line = linksLine({ late: [...late], outward: [...outward] });
  writeIfChanged(
    file,
    line && !text.endsWith("\n") ? `${text}\n${line}` : text + line,
  );
  writeIfChanged(file + ".map", sourceMap(abs + ".map", dropped));
}

const isLate = new Set([...links.values()].flatMap((l) => [...l.late]));
writeIfChanged(
  path.join(outDir, "../late.c"),
  `// By tools/modules.mjs: what the kernel has of its libraries' modules (compiler/src/late.ts).\n${programSide(
    [...isLate].map((id) => ({
      id,
      file: `${SYSTEM32}/${libraryOf.get(id).name}.dll`,
      outward: [...links.get(id).outward],
    })),
  )}`,
);

function writeIfChanged(file, text) {
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

/** esbuild's map for an output (at /split/PATH), its sources relative to the kernel's directory, without its first `dropped` lines. */
function sourceMap(out, dropped) {
  const text = files.get(out);
  if (text === undefined)
    return JSON.stringify({ version: 3, sources: [], mappings: "" });
  const map = JSON.parse(text);
  map.sources = map.sources.map((s) =>
    path.relative(".", path.resolve(path.dirname(out), s)),
  );
  map.sourceRoot = path.resolve(".");
  if (!/^;*$/.test(map.mappings.slice(0, dropped)))
    throw new Error(`${out}: a line that was taken out is in it`);
  map.mappings = map.mappings.slice(dropped);
  return JSON.stringify(map);
}

// Remove what's gone (and its compiled files: make would keep them).
function prune(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) prune(p);
    else if (p.endsWith(".js") && !wanted.has(path.resolve(p))) {
      for (const ext of [
        ".js",
        ".js.map",
        ".c",
        ".jsi",
        ".jsd",
        ".c.o",
        ".c.d",
      ])
        fs.rmSync(p.replace(/\.js$/, ext), { force: true });
    }
  }
}
prune(outDir);

// Depfiles naming a module that's gone would have make look for it: drop
// them, and their modules' C, so that those are compiled again, which
// writes new ones.
function pruneDeps(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) pruneDeps(p);
    else if (p.endsWith(".jsd")) {
      const deps = fs
        .readFileSync(p, "utf8")
        .split(/\s+/)
        .filter((d) => d.endsWith(".jsi"));
      if (
        deps.some((d) => !wanted.has(path.resolve(d.replace(/\.jsi$/, ".js"))))
      ) {
        fs.rmSync(p);
        fs.rmSync(p.replace(/\.jsd$/, ".c"), { force: true });
      }
    }
  }
}
if (fs.existsSync(outDir)) pruneDeps(outDir);

const all = [...ids.values()].sort();
const inLibrary = (l) => all.filter((id) => libraryOf.get(id) === l);
let mk = `MODULES := ${inLibrary(undefined).join(" ")}\n`;
mk += `DYNAMIC_MODULES := ${[...dynamic].sort().join(" ")}\n`;
mk += `LIBRARIES := ${LIBRARIES.map((l) => l.file).join(" ")}\n`;
const exporting = new Set();
for (const l of LIBRARIES) {
  const own = inLibrary(l);
  const others = new Set(own.flatMap((id) => [...imports.get(id)]));
  const theirs = [...others].filter((id) => !libraryOf.has(id)).sort();
  theirs.forEach((id) => exporting.add(id));
  mk += `LIBRARY_${l.file} := ${own.join(" ")}\n`;
  mk += `LIBRARY_IMPORTS_${l.file} := ${theirs.join(" ")}\n`;
  writeIfChanged(
    path.join(outDir, `../libraries/${l.file}.list`),
    own.map((id) => `${id}\n`).join(""),
  );
}
const exportsOf = new Map(
  [...ids].map(([abs, id]) => [id, infoOf.get(abs).exports]),
);
writeIfChanged(
  path.join(outDir, "../exports.list"),
  [...exporting]
    .sort()
    .map((id) => `${[id, ...exportsOf.get(id)].join(" ")}\n`)
    .join(""),
);
const mkFile = outDir.replace(/\/$/, "") + ".mk";

// A module that import() can evaluate now, or no longer, is compiled again.
const before = fs.existsSync(mkFile)
  ? (
      /^DYNAMIC_MODULES := (.*)$/m.exec(fs.readFileSync(mkFile, "utf8"))?.[1] ??
      ""
    )
      .split(" ")
      .filter(Boolean)
  : [];
for (const id of new Set([...before, ...dynamic]))
  if (!before.includes(id) || !dynamic.has(id))
    fs.rmSync(path.join(outDir, id + ".c"), { force: true });
if (!fs.existsSync(mkFile) || fs.readFileSync(mkFile, "utf8") !== mk)
  fs.writeFileSync(mkFile, mk);
