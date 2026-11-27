import { print } from "jsos:intrinsics";

let calls = 0;
function rhs(v) { calls = calls + 1; return v; }

let a = 0;
print(a ||= rhs(5)); print(a);
print(a ||= rhs(6)); print(a);
let b = 1;
print(b &&= rhs(0)); print(b);
print(b &&= rhs(9)); print(b);
let c = null;
print(c ??= rhs(3)); print(c);
print(c ??= rhs(4)); print(c);
let d = 0;
print(d ??= rhs(8)); print(d);
print(calls);

