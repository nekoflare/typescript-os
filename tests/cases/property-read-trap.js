// expect-trap Uncaught TypeError: Cannot read properties of undefined (reading 'x')
import { print } from "jsos:intrinsics";
let o = {};
print("before");
print(o.missing.x);
