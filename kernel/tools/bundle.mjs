// How esbuild bundles the kernel, for the tools that have it do so:
// modules.mjs (the modules jsosc compiles), packages.mjs (what npm packages
// went in) and libraries.mjs (a library's drivers).
import esbuild from "esbuild";
import fs from "fs";
import path from "path";

/** What libraries.json lists for `arch`: libraries' entries, module IDs. */
export function libraryEntries(arch) {
  return JSON.parse(fs.readFileSync("libraries.json", "utf8"))[arch] ?? [];
}

/**
 * The options for bundling `js`, the directory of what tsc made of src/
 * (GNUmakefile: obj-js), for `arch`; `packages` is __JSOS_PACKAGES__, JSON.
 *
 * `platform: "neutral"`: no Node built-ins, which the kernel doesn't have.
 * `inject`: the globals npm packages expect (setTimeout, console, ...) come
 * from src/globals.ts. Packages get their production builds. __JSOS_ARCH__
 * is the architecture (src/arch.d.ts), and jsosc's --arch; __JSOS_USER_ARCH__
 * is programs', the same. `preserveSymlinks`: the packages of ../packages/
 * are links in node_modules, and npm packages there like any other. `alias`:
 * the kernel's "@/x" imports (tsconfig.json's paths, which tsc leaves as they
 * are) are of what tsc made of src/x.
 */
export function bundleOptions(js, arch, packages) {
  const dir = path.normalize(js).replace(/\/$/, "");
  return {
    bundle: true,
    format: "esm",
    platform: "neutral",
    external: ["jsos:intrinsics"],
    inject: [dir + "/globals.js"],
    define: {
      __JSOS_ARCH__: JSON.stringify(arch),
      __JSOS_USER_ARCH__: JSON.stringify(arch),
      __JSOS_PACKAGES__: packages,
      "process.env.NODE_ENV": '"production"',
    },
    mainFields: ["module", "main"],
    preserveSymlinks: true,
    alias: { "@": "./" + dir },
    logLevel: "warning",
  };
}

/**
 * `text` without the imports of names that only code for other architectures
 * uses: a driver that's a library here and built in there
 * (src/drivers/index.ts), which bundling would take for the kernel's. (As
 * TypeScript, esbuild leaves out imports nothing uses, but it has to see the
 * code without the dead branches for that. tsc has each import on a line.)
 */
export async function withoutDeadImports(text, { define }) {
  const live = await esbuild.transform(text, { define, minifySyntax: true });
  const used = await esbuild.transform(live.code, { loader: "ts" });
  return text.replace(
    /^import \{[^}\n]*\} from ("[^"\n]+");/gm,
    (whole, spec) => (used.code.includes(`from ${spec};`) ? whole : ""),
  );
}
