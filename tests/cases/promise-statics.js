// Promises: Promise.resolve, reject, withResolvers, try; chaining cycles.
import { print } from "jsos:intrinsics";

const show = (name) => [(v) => print(`${name}: fulfilled ${String(v)}`), (e) => print(`${name}: rejected ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`)];

// Promise.resolve
const p = Promise.resolve(1);
print(`resolve returns a promise: ${p instanceof Promise}, of a promise the same one: ${Promise.resolve(p) === p}`);
Promise.resolve().then(...show("resolve()"));
Promise.resolve(undefined).then(...show("resolve(undefined)"));
Promise.resolve(null).then(...show("resolve(null)"));
Promise.resolve([1, 2]).then(...show("resolve([1, 2])"));
// A promise with a different constructor is wrapped.
const foreign = Promise.resolve("foreign");
foreign.constructor = function Other() {};
print(`resolve of a promise whose constructor differs: same one? ${Promise.resolve(foreign) === foreign}`);
for (const bad of [undefined, 1, "s"]) {
  try {
    Promise.resolve.call(bad, 1);
  } catch (e) {
    print(`Promise.resolve.call(${String(bad)}): ${e.name}: ${e.message}`);
  }
}

// Promise.reject
Promise.reject("why").then(...show("reject(why)"));
Promise.reject().then(...show("reject()"));
const err = new Error("as is");
Promise.reject(err).catch((e) => print(`reject keeps the reason: ${e === err}`));
const thenableReason = { then: () => print("never called") };
Promise.reject(thenableReason).catch((e) => print(`a thenable reason isn't followed: ${e === thenableReason}`));

// Promise.withResolvers
const wr = Promise.withResolvers();
print(`withResolvers: ${Object.keys(wr).join(",")} ${wr.promise instanceof Promise} ${typeof wr.resolve} ${typeof wr.reject}`);
wr.promise.then(...show("withResolvers"));
wr.resolve("resolved from outside");
wr.reject("ignored");
const wr2 = Promise.withResolvers();
wr2.promise.then(...show("withResolvers rejected"));
wr2.reject(new TypeError("rejected from outside"));
print(`withResolvers makes new ones each time: ${Promise.withResolvers().promise !== Promise.withResolvers().promise}`);

// Promise.try
Promise.try(() => "sync value").then(...show("try(value)"));
Promise.try(() => {
  throw new RangeError("sync throw");
}).then(...show("try(throw)"));
Promise.try((a, b, c) => `${a}+${b}+${c}`, 1, 2, 3).then(...show("try(args)"));
Promise.try(() => Promise.resolve("a promise")).then(...show("try(promise)"));
let ranAt = "later";
Promise.try(() => {
  ranAt = "synchronously";
});
print(`try runs its function ${ranAt}`);
Promise.try(42).then(...show("try(42)"));

// Chaining cycles
const cyclic = Promise.resolve().then(() => cyclic);
cyclic.then(...show("a promise resolved with itself"));
let resolveSelf;
const self = new Promise((r) => (resolveSelf = r));
resolveSelf(self);
self.catch((e) => print(`resolve(itself): ${e.constructor === TypeError} ${e.message}`));
// A longer cycle isn't detected: it just stays pending.
let resolveA, resolveB;
const a = new Promise((r) => (resolveA = r));
const b = new Promise((r) => (resolveB = r));
resolveA(b);
resolveB(a);
let cycleSettled = false;
a.then(() => (cycleSettled = true), () => (cycleSettled = true));

// Lengths and names.
for (const name of ["resolve", "reject", "all", "allSettled", "any", "race", "withResolvers", "try"])
  print(`Promise.${name}: length ${Promise[name].length}, name ${Promise[name].name}`);
print(`Symbol.species: ${Promise[Symbol.species] === Promise}`);
const desc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
print(`species is a getter: ${typeof desc.get} ${desc.set} ${desc.enumerable} ${desc.configurable} ${desc.get.name}`);
for (const key of ["then", "catch", "finally", "constructor"]) {
  const d = Object.getOwnPropertyDescriptor(Promise.prototype, key);
  print(`Promise.prototype.${key}: writable ${d.writable}, enumerable ${d.enumerable}, configurable ${d.configurable}`);
}
const tag = Object.getOwnPropertyDescriptor(Promise.prototype, Symbol.toStringTag);
print(`toStringTag: ${tag.value} writable ${tag.writable} enumerable ${tag.enumerable} configurable ${tag.configurable}`);
const proto = Object.getOwnPropertyDescriptor(Promise, "prototype");
print(`Promise.prototype: writable ${proto.writable} enumerable ${proto.enumerable} configurable ${proto.configurable}`);
print(`statics: ${Object.getOwnPropertyNames(Promise).sort().join(",")}`);
print(`prototype: ${Object.getOwnPropertyNames(Promise.prototype).sort().join(",")}`);

let tail = Promise.resolve();
for (let i = 0; i < 10; i++) tail = tail.then(() => {});
tail.then(() => print(`a two-promise cycle stays pending: ${!cycleSettled}`));
