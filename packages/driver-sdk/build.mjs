// Makes dist/ of the SDK's own sources and of what it has of the rest of the
// repository, so that nothing of that is needed any more: jsosc, the compiler
// (../../compiler/), and the kernel's own checks of a driver's two files
// (../../kernel/src/loader/), with which the SDK checks what it made.
//
//   node build.mjs
//
// (JavaScript, as node takes no TypeScript under node_modules.)
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const here = import.meta.dirname;
// (Its own, once they're installed here; else the kernel's.)
const require = createRequire(
  fs.existsSync(path.join(here, "node_modules/esbuild"))
    ? path.join(here, "package.json")
    : path.join(here, "../../kernel/package.json"),
);
const esbuild = require("esbuild");

fs.rmSync(path.join(here, "dist"), { recursive: true, force: true });
await esbuild.build({
  absWorkingDir: here,
  entryPoints: {
    cli: "src/cli.ts",
    jsosc: "../../compiler/src/main.ts",
    globals: "src/globals.ts",
  },
  outdir: "dist",
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  // (The kernel's modules that are checked with import nothing of its own.)
  external: ["esbuild", "oxc-parser", "typescript", "tsos:driver"],
  logLevel: "warning",
});
