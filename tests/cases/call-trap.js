// expect-trap Uncaught TypeError: o.f is not a function
import { print } from "jsos:intrinsics";

const o = { f: 1 };
print("before");
o.f();
