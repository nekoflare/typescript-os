// expect-trap Uncaught Error: nobody catches this
import { print } from "jsos:intrinsics";

// A throw nobody catches still closes the loops it leaves, innermost first,
// before the program ends.
const iter = (name) => ({
  [Symbol.iterator]() { return this; },
  next() { return { value: 1, done: false }; },
  return() { print(name + " closed"); return {}; },
});
for (const x of iter("outer")) for (const y of iter("inner")) throw new Error("nobody catches this");
