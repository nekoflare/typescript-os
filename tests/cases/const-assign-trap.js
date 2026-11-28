// expect-trap Uncaught TypeError: Assignment to constant variable.
import { print } from "jsos:intrinsics";

const x = 1;
print(x);
x = 2;
print(x);
