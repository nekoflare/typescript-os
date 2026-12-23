// Lets node run tests/modules/*: maps `jsos:intrinsics` to a module whose
// `print` is console.log, and whose `setImportHook` makes import() of what
// node doesn't find ask the program, as kernel/runtime/src/global.c does
// (but for a promise of an ID, which node's hooks can't wait for).
// Regenerate a program's expected output with
//   node --import ./node-intrinsics.mjs NAME/main.js > NAME/expected
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const shim =
  "export const print = (v) => console.log(String(v));" +
  "export const setImportHook = (f) => { globalThis[Symbol.for('import hook')] = f; };";
const root = pathToFileURL(process.argv[1]);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "jsos:intrinsics") return { url: "data:text/javascript," + encodeURIComponent(shim), shortCircuit: true };
    try {
      return next(specifier, context);
    } catch {
      let id, cause;
      try {
        id = globalThis[Symbol.for("import hook")]?.(specifier);
      } catch (e) {
        cause = { cause: e };
      }
      try {
        if (typeof id === "string") return next(new URL(`./${id}.js`, root).href, context);
      } catch {}
      throw new TypeError(`Cannot find module '${specifier}'`, cause);
    }
  },
});
