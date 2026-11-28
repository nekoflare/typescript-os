// expect-trap Uncaught TypeError: Cannot set properties of null (setting '0')
import { print } from "jsos:intrinsics";
let n = null;
n[0] = 1;
