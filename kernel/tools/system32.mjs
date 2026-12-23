// The kernel's libraries that aren't drivers, which libraries.json lists:
// parts of the kernel that are DLLs in /System32, on the root filesystem, on
// the architectures where drivers are files; elsewhere they're in it.
//
//   {
//     "system32": {
//       "netcore": {                    /System32/netcore.dll
//         "modules": ["net/tls", "net/smb/"],
//         "except": ["net/smb/wire"],
//         "load": "used"
//       }
//     }
//   }
//
// `modules`: IDs of modules (a path in src/ without its extension, npm/PATH
// for one in node_modules: as obj-ARCH/mods/ has them), or directories of
// them, with a / at the end; `except`, those of them that stay the kernel's.
// The longest that fits a module decides whose it is. What only one DLL's
// modules import is that DLL's without being listed. `load`: "used" is one that
// isn't loaded as the system starts, but when something import()s a module of
// it: nothing outside it may import one statically. What uses it seldom asks a
// later.ts beside its index.ts for it (src/webp/later.ts), which stays the
// kernel's: where it's all in the kernel, it has it from the start.
//
// tools/dlls.mjs says what stands in a DLL's way.
import fs from "fs";

/** Where they are. */
export const SYSTEM32 = "/System32";

/** `arch`'s: each one's name, whether it's loaded when it's used, and what's in it. */
export function listedDlls(arch) {
  const { files, system32 = {} } = JSON.parse(
    fs.readFileSync("libraries.json", "utf8"),
  );
  if (!files.includes(arch)) return [];
  return Object.entries(system32).map(([name, d]) => dll(name, d));
}

/** One, as libraries.json would have it. */
export function dll(name, { modules, except = [], load = "start", ...more }) {
  if (!/^[a-z0-9_-]+$/.test(name)) throw new Error(`a DLL's name: ${name}`);
  if (!Array.isArray(modules) || !modules.length || Object.keys(more).length)
    throw new Error(`libraries.json: ${name}: {modules, except, load}`);
  if (load !== "start" && load !== "used")
    throw new Error(`libraries.json: ${name}'s load: "start" or "used"`);
  return { name, modules, except, used: load === "used" };
}

const fits = (pattern, id) =>
  pattern.endsWith("/") ? id.startsWith(pattern) : id === pattern;

/** Which of `dlls` lists the module `id` (null: none; `except` counts as none). */
export function listedIn(dlls, id) {
  let best = null;
  let length = -1;
  for (const d of dlls)
    for (const [patterns, whose] of [
      [d.modules, d],
      [d.except, null],
    ])
      for (const p of patterns) {
        if (!fits(p, id) || p.length < length) continue;
        if (p.length === length && whose !== best)
          throw new Error(`libraries.json: ${id} is listed twice (${p})`);
        best = whose;
        length = p.length;
      }
  return best;
}
