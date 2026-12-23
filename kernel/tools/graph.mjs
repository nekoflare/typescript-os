// The kernel's modules, as esbuild finds them: what imports what, which are
// agents' entries, which reach the disk (the first stage), and which library
// each is in. For modules.mjs, which cuts the kernel up by it, and dlls.mjs,
// which says what's in a DLL's way.
import esbuild from "esbuild";
import fs from "fs";
import path from "path";
import { bundleOptions, kernelDir } from "./bundle.mjs";
import { builtInModules, listedDrivers } from "./drivers.mjs";
import { listedIn } from "./system32.mjs";

/** A string as it reads in a regular expression. */
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

const WORKER =
  /new\s+Worker\s*\(\s*new\s+URL\s*\(\s*(["'])([^"'\n]+)\1\s*,\s*import\.meta\.url\s*\)/g;

/** Imports that are evaluated with the module that has them (not import()'s). */
const isStatic = (i) => !i.external && i.kind !== "dynamic-import";

/**
 * The graph for `arch` of what tsc made in `jsDir`, with `dlls`
 * (system32.mjs) taken out of the kernel; `packages`: bundle.mjs.
 *
 * - `options`: esbuild's, which have workers' URLs replaced by module IDs;
 * - `inputs`: the files there are; `importsOf(f)`: esbuild's records of what one imports;
 * - `entry`, `entries`: main's file, and those of all agents that are the kernel's;
 * - `idOf(f)`: a module's ID;
 * - `libraries`: {name, file (its path in bin-ARCH/), entry (a driver's), dll, modules (its files)};
 * - `libraryOf`: file -> its library (the kernel's have none);
 * - `first`: file -> what brought it into the first stage (null: main).
 */
export async function moduleGraph(jsDir, arch, packages, dlls) {
  const ALL = path.join(jsDir, "/");
  const JS = kernelDir(jsDir) + "/";
  const entry = JS + "main.js";
  const libraries = [
    ...listedDrivers(arch)
      .filter((d) => d.file)
      .map(({ name, main }) => ({
        name,
        file: `drivers/${name}.sys`,
        entry: `${ALL}${main}.js`,
        dll: null,
        modules: [],
      })),
    ...dlls.map((dll) => ({
      name: dll.name,
      file: `System32/${dll.name}.dll`,
      entry: null,
      dll,
      modules: [],
    })),
  ];
  const libraryEntries = libraries.flatMap((l) => l.entry ?? []);
  const entries = [entry];
  const options = bundleOptions(jsDir, arch, packages);

  /** "JS_DIR/kernel/src/shell/ui.js" -> "shell/ui", "JS_DIR/drivers/ftdi/main.js" -> "drivers/ftdi/main", "node_modules/react/index.js" -> "npm/react/index" */
  const idOf = (input) => {
    const noExt = input.replace(/\.[cm]?js$/, "");
    if (noExt.startsWith(JS)) return noExt.slice(JS.length);
    if (noExt.startsWith(ALL)) return noExt.slice(ALL.length);
    const i = noExt.lastIndexOf("node_modules/");
    if (i >= 0) return "npm/" + noExt.slice(i + "node_modules/".length);
    return "other/" + noExt.replace(/^(\.\.\/)+/, "");
  };

  const builtIn = await builtInModules(jsDir, arch);
  /** What a file of tsc's is, or what's in its place. */
  const textOf = (file) => builtIn.get(file) ?? fs.readFileSync(file, "utf8");

  /** The worker entry a `new URL(spec, import.meta.url)` in `file` names (a path like the inputs'). */
  const workerFile = (file, spec) => {
    if (!spec.startsWith("."))
      throw new Error(`${file}: a worker's URL must be relative: ${spec}`);
    const p = path
      .relative(".", path.resolve(path.dirname(file), spec))
      .replace(/\.ts$/, ".js");
    if (!fs.existsSync(p))
      throw new Error(`${file}: no worker module ${spec} (${p})`);
    return p;
  };
  const workersIn = (f) =>
    f.startsWith(ALL)
      ? [...textOf(f).matchAll(WORKER)].map((m) => workerFile(f, m[2]))
      : [];

  // Rewrites the URLs to module IDs as esbuild loads the kernel's files.
  options.plugins = [
    {
      name: "workers",
      setup(build) {
        build.onLoad(
          { filter: new RegExp(`${escape(ALL)}.*\\.js$`) },
          (args) => {
            const file = path.relative(".", args.path);
            let contents = textOf(file).replace(
              WORKER,
              (_, _q, spec) =>
                `new Worker(${JSON.stringify(idOf(workerFile(file, spec)))}`,
            );
            if (
              file !== entry &&
              (entries.includes(file) || libraryEntries.includes(file))
            ) {
              let rel = path.relative(path.dirname(file), JS + "globals.js");
              if (!rel.startsWith(".")) rel = "./" + rel;
              // (On the first line, which keeps the lines tsc's source map has.)
              contents = `import ${JSON.stringify(rel)}; ` + contents;
            }
            return { contents, loader: "js" };
          },
        );
      },
    },
  ];

  let graph;
  /** What these entries reach. (Large defines show up as virtual inputs, "<define:NAME>".) */
  const reach = async (entryPoints) => {
    const probe = await esbuild.build({
      ...options,
      entryPoints,
      outdir: "/probe",
      write: false,
      metafile: true,
    });
    graph = probe.metafile.inputs;
    return Object.keys(graph).filter((f) => !f.startsWith("<"));
  };
  // Every module the entry reaches, and the workers' entries, and what they reach.
  let inputs;
  for (;;) {
    inputs = await reach(entries);
    const added = [...new Set(inputs.flatMap(workersIn))].filter(
      (w) => !entries.includes(w) && !libraryEntries.includes(w),
    );
    if (!added.length) break;
    entries.push(...added);
  }
  for (const e of libraryEntries)
    if (inputs.includes(e))
      throw new Error(
        `${e} is a library's (libraries.json), but the kernel imports it`,
      );
  if (libraryEntries.length)
    inputs = await reach([...entries, ...libraryEntries]);

  const importsOf = (f) =>
    (graph[f]?.imports ?? []).filter(
      (i) => !i.external && !i.path.startsWith("<"),
    );

  // Whose each module is: a driver's entry its own, those a DLL lists the
  // DLL's; of the rest, what the kernel's entries reach without going
  // through a library, or several libraries do, the kernel's.
  const libraryOf = new Map();
  const byName = new Map(libraries.map((l) => [l.dll ?? l.name, l]));
  for (const l of libraries) if (l.entry !== null) libraryOf.set(l.entry, l);
  for (const f of inputs) {
    const d = listedIn(dlls, idOf(f));
    if (d !== null) libraryOf.set(f, byName.get(d));
  }
  for (const l of libraries)
    if (l.dll !== null)
      for (const p of [...l.dll.modules, ...l.dll.except])
        if (
          !inputs.some((f) =>
            p.endsWith("/") ? idOf(f).startsWith(p) : idOf(f) === p,
          )
        )
          throw new Error(`libraries.json: ${l.name}: there's no module ${p}`);
  const spread = (from) => {
    const seen = new Set();
    const queue = [...from];
    while (queue.length) {
      const f = queue.pop();
      if (seen.has(f)) continue;
      seen.add(f);
      for (const i of importsOf(f))
        if (!libraryOf.has(i.path)) queue.push(i.path);
    }
    return seen;
  };
  const kernels = spread(entries.filter((e) => !libraryOf.has(e)));
  const users = new Map();
  for (const l of libraries)
    for (const f of spread(
      [...libraryOf].filter(([, x]) => x === l).map(([f]) => f),
    ))
      if (!libraryOf.has(f) && !kernels.has(f))
        users.set(f, [...(users.get(f) ?? []), l]);
  for (const [f, by] of users) if (by.length === 1) libraryOf.set(f, by[0]);
  for (const [f, l] of libraryOf) if (inputs.includes(f)) l.modules.push(f);

  // The first stage: what's evaluated before the root is there. That's what
  // main reaches but by import(), and the agents that those modules start.
  const first = new Map([[entry, null]]);
  for (const [f] of first) {
    for (const i of importsOf(f))
      if (isStatic(i) && !first.has(i.path)) first.set(i.path, f);
    for (const w of workersIn(f)) if (!first.has(w)) first.set(w, f);
  }

  return {
    options,
    entry,
    entries,
    libraryEntries,
    inputs,
    importsOf,
    idOf,
    libraries,
    libraryOf,
    first,
  };
}

/** How `f` came into the first stage: IDs, main's first. */
export function firstChain({ first, idOf }, f) {
  const chain = [];
  for (let at = f; at !== null; at = first.get(at)) chain.unshift(idOf(at));
  return chain;
}

/** A library that's loaded when it's used: what imports a module of it statically from outside, [importer, imported]. (Another such one may not either: nothing would load the first.) */
export function eagerUses({ inputs, importsOf, libraryOf }, library) {
  return inputs
    .filter((f) => libraryOf.get(f) !== library)
    .flatMap((f) =>
      importsOf(f)
        .filter((i) => isStatic(i) && libraryOf.get(i.path) === library)
        .map((i) => [f, i.path]),
    );
}
