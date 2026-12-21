import { print } from "jsos:intrinsics";

// String.prototype.substr (Annex B), which npm packages use.
const show = (f) => {
  try {
    print("[" + f() + "]");
  } catch (e) {
    print(e.name + ": " + e.message);
  }
};
const s = "fec0::2";
show(() => s.substr(0, 2) + "|" + s.substr(4) + "|" + s.substr(-2, 2) + "|" + s.substr(-2));
show(() => s.substr() + "|" + s.substr(undefined, undefined) + "|" + s.substr(2, undefined));
// A length of nothing or less, a start past either end, more than there is.
show(() => s.substr(1, 0) + "|" + s.substr(1, -1) + "|" + s.substr(7) + "|" + s.substr(8, 1));
show(() => s.substr(-100, 3) + "|" + s.substr(5, 100) + "|" + "".substr(0, 1) + "|" + "".substr(-1));
show(() => s.substr(Infinity) + "|" + s.substr(-Infinity, 2) + "|" + s.substr(1, Infinity) + "|" + s.substr(1, -Infinity));
show(() => s.substr(NaN, 2) + "|" + s.substr(1, NaN) + "|" + s.substr(1.9, 2.9) + "|" + s.substr(-1.9) + "|" + s.substr("1", "3") + "|" + s.substr(1, null));
show(() => "żółw 🐢!".substr(-3, 2) + "|" + "żółw".substr(1, 2) + "|" + "a🐢".substr(1, 1).charCodeAt(0).toString(16));
// What it's called on and its arguments are converted in that order.
const seen = [];
const as = (name, v) => ({ toString: () => (seen.push(name), String(v)), valueOf: () => (seen.push(name), v) });
show(() => String.prototype.substr.call(as("this", "abcdef"), as("start", 1), as("length", 3)) + " " + seen);
show(() => String.prototype.substr.call(12345, 1, 3));
show(() => String.prototype.substr.call(null, 1));
show(() => String.prototype.substr.call(undefined, 1));
show(() => s.substr(Symbol("x")));
const d = Object.getOwnPropertyDescriptor(String.prototype, "substr");
show(() => d.writable + " " + d.enumerable + " " + d.configurable + " " + d.value.name + " " + d.value.length);
