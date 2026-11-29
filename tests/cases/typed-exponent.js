// `**` in code compiled on unboxed numbers (codegen/typed.rs): a loop's
// bound, a typed array's element op=, a local op= (it used to panic).
import { print } from "jsos:intrinsics";

function count(power) { let n = 0; for (let j = 0; j < 2 ** power; j++) n++; return n; }
function squares(a) { let x = 3; for (let i = 0; i < a.length; i++) { a[i] **= 2; x **= 1; } return a.join() + " " + x; }
print(String(count(5)));
print(squares(new Float64Array([1.5, -2, NaN, 0.5])));
print([1 ** Infinity, NaN ** 0, (-8) ** (1 / 3), 2 ** -1074, 2 ** 1024].join());
