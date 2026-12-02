import { print } from "jsos:intrinsics";

function attempt(f) {
  try {
    print(f());
  } catch (e) {
    print(e instanceof TypeError ? "TypeError: " + e.message : e);
  }
}

print(String(Reflect));
print(Object.getOwnPropertyNames(Reflect).join());
print([Reflect.apply.length, Reflect.construct.length, Reflect.set.length, Reflect.get.length].join());

// apply and construct.
print(Reflect.apply(Math.max, undefined, [1, 3, 2]));
print(Reflect.apply(function (a, b) { return this.k + a + b; }, { k: 1 }, { length: 2, 0: 10, 1: 100 }));
class A {
  constructor(x) { this.x = x; }
}
class B {}
const ab = Reflect.construct(A, [5], B);
print(ab.x + " " + (Object.getPrototypeOf(ab) === B.prototype) + " " + (ab instanceof A));
print(Reflect.construct(A, [6]).x);
print(Reflect.construct(Date, [0]).getTime());
attempt(() => Reflect.apply({}));
attempt(() => Reflect.apply(undefined));
attempt(() => Reflect.apply(null));
attempt(() => Reflect.apply("s"));
attempt(() => Reflect.apply(1));
attempt(() => Reflect.apply(() => 1, null, null));
attempt(() => Reflect.construct(() => 1, []));
attempt(() => Reflect.construct(A, [], 1));
attempt(() => Reflect.construct(A, 1));

// get, with getters run on the receiver.
const base = { get who() { return this.name; }, name: "base" };
print(Reflect.get(base, "who") + " " + Reflect.get(base, "who", { name: "other" }));
print(Reflect.get([7, 8], 1) + " " + Reflect.get([7, 8], "length"));
attempt(() => Reflect.get(1, "a"));

// set: true or false, never a throw for what can't be written.
const o = {};
print(Reflect.set(o, "a", 1) + " " + o.a);
Object.defineProperty(o, "ro", { value: 1, writable: false, configurable: true });
print(Reflect.set(o, "ro", 2) + " " + o.ro);
print(Reflect.set({ get g() { return 1; } }, "g", 2));
let seen;
const withSetter = { set s(v) { seen = [this === withSetter, v]; } };
print(Reflect.set(withSetter, "s", 3) + " " + seen);
const receiver = {};
print(Reflect.set(withSetter, "s", 4, receiver) + " " + seen);
print(Reflect.set({ p: 1 }, "p", 2, receiver) + " " + receiver.p + " " + Object.keys(receiver));
print(Reflect.set({}, "q", 1, 5));
const frozenReceiver = Object.freeze({});
print(Reflect.set({}, "q", 1, frozenReceiver));
const arr = [1, 2];
print(Reflect.set(arr, 3, 4) + " " + arr.length);
print(Reflect.set(arr, "length", 1) + " " + arr);
print(Reflect.set(Object.freeze([1]), 0, 2));
const ta = new Uint8Array(2);
print(Reflect.set(ta, 1, 300) + " " + ta[1] + " " + Reflect.set(ta, 5, 1));
attempt(() => Reflect.set(1, "a"));

// has, ownKeys, getOwnPropertyDescriptor.
const sym = Symbol("s");
const keyed = { b: 1, 2: 0, [sym]: 1, a: 1 };
print(Reflect.has(keyed, "b") + " " + Reflect.has(keyed, "toString") + " " + Reflect.has(keyed, "z"));
print(Reflect.ownKeys(keyed).map(String).join());
print(Reflect.ownKeys([1, 2]).join());
print(JSON.stringify(Reflect.getOwnPropertyDescriptor(keyed, "a")));
print(Reflect.getOwnPropertyDescriptor(keyed, "zz"));
attempt(() => Reflect.has(1, "a"));
attempt(() => Reflect.ownKeys(1));
attempt(() => Reflect.getOwnPropertyDescriptor(1, "a"));

// defineProperty: false where Object.defineProperty throws.
const d = {};
print(Reflect.defineProperty(d, "x", { value: 1 }));
print(Reflect.defineProperty(d, "x", { value: 1 }) + " " + Reflect.defineProperty(d, "x", { value: 2 }));
print(Reflect.defineProperty(d, "x", { value: 1, writable: false, enumerable: false }));
print(Reflect.defineProperty(d, "x", { writable: true }) + " " + Reflect.defineProperty(d, "x", { enumerable: true }));
print(Reflect.defineProperty(d, "x", { get() {} }) + " " + Reflect.defineProperty(d, "x", { configurable: true }));
print(Reflect.defineProperty(d, "nan", { value: NaN }) + " " + Reflect.defineProperty(d, "nan", { value: NaN }));
print(Reflect.defineProperty(d, "zero", { value: 0 }) + " " + Reflect.defineProperty(d, "zero", { value: -0 }));
const getter = () => 1;
print(Reflect.defineProperty(d, "acc", { get: getter }) + " " + Reflect.defineProperty(d, "acc", { get: getter }) +
      " " + Reflect.defineProperty(d, "acc", { get: () => 2 }) + " " + Reflect.defineProperty(d, "acc", { value: 1 }));
print(Reflect.defineProperty(Object.preventExtensions({}), "x", { value: 1 }));
const w = {};
Object.defineProperty(w, "v", { value: 1, writable: true });
print(Reflect.defineProperty(w, "v", { value: 2 }) + " " + w.v + " " + Reflect.defineProperty(w, "v", { writable: false }) +
      " " + Reflect.defineProperty(w, "v", { value: 3 }) + " " + w.v);
attempt(() => Object.defineProperty(d, "x", { value: 1 }));
attempt(() => Object.defineProperty(d, "x", { value: 3 }));
attempt(() => Reflect.defineProperty(1, "a", {}));
attempt(() => Reflect.defineProperty({}, "a", 1));

// deleteProperty.
const del = { a: 1 };
Object.defineProperty(del, "fixed", { value: 1 });
print(Reflect.deleteProperty(del, "a") + " " + ("a" in del) + " " + Reflect.deleteProperty(del, "fixed") +
      " " + Reflect.deleteProperty(del, "none"));
print(Reflect.deleteProperty(Object.seal([1]), 0) + " " + Reflect.deleteProperty([1, 2], "length"));
attempt(() => Reflect.deleteProperty(1, "a"));

// Prototypes and extensibility.
const p1 = {}, child = Object.create(p1);
print(Reflect.getPrototypeOf(child) === p1);
print(Reflect.setPrototypeOf(child, null) + " " + Reflect.getPrototypeOf(child));
print(Reflect.setPrototypeOf(p1, child) + " " + Reflect.setPrototypeOf(child, p1) + " " + Reflect.setPrototypeOf(p1, child));
const sealed = Object.preventExtensions({});
print(Reflect.setPrototypeOf(sealed, Object.prototype) + " " + Reflect.setPrototypeOf(sealed, null));
const ext = {};
print(Reflect.isExtensible(ext) + " " + Reflect.preventExtensions(ext) + " " + Reflect.isExtensible(ext));
attempt(() => Reflect.getPrototypeOf(1));
attempt(() => Reflect.setPrototypeOf({}, 1));
attempt(() => Reflect.setPrototypeOf(1, null));
attempt(() => Reflect.isExtensible(1));
attempt(() => Reflect.preventExtensions(1));

// What compiled helpers for super property writes do.
class Base {
  set v(x) { this._v = x * 2; }
}
class Derived extends Base {
  set v(x) { Reflect.set(Base.prototype, "v", x, this); }
}
const dv = new Derived();
dv.v = 4;
print(dv._v);
