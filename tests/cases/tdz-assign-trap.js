// expect-trap Uncaught ReferenceError: Cannot access 'w' before initialization
import { print } from "jsos:intrinsics";
print(1);
f();
let w = 1;
function f() { w = 2; }
