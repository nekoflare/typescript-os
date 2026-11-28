// expect-trap Uncaught ReferenceError: Cannot access 'b' before initialization
import { print } from "jsos:intrinsics";
function f(a = b, b = 1) { return a; }
print(f(1));
f();
