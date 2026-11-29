// Lets node run tests/modules/*: maps `jsos:intrinsics` to a module whose
// `print` is console.log. Regenerate a program's expected output with
//   node --import ./node-intrinsics.mjs NAME/main.js > NAME/expected
import { registerHooks } from "node:module";

const shim = "export const print = (v) => console.log(String(v));";
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "jsos:intrinsics") return { url: "data:text/javascript," + encodeURIComponent(shim), shortCircuit: true };
    return next(specifier, context);
  },
});
