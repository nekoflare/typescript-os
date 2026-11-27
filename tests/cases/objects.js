import { print, gc } from "jsos:intrinsics";

// Literals, property get and set
let o = { a: 1, "b c": 2, 3: "three", ["comp" + "uted"]: true };
print(o.a);
print(o["b c"]);
print(o[3]);
print(o["3"]);
print(o.computed);
print(o.missing);
o.a = 10;
o.d = "new";
o["e"] = o.a + 1;
print(o.a + " " + o.d + " " + o.e);

// Compound, logical and update assignment on properties
o.a += 5;
o.a *= 2;
print(o.a);
o.n ??= 7;
o.n ??= 8;
o.t ||= "set";
o.a &&= "and";
print(o.n + " " + o.t + " " + o.a);
let counter = { c: 0 };
print(counter.c++);
print(++counter.c);
counter["c"]--;
print(counter.c);

// Keys are converted with ToPropertyKey
let k = { 1: "one" };
print(k[1] + k["1"] + k[1.0]);
k[true] = "t";
k[null] = "n";
k[undefined] = "u";
print(k.true + k.null + k.undefined);
let nested = {};
k[nested] = "obj";
print(k["[object Object]"]);

// Duplicate keys: the last value wins, the first position stays
let dup = { x: 1, y: 2, x: 3 };
for (let key in dup) print(key + "=" + dup[key]);

// Nesting and identity
let tree = { left: { value: 1 }, right: { value: 2 } };
print(tree.left.value + tree.right.value);
tree.left.value = 40;
print(tree.left.value);
let same = tree.left;
print(same === tree.left);
print({} === {});
print(same == tree.left);

// Spread copies own enumerable properties in order
let base = { p: 1, q: 2 };
let copy = { z: 0, ...base, q: 3, ...null, ...undefined, ..."hi" };
for (let key in copy) print(key + ":" + copy[key]);

// typeof, truthiness, ToString, ToPrimitive in operators
print(typeof o);
print(typeof null);
print(!{} + " " + !!{});
print(String({}) === undefined);
print("" + {});
print({} + 1);
print(o == "[object Object]");
print({} == {});
print(+{});

// Objects survive collection
let keep = { label: "kept" };
for (let i = 0; i < 20000; i++) {
  let tmp = { i: i, s: "x" + i };
  keep.last = tmp.s;
}
gc();
print(keep.label + " " + keep.last);

// String() and Number()
print(String() === "" && Number() === 0);
print(String([1, [2]]) + Number("0x10") + Number([7]));
