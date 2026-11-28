import { print } from "jsos:intrinsics";

const show = (d) =>
  d === undefined
    ? "undefined"
    : Object.keys(d)
        .map((k) => k + "=" + (typeof d[k] === "function" ? "fn" : String(d[k])))
        .join(" ");

// Object.defineProperty: defaults are all false.
const o = {};
print(Object.defineProperty(o, "hidden", { value: 1 }) === o);
print(show(Object.getOwnPropertyDescriptor(o, "hidden")));
print(Object.keys(o).length + " " + o.hidden);
try {
  o.hidden = 2;
} catch (e) {
  print(e.name + ": " + e.message);
}
try {
  delete o.hidden;
} catch (e) {
  print(e.name + ": " + e.message);
}
try {
  Object.defineProperty(o, "hidden", { value: 3 });
} catch (e) {
  print(e.name + ": " + e.message);
}
Object.defineProperty(o, "visible", { value: "v", enumerable: true, writable: true, configurable: true });
print(Object.keys(o).join(","));

// Accessors.
let backing = 10;
Object.defineProperty(o, "acc", {
  get() {
    return backing;
  },
  set(v) {
    backing = v * 2;
  },
  enumerable: true,
  configurable: true,
});
o.acc = 4;
print(o.acc + " " + show(Object.getOwnPropertyDescriptor(o, "acc")));
Object.defineProperty(o, "acc", { enumerable: false });
print(Object.keys(o).join(",") + " " + o.acc);
Object.defineProperty(o, "acc", { value: "now data" });
print(show(Object.getOwnPropertyDescriptor(o, "acc")));
const getterOnly = Object.defineProperty({}, "g", { get: () => "only" });
print(show(Object.getOwnPropertyDescriptor(getterOnly, "g")));
try {
  getterOnly.g = 1;
} catch (e) {
  print(e.name + ": " + e.message);
}

// Changing what's allowed on a non-configurable writable property.
const fixed = Object.defineProperty({}, "x", { value: 1, writable: true });
Object.defineProperty(fixed, "x", { value: 2 });
Object.defineProperty(fixed, "x", { writable: false });
print(show(Object.getOwnPropertyDescriptor(fixed, "x")));

// Descriptors of other properties.
print(show(Object.getOwnPropertyDescriptor({ a: 1 }, "a")));
print(show(Object.getOwnPropertyDescriptor([5], 0)));
print(show(Object.getOwnPropertyDescriptor([5], "length")));
print(show(Object.getOwnPropertyDescriptor(function f(a) {}, "length")));
print(show(Object.getOwnPropertyDescriptor(function f(a) {}, "name")));
print(show(Object.getOwnPropertyDescriptor({}, "nope")));
print(show(Object.getOwnPropertyDescriptor(Array.prototype, "push")));
const sym = Symbol("s");
print(show(Object.getOwnPropertyDescriptor({ [sym]: "sv" }, sym)));
Object.defineProperty([], "0", { value: "elem", writable: true, enumerable: true, configurable: true });

// defineProperties and Object.create with descriptors.
const multi = Object.defineProperties({}, { a: { value: 1, enumerable: true }, b: { get: () => 2 } });
print(multi.a + multi.b + " " + Object.keys(multi).join(","));
const created = Object.create({ inherited: true }, { own: { value: "own", enumerable: true } });
print(created.own + " " + created.inherited + " " + Object.keys(created).join(","));

// getOwnPropertyNames / getOwnPropertySymbols.
const keyed = { b: 1, 2: "two", a: 2, 1: "one", [sym]: 3 };
Object.defineProperty(keyed, "hidden", { value: 0 });
print(Object.getOwnPropertyNames(keyed).join(","));
print(Object.getOwnPropertyNames([1, 2]).join(","));
print(Object.getOwnPropertyNames("ab").join(","));
print(Object.getOwnPropertyNames(function named(x, y) {}).join(","));
print(Object.getOwnPropertyNames(() => 1).join(","));
print(Object.getOwnPropertySymbols(keyed).length);

// Object.is.
print([Object.is(NaN, NaN), Object.is(0, -0), Object.is(-0, -0), Object.is("a", "a"), Object.is({}, {}), Object.is(sym, sym), Object.is(null, undefined)].join(" "));

// Array.from.
print(Array.from([1, 2, 3], (x, i) => x * 10 + i).join(","));
print(Array.from({ length: 3, 0: "a", 2: "c" }).join("|"));
print(Array.from("a😀b").length);
print(Array.from(new Set([1, 1, 2])).join(","));
print(Array.from(new Map([["k", "v"]]))[0].join("="));
print(Array.from({ length: 2 }, function () {
  return this.v;
}, { v: "this" }).join(","));
print(Array.from({ [Symbol.iterator]: () => [7, 8][Symbol.iterator]() }).join(","));

// __proto__ in object literals.
const proto = { greet: () => "hi" };
const child = { __proto__: proto, own: 1 };
print(Object.getPrototypeOf(child) === proto);
print(child.greet() + " " + Object.keys(child).join(","));
print(Object.getPrototypeOf({ __proto__: null }) === null);
print(Object.getPrototypeOf({ __proto__: 5 }) === Object.prototype);
const computed = { ["__proto__"]: "own property" };
print(Object.getPrototypeOf(computed) === Object.prototype);
print(Object.keys(computed).join(","));

// Errors.
function attempt(label, f) {
  try {
    f();
    print(label + ": no error");
  } catch (e) {
    print(label + ": " + e.name + ": " + e.message);
  }
}
attempt("primitive target", () => Object.defineProperty(1, "x", {}));
attempt("primitive descriptor", () => Object.defineProperty({}, "x", 1));
attempt("value and get", () => Object.defineProperty({}, "x", { value: 1, get() {} }));
attempt("bad getter", () => Object.defineProperty({}, "x", { get: 1 }));
attempt("redefine", () => {
  const f = Object.defineProperty({}, "x", { get: () => 1 });
  Object.defineProperty(f, "x", { value: 1 });
});
attempt("null", () => Object.getOwnPropertyDescriptor(null, "x"));
attempt("from null", () => Array.from(null));
