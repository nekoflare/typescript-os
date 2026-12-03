// Object.preventExtensions/seal/freeze and their tests, Object.hasOwn,
// Number.isSafeInteger, DataView's BigInt methods (kernel/runtime/src/object.c,
// builtins.c, typedarray.c).
import { print as line } from "jsos:intrinsics";

const print = (...xs) => line(xs.map(String).join(" "));

const attempt = (name, f) => {
  try {
    f();
    print(name + ": ok");
  } catch (e) {
    print(name + ": " + e);
  }
};
const state = (o) => [Object.isExtensible(o), Object.isSealed(o), Object.isFrozen(o)].join(" ");

// Plain objects, through compiled code's caches: the same sites run before
// and after freezing, so cached stores and additions must notice.
function setX(o, v) { o.x = v; }
function addY(o, v) { o.y = v; }
const a = { x: 1 }, b = { x: 1 };
for (let i = 0; i < 3; i++) { setX(a, i); addY(b, i); }
print(state(a));
Object.freeze(a);
print(state(a), Object.isFrozen(a), a.x);
attempt("frozen store", () => setX(a, 5));
attempt("frozen add", () => addY(a, 5));
attempt("frozen keyed", () => { a["x"] = 6; });
attempt("frozen delete", () => { delete a.x; });
attempt("frozen define", () => Object.defineProperty(a, "z", { value: 1 }));
print(a.x, a.y, JSON.stringify(Object.getOwnPropertyDescriptor(a, "x")));
const c = { x: 1 };
attempt("added after", () => addY(c, 7));
print(c.y);

// Frozen objects built alike share a shape, and reads go on working.
class Point {
  constructor(x, y) { this.x = x; this.y = y; Object.freeze(this); }
  add(o) { return new Point(this.x + o.x, this.y + o.y); }
}
Object.freeze(Point.prototype);
Object.freeze(Point);
let p = new Point(0, 0);
for (let i = 0; i < 100; i++) p = p.add(new Point(i, 1));
print(p.x, p.y, Object.isFrozen(p), Object.isFrozen(Point), Object.isFrozen(Point.prototype));
attempt("frozen instance", () => { p.x = 1; });
attempt("frozen prototype method", () => { Point.prototype.add = null; });
attempt("frozen class static", () => { Point.extra = 1; });
attempt("inherited read-only", () => { const q = Object.create(Point.prototype); q.add = 1; });
print(JSON.stringify(Object.getOwnPropertyDescriptor(Point, "name")), Object.isFrozen(function () {}));

// Sealing: values change, nothing comes or goes.
const s = { a: 1, get g() { return 2; } };
Object.seal(s);
s.a = 3;
print(state(s), s.a, s.g);
attempt("sealed add", () => { s.b = 1; });
attempt("sealed delete", () => { delete s.a; });
Object.freeze(s);
print(state(s));

// preventExtensions alone.
const e = { k: 1 };
Object.preventExtensions(e);
e.k = 2;
delete e.k;
print(state(e), e.k, Object.isFrozen(e));
attempt("prevented add", () => { e.k = 1; });
attempt("setPrototypeOf", () => Object.setPrototypeOf(e, {}));
print(Object.setPrototypeOf(e, Object.prototype) === e);

// Dictionaries (deleted properties made it one).
const d = { a: 1, b: 2, c: 3 };
delete d.b;
Object.freeze(d);
attempt("dictionary store", () => { d.a = 5; });
print(state(d), d.a, d.c);

// Arrays, through compiled code's element stores.
function put(arr, i, v) { arr[i] = v; }
const arr = [1, 2, , 4];
for (let i = 0; i < 3; i++) put(arr, 0, i);
Object.freeze(arr);
attempt("frozen element", () => put(arr, 0, 9));
attempt("frozen hole", () => put(arr, 2, 9));
attempt("frozen push", () => arr.push(5));
attempt("frozen pop", () => arr.pop());
attempt("frozen length", () => { arr.length = 0; });
attempt("frozen sort", () => arr.sort());
print(arr.join(), arr.length, state(arr), JSON.stringify(Object.getOwnPropertyDescriptor(arr, 0)));
const sa = [3, 1, 2];
Object.seal(sa);
put(sa, 0, 5);
sa.sort();
print(sa.join(), state(sa));
attempt("sealed push", () => sa.push(1));
attempt("sealed shrink", () => { sa.length = 1; });
attempt("sealed element delete", () => { delete sa[0]; });
const pa = [1, , 3];
Object.preventExtensions(pa);
put(pa, 0, 7);
attempt("prevented hole", () => put(pa, 1, 2));
pa.length = 1;
// (V8 calls an empty array that isn't extensible frozen: its length is writable.)
print(pa.join(), pa.length, state(pa), Object.isSealed(Object.preventExtensions([])));

// Typed arrays and primitives.
attempt("freeze typed", () => Object.freeze(new Uint8Array(2)));
attempt("seal typed", () => Object.seal(new Uint8Array(2)));
// (V8 calls a typed array with elements that isn't extensible sealed: its elements are configurable.)
print(state(Object.freeze(new Uint8Array(0))), Object.isFrozen(Object.preventExtensions(new Uint8Array(1))));
print(Object.freeze(5), state(5), state("s"), Object.preventExtensions(null));

// Object.hasOwn, Number.isSafeInteger.
print(Object.hasOwn({ q: 1 }, "q"), Object.hasOwn({ q: 1 }, "toString"), Object.hasOwn([1], 0), Object.hasOwn([1], "length"));
attempt("hasOwn null", () => Object.hasOwn(null, "x"));
print([0, -0, 1.5, 2 ** 53 - 1, 2 ** 53, -(2 ** 53 - 1), NaN, Infinity, "1", 1n].map(Number.isSafeInteger).join());

// DataView's BigInt methods.
const dv = new DataView(new ArrayBuffer(16));
dv.setBigUint64(0, 0x0102030405060708n);
dv.setBigUint64(8, 0x0102030405060708n, true);
print(Array.from(new Uint8Array(dv.buffer)).join());
dv.setBigInt64(0, -2n);
print(dv.getBigInt64(0), dv.getBigUint64(0), dv.getBigUint64(8, true), dv.getBigInt64(8));
dv.setBigUint64(0, 2n ** 64n + 5n);
print(dv.getBigUint64(0), dv.getBigInt64(0, true));
attempt("bigint bounds", () => dv.getBigUint64(9));
attempt("bigint number", () => dv.setBigInt64(0, 1));
