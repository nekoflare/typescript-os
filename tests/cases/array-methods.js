import { print } from "jsos:intrinsics";

const a = [5, 1, 4];
print(a.push(2, 3) + " " + a);
print(a.pop() + " " + a);
print(a.shift() + " " + a);
print(a.unshift(9, 8) + " " + a);
print(a.slice(1, 3) + " | " + a.slice(-2) + " | " + a.slice());
print(a.indexOf(4) + " " + a.indexOf(7) + " " + a.lastIndexOf(9) + " " + a.includes(1) + " " + [NaN].includes(NaN) + " " + [NaN].indexOf(NaN));

// splice: remove, insert, replace
const s = [1, 2, 3, 4, 5];
print(s.splice(1, 2) + " " + s);
print(s.splice(1, 0, "a", "b") + "|" + s);
print(s.splice(-1, 1, "z") + " " + s);
print(s.splice(2) + " " + s);
// mitt's off(): splice(indexOf(x) >>> 0, 1) is a no-op... except it removes the last when missing
const h = ["x", "y"];
h.splice(h.indexOf("nope") >>> 0, 1);
print(h);

print([1, 2, 3].map((x, i) => x * 10 + i));
print([1, 2, 3, 4].filter((x) => x % 2 === 0));
print([1, 2, 3, 4].reduce((acc, x) => acc + x) + " " + [1, 2, 3].reduce((acc, x) => acc + x, 10) + " " + ["a", "b", "c"].reduceRight((acc, x) => acc + x));
print([1, 2, 3].some((x) => x > 2) + " " + [1, 2, 3].every((x) => x > 2));
print([5, 12, 8].find((x) => x > 6) + " " + [5, 12, 8].findIndex((x) => x > 6) + " " + [5, 12, 8].findLast((x) => x > 6) + " " + [5, 12, 8].findLastIndex((x) => x > 100));
let total = 0;
[1, 2, 3].forEach(function (x) { total += x * this.k; }, { k: 2 });
print(total);
print([1, [2, 3]].concat([4], 5, [[6]]).length + " " + [1, 2].concat([3, 4]));
print([1, 2, 3].join("-") + " " + [null, undefined, 1].join() + " " + [[1, 2], [3]].join(";"));
print([1, 2, 3].reverse() + " " + [1, 2, 3, 4, 5].fill(0, 1, 3) + " " + [1, 2, 3].at(-1));

// sort: default (by string), with comparator, stable, undefined last
print([10, 9, 1, 100, 25].sort());
print([10, 9, 1, 100, 25].sort((x, y) => x - y));
const people = [{ n: "b", a: 2 }, { n: "a", a: 1 }, { n: "c", a: 2 }, { n: "d", a: 1 }];
print(people.sort((x, y) => x.a - y.a).map((p) => p.n).join(""));
print([3, undefined, 1].sort() + " " + [3, undefined, 1].sort().length);

// holes are skipped by callbacks
const holes = [1, , 3];
let visits = 0;
holes.forEach(() => visits++);
print(visits + " " + holes.map((x) => x * 2) + " " + (1 in holes.map((x) => x)));

// Array statics
print(Array.isArray([]) + " " + Array.isArray({}) + " " + Array.of(7, 8) + " " + Array(3).length + " " + new Array(1, 2) + " " + Array("x"));

// Generic methods on array-likes
const like = { length: 2, 0: "a", 1: "b" };
print(Array.prototype.join.call(like, "+") + " " + Array.prototype.map.call(like, (x) => x.toUpperCase === undefined ? x : x + x));
Array.prototype.push.call(like, "c");
print(like.length + " " + like[2]);

// Object statics
const o = { x: 1, y: 2 };
print(Object.values(o) + " " + Object.entries(o).map((e) => e.join("=")).join("&"));
print(JSONish(Object.assign({}, o, { z: 3 }, null)));
function JSONish(v) { return Object.keys(v).map((k) => k + ":" + v[k]).join(","); }
