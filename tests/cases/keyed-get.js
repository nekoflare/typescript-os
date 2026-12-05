import { print } from "jsos:intrinsics";
const p = (...xs) => print(xs.join(" "));

// o[k] with a string k, at one site, while objects and keys vary: what
// `o.name` would give, caches or not.
const get = (o, k) => o[k];
const show = (v) => (typeof v === "function" ? "fn" : String(v));
const ta = new Float64Array([1.5, 2.5]);
const arr = [10, 20, 30];
class Point { constructor(x) { this.x = x; } get double() { return this.x * 2; } }
const pt = new Point(4);
const cases = [
  [{ a: 1, b: 2 }, "a"], [{ a: 1, b: 2 }, "b"], [{ a: 1 }, "zz"], [pt, "x"], [pt, "double"], [pt, "constructor"],
  [arr, "1"], [arr, "length"], [arr, "-1"], [arr, "push"], [ta, "0"], [ta, "-0"], [ta, "Infinity"], [ta, "NaN"],
  [ta, "1.5"], [ta, "length"], [ta, "BYTES_PER_ELEMENT"],
  [Object.create(null), "toString"], [{}, "toString"], [function f(a, b) {}, "length"], [function f() {}, "name"],
];
for (let r = 0; r < 3; r++) p(cases.map(([o, k]) => show(get(o, k))).join(" "));
// Built keys (not the literals' cells), and keys that change what they find.
const keys = ["x", "dou" + "ble", ["con", "structor"].join("")];
p(keys.map((k) => show(get(pt, k))).join(" "));
Point.prototype.extra = "E";
p(get(pt, "extra"), get(new Point(1), "ex" + "tra"));
Object.defineProperty(Point.prototype, "double", { get() { return "changed"; } });
p(get(pt, "double"));
delete Point.prototype.extra;
p(String(get(pt, "extra")));
pt.extra = "own";
p(get(pt, "extra"));
Object.setPrototypeOf(pt, { double: "plain" });
p(get(pt, "double"), String(get(pt, "constructor") === Object));
class Ta extends Int8Array { get length() { return 99; } }
const ta2 = new Ta(3);
p(get(ta2, "length"), get(ta2, "1"), String(get(ta2, "5")), get(new Int8Array(2), "length"));
