// Property keys are interned and objects with many properties get a hash
// index (kernel/runtime/src/object.c): lookups by literal and computed keys, keys
// built at run time, deletes (which reindex), insertion order, symbols, and
// keys that outlive collections or die in them.
import { print, gc } from "jsos:intrinsics";
const p = (...a) => print(a.map(String).join(" "));

// Grows past the index threshold one property at a time, read back by
// computed keys built at run time (not the literal cells).
const o = {};
for (let i = 0; i < 100; i++) o["k" + i] = i * 2;
let sum = 0;
for (let i = 0; i < 100; i++) sum += o["k" + String(i)];
p(sum, Object.keys(o).length, o.k0, o.k99, o.k100, "k50" in o, "k100" in o);

// Deletes keep order and the rest findable.
for (let i = 0; i < 100; i += 3) delete o["k" + i];
p(Object.keys(o).slice(0, 6).join(","), Object.keys(o).length, o.k1, o.k3, o.k98);
o.k3 = "back";
p(Object.keys(o).slice(-2).join(","), o.k3);

// Literal keys and computed ones with the same contents are one property.
const lit = { alpha: 1, beta: 2 };
const key = ["al", "pha"].join("");
lit[key] = 10;
p(lit.alpha, Object.keys(lit).join(","), lit[["be", "ta"].join("")]);

// Index-like keys on plain objects, and numbers as keys.
const n = {};
for (let i = 0; i < 40; i++) n[i] = "v" + i;
n["7"] = "seven";
p(n[7], n["39"], n[40], Object.keys(n).slice(0, 3).join(","));

// Symbols alongside strings in a big object.
const s1 = Symbol("a"), s2 = Symbol("a");
const big = {};
for (let i = 0; i < 30; i++) big["p" + i] = i;
big[s1] = "one";
big[s2] = "two";
p(big[s1], big[s2], big.p29, Object.getOwnPropertySymbols(big).length);

// Methods on prototypes (found through the chain), and shadowing.
class A {
  m() { return "A.m"; }
}
const a = new A();
for (let i = 0; i < 20; i++) a["f" + i] = i;
p(a.m(), a.f19, a.hasOwnProperty("m"), a.hasOwnProperty("f3"));
a.m = () => "own";
p(a.m(), A.prototype.m.call(a));

// Keys made at run time and dropped: collections may free them; the same
// contents made again later still find the live properties.
function churn() {
  const t = {};
  for (let i = 0; i < 2000; i++) t["tmp" + i + "_" + (i * 7)] = i;
  return Object.keys(t).length;
}
p(churn());
gc();
const keep = {};
for (let i = 0; i < 50; i++) keep["live" + i] = i;
gc();
p(churn());
gc();
let found = 0;
for (let i = 0; i < 50; i++) if (keep["live" + i] === i) found++;
p(found, keep["tmp5_35"], "tmp5_35" in keep);

// getters/setters and defineProperty on an indexed object.
const g = {};
for (let i = 0; i < 20; i++) g["q" + i] = i;
let hits = 0;
Object.defineProperty(g, "q5", { get() { hits++; return "got"; }, configurable: true });
p(g.q5, g.q5, hits, Object.keys(g).indexOf("q5"));
delete g.q5;
p(g.q5, Object.keys(g).length);
