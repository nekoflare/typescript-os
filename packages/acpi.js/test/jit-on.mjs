// Preloaded (node --import) by npm test's second run: every interpreter
// the tests make compiles each method the first time it's called, so the
// tests check the compiled code as well as the interpreter.
import { Interpreter } from "../dist/index.js";

const load = Interpreter.prototype.load;
Interpreter.prototype.load = function (...args) {
  this.jit = true;
  this.jitAt = 0;
  return load.apply(this, args);
};
