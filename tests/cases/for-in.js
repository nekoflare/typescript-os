import { print } from "jsos:intrinsics";

// Order: integer keys ascending, then strings in insertion order
let o = { b: 1, 2: "two", a: 2, 1: "one", "10": "ten", "01": "zero-one", [-1]: "neg" };
let order = "";
for (let k in o) order += k + " ";
print(order);

// var, existing variable and member targets
for (var v in { x: 1 }) {}
print(v);
let existing;
for (existing in { first: 1, second: 2 }) {}
print(existing);
let holder = {};
for (holder.key in { m: 1, n: 2 }) {}
print(holder.key);
let arr = [];
let idx = 0;
for (arr[idx++] in { p: 1, q: 2 }) {}
print(arr);

// null, undefined and primitives
for (let k in null) print("never");
for (let k in undefined) print("never");
for (let k in 42) print("never");
for (const k in "hi") print("str " + k);

// break, continue and labels
let seen = "";
outer: for (let k in { a: 1, b: 2, c: 3, d: 4 }) {
  if (k === "b") continue;
  for (let j in [0, 1]) {
    if (k === "d") break outer;
    seen += k + j + " ";
  }
}
print(seen);

// Keys added during the loop are not visited
let grow = { a: 1 };
let visited = 0;
for (let k in grow) {
  grow["n" + visited] = 1;
  visited++;
}
print(visited);

// Keys are strings
for (let k in [7]) print(typeof k);
