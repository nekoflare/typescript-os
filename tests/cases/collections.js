import { print } from "jsos:intrinsics";

// Set.
const s = new Set();
print(s.size);
print(s.add(1) === s);
s.add("1").add(1).add(NaN).add(NaN).add(-0);
print(s.size);
print(s.has(1) + " " + s.has("1") + " " + s.has(NaN) + " " + s.has(0) + " " + s.has(2));
const visited = [];
s.forEach((v, k, set) => visited.push(String(v) + (v === k) + (set === s)));
print(visited.join(" "));
print(Object.is([...s][4], 0));
print(s.delete("1") + " " + s.delete("1") + " " + s.size);
s.clear();
print(s.size + " " + s.has(1));
const fromArray = new Set([3, 1, 3, 2, 1]);
print([...fromArray].join(","));
print(new Set("hello").size);
print(new Set(new Set([1, 2])).size);
print(Object.prototype.toString.call(fromArray));
print(Set.prototype.keys === Set.prototype.values);
print(Set.prototype[Symbol.iterator] === Set.prototype.values);
// Members added during forEach are visited, deleted ones are not.
const live = new Set([1, 2, 3]);
const seen = [];
live.forEach((v) => {
  seen.push(v);
  if (v === 1) live.delete(2);
  if (v === 3) live.add(4);
});
print(seen.join(","));
// Lots of churn (compaction) keeps the order.
const churn = new Set();
for (let i = 0; i < 1000; i++) churn.add(i);
for (let i = 0; i < 990; i++) churn.delete(i);
print([...churn].join(","));

// Map iterators and Map from any iterable.
const m = new Map([
  ["a", 1],
  ["b", 2],
]);
print(Map.prototype[Symbol.iterator] === Map.prototype.entries);
print([...m.keys()].join("") + [...m.values()].join(""));
const viaSet = new Map(new Set([["x", 1]]));
print(viaSet.get("x"));
const mi = m.entries();
m.set("c", 3);
print([...mi].map((e) => e.join("=")).join(" "));
print(Object.prototype.toString.call(m.keys()));

// WeakMap and WeakSet.
const k1 = {};
const k2 = function () {};
const wm = new WeakMap([[k1, "one"]]);
print(wm.get(k1) + " " + wm.has(k1) + " " + wm.has(k2) + " " + wm.get(k2));
print(wm.set(k2, "two") === wm);
print(wm.get(k2));
print(wm.delete(k1) + " " + wm.delete(k1) + " " + wm.has(k1));
print(wm.get("str") + " " + wm.has(1) + " " + wm.delete(null));
const sym = Symbol("weak");
wm.set(sym, "symbol key");
print(wm.get(sym));
const ws = new WeakSet([k1]);
print(ws.has(k1) + " " + ws.has(k2));
ws.add(k2);
print(ws.has(k2) + " " + ws.delete(k2) + " " + ws.has(k2));
print(Object.prototype.toString.call(wm));
print(typeof wm.size + " " + typeof wm.forEach);

function attempt(label, f) {
  try {
    f();
    print(label + ": no error");
  } catch (e) {
    print(label + ": " + e.name + ": " + e.message);
  }
}
attempt("Set without new", () => Set());
attempt("WeakMap without new", () => WeakMap());
attempt("weak map primitive key", () => wm.set(1, 1));
attempt("weak map registered symbol", () => wm.set(Symbol.for("reg"), 1));
attempt("weak set primitive", () => ws.add("s"));
attempt("Set method on Map", () => Set.prototype.add.call(new Map(), 1));
