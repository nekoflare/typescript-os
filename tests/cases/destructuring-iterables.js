// [...] destructuring of any iterable: stepping, closing, order, errors.
import { print } from "jsos:intrinsics";

const log = [];
function tracked(name, values, { throwAt = -1 } = {}) {
  let i = 0;
  return {
    [Symbol.iterator]() {
      log.push(`${name}:iter`);
      return this;
    },
    next() {
      log.push(`${name}:next`);
      if (i === throwAt) throw new Error(`${name} next threw`);
      return i < values.length ? { value: values[i++], done: false } : { value: "ignored", done: true };
    },
    return() {
      log.push(`${name}:return`);
      return {};
    },
  };
}
const flush = (label) => {
  print(`${label}: ${log.join(" ")}`);
  log.length = 0;
};

// How many steps, and when it's closed.
{
  const [a, b] = tracked("t", [1, 2, 3]);
  flush(`two of three (${a} ${b}), closed`);
  const [c, d, e] = tracked("t", [1, 2]);
  flush(`three of two (${c} ${d} ${e}), exhausted, not closed`);
  const [f, g] = tracked("t", [1, 2]);
  flush(`exactly two (${f} ${g}): the third step isn't taken, so it is closed`);
  const [] = tracked("t", [1]);
  flush("empty pattern: closed without stepping");
  const [, , h] = tracked("t", [1, 2, 3, 4]);
  flush(`elisions step too (${h})`);
  const [i, ...rest] = tracked("t", [1, 2, 3]);
  flush(`rest takes everything (${i} [${rest}]), so no close`);
}

// Errors while destructuring.
try {
  const [a = (() => {
    throw new Error("default threw");
  })()] = tracked("t", [undefined, 2]);
} catch (e) {
  flush(`${e.message}: closed quietly`);
}
try {
  const [a, b] = tracked("t", [1, 2], { throwAt: 1 });
} catch (e) {
  flush(`${e.message}: not closed`);
}
try {
  const [[x]] = tracked("outer", [5]);
} catch (e) {
  flush(`nested non-iterable (${e.constructor.name}): outer closed`);
}
const badReturn = {
  [Symbol.iterator]() {
    return this;
  },
  next() {
    return { value: 1, done: false };
  },
  return() {
    throw new Error("return threw");
  },
};
try {
  const [a] = badReturn;
} catch (e) {
  print(`a throwing return on a normal close is thrown: ${e.message}`);
}
try {
  const [a = (() => {
    throw new Error("the original");
  })()] = { [Symbol.iterator]: () => ({ next: () => ({ value: undefined, done: false }), return: () => { throw new Error("from return"); } }) };
} catch (e) {
  print(`...but not over an earlier throw: ${e.message}`);
}
const nonObjectReturn = { [Symbol.iterator]: () => ({ next: () => ({ value: 1, done: false }), return: () => 5 }) };
try {
  const [a] = nonObjectReturn;
} catch (e) {
  print(`return giving a non-object: ${e.name}: ${e.message}`);
}

// Assignment: the target is evaluated, then the iterator steps, then the default.
{
  const target = {};
  const key = (k) => (log.push(`key ${k}`), k);
  const dflt = (v) => (log.push(`default ${v}`), v);
  [target[key("a")] = dflt("A"), target[key("b")] = dflt("B")] = tracked("t", [undefined, "b"]);
  flush(`assignment order (${target.a} ${target.b})`);
  let x, y, z;
  [x, [y, z]] = [1, tracked("inner", [2, 3])];
  flush(`nested assignment (${x} ${y} ${z})`);
}

// Generators, strings, Sets and Maps.
function* gen() {
  try {
    yield "g1";
    yield "g2";
    yield "g3";
  } finally {
    print("  the generator's finally ran");
  }
}
const [g1, g2] = gen();
print(`generator: ${g1} ${g2}`);
const [s1, s2, ...sRest] = "a😀bc";
print(`string by code point: ${s1} ${s2} [${sRest}]`);
const [first, second] = new Set(["x", "y", "z"]);
const [[k1, v1], [k2, v2]] = new Map([["k1", "v1"], ["k2", "v2"]]);
print(`set ${first} ${second}, map ${k1}=${v1} ${k2}=${v2}`);
function swap([a, b]) {
  return [b, a];
}
print(`parameters: ${swap(gen())}`);
for (const [n, sq] of [[2, 4], [3, 9]]) print(`for-of head ${n} ${sq}`);
for (const [a, b] of new Map([["m", 1]])) print(`for-of over a map ${a} ${b}`);
const fromArguments = (function () {
  const [a, b] = arguments;
  return `${a} ${b}`;
})("arg1", "arg2");
print(`arguments: ${fromArguments}`);

// Arrays keep working the way they did, holes included.
const [h1, , h3 = "default", ...hRest] = [1, , undefined, 4, , 6];
print(`array: ${h1} ${h3} [${hRest.map(String)}] length ${hRest.length}`);
let p = 1,
  q = 2;
[p, q] = [q, p];
print(`swap ${p} ${q}`);

// Not iterable.
for (const bad of [1, null, undefined, {}, true]) {
  try {
    const [a] = bad;
  } catch (e) {
    print(`${String(bad)}: ${e.name}`);
  }
}

// Plain patterns read arrays by index only while that's unobservable.
const savedIterator = Array.prototype[Symbol.iterator];
Array.prototype[Symbol.iterator] = function* () {
  yield "patched";
};
const [pa, pb] = [1, 2];
let qa, qb;
[qa, qb] = [3, 4];
Array.prototype[Symbol.iterator] = savedIterator;
print(`a patched Array.prototype[Symbol.iterator] is used: ${pa} ${pb} ${qa} ${qb}`);
const ArrayIteratorPrototype = Object.getPrototypeOf([][Symbol.iterator]());
ArrayIteratorPrototype.return = function () {
  print("  the array iterator's return was called");
  return {};
};
const [ra] = [1, 2, 3];
delete ArrayIteratorPrototype.return;
print(`an array iterator with a return is closed: ${ra}`);
const own = [5, 6];
own[Symbol.iterator] = function* () {
  yield "own iterator";
};
const [oa] = own;
print(`an array's own Symbol.iterator: ${oa}`);
