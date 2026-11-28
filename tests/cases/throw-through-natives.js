import { print } from "jsos:intrinsics";

// Exceptions from callbacks unwind through built-in functions.
function attempt(label, f) {
  try {
    print(label + ": " + f());
  } catch (e) {
    print(label + " threw " + e);
  }
}

const visited = [];
attempt("forEach", () =>
  [1, 2, 3, 4].forEach((v) => {
    visited.push(v);
    if (v === 2) throw "at " + v;
  }),
);
print("visited " + visited.join(","));
attempt("map", () => [1, 2, 3].map((v) => (v === 3 ? thrower("map " + v) : v)));
attempt("filter", () => [1, 2].filter(() => thrower("filter")));
attempt("some", () => [1].some(() => thrower("some")));
attempt("every", () => [1].every(() => thrower("every")));
attempt("find", () => [1].find(() => thrower("find")));
attempt("findIndex", () => [1].findIndex(() => thrower("findIndex")));
attempt("findLast", () => [1].findLast(() => thrower("findLast")));
attempt("findLastIndex", () => [1].findLastIndex(() => thrower("findLastIndex")));
attempt("reduce", () => [1, 2, 3].reduce((a, b) => (b === 3 ? thrower("reduce at " + a) : a + b)));
attempt("reduceRight", () => [1, 2].reduceRight(() => thrower("reduceRight")));
attempt("sort", () => [3, 1, 2].sort(() => thrower("sort")));

// The array a throwing sort comparator saw is still usable afterwards.
const sortMe = [5, 4, 3, 2, 1];
let calls = 0;
attempt("sort midway", () =>
  sortMe.sort((a, b) => {
    if (++calls === 3) throw "comparator";
    return a - b;
  }),
);
print(sortMe.length + " " + sortMe.slice().sort((a, b) => a - b).join(","));

// Map.prototype.forEach, then the map still works (including deletion).
const m = new Map([
  ["a", 1],
  ["b", 2],
  ["c", 3],
]);
attempt("Map forEach", () =>
  m.forEach((v, k) => {
    if (k === "b") throw "map at " + k;
  }),
);
m.delete("a");
m.set("d", 4);
const keys = [];
m.forEach((v, k) => keys.push(k));
print("map keys " + keys.join(","));
for (let i = 0; i < 100; i++) m.set("k" + i, i);
for (let i = 0; i < 100; i++) m.delete("k" + i);
print("map size " + m.size);

// toString and valueOf that throw, called by operators and built-ins.
const badString = {
  toString() {
    throw "toString";
  },
};
const badValue = {
  valueOf() {
    throw "valueOf";
  },
};
attempt("concat", () => "x" + badString);
attempt("template", () => `${badString}`);
attempt("arith", () => badValue * 2);
attempt("compare", () => badValue < 1);
attempt("loose eq", () => badValue == 1);
attempt("String()", () => String(badString));
attempt("join", () => [1, badString, 3].join("-"));
attempt("property key", () => ({})[badString]);
attempt("unary plus", () => +badValue);
attempt("increment", () => {
  let v = badValue;
  v++;
  return v;
});

// join after a throwing element can still join that array again.
const joined = [1, 2];
const flaky = {
  fail: true,
  toString() {
    if (this.fail) {
      this.fail = false;
      throw "flaky";
    }
    return "ok";
  },
};
joined.push(flaky);
attempt("join flaky", () => joined.join(","));
attempt("join again", () => joined.join(","));
// A cyclic array still joins to "" for the cycle after a failed join.
const cyclic = [1, badString];
cyclic.push(cyclic);
attempt("cyclic join", () => cyclic.join(","));
cyclic[1] = 2;
attempt("cyclic join again", () => cyclic.join(","));

// Getters and setters reached through built-ins.
const getterObj = {
  get boom() {
    throw "getter via Object.values";
  },
};
attempt("Object.values", () => Object.values(getterObj));
attempt("Object.assign", () => Object.assign({}, getterObj));
attempt("spread", () => ({ ...getterObj }));
const setterTarget = {
  set x(v) {
    throw "setter via assign " + v;
  },
};
attempt("assign setter", () => Object.assign(setterTarget, { x: 1 }));

// Exceptions through call/apply/bind of built-ins.
attempt("forEach.call", () => Array.prototype.forEach.call([1], () => thrower("forEach.call")));
attempt("apply", () => thrower.apply(null, ["applied"]));
attempt("bound", () => thrower.bind(null, "bound")());

// Nested callbacks through several built-ins at once.
attempt("nested", () =>
  [1, 2].map((a) =>
    [3, 4].map((b) => {
      if (a === 2 && b === 4) throw "nested " + a + b;
      return a * b;
    }),
  ),
);

// Catching inside a callback lets the built-in carry on.
const results = [1, 2, 3].map((v) => {
  try {
    if (v === 2) throw "skip";
    return v;
  } catch (e) {
    return e;
  }
});
print(results.join(","));

// A constructor called by the runtime throws.
function Failing() {
  throw "constructor via new";
}
attempt("new", () => new Failing());

function thrower(v) {
  throw v;
}
