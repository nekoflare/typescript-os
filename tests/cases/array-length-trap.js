// expect-trap Uncaught RangeError: Invalid array length
import { print } from "jsos:intrinsics";
let a = [];
a.length = -1;
