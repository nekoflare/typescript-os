import { print } from "jsos:intrinsics";
// The global isNaN and isFinite convert first; Number's don't.
const vals = [NaN, 1, "1", "x", "", undefined, null, Infinity, -Infinity, "Infinity", [], [2], {}, true];
print(vals.map((v) => isNaN(v)).join(" "));
print(vals.map((v) => isFinite(v)).join(" "));
print(vals.map((v) => Number.isNaN(v)).join(" "));
print([isNaN.length, isFinite.name, typeof globalThis.isNaN, isNaN === Number.isNaN].join(" "));
print([isNaN({ valueOf: () => 3 }), isFinite({ toString: () => "7" })].join(" "));
