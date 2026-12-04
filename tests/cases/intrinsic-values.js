// Imported intrinsics as values: one function object per import, made on
// first use. physWrite is only in the kernel: importing it without using
// it must not reference it (the host runtime has none).
import { print, physWrite } from "jsos:intrinsics";

const p = print;
p("called through a const");
print(p === print);
print(typeof print);
const args = ["called with spread"];
print(...args);
[1, 2].forEach(print);
function later() { return print; }
print(later() === p);
