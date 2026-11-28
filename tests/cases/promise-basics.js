// Promises: the constructor, then/catch, chaining, settling once.
import { print } from "jsos:intrinsics";

// The executor runs synchronously, with two functions.
let resolveOut, rejectOut;
const p1 = new Promise((res, rej) => {
  print(`executor runs now: ${typeof res} ${typeof rej} ${res.length} ${rej.length} "${res.name}" "${rej.name}"`);
  resolveOut = res;
  rejectOut = rej;
});
print(`after the constructor; resolve returns ${resolveOut(1)}`);
p1.then((v) => print(`p1 fulfilled with ${v}`));

// Settling happens once: later resolves and rejects are ignored.
new Promise((res, rej) => {
  res("first");
  res("second");
  rej("third");
  throw new Error("ignored too");
}).then(
  (v) => print(`once: ${v}`),
  (e) => print(`once: rejected ${e}`),
);
new Promise((res, rej) => {
  rej("no");
  res("yes");
}).then(
  (v) => print(`reject first: fulfilled ${v}`),
  (e) => print(`reject first: rejected ${e}`),
);

// A throw in the executor rejects.
new Promise(() => {
  throw new TypeError("from the executor");
}).catch((e) => print(`executor threw: ${e.name}: ${e.message}`));

// Handlers get the value; what they return or throw settles the next promise.
Promise.resolve(10)
  .then((v) => v * 2)
  .then((v) => {
    print(`chain: ${v}`);
    throw new RangeError("in a handler");
  })
  .then(() => print("not reached"))
  .catch((e) => {
    print(`chain caught ${e.name}`);
    return "recovered";
  })
  .then((v) => print(`chain: ${v}`));

// Non-functions pass the value or reason through.
Promise.resolve("through").then(null, undefined).then(42).then({}).then((v) => print(`passthrough: ${v}`));
Promise.reject("reason").then(1, "x").then(undefined, null).catch((e) => print(`passthrough rejection: ${e}`));

// Several handlers on one promise run in the order they were added.
const shared = Promise.resolve("s");
shared.then(() => print("shared 1"));
shared.then(() => print("shared 2"));
shared.catch(() => print("not a rejection"));
shared.then(() => print("shared 3"));

// Handlers added after settling still run, asynchronously.
const settled = Promise.resolve("late");
settled.then((v) => {
  print(`late handler: ${v}`);
  settled.then((v2) => print(`handler added inside a handler: ${v2}`));
});
print("handlers never run synchronously");

// then returns a new promise every time.
const t1 = shared.then();
const t2 = shared.then();
print(`then returns new promises: ${t1 !== t2 && t1 !== shared}, instanceof Promise: ${t1 instanceof Promise}`);

// Handlers are called with undefined as this and one argument.
Promise.resolve("args").then(function (...a) {
  print(`handler this: ${this}, ${a.length} argument(s): ${a[0]}`);
});

// What a promise looks like.
print(`typeof: ${typeof p1}, ${Object.prototype.toString.call(p1)}, ${String(p1)}`);
print(`constructor: ${p1.constructor === Promise}, prototype: ${Object.getPrototypeOf(p1) === Promise.prototype}`);
print(`Promise: ${typeof Promise} ${Promise.length} ${Promise.name}`);
print(`then ${Promise.prototype.then.length}, catch ${Promise.prototype.catch.length}, finally ${Promise.prototype.finally.length}`);
print(`Symbol.toStringTag: ${Promise.prototype[Symbol.toStringTag]}`);

// Errors.
for (const bad of [undefined, null, 1, "s", {}, [], Symbol("sym")]) {
  try {
    new Promise(bad);
  } catch (e) {
    print(`new Promise(${typeof bad}): ${e.name}: ${e.message}`);
  }
}
try {
  Promise(() => {});
} catch (e) {
  print(`Promise(): ${e.name}: ${e.message}`);
}
try {
  Promise.prototype.then.call({}, () => {});
} catch (e) {
  print(`then on {}: ${e.name}: ${e.message}`);
}
try {
  Promise.prototype.then.call(1);
} catch (e) {
  print(`then on 1: ${e.name}: ${e.message}`);
}

// rejectOut is still usable later and does nothing: p1 is fulfilled.
rejectOut("too late");
print("end of the script");
