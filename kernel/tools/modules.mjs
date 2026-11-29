// Cuts the kernel into its modules, for jsosc to compile one at a time:
//   node tools/modules.mjs OUT_DIR ARCH PACKAGES_JSON
// esbuild bundles build/js/main.js with every module it reaches as an entry
// point too, and code splitting: so each module's code lands in a chunk of
// its own (an import cycle's modules share one), with esbuild still doing
// what bundling does (resolving packages, CommonJS interop, the injected
// globals, the defines). The chunks are named after the module they hold
// rather than by a hash of their contents, so a change to one module
// changes only the files that import what changed.
//
// Writes OUT_DIR/ID.js for each module (ID: its path without .js; the
// entry is "main"), only when its contents change (make goes by mtimes),
// removes modules that are gone, and writes OUT_DIR.mk with MODULES := IDs.
import esbuild from "esbuild";
import fs from "fs";
import path from "path";

const [outDir, arch, packagesFile] = process.argv.slice(2);
const ENTRY = "build/js/main.js";

const options = {
  bundle: true,
  format: "esm",
  platform: "neutral",
  external: ["jsos:intrinsics"],
  inject: ["build/js/globals.js"],
  define: {
    __JSOS_ARCH__: JSON.stringify(arch),
    __JSOS_PACKAGES__: fs.readFileSync(packagesFile, "utf8").trim(),
    "process.env.NODE_ENV": '"production"',
  },
  mainFields: ["module", "main"],
  logLevel: "warning",
};

// Every module the entry reaches.
const probe = await esbuild.build({ ...options, entryPoints: [ENTRY], write: false, metafile: true });
// (Large defines show up as virtual inputs, "<define:NAME>".)
const inputs = Object.keys(probe.metafile.inputs).filter((f) => !f.startsWith("<"));

const split = await esbuild.build({
  ...options,
  entryPoints: inputs,
  splitting: true,
  outdir: "/split",
  outbase: ".",
  write: false,
  metafile: true,
});

/** "build/js/shell/ui.js" -> "shell/ui", "node_modules/react/index.js" -> "npm/react/index" */
function idOf(input) {
  const noExt = input.replace(/\.[cm]?js$/, "");
  if (noExt.startsWith("build/js/")) return noExt.slice("build/js/".length);
  const i = noExt.lastIndexOf("node_modules/");
  if (i >= 0) return "npm/" + noExt.slice(i + "node_modules/".length);
  return "other/" + noExt.replace(/^(\.\.\/)+/, "");
}

// Output path -> module ID. Chunks hold the code; the entry points other
// than main are only re-exports of chunks, which nothing imports.
const ids = new Map();
const files = new Map(split.outputFiles.map((f) => [f.path, f.text]));
for (const [out, info] of Object.entries(split.metafile.outputs)) {
  const abs = path.resolve(out);
  if (!abs.endsWith(".js")) continue;
  if (info.entryPoint === ENTRY) ids.set(abs, "main");
  else if (!info.entryPoint) {
    const own = Object.keys(info.inputs).filter((f) => !f.startsWith("<"));
    ids.set(abs, own.length ? idOf(own[0]) : "esbuild-runtime");
  }
}

// Rewrite each module's imports to the IDs' paths and write what changed.
const wanted = new Set();
for (const [abs, id] of ids) {
  let text = files.get(abs);
  text = text.replace(/(\bfrom\s*|\bimport\s*)"([^"]+)"/g, (whole, kw, spec) => {
    if (!spec.startsWith(".")) return whole;
    const target = ids.get(path.resolve(path.dirname(abs), spec));
    if (target === undefined) throw new Error(`${id}: imports ${spec}, which isn't a module`);
    let rel = path.relative(path.dirname(id), target);
    if (!rel.startsWith(".")) rel = "./" + rel;
    return `${kw}"${rel}.js"`;
  });
  const file = path.join(outDir, id + ".js");
  wanted.add(path.resolve(file));
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

// Remove what's gone (and its compiled files: make would keep them).
function prune(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) prune(p);
    else if (p.endsWith(".js") && !wanted.has(path.resolve(p))) {
      for (const ext of [".js", ".ll", ".o", ".jsi", ".d"]) fs.rmSync(p.replace(/\.js$/, ext), { force: true });
    }
  }
}
prune(outDir);

const mk = `MODULES := ${[...ids.values()].sort().join(" ")}\n`;
const mkFile = outDir.replace(/\/$/, "") + ".mk";
if (!fs.existsSync(mkFile) || fs.readFileSync(mkFile, "utf8") !== mk) fs.writeFileSync(mkFile, mk);
