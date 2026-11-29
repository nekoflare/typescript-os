// Generators: forms, objects, the next/return/throw state machine, and
// everything that iterates.
import { print } from "jsos:intrinsics";

const r = (res) => (res && typeof res === "object" ? `{${String(res.value)}, ${res.done}}` : String(res));

// Forms.
function* declared() {
  yield "declared";
}
const expressed = function* named() {
  yield `expressed (${typeof named})`;
};
const obj = {
  *method() {
    yield `method ${this === obj}`;
  },
  *["comp" + "uted"]() {
    yield "computed";
  },
  *[Symbol.iterator]() {
    yield "obj is iterable";
  },
};
class C {
  *method() {
    yield "class method";
  }
  static *staticMethod() {
    yield `static ${this === C}`;
  }
  *[Symbol.iterator]() {
    yield 1;
    yield 2;
  }
}
for (const g of [declared(), expressed(), obj.method(), obj.computed(), new C().method(), C.staticMethod()]) print(r(g.next()));
print(`spread obj: ${[...obj]}, spread new C: ${[...new C()]}`);

// What they are.
const GeneratorFunctionPrototype = Object.getPrototypeOf(declared);
const GeneratorPrototype = GeneratorFunctionPrototype.prototype;
const GeneratorFunction = GeneratorFunctionPrototype.constructor;
const g0 = declared();
print(`${typeof declared} ${Object.prototype.toString.call(declared)} ${Object.prototype.toString.call(g0)} ${GeneratorFunction.name}`);
print(`prototype chain: ${Object.getPrototypeOf(g0) === declared.prototype} ${Object.getPrototypeOf(declared.prototype) === GeneratorPrototype}`);
print(`  every form: ${[expressed, obj.method, C.staticMethod].every((f) => Object.getPrototypeOf(f) === GeneratorFunctionPrototype)}`);
print(`  ${Object.getPrototypeOf(GeneratorFunctionPrototype) === Function.prototype} ${Object.getPrototypeOf(GeneratorFunction) === Function}`);
print(`  the generator is its own iterator: ${g0[Symbol.iterator]() === g0}`);
print(`  own prototype each: ${declared.prototype !== expressed.prototype}, no constructor of its own: ${!Object.prototype.hasOwnProperty.call(declared.prototype, "constructor")}`);
const pd = Object.getOwnPropertyDescriptor(declared, "prototype");
print(`  prototype: writable ${pd.writable} enumerable ${pd.enumerable} configurable ${pd.configurable}`);
print(`  next/return/throw: ${["next", "return", "throw"].map((m) => `${GeneratorPrototype[m].name}/${GeneratorPrototype[m].length}`).join(" ")}`);
print(`  own names: ${Object.getOwnPropertyNames(declared).join(",")}`);
try {
  new declared();
} catch (e) {
  print(`new on a generator function: ${e.name}: ${e.message}`);
}
// A generator function whose prototype isn't an object: its generators use %GeneratorPrototype%.
function* noProto() {}
noProto.prototype = 5;
print(`prototype replaced by 5: ${Object.getPrototypeOf(noProto()) === GeneratorPrototype}`);
function* customProto() {}
customProto.prototype = { tag: "custom", __proto__: GeneratorPrototype };
print(`a custom prototype: ${customProto().tag}`);

// Parameters run at the call; the body at the first next().
let log = [];
function* params(a = log.push("default"), b = (log.push("default b"), 2)) {
  log.push("body");
  yield a + b;
}
const pg = params();
print(`after the call: ${log}`);
pg.next();
print(`after next: ${log}`);
function* badDefault(x = (() => {
  throw new RangeError("default threw");
})()) {}
try {
  badDefault();
  print("no throw (wrong)");
} catch (e) {
  print(`a throwing default throws at the call: ${e.name}`);
}

// this and arguments
function* thisAndArgs() {
  yield this;
  yield arguments.length;
  yield Array.prototype.join.call(arguments, "+");
}
const holder = { thisAndArgs };
const ta = holder.thisAndArgs(1, 2, 3);
print(`this ok: ${ta.next().value === holder}, arguments: ${ta.next().value} ${ta.next().value}`);

// The state machine.
function* three() {
  const a = yield 1;
  print(`  three got ${a}`);
  const b = yield 2;
  print(`  three got ${b}`);
  return "returned";
}
let t = three();
print(`next x5: ${r(t.next("ignored at the start"))} ${r(t.next("A"))} ${r(t.next("B"))} ${r(t.next())} ${r(t.next())}`);
t = three();
print(`return before starting: ${r(t.return("early"))}, then next: ${r(t.next())}`);
t = three();
try {
  t.throw(new Error("before starting"));
} catch (e) {
  print(`throw before starting throws: ${e.message}, then next: ${r(t.next())}`);
}
t = three();
t.next();
print(`return while suspended: ${r(t.return("mid"))} ${r(t.next())}`);
t = three();
t.next();
try {
  t.throw("mid throw");
} catch (e) {
  print(`throw while suspended, uncaught inside: ${e}, then ${r(t.next())}`);
}
print(`return after done: ${r(t.return("after"))}`);
try {
  t.throw("after done");
} catch (e) {
  print(`throw after done throws: ${e}`);
}
const fresh = three();
const r1 = fresh.next();
const r2 = fresh.next();
print(`result objects are new: ${r1 !== r2}, keys ${Object.keys(r1)}`);
function* throwsInside() {
  yield 1;
  throw new TypeError("thrown by the body");
}
const ti = throwsInside();
ti.next();
try {
  ti.next();
} catch (e) {
  print(`a throw in the body comes out of next: ${e.name}: ${e.message}; then ${r(ti.next())}`);
}

// Re-entrance.
let selfRef;
function* reentrant() {
  try {
    selfRef.next();
  } catch (e) {
    yield `${e.name}: ${e.message}`;
  }
}
selfRef = reentrant();
print(selfRef.next().value);

// Bad receivers.
for (const m of ["next", "return", "throw"]) {
  try {
    GeneratorPrototype[m].call({});
  } catch (e) {
    print(`${m} on {}: ${e.message}`);
  }
}
try {
  GeneratorPrototype.next.call(1);
} catch (e) {
  print(`next on 1: ${e.message}`);
}

// Everything that iterates.
function* nums(n) {
  for (let i = 1; i <= n; i++) yield i;
}
print(`spread ${[...nums(3)]}, Array.from ${Array.from(nums(3), (x) => x * 2)}`);
const [d1, , d3, ...dRest] = nums(6);
print(`destructuring ${d1} ${d3} [${dRest}]`);
print(`Map ${[...new Map([...nums(2)].map((x) => [x, x * x]))].join(";")}, Set ${[...new Set(nums(3))]}`);
print(`Math.max(...gen) ${Math.max(...nums(5))}`);
let closed = "no";
function* watched() {
  try {
    yield 1;
    yield 2;
    yield 3;
  } finally {
    closed = "yes";
  }
}
for (const v of watched()) if (v === 2) break;
print(`for-of break runs finally: ${closed}`);
closed = "no";
const [only] = watched();
print(`destructuring one element closes it: ${closed}, got ${only}`);
function* infinite() {
  let i = 0;
  while (true) yield i++;
}
let taken = [];
for (const v of infinite()) {
  if (v > 4) break;
  taken.push(v);
}
print(`infinite, taken: ${taken}`);
Promise.all(nums(3)).then((v) => print(`Promise.all over a generator: ${v}`));
print("end of script");
