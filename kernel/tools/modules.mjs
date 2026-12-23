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
// Workers: `new Worker(new URL("./w.js", import.meta.url), ...)` (the
// URL's string a literal, relative to the file; ".ts" means the ".js" tsc
// made of it) makes w.js an entry point too, and becomes
// `new Worker("ID", ...)`, its module ID, which the runtime starts an agent
// with (globals.ts Worker, agentSpawn). A worker's entry imports globals.js
// first, whatever it references: that gives it its event loop.
//
// Libraries: the drivers libraries.json lists that are files for ARCH, which
// the kernel loads while it runs (/boot/drivers); the others it lists are put
// in the kernel (drivers.mjs, both). A library has the modules only it needs; what
// the kernel needs too, or another library, is the kernel's. Nothing in the
// kernel may need an entry itself: a `new Worker` of one doesn't count.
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
// LIBRARIES := NAMES, and for each LIBRARY_NAME := IDs, its
// modules, and LIBRARY_IMPORTS_NAME := IDs, the kernel's that they import
// names from.
//
// Each module's source map goes next to it (ID.js.map), through tsc's to
// the TypeScript: jsosc -g reads it for the debug information's lines. Its
// sources are relative to the kernel's directory (its sourceRoot). Nothing
// here moves code from one line to another, so the lines stay right.
import esbuild from "esbuild";
import fs from "fs";
import path from "path";
import { bundleOptions, kernelDir } from "./bundle.mjs";
import { builtInModules, listedDrivers } from "./drivers.mjs";

const [outDir, arch, packagesFile, jsDir] = process.argv.slice(2);
const ALL = path.join(jsDir, "/");
const JS = kernelDir(jsDir) + "/";
const ENTRY = JS + "main.js";
const LIBRARIES = listedDrivers(arch)
  .filter((d) => d.file)
  .map(({ name, main }) => ({
    name,
    entry: `${ALL}${main}.js`,
    modules: [],
  }));
const libraryEntries = LIBRARIES.map((l) => l.entry);

const packages = fs.readFileSync(packagesFile, "utf8").trim();
const options = bundleOptions(jsDir, arch, packages);

const builtIn = await builtInModules(jsDir, arch);
/** What a file of tsc's is, or what's in its place. */
const textOf = (file) => builtIn.get(file) ?? fs.readFileSync(file, "utf8");

/** A string as it reads in a regular expression. */
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

const WORKER =
  /new\s+Worker\s*\(\s*new\s+URL\s*\(\s*(["'])([^"'\n]+)\1\s*,\s*import\.meta\.url\s*\)/g;

/** The worker entry a `new URL(spec, import.meta.url)` in `file` names (a path like the inputs'). */
function workerFile(file, spec) {
  if (!spec.startsWith("."))
    throw new Error(`${file}: a worker's URL must be relative: ${spec}`);
  const p = path
    .relative(".", path.resolve(path.dirname(file), spec))
    .replace(/\.ts$/, ".js");
  if (!fs.existsSync(p))
    throw new Error(`${file}: no worker module ${spec} (${p})`);
  return p;
}

// Rewrites the URLs to module IDs as esbuild loads the kernel's files.
const workers = {
  name: "workers",
  setup(build) {
    build.onLoad({ filter: new RegExp(`${escape(ALL)}.*\\.js$`) }, (args) => {
      const file = path.relative(".", args.path);
      let contents = textOf(file).replace(
        WORKER,
        (_, _q, spec) =>
          `new Worker(${JSON.stringify(idOf(workerFile(file, spec)))}`,
      );
      if (
        file !== ENTRY &&
        (entries.includes(file) || libraryEntries.includes(file))
      ) {
        let rel = path.relative(path.dirname(file), JS + "globals.js");
        if (!rel.startsWith(".")) rel = "./" + rel;
        // (On the first line, which keeps the lines tsc's source map has.)
        contents = `import ${JSON.stringify(rel)}; ` + contents;
      }
      return { contents, loader: "js" };
    });
  },
};
options.plugins = [workers];

// Every module the entry reaches, and the workers' entries, and what they reach.
const entries = [ENTRY];
let graph;
let inputs;
/** What these entries reach. (Large defines show up as virtual inputs, "<define:NAME>".) */
async function reach(entryPoints) {
  const probe = await esbuild.build({
    ...options,
    entryPoints,
    outdir: "/probe",
    write: false,
    metafile: true,
  });
  graph = probe.metafile.inputs;
  return Object.keys(graph).filter((f) => !f.startsWith("<"));
}
for (;;) {
  inputs = await reach(entries);
  const found = new Set();
  for (const f of inputs) {
    if (!f.startsWith(ALL)) continue;
    for (const m of textOf(f).matchAll(WORKER)) found.add(workerFile(f, m[2]));
  }
  const added = [...found].filter(
    (w) => !entries.includes(w) && !libraryEntries.includes(w),
  );
  if (!added.length) break;
  entries.push(...added);
}

// The libraries' modules: what one of them needs and nothing else does.
const kernelInputs = new Set(inputs);
if (LIBRARIES.length) {
  for (const l of LIBRARIES)
    if (kernelInputs.has(l.entry))
      throw new Error(
        `${l.entry} is a library's (libraries.json), but the kernel imports it`,
      );
  inputs = await reach([...entries, ...libraryEntries]);
  const users = new Map();
  for (const l of LIBRARIES) {
    const seen = new Set();
    const visit = (f) => {
      if (seen.has(f) || kernelInputs.has(f) || graph[f] === undefined) return;
      seen.add(f);
      users.set(f, [...(users.get(f) ?? []), l]);
      for (const i of graph[f].imports) if (!i.external) visit(i.path);
    };
    visit(l.entry);
  }
  for (const [f, by] of users) {
    if (f.startsWith("<")) continue;
    if (by.length > 1) kernelInputs.add(f);
    else by[0].modules.push(f);
  }
}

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

/** "JS_DIR/kernel/src/shell/ui.js" -> "shell/ui", "JS_DIR/drivers/ftdi/main.js" -> "drivers/ftdi/main", "node_modules/react/index.js" -> "npm/react/index" */
function idOf(input) {
  const noExt = input.replace(/\.[cm]?js$/, "");
  if (noExt.startsWith(JS)) return noExt.slice(JS.length);
  if (noExt.startsWith(ALL)) return noExt.slice(ALL.length);
  const i = noExt.lastIndexOf("node_modules/");
  if (i >= 0) return "npm/" + noExt.slice(i + "node_modules/".length);
  return "other/" + noExt.replace(/^(\.\.\/)+/, "");
}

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

// The library each module is in; the kernel's have none.
const libraryOf = new Map();
for (const l of LIBRARIES) {
  const own = new Set(l.modules);
  for (const [out, info] of outputs) {
    const id = ids.get(path.resolve(out));
    const from = [info.entryPoint, ...Object.keys(info.inputs)];
    if (id !== undefined && from.some((f) => own.has(f))) libraryOf.set(id, l);
  }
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

// Rewrite each module's imports to the IDs' paths and write what changed.
const wanted = new Set();
const imports = new Map();
for (const [abs, id] of ids) {
  const imported = [];
  imports.set(id, imported);
  let text = files.get(abs);
  text = text.replace(
    /(\bfrom\s*|\bimport\s*|\bimport\s*\(\s*)"([^"]+)"/g,
    (whole, kw, spec) => {
      if (!spec.startsWith(".")) return whole;
      const target = ids.get(path.resolve(path.dirname(abs), spec));
      if (target === undefined)
        throw new Error(`${id}: imports ${spec}, which isn't a module`);
      const owner = libraryOf.get(target);
      if (owner !== undefined && owner !== libraryOf.get(id))
        throw new Error(`${id}: imports ${target}, library ${owner.name}'s`);
      if (kw.startsWith("from")) imported.push(target);
      let rel = path.relative(path.dirname(id), target);
      if (!rel.startsWith(".")) rel = "./" + rel;
      return `${kw}"${rel}.js"`;
    },
  );
  // The entry point of a CommonJS module, which jsosc has no syntax for.
  text = text.replace(
    /^export default (require_\w+\(\));$/m,
    (_, call) => `var cjs = ${call}; export { cjs as default };`,
  );
  const file = path.join(outDir, id + ".js");
  wanted.add(path.resolve(file));
  writeIfChanged(file, text);
  writeIfChanged(file + ".map", sourceMap(abs + ".map"));
}

function writeIfChanged(file, text) {
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

/** esbuild's map for an output (at /split/PATH), its sources relative to the kernel's directory. */
function sourceMap(out) {
  const text = files.get(out);
  if (text === undefined)
    return JSON.stringify({ version: 3, sources: [], mappings: "" });
  const map = JSON.parse(text);
  map.sources = map.sources.map((s) =>
    path.relative(".", path.resolve(path.dirname(out), s)),
  );
  map.sourceRoot = path.resolve(".");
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
mk += `LIBRARIES := ${LIBRARIES.map((l) => l.name).join(" ")}\n`;
for (const l of LIBRARIES) {
  const own = inLibrary(l);
  const others = new Set(own.flatMap((id) => imports.get(id)));
  mk += `LIBRARY_${l.name} := ${own.join(" ")}\n`;
  mk += `LIBRARY_IMPORTS_${l.name} := ${[...others]
    .filter((id) => !libraryOf.has(id))
    .sort()
    .join(" ")}\n`;
}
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
