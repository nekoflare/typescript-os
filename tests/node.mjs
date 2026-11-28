// Runs a test case under node, the oracle for what it should print: `print`
// from jsos:intrinsics writes ToString(v) and a newline, `gc` asks node for
// a collection when run with --expose-gc. A case's .expected is node's
// stdout:
//
//   node tests/node.mjs tests/cases/promise-order.js > tests/cases/promise-order.expected
//
// With --check, every case named after it is run and compared with its
// .expected, and the differences printed (cases that trap end the same
// way under node: an uncaught exception or unhandled rejection exits 1).
import { registerHooks } from "node:module";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const shim = "export function print(v) { process.stdout.write(`${v}\\n`); }\nexport function gc() { if (globalThis.gc) globalThis.gc(); }\n";

const args = process.argv.slice(2);
if (args[0] === "--check") {
  let failed = 0;
  for (const file of args.slice(1)) {
    const r = spawnSync(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url), file], { encoding: "utf8" });
    const want = readFileSync(file.replace(/\.js$/, ".expected"), "utf8");
    if (r.stdout !== want) {
      failed++;
      console.log(`${file}: node prints\n${r.stdout}--- but .expected has\n${want}---`);
    }
  }
  console.log(`${args.length - 1 - failed} of ${args.length - 1} match node`);
  process.exit(failed ? 1 : 0);
}
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "jsos:intrinsics") return { url: "data:text/javascript," + encodeURIComponent(shim), shortCircuit: true };
    return next(specifier, context);
  },
});
await import(pathToFileURL(args[0]).href);
