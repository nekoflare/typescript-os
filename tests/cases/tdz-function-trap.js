// expect-trap Uncaught ReferenceError: Cannot access 'z' before initialization
import { print } from "jsos:intrinsics";
print(1);
f();
let z = 1;
function f() { print(z); }
