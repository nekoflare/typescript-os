// Collections with top-level bindings live (they sit in the `jsos_roots`
// section). strings.js checks that heap strings survive collections.
import { print, gc } from "jsos:intrinsics";

let a = 1;
const b = 2;
var c = 3;

function f(n) {
  gc();
  return n + a + b + c;
}

gc();
print(f(10));
a = 100;
gc();
print(f(20));
