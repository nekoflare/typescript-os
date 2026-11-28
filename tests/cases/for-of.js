import { print } from "jsos:intrinsics";

// Arrays, strings, Maps, Sets, arguments.
for (const x of [1, 2, 3]) print("array " + x);
for (const c of "hé😀!") print("char " + c + " " + c.length);
const m = new Map([
  ["a", 1],
  ["b", 2],
]);
for (const [k, v] of m) print("map " + k + "=" + v);
for (const k of m.keys()) print("key " + k);
for (const v of m.values()) print("value " + v);
for (const e of m.entries()) print("entry " + e.join(":"));
const s = new Set(["x", "y", "x"]);
for (const v of s) print("set " + v);
for (const [v1, v2] of s.entries()) print("set entry " + v1 + v2);
function args() {
  for (const a of arguments) print("argument " + a);
}
args("p", "q");
for (const [i, v] of ["a", "b"].entries()) print(i + ":" + v);
for (const i of ["a", "b"].keys()) print("index " + i);
for (const v of [7, 8].values()) print("values " + v);

// Holes are undefined; arrays changed during the loop are seen live.
for (const v of [1, , 3]) print("hole " + v);
const grow = [1, 2];
for (const v of grow) {
  if (grow.length < 5) grow.push(v * 10);
  print("live " + v);
}

// The head: var, let, const, destructuring, defaults, assignment targets.
for (var vv of [1, 2]);
print("var after loop " + vv);
let target;
for (target of ["t1", "t2"]);
print("assigned " + target);
const obj = {};
for (obj.prop of ["p1", "p2"]);
print("member " + obj.prop);
for (const { name, age = 99 } of [{ name: "ann", age: 3 }, { name: "bob" }]) print(name + " " + age);
let first, rest;
for ([first, ...rest] of [[1, 2, 3]]) print(first + " " + rest);

// A fresh binding per iteration.
const fns = [];
for (const i of [1, 2, 3]) fns.push(() => i);
print(fns.map((f) => f()).join(","));

// break, continue, labels, return.
for (const x of [1, 2, 3, 4, 5]) {
  if (x === 2) continue;
  if (x === 4) break;
  print("loop " + x);
}
outer: for (const a of [1, 2]) {
  for (const b of ["x", "y", "z"]) {
    if (b === "y") continue outer;
    print(a + b);
  }
}
function findFirst(list, pred) {
  for (const v of list) if (pred(v)) return v;
  return "none";
}
print(findFirst([1, 4, 9], (v) => v > 3));

// A custom iterable, and closing it (return()) when the loop exits early.
function counting(n, log) {
  return {
    [Symbol.iterator]() {
      let i = 0;
      return {
        next() {
          return i < n ? { value: i++, done: false } : { value: undefined, done: true };
        },
        return() {
          log.push("closed at " + i);
          return {};
        },
      };
    },
  };
}
let log = [];
for (const v of counting(3, log)) log.push(v);
print("exhausted: " + log.join(" "));
log = [];
for (const v of counting(5, log)) {
  log.push(v);
  if (v === 1) break;
}
print("break: " + log.join(" "));
log = [];
(function () {
  for (const v of counting(5, log)) if (v === 2) return;
})();
print("return: " + log.join(" "));
log = [];
try {
  for (const v of counting(5, log)) if (v === 3) throw "boom";
} catch (e) {
  log.push("caught " + e);
}
print("throw: " + log.join(" "));
log = [];
outer2: for (const a of [1, 2]) {
  for (const v of counting(5, log)) if (v === 1) continue outer2;
}
print("continue outer: " + log.join(" "));
log = [];
for (const v of counting(3, log)) {
  if (v === 1) continue;
  log.push(v);
}
print("continue: " + log.join(" "));
log = [];
try {
  for (const v of counting(3, log)) {
    try {
      throw "inner";
    } finally {
      log.push("finally " + v);
      break;
    }
  }
} catch (e) {
  log.push("never");
}
print("finally break: " + log.join(" "));

// An error from next() doesn't close the iterator; one from return() is
// dropped when the body threw, and thrown when the loop broke out.
const badNext = {
  [Symbol.iterator]() {
    return {
      next() {
        throw "next failed";
      },
      return() {
        print("never closed");
        return {};
      },
    };
  },
};
try {
  for (const v of badNext) print(v);
} catch (e) {
  print(e);
}
const badReturn = {
  [Symbol.iterator]() {
    return {
      next: () => ({ value: 1, done: false }),
      return() {
        throw "return failed";
      },
    };
  },
};
try {
  for (const v of badReturn) throw "body failed";
} catch (e) {
  print(e);
}
try {
  for (const v of badReturn) break;
} catch (e) {
  print(e);
}

// Not iterable.
function attempt(label, f) {
  try {
    f();
  } catch (e) {
    print(label + ": " + e.name + ": " + e.message);
  }
}
const plain = {};
const nothing = undefined;
attempt("object", () => {
  for (const x of plain);
});
attempt("undefined", () => {
  for (const x of nothing);
});
attempt("bad result", () => {
  for (const x of { [Symbol.iterator]: () => ({ next: () => 1 }) });
});

// Iterators are iterable themselves, and can be stepped by hand.
const it = [10, 20][Symbol.iterator]();
print(it[Symbol.iterator]() === it);
const r = it.next();
print(r.value + " " + r.done);
for (const v of it) print("rest " + v);
const done = it.next();
print(done.value + " " + done.done);
print(Object.prototype.toString.call(it));
