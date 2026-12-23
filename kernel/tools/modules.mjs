// Cuts the kernel into its modules, for jsosc to compile one at a time:
//   node tools/modules.mjs OUT_DIR ARCH PACKAGES_JSON JS_DIR
// JS_DIR is what tsc made of src/ (GNUmakefile: obj-js). esbuild
// bundles JS_DIR/main.js with every module it reaches as an entry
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
// Writes OUT_DIR/ID.js for each module (ID: its path without .js; the
// entry is "main"), only when its contents change (make goes by mtimes),
// removes modules that are gone, and writes OUT_DIR.mk with MODULES := IDs.
//
// Each module's source map goes next to it (ID.js.map), through tsc's to
// the TypeScript: jsosc -g reads it for the debug information's lines. Its
// sources are relative to the kernel's directory (its sourceRoot). Nothing
// here moves code from one line to another, so the lines stay right.
import esbuild from "esbuild";
import fs from "fs";
import path from "path";

const [outDir, arch, packagesFile, jsDir] = process.argv.slice(2);
const JS = path.normalize(jsDir) + "/";
const ENTRY = JS + "main.js";

const options = {
  bundle: true,
  format: "esm",
  platform: "neutral",
  external: ["jsos:intrinsics"],
  inject: [JS + "globals.js"],
  define: {
    __JSOS_ARCH__: JSON.stringify(arch),
    __JSOS_USER_ARCH__: JSON.stringify(arch),
    __JSOS_PACKAGES__: fs.readFileSync(packagesFile, "utf8").trim(),
    "process.env.NODE_ENV": '"production"',
  },
  mainFields: ["module", "main"],
  preserveSymlinks: true,
  // The kernel's "@/x" imports (tsconfig.json's paths) are of JS_DIR/x.
  alias: { "@": "./" + JS.slice(0, -1) },
  logLevel: "warning",
};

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
    build.onLoad({ filter: new RegExp(`${escape(JS)}.*\\.js$`) }, (args) => {
      const text = fs.readFileSync(args.path, "utf8");
      const file = path.relative(".", args.path);
      let contents = text.replace(
        WORKER,
        (_, _q, spec) =>
          `new Worker(${JSON.stringify(idOf(workerFile(file, spec)))}`,
      );
      if (file !== ENTRY && entries.includes(file)) {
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
let inputs;
for (;;) {
  const probe = await esbuild.build({
    ...options,
    entryPoints: entries,
    outdir: "/probe",
    write: false,
    metafile: true,
  });
  // (Large defines show up as virtual inputs, "<define:NAME>".)
  inputs = Object.keys(probe.metafile.inputs).filter((f) => !f.startsWith("<"));
  const found = new Set();
  for (const f of inputs) {
    if (!f.startsWith(JS)) continue;
    for (const m of fs.readFileSync(f, "utf8").matchAll(WORKER))
      found.add(workerFile(f, m[2]));
  }
  const added = [...found].filter((w) => !entries.includes(w));
  if (!added.length) break;
  entries.push(...added);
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

/** "JS_DIR/shell/ui.js" -> "shell/ui", "node_modules/react/index.js" -> "npm/react/index" */
function idOf(input) {
  const noExt = input.replace(/\.[cm]?js$/, "");
  if (noExt.startsWith(JS)) return noExt.slice(JS.length);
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
    entries.includes(info.entryPoint) &&
    !taken.has(idOf(info.entryPoint))
  )
    ids.set(path.resolve(out), idOf(info.entryPoint));
}

// Rewrite each module's imports to the IDs' paths and write what changed.
const wanted = new Set();
for (const [abs, id] of ids) {
  let text = files.get(abs);
  text = text.replace(
    /(\bfrom\s*|\bimport\s*)"([^"]+)"/g,
    (whole, kw, spec) => {
      if (!spec.startsWith(".")) return whole;
      const target = ids.get(path.resolve(path.dirname(abs), spec));
      if (target === undefined)
        throw new Error(`${id}: imports ${spec}, which isn't a module`);
      let rel = path.relative(path.dirname(id), target);
      if (!rel.startsWith(".")) rel = "./" + rel;
      return `${kw}"${rel}.js"`;
    },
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

const mk = `MODULES := ${[...ids.values()].sort().join(" ")}\n`;
const mkFile = outDir.replace(/\/$/, "") + ".mk";
if (!fs.existsSync(mkFile) || fs.readFileSync(mkFile, "utf8") !== mk)
  fs.writeFileSync(mkFile, mk);
