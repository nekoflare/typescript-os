// Async functions: every form, what they return, this, arguments, parameters.
import { print } from "jsos:intrinsics";

const show = (name) => [(v) => print(`${name}: fulfilled ${String(v)}`), (e) => print(`${name}: rejected ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`)];

// Declarations, expressions, arrows, methods.
async function declared(x) {
  return `declared ${x}`;
}
const expressed = async function named(x) {
  return `expressed ${x} (${typeof named})`;
};
const arrow = async (x) => `arrow ${x}`;
const arrowBlock = async (x) => {
  return `arrow block ${x}`;
};
const arrowNoParens = async x => `arrow no parens ${x}`;
const obj = {
  async method(x) {
    return `method ${x} ${this === obj}`;
  },
  async ["computed" + "Name"](x) {
    return `computed ${x}`;
  },
};
class C {
  constructor() {
    this.tag = "instance";
  }
  async method(x) {
    return `class method ${x} ${this.tag}`;
  }
  static async staticMethod(x) {
    return `static ${x} ${this === C}`;
  }
}
declared(1).then(...show("declaration"));
expressed(2).then(...show("expression"));
arrow(3).then(...show("arrow"));
arrowBlock(4).then(...show("arrow with a block"));
arrowNoParens(5).then(...show("arrow without parens"));
obj.method(6).then(...show("object method"));
obj.computedName(7).then(...show("computed method"));
new C().method(8).then(...show("class method"));
C.staticMethod(9).then(...show("static method"));

// What they are.
print(`typeof: ${typeof declared}, name: ${declared.name}, length: ${declared.length}, ${expressed.name} ${arrow.name} ${obj.method.name}`);
print(`returns a new promise each call: ${declared(1) !== declared(1)}, ${declared(1) instanceof Promise}`);
print(`no prototype property: ${declared.prototype === undefined} ${Object.prototype.hasOwnProperty.call(declared, "prototype")}`);
const AsyncFunctionPrototype = Object.getPrototypeOf(declared);
const AsyncFunction = AsyncFunctionPrototype.constructor;
print(`AsyncFunction: ${AsyncFunction.name} ${AsyncFunction.length} ${Object.prototype.toString.call(declared)} ${AsyncFunctionPrototype[Symbol.toStringTag]}`);
print(`  shared by every form: ${[expressed, arrow, obj.method, C.staticMethod, new C().method].every((f) => Object.getPrototypeOf(f) === AsyncFunctionPrototype)}`);
print(`  chain: ${Object.getPrototypeOf(AsyncFunctionPrototype) === Function.prototype} ${Object.getPrototypeOf(AsyncFunction) === Function} ${declared instanceof Function} ${declared instanceof AsyncFunction}`);
print(`  plain functions aren't: ${Object.getPrototypeOf(function () {}) === Function.prototype} ${typeof globalThis.AsyncFunction}`);
const ctorDesc = Object.getOwnPropertyDescriptor(AsyncFunctionPrototype, "constructor");
print(`  constructor: writable ${ctorDesc.writable} enumerable ${ctorDesc.enumerable} configurable ${ctorDesc.configurable}`);
try {
  new declared();
} catch (e) {
  print(`new on an async function: ${e.name}: ${e.message}`);
}
try {
  new arrow();
} catch (e) {
  print(`new on an async arrow: ${e.name}: ${e.message}`);
}

// The body runs synchronously up to the first await.
let order = [];
async function syncPart() {
  order.push("body start");
  await undefined;
  order.push("after await");
}
order.push("before call");
syncPart();
order.push("after call");
print(`sync part: ${order.join(", ")}`);
Promise.resolve().then(() => print(`a tick later: ${order.join(", ")}`));

// A body without await still settles asynchronously.
let settled = false;
(async () => {})().then(() => (settled = true));
print(`no await, settled synchronously? ${settled}`);

// Return values: undefined, values, promises, thenables, rejections.
(async () => {})().then(...show("falls off the end"));
(async () => {
  return;
})().then(...show("bare return"));
(async () => Promise.resolve("a promise"))().then(...show("returns a promise"));
(async () => Promise.reject(new Error("returned rejection")))().then(...show("returns a rejected promise"));
(async () => ({
  then(res) {
    res("a thenable");
  },
}))().then(...show("returns a thenable"));
(async () => {
  throw new TypeError("thrown");
})().then(...show("throws"));
(async () => {
  throw "a string";
})().then(...show("throws a string"));

// this
const holder = {
  name: "holder",
  async plain() {
    await null;
    return this.name;
  },
  async withArrow() {
    const inner = async () => {
      await null;
      return this.name;
    };
    return inner();
  },
};
holder.plain().then(...show("this after an await"));
holder.withArrow().then(...show("this in a nested async arrow"));
const unbound = holder.plain;
unbound().then(...show("this when called unbound"), (e) => print(`this when called unbound: rejected ${e.name}`));

// arguments
async function args() {
  const first = arguments.length;
  await null;
  return `${first} ${arguments.length} ${Array.prototype.slice.call(arguments).join("+")}`;
}
args(1, 2, 3).then(...show("arguments across an await"));

// Parameters: defaults, rest, destructuring; errors in them reject.
async function params(a, b = a * 2, ...rest) {
  await null;
  return `${a} ${b} [${rest}]`;
}
params(1).then(...show("defaults"));
params(1, 5, 6, 7).then(...show("rest"));
async function destructured({ x, y = "dy" }, [first, ...others]) {
  await null;
  return `${x} ${y} ${first} [${others}]`;
}
destructured({ x: "dx" }, [1, 2, 3]).then(...show("destructured parameters"));
const thrower = () => {
  throw new RangeError("from a default");
};
async function badDefault(a = thrower()) {
  return a;
}
let syncThrow = false;
try {
  badDefault().then(...show("a throwing default rejects"));
} catch (e) {
  syncThrow = true;
}
print(`a throwing default threw synchronously: ${syncThrow}`);
destructured(null, []).catch((e) => print(`destructuring null rejects: ${e.name}`));

// Closures over variables that change across awaits.
async function counter() {
  let n = 0;
  const bump = () => ++n;
  bump();
  await null;
  bump();
  await null;
  return n + bump();
}
counter().then(...show("closure across awaits"));
let shared = 0;
async function incrementer(id) {
  for (let i = 0; i < 3; i++) {
    const seen = shared;
    await null;
    shared = seen + 1;
    print(`incrementer ${id}: saw ${seen}, wrote ${shared}`);
  }
}
incrementer("a");
incrementer("b");

// Recursion.
async function fib(n) {
  if (n < 2) return n;
  return (await fib(n - 1)) + (await fib(n - 2));
}
fib(15).then(...show("recursive fib(15)"));
print("end of script");
