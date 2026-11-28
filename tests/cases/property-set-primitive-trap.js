// expect-trap Uncaught TypeError: Cannot create property 'x' on string 'abc'
import { print } from "jsos:intrinsics";
let s = "abc";
s.x = 1;
