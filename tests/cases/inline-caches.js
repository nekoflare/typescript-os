// Shapes and inline caches (runtime/src/object.c): one `o.name` site sees
// objects of many shapes, and caches must not outlive what they assumed.
import { print } from "jsos:intrinsics";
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
