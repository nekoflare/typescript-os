// Object.prototype.propertyIsEnumerable: own properties only, any key.
import { print } from "jsos:intrinsics";
const s = Symbol("s");
const hidden = Symbol("hidden");
const o = { a: 1, [s]: 2, 3: "three" };
Object.defineProperty(o, "b", { value: 1, enumerable: false });
Object.defineProperty(o, hidden, { value: 1, enumerable: false });
Object.defineProperty(o, "g", { get: () => 1, enumerable: true });
for (const k of ["a", "b", "g", "missing", "toString", 3, "3", s, hidden, Symbol("other")])
  print(`${String(k)}: ${o.propertyIsEnumerable(k)}`);
print(`inherited: ${Object.create(o).propertyIsEnumerable("a")}`);
print(`array: ${[1, 2].propertyIsEnumerable(0)} ${[1, 2].propertyIsEnumerable("length")}`);
print(`function: ${(function f(x) {}).propertyIsEnumerable("name")} ${(function f(x) {}).propertyIsEnumerable("prototype")}`);
print(`built-in: ${Promise.propertyIsEnumerable(Symbol.species)} ${Math.propertyIsEnumerable("PI")} ${Promise.prototype.propertyIsEnumerable(Symbol.toStringTag)}`);
print(`string: ${"abc".propertyIsEnumerable(0)} ${"abc".propertyIsEnumerable("length")} ${"abc".propertyIsEnumerable(5)}`);
const key = { toString: () => "a" };
print(`key converted: ${o.propertyIsEnumerable(key)}`);
