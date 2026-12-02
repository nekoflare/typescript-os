import { print } from "jsos:intrinsics";

// Running out of stack is a RangeError, which can be caught, and the
// program goes on (again and again).
function down(n) {
  return down(n + 1) + 1;
}
for (let i = 0; i < 3; i++) {
  try {
    down(0);
    print("no error");
  } catch (e) {
    print(e instanceof RangeError ? e.name + ": " + e.message : "other: " + e);
  }
}

// Through methods, closures and constructors.
const o = {
  m() {
    return this.m();
  },
};
try {
  o.m();
} catch (e) {
  print(e.message);
}
class Deep {
  constructor() {
    this.next = new Deep();
  }
}
try {
  new Deep();
} catch (e) {
  print(e.constructor.name);
}

// Through the runtime's natives: Function.prototype.call and apply,
// getters, toString, Array.prototype.map.
function viaCall() {
  return viaCall.call(null);
}
function viaApply() {
  return viaApply.apply(null, []);
}
const viaGetter = {
  get x() {
    return this.x;
  },
};
const viaToString = {
  toString() {
    return "" + this;
  },
};
function viaMap(a) {
  return [a].map(viaMap);
}
for (const f of [viaCall, viaApply, () => viaGetter.x, () => String(viaToString), () => viaMap(0)]) {
  try {
    f();
  } catch (e) {
    print(e instanceof RangeError);
  }
}

// finally blocks run on the way out, and mutual recursion counts too.
let finallies = 0;
function withFinally(n) {
  try {
    return withFinally(n + 1);
  } finally {
    if (n === 0) finallies++;
  }
}
try {
  withFinally(0);
} catch (e) {
  print(e.name + " " + finallies);
}
const isEven = (n) => (n === 0 ? true : isOdd(n - 1));
const isOdd = (n) => (n === 0 ? false : isEven(n - 1));
try {
  isEven(1e9);
} catch (e) {
  print(e.name);
}

// Async functions and generators.
async function deepAsync(n) {
  return deepAsync(n + 1);
}
deepAsync(0).catch((e) => print("async " + e.name));
function* deepGen() {
  yield* deepGen();
}
try {
  deepGen().next();
} catch (e) {
  print("generator " + e.name);
}

// After all of it, the stack is as deep as before.
let depth = 0;
function measure() {
  depth++;
  measure();
}
try {
  measure();
} catch (e) {
  print(depth > 1000);
}
