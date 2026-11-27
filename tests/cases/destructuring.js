import { print } from "jsos:intrinsics";

// Object patterns: shorthand, renaming, defaults, nesting, computed keys, rest.
const point = { x: 1, y: 2, z: 3, meta: { tag: "p", list: [10, 20, 30] } };
const { x, y: why, missing = "dflt", meta: { tag, list: [first, , third] } } = point;
print(`${x} ${why} ${missing} ${tag} ${first} ${third}`);
const key = "z";
const { [key]: zed, ...others } = point;
print(zed + " " + Object.keys(others).join(","));

// Array patterns: holes, defaults, rest, nesting.
const [a, , b = "b default", [c, d] = [5, 6], ...tail] = [1, 2, undefined, undefined, 7, 8, 9];
print(`${a} ${b} ${c} ${d} ${tail.join("|")}`);
const [only] = [];
print(only);

// Defaults are only evaluated when needed, and see earlier bindings.
let evaluated = 0;
const { p = ++evaluated, q = p + 100 } = { p: 7 };
print(`${p} ${q} ${evaluated}`);

// Anonymous functions take their binding's name.
const { f = () => {}, g = function () {} } = {};
const [h = () => {}] = [];
print(f.name + " " + g.name + " " + h.name);

// var and let in loops.
const pairs = [[1, "one"], [2, "two"], [3, "three"]];
for (let i = 0; i < pairs.length; i++) {
  var [num, word] = pairs[i];
  print(num + "=" + word);
}
print("after loop: " + num + " " + word);

// Parameters, with defaults for the whole pattern and its parts.
function describe({ name, age = "?" } = {}, [first2, ...more] = ["none"]) {
  return `${name} (${age}) ${first2} +${more.length}`;
}
print(describe({ name: "ada", age: 36 }, ["x", "y", "z"]));
print(describe({ name: "bob" }));
print(describe());
const swap = ([l, r]) => [r, l];
print(swap([1, 2]).join(","));
function rest(...[r1, r2]) {
  return r1 + r2;
}
print(rest(20, 22));
print(describe.length + " " + swap.length);
[[1, 2], [3, 4]].forEach(([m, n], i) => print(`${i}: ${m * n}`));

// Closures capture destructured bindings.
const fns = [];
for (let i = 0; i < 3; i++) {
  const { v } = { v: i * 10 };
  fns.push(() => v);
}
print(fns.map((fn) => fn()).join(","));

// Assignment patterns, including member targets and swaps.
let s = 1, t = 2;
[s, t] = [t, s];
print(s + " " + t);
const target = {};
const arr = [];
({ a: target.a, b: arr[0], c: target["c"] = "c default" } = { a: "A", b: "B" });
print(target.a + " " + arr[0] + " " + target.c);
let u, w, rest2;
({ u, w = "w default", ...rest2 } = { u: "U", extra1: 1, extra2: 2 });
print(u + " " + w + " " + Object.keys(rest2).join(","));
let deep;
[[deep], ...[target.tailHead]] = [["D"], "T"];
print(deep + " " + target.tailHead);
const result = ({ u } = { u: "value of the assignment" });
print(result.u + " / " + u);

// Strings, numbers and booleans are objects for object patterns.
const { length } = "hello";
const { toString } = 5;
print(length + " " + typeof toString);
