// Shapes and inline caches (kernel/runtime/src/object.c): one `o.name` site sees
// objects of many shapes, and caches must not outlive what they assumed.
import { gc, print } from "jsos:intrinsics";
const p = (...a) => print(a.map(String).join(" "));

// One site, objects with the property in different slots, missing, inherited,
// as a getter, on primitives and arrays.
const readX = (o) => o.x;
const base = { x: "proto" };
const getter = { get x() { return "getter"; } };
const objs = [
  { x: 1 }, { a: 0, x: 2 }, { a: 0, b: 0, x: 3 }, { x: 4 }, {}, Object.create(base),
  Object.create(getter), "str", 5, [1, 2], Object.create(Object.create(base)), { x: undefined },
];
for (let round = 0; round < 3; round++) p(objs.map(readX).join(","));

// A data property redefined as an accessor (same attributes) and back.
const o = { x: 1, y: 2 };
const twin = { x: 10, y: 20 };
p(readX(o), readX(twin));
Object.defineProperty(o, "x", { get() { return "now a getter"; }, enumerable: true, configurable: true });
p(readX(o), readX(twin));
Object.defineProperty(o, "x", { value: "data again", writable: true, enumerable: true, configurable: true });
p(readX(o), readX(twin));

// Stores: own writable properties in place; read-only ones throw; setters run;
// adding goes through the runtime.
const writeX = (o, v) => {
  try {
    o.x = v;
  } catch (e) {
    return e.message;
  }
  return "ok";
};
const s1 = { x: 0 }, s2 = { x: 0 };
p(writeX(s1, 1), writeX(s2, 2), writeX(s1, 3), s1.x, s2.x);
const ro = { x: 0 };
Object.defineProperty(ro, "x", { value: 0, writable: false, enumerable: true, configurable: true });
p(writeX(ro, 9), ro.x);
let seen = [];
const withSetter = Object.create({ set x(v) { seen.push(v); } });
p(writeX(withSetter, 7), seen.join(","), Object.keys(withSetter).length);
const fresh = {};
p(writeX(fresh, 5), fresh.x, Object.keys(fresh).join(","));

// Deleting makes a dictionary; the property can come back.
const d = { x: 1, y: 2, z: 3 };
p(readX(d));
delete d.x;
p(readX(d), d.y, d.z, Object.keys(d).join(","));
d.x = "back";
p(readX(d), Object.keys(d).join(","));

// Prototype methods through a cache: changing the prototype, shadowing, and
// replacing the method on the prototype.
class A { m() { return "A"; } }
class B { m() { return "B"; } }
const call = (o) => o.m();
const a = new A();
p(call(a), call(new A()), call(new B()));
Object.setPrototypeOf(a, B.prototype);
p(call(a));
a.m = () => "own";
p(call(a));
A.prototype.m = () => "A2";
p(call(new A()));
delete A.prototype.m;
p(typeof new A().m);

// Arrays and functions: virtual length/name, then own properties.
const len = (o) => o.length;
const fn = function named() {};
p(len([1, 2, 3]), len("four"), len({ length: 9 }), len(fn), len([]));
const nm = (o) => o.name;
p(nm(fn), nm({ name: "obj" }), nm(class K {}));
fn.extra = 1;
p(nm(fn), fn.extra);

// Many shapes through one site, and objects past the shaped limit.
const big = {};
for (let i = 0; i < 100; i++) big["k" + i] = i;
big.x = "big";
p(readX(big), big.k0, big.k99);
let acc = 0;
for (let i = 0; i < 200; i++) {
  const t = {};
  for (let j = 0; j < i % 7; j++) t["f" + j] = j;
  t.x = i;
  acc += readX(t);
}
p(acc);

// Math stays watched: writing it still turns off its inline functions.
const setMath = (v) => {
  Math.floor = v;
};
p(Math.floor(2.5));
setMath(() => 42);
p(Math.floor(2.5));

// Missing properties are cached as undefined, until they turn up on the
// prototype or the object itself.
const miss = (o) => o.nothere;
const m1 = { a: 1 };
p(miss(m1), miss({ a: 2 }), miss(m1));
Object.prototype.nothere = "on Object.prototype";
p(miss(m1), miss({ a: 2 }));
delete Object.prototype.nothere;
p(miss(m1), miss({ a: 2 }));
m1.nothere = "own";
p(miss(m1), miss({ a: 2 }));
const nullProto = Object.create(null);
p(miss(nullProto), miss(Object.create(nullProto)));

// Cached additions (this.x = ... in constructors) stop being used once a
// setter or a read-only property turns up on the prototype chain, or the
// prototype changes.
class P {
  constructor(v) {
    this.v = v;
    this.w = v * 2;
  }
}
const made = [];
for (let i = 0; i < 3; i++) made.push(new P(i));
p(made.map((o) => o.v + o.w).join(","), Object.keys(made[2]).join(","));
let setterHits = 0;
Object.defineProperty(P.prototype, "w", { set(x) { setterHits++; }, get() { return "from setter proto"; }, configurable: true });
const afterSetter = new P(5);
p(afterSetter.v, afterSetter.w, setterHits, Object.keys(afterSetter).join(","));
delete P.prototype.w;
Object.defineProperty(P.prototype, "v", { value: "ro", writable: false, configurable: true });
let roErr = "";
try {
  new P(7);
} catch (e) {
  roErr = e.constructor.name;
}
p(roErr);
delete P.prototype.v;
const back = new P(8);
p(back.v, back.w, Object.keys(back).join(","));
const addTo = (o, v) => {
  o.added = v;
  return o;
};
const plain1 = addTo({ base: 1 }, "a"), plain2 = addTo({ base: 2 }, "b");
const withAddSetter = Object.create({ set added(v) { seen.push("setter " + v); } });
withAddSetter.base = 3;
Object.setPrototypeOf(plain1, withAddSetter);
const plain3 = { base: 4 };
Object.setPrototypeOf(plain3, Object.getPrototypeOf(withAddSetter));
addTo(plain3, "c");
p(plain1.added, plain2.added, Object.keys(plain3).join(","), seen.join(","));

// Object literals through cached transitions: duplicates, getters, numbers.
const lit2 = (a) => ({ x: a, y: a + 1, x: a + 2 });
p(JSON.stringify(lit2(1)), JSON.stringify(lit2(10)));
const lit3 = (a) => ({ get g() { return a; }, n: a, 1: "one" });
p(lit3(5).g, lit3(6).n, Object.keys(lit3(7)).join(","));

// Computed keys: plain objects, inherited, missing, arrays, typed arrays and
// strings with index-like keys, getters, and stores.
const getK = (o, k) => o[k];
const setK = (o, k, v) => {
  try {
    o[k] = v;
  } catch (e) {
    return e.constructor.name;
  }
  return "ok";
};
const ko = { a: 1, b: 2, get c() { return "getter c"; } };
const kids = Object.create(ko);
kids.own = "own";
const arr = [10, 20, 30];
arr.extra = "named";
const ta = new Uint8Array([7, 8]);
p(["a", "b", "c", "nope", "toString"].map((k) => typeof getK(ko, k) === "function" ? "fn" : getK(ko, k)).join(","));
p(["a", "own", "c", "zz"].map((k) => getK(kids, k)).join(","));
p(["0", "2", "3", "length", "extra", "push"].map((k) => typeof getK(arr, k) === "function" ? "fn" : getK(arr, k)).join(","));
p(["0", "1", "2", "length"].map((k) => getK(ta, k)).join(","), getK("str", "1"), getK("str", "length"));
const kro = {};
Object.defineProperty(kro, "fixed", { value: 1, writable: false });
p(setK(ko, "a", 100), ko.a, setK(kro, "fixed", 2), kro.fixed, setK(kids, "a", "shadow"), kids.a, ko.a, setK(arr, "1", 99), arr[1]);
const dynKey = ["a", "b"].join("").slice(0, 1);
p(getK(ko, dynKey), setK(ko, dynKey, "dyn"), ko.a);

// for...of over arrays (the runtime's fast iterator steps): holes read
// through the prototype, replaced iterators, arguments, custom iterables.
const holes = [1, , 3];
Array.prototype[1] = "from proto";
const seenVals = [];
for (const v of holes) seenVals.push(v);
delete Array.prototype[1];
for (const [i, v] of ["a", "b"].entries()) seenVals.push(i + v);
p(seenVals.join(","));
const origIter = Array.prototype[Symbol.iterator];
Array.prototype[Symbol.iterator] = function () {
  let done = false;
  return { next: () => (done ? { done: true } : ((done = true), { done: false, value: "replaced" })) };
};
const replacedVals = [];
try {
  for (const v of [1, 2]) replacedVals.push(v);
} catch (e) {
  replacedVals.push(e.constructor.name);
}
Array.prototype[Symbol.iterator] = origIter;
const ownIter = [1, 2];
ownIter[Symbol.iterator] = function () {
  let n = 0;
  return { next: () => ({ done: n >= 2, value: "own" + n++ }) };
};
for (const v of ownIter) replacedVals.push(v);
function argsOf() {
  const out = [];
  for (const a of arguments) out.push(a);
  return out.join("+");
}
const custom = {
  [Symbol.iterator]() {
    let n = 0;
    return { next: () => ({ done: n >= 2, value: ++n }) };
  },
};
const customVals = [];
for (const v of custom) customVals.push(v);
p(replacedVals.join(","), argsOf(4, 5, 6), customVals.join(","));

// Getters on the prototype, cached: called with the receiver, at one site
// for receivers of two classes; redefined on the prototype (its shape the
// same), made a data property, left without a getter; one that throws, and
// one that changes the receiver's prototype while it runs.
class G {
  constructor(v) { this.v = v; }
  get double() { return this.v * 2; }
}
class H {
  constructor(v) { this.w = v; }
  get double() { return `H${this.w}`; }
}
const dbl = (o) => o.double;
const gs = [new G(1), new G(2), new H(3), new G(4)];
for (let round = 0; round < 3; round++) p(gs.map(dbl).join(","));
Object.defineProperty(G.prototype, "double", { get() { return -this.v; }, configurable: true });
p(gs.map(dbl).join(","));
Object.defineProperty(G.prototype, "double", { set(v) {}, configurable: true });
p(gs.map(dbl).join(","));
Object.defineProperty(G.prototype, "double", { value: "data", writable: true, configurable: true });
p(gs.map(dbl).join(","));
Object.defineProperty(G.prototype, "double", { get() { throw new Error(`no ${this.v}`); }, configurable: true });
for (const g of gs) {
  try {
    p(dbl(g));
  } catch (e) {
    p(e.message);
  }
}
class M { get m() { Object.setPrototypeOf(this, { m: "plain" }); return "getter"; } }
const ms = [new M(), new M()];
p(ms.map((o) => o.m).join(","), ms.map((o) => o.m).join(","));
Object.defineProperty(G.prototype, "double", { get() { return this.v + 0.5; }, configurable: true });
for (let i = 0; i < 1000; i++) gs[i & 3].v = i;
gc();
p(gs.map(dbl).join(","));
