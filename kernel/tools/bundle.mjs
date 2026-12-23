// How esbuild bundles the kernel, for the tools that have it do so:
// modules.mjs (the modules jsosc compiles), packages.mjs (what npm packages
// went in) and drivers.mjs (what drivers say of themselves).
import path from "path";

/** Where what tsc made of the kernel's src/ is in `js`, the directory of what it made of the repository's sources (GNUmakefile: obj-js), from its top: ../drivers/'s is in `js`/drivers. */
export const kernelDir = (js) => path.join(js, "kernel/src");

/**
 * The options for bundling `js` for `arch`; `packages` is __JSOS_PACKAGES__,
 * JSON.
 *
 * `platform: "neutral"`: no Node built-ins, which the kernel doesn't have.
 * `inject`: the globals npm packages expect (setTimeout, console, ...) come
 * from src/globals.ts. Packages get their production builds. __JSOS_ARCH__
 * is the architecture (src/arch.d.ts), and jsosc's --arch; __JSOS_USER_ARCH__
 * is programs', the same. `preserveSymlinks`: the packages of ../packages/
 * are links in node_modules, and npm packages there like any other. `alias`:
 * the "@/x" imports, the kernel's and the drivers' (tsconfig.json's paths,
 * which tsc leaves as they are), are of what tsc made of src/x.
 */
export function bundleOptions(js, arch, packages) {
  const dir = kernelDir(js);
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
