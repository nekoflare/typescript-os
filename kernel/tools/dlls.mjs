// What's in the way of a part of the kernel being a DLL (system32.mjs), and
// what it'd be: run in kernel/, after a build (it reads obj-js/ and obj-ARCH/).
//
//   node tools/dlls.mjs                      all that libraries.json lists
//   node tools/dlls.mjs NAME                 that one
//   node tools/dlls.mjs NAME MODULE... [--except MODULE...] [--used]
//                                            one that isn't listed yet, or
//                                            listed otherwise: IDs of modules
//                                            (net/tls, npm/react/index) and
//                                            directories (net/smb/)
//   ARCH=x86_64 ... V=1 ...                  V=1: all that uses it, by name
//
// It says which modules it'd have and how big they are as C, then:
//
// - FIRST STAGE: imports that lead from main.ts, or from an agent that runs
//   before the root is there, to one of its modules: each has to go, or the
//   module to stay the kernel's. The chain is the shortest there is; there may
//   be another once it's cut, so ask again.
// - CIRCLE: modules that import each other, not all in the same library:
//   they're compiled as one.
// - USED: with "load": "used", imports of it that aren't import()'s.
//
// It exits with 1 if there's any of these.
import fs from "fs";
import { eagerUses, firstChain, moduleGraph } from "./graph.mjs";
import { dll, listedDlls } from "./system32.mjs";

const arch = process.env.ARCH ?? "x86_64";
const all = process.env.V === "1";
const [name, ...rest] = process.argv.slice(2);
const listed = listedDlls(arch);
let dlls = listed;
let asked = listed.map((d) => d.name);
if (name !== undefined) {
  asked = [name];
  const used = rest.includes("--used");
  const args = rest.filter((a) => a !== "--used");
  const cut = args.indexOf("--except");
  const modules = cut < 0 ? args : args.slice(0, cut);
  if (modules.length) {
    const except = cut < 0 ? [] : args.slice(cut + 1);
    const load = used ? "used" : "start";
    dlls = [
      ...listed.filter((d) => d.name !== name),
      dll(name, { modules, except, load }),
    ];
  } else if (!listed.some((d) => d.name === name))
    throw new Error(`libraries.json lists no ${name}: say which modules`);
}

const packages = fs.readFileSync(`obj-${arch}/packages.json`, "utf8").trim();
const graph = await moduleGraph("obj-js", arch, packages, dlls);
const { idOf, importsOf, inputs, first, libraryOf, libraries } = graph;
const owner = (f) => libraryOf.get(f)?.file ?? "the kernel";
const isStatic = (i) => i.kind !== "dynamic-import";
const cSize = (f) => {
  const c = `obj-${arch}/mods/${idOf(f)}.c`;
  return fs.existsSync(c) ? fs.statSync(c).size : 0;
};
const some = (list, n = 6) =>
  all || list.length <= n
    ? list.join(", ")
    : `${list.slice(0, n).join(", ")} and ${list.length - n} more`;

/** Groups of modules that import each other, of more than one. */
function circles() {
  const state = new Map();
  const stack = [];
  const found = [];
  const visit = (f) => {
    const s = { index: state.size, low: state.size, on: true };
    state.set(f, s);
    stack.push(f);
    for (const { path } of importsOf(f).filter(isStatic)) {
      const t = state.get(path) ?? visit(path);
      if (t.on) s.low = Math.min(s.low, t.low);
    }
    if (s.low === s.index) {
      const group = stack.splice(stack.indexOf(f));
      for (const m of group) state.get(m).on = false;
      if (group.length > 1) found.push(group);
    }
    return s;
  };
  for (const f of inputs) if (!state.has(f)) visit(f);
  return found;
}

/** What an agent evaluates, by its entry: its static imports, and theirs. */
function evaluated(entry) {
  const seen = new Set([entry]);
  for (const f of seen)
    for (const i of importsOf(f).filter(isStatic)) seen.add(i.path);
  return seen;
}

let trouble = false;
for (const l of libraries.filter((l) => asked.includes(l.name) && l.dll)) {
  const own = new Set(l.modules);
  const mb = l.modules.reduce((n, f) => n + cSize(f), 0) / 1e6;
  console.log(`${l.file}: ${own.size} modules, ${mb.toFixed(1)} MB of C`);
  const outside = inputs.filter((f) => !own.has(f));
  const users = outside.filter((f) =>
    importsOf(f).some((i) => own.has(i.path)),
  );
  console.log(
    `  used by: ${some(users.map(idOf)) || "nothing but agents that start in it"}`,
  );
  if (all)
    for (const f of l.modules) {
      const by = users.filter((u) => importsOf(u).some((i) => i.path === f));
      if (by.length) console.log(`    ${idOf(f)}: ${by.map(idOf).join(", ")}`);
    }
  // (What it needs of others that nearly was its own: worth a look.)
  const needs = new Map();
  for (const f of l.modules)
    for (const { path } of importsOf(f))
      if (!own.has(path))
        needs.set(
          owner(path),
          (needs.get(owner(path)) ?? new Set()).add(idOf(path)),
        );
  for (const [file, ids] of needs)
    console.log(`  uses of ${file}: ${some([...ids].sort(), 12)}`);
  // (Agent 0's second stage is what main import()s.)
  const stages = [...first.keys()]
    .flatMap(importsOf)
    .filter((i) => !isStatic(i))
    .map((i) => i.path);
  const agents = [
    ...new Set([...graph.entries, ...stages, ...graph.libraryEntries]),
  ].filter((e) => [...evaluated(e)].some((f) => own.has(f)));
  console.log(
    `  agents that evaluate any of it as they start: ${agents.map(idOf).join(", ") || "none"}`,
  );

  const edges = [...first].filter(([f, by]) => own.has(f) && !own.has(by));
  for (const [f] of edges) {
    trouble = true;
    console.log(`  FIRST STAGE: ${firstChain(graph, f).join(" > ")}`);
  }
  for (const group of circles()) {
    if (!group.some((f) => own.has(f)) || group.every((f) => own.has(f)))
      continue;
    trouble = true;
    console.log(
      `  CIRCLE: ${group.map((f) => `${idOf(f)} (${owner(f)})`).join(", ")}`,
    );
  }
  if (l.dll.used)
    for (const [by, f] of eagerUses(graph, l)) {
      trouble = true;
      console.log(`  USED: ${idOf(by)} imports ${idOf(f)}`);
    }
}
if (!trouble) console.log("nothing is in the way");
process.exitCode = trouble ? 1 : 0;
