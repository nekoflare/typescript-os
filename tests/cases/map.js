import { print } from "jsos:intrinsics";

const m = new Map();
print(m.size);
print(m.set("a", 1) === m);
m.set("b", 2).set("c", 3);
print(m.size + " " + m.get("b") + " " + m.get("zzz") + " " + m.has("a") + " " + m.has("zzz"));
m.set("a", 10);
print(m.get("a") + " " + m.size);

// Keys by SameValueZero: NaN finds NaN, -0 is 0, objects by identity.
const k = {};
m.set(NaN, "nan").set(-0, "zero").set(k, "obj");
print(m.get(NaN) + " " + m.get(0) + " " + m.get(k) + " " + m.get({}));
print(m.get("1") + " " + m.set(1, "one").get(1) + " " + m.get("1"));

// Insertion order, deletion, re-adding.
print(m.delete("b") + " " + m.delete("b") + " " + m.size);
m.set("b", "back");
const order = [];
m.forEach((v, key) => order.push(String(key) + "=" + String(v)));
print(order.join(" "));

// forEach sees entries added during the loop, not ones deleted.
const live = new Map([["x", 1], ["y", 2], ["z", 3]]);
const seen = [];
live.forEach((v, key, map) => {
  seen.push(key);
  if (key === "x") { map.delete("y"); map.set("w", 4); }
});
print(seen.join(""));

// Many entries: growth and compaction.
const big = new Map();
for (let i = 0; i < 1000; i++) big.set("k" + i, i);
for (let i = 0; i < 1000; i += 2) big.delete("k" + i);
for (let i = 1000; i < 1500; i++) big.set(i, i);
let sum = 0;
big.forEach((v) => { sum += v; });
print(big.size + " " + sum + " " + big.get("k999") + " " + big.get("k998") + " " + big.get(1499));
big.clear();
print(big.size + " " + big.get(1499));

print(typeof Map + " " + (m instanceof Map) + " " + Object.prototype.toString.call(m) + " " + String(m));
