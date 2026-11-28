import { print } from "jsos:intrinsics";

// for...of over arrays keeps no iterator object while nothing could see it
// (jsos_for_of_start). These are the ways something could.

// The array changes during the loop: length is read at every step.
const shrink = [1, 2, 3, 4];
for (const v of shrink) {
  if (v === 2) shrink.length = 3;
  print("shrink " + v);
}
// Holes look up the prototype chain.
Array.prototype[1] = "from proto";
const holey = [0, , 2];
for (const v of holey) print("hole " + v);
delete Array.prototype[1];

// An array-like with Array.prototype.values as its iterator: length and
// elements come through [[Get]].
const like = {
  get length() {
    print("length read");
    return 2;
  },
  0: "a",
  1: "b",
  [Symbol.iterator]: Array.prototype.values,
};
for (const v of like) print("like " + v);

// Nested loops over the same array each keep their own place.
const pair = [1, 2];
for (const a of pair) for (const b of pair) print("nested " + a + b);

// Recursion: each frame its own place.
function walk(t, depth) {
  for (const k of t) {
    print("walk " + depth + " " + (Array.isArray(k) ? "list" : k));
    if (Array.isArray(k)) walk(k, depth + 1);
  }
}
walk([1, [2, [3]], 4], 0);

// A `return` on %ArrayIteratorPrototype% sees a real iterator, at the right
// place, on break, on return and on throw; not when the loop runs out.
const ArrayIteratorPrototype = Object.getPrototypeOf([][Symbol.iterator]());
ArrayIteratorPrototype.return = function () {
  const rest = [];
  for (let r = this.next(); !r.done; r = this.next()) rest.push(r.value);
  print("return called, " + Object.prototype.toString.call(this) + ", rest " + rest.join(","));
  return {};
};
for (const v of [1, 2, 3, 4]) if (v === 2) break;
(function () {
  for (const v of [5, 6, 7]) if (v === 5) return;
})();
try {
  for (const v of [8, 9]) throw "thrown at " + v;
} catch (e) {
  print(e);
}
for (const v of [10]) print("ran out " + v);
delete ArrayIteratorPrototype.return;
// ...or as a getter, which runs with the iterator as `this`.
Object.defineProperty(Object.prototype, "return", {
  get() {
    print("getter this is an iterator: " + (Object.getPrototypeOf(this) === ArrayIteratorPrototype));
    return undefined;
  },
  configurable: true,
});
for (const v of [1, 2]) break;
delete Object.prototype.return;

// A replaced `next` is called with the iterator; it is read once, before
// the first step, so replacing it during the loop changes nothing.
const builtinNext = ArrayIteratorPrototype.next;
ArrayIteratorPrototype.next = function () {
  const r = builtinNext.call(this);
  if (!r.done) r.value = "patched " + r.value;
  return r;
};
for (const v of [1, 2]) print(v);
ArrayIteratorPrototype.next = builtinNext;
for (const v of [1, 2]) {
  ArrayIteratorPrototype.next = () => ({ done: true });
  print("unchanged " + v);
}
ArrayIteratorPrototype.next = builtinNext;
for (const v of ["restored"]) print(v);

// A replaced Array.prototype[Symbol.iterator].
const values = Array.prototype[Symbol.iterator];
Array.prototype[Symbol.iterator] = function () {
  let i = this.length;
  return { next: () => (i > 0 ? { value: this[--i], done: false } : { done: true }) };
};
for (const v of [1, 2, 3]) print("backwards " + v);
Array.prototype[Symbol.iterator] = values;
// An own Symbol.iterator on one array.
const own = [1, 2];
own[Symbol.iterator] = () => ["own"][Symbol.iterator]();
for (const v of own) print(v);
