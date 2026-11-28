// Promise.all and Promise.allSettled.
import { print } from "jsos:intrinsics";

const fmt = (v) => (Array.isArray(v) ? `[${v.map(fmt).join(", ")}]` : v && typeof v === "object" ? `{${Object.keys(v).map((k) => `${k}: ${fmt(v[k])}`).join(", ")}}` : String(v));
const show = (name) => [(v) => print(`${name}: fulfilled ${fmt(v)}`), (e) => print(`${name}: rejected ${e instanceof Error ? `${e.name}: ${e.message}` : fmt(e)}`)];
const later = (v, ticks) => {
  let p = Promise.resolve();
  for (let i = 0; i < ticks; i++) p = p.then(() => {});
  return p.then(() => v);
};
const laterReject = (e, ticks) => later(null, ticks).then(() => {
  throw e;
});

const tests = [];
const test = (name, f) => tests.push([name, f]);

test("values in input order, whatever order they settle in", (n) => {
  Promise.all([later("slow", 5), later("fast", 1), "plain", Promise.resolve("native")]).then(...show(n));
});
test("an empty list fulfills with an empty array", (n) => {
  const p = Promise.all([]);
  p.then((v) => print(`${n}: ${Array.isArray(v)} ${v.length}`));
});
test("the first rejection wins", (n) => {
  Promise.all([later(1, 1), laterReject("second", 4), laterReject("first", 2)]).then(...show(n));
});
test("a rejection doesn't wait for the rest", (n) => {
  const slow = later("slow", 6).then((v) => (print(`${n}: the slow one still settles`), v));
  Promise.all([slow, Promise.reject("early")]).then(...show(n));
});
test("any iterable: a Set", (n) => {
  Promise.all(new Set([1, Promise.resolve(2), 3])).then(...show(n));
});
test("any iterable: a string", (n) => {
  Promise.all("abc").then(...show(n));
});
test("any iterable: a Map's entries", (n) => {
  Promise.all(new Map([["k", "v"]])).then(...show(n));
});
test("a custom iterator, closed only on abrupt completion", (n) => {
  let i = 0;
  const it = {
    [Symbol.iterator]() {
      print(`${n}: Symbol.iterator called`);
      return this;
    },
    next() {
      i++;
      print(`${n}: next ${i}`);
      return i <= 2 ? { value: i * 10, done: false } : { value: "ignored", done: true };
    },
    return() {
      print(`${n}: return called`);
      return {};
    },
  };
  Promise.all(it).then(...show(n));
});
test("next throwing rejects, without closing the iterator", (n) => {
  const it = {
    [Symbol.iterator]() {
      return this;
    },
    next() {
      throw new Error("next threw");
    },
    return() {
      print(`${n}: return called (wrong)`);
      return {};
    },
  };
  Promise.all(it).then(...show(n));
});
test("value getter throwing rejects without closing", (n) => {
  const it = {
    [Symbol.iterator]() {
      return this;
    },
    next() {
      return {
        done: false,
        get value() {
          throw new Error("value getter threw");
        },
      };
    },
    return() {
      print(`${n}: return called (wrong)`);
      return {};
    },
  };
  Promise.all(it).then(...show(n));
});
test("resolve throwing closes the iterator, then rejects", (n) => {
  class P extends Promise {}
  P.resolve = () => {
    throw new Error("resolve threw");
  };
  const it = {
    [Symbol.iterator]() {
      return this;
    },
    next() {
      return { value: 1, done: false };
    },
    return() {
      print(`${n}: return called`);
      return {};
    },
  };
  P.all(it).then(...show(n));
});
test("return throwing while closing: the original error wins", (n) => {
  class P extends Promise {}
  P.resolve = () => {
    throw new Error("original");
  };
  const it = {
    [Symbol.iterator]() {
      return this;
    },
    next() {
      return { value: 1, done: false };
    },
    return() {
      throw new Error("from return");
    },
  };
  P.all(it).then(...show(n));
});
test("C.resolve is read once and called per element, with C as this", (n) => {
  let reads = 0;
  class P extends Promise {}
  const original = Promise.resolve;
  Object.defineProperty(P, "resolve", {
    get() {
      reads++;
      return function (v) {
        print(`${n}: resolve(${v}), this is P: ${this === P}`);
        return original.call(this, v);
      };
    },
  });
  P.all([1, 2, 3]).then((v) => print(`${n}: ${fmt(v)}, resolve read ${reads} time(s)`));
});
test("then is called on each element's promise", (n) => {
  const p = Promise.resolve("watched");
  const originalThen = p.then;
  p.then = function (a, b) {
    print(`${n}: then called with ${typeof a} ${typeof b}`);
    return originalThen.call(this, a, b);
  };
  Promise.all([p]).then(...show(n));
});
test("an element resolved twice counts once", (n) => {
  const twice = {
    then(res) {
      res("first");
      res("second");
    },
  };
  Promise.all([twice, later("other", 2)]).then(...show(n));
});
test("the result array is a new, ordinary array", (n) => {
  const input = [1, 2];
  Promise.all(input).then((v) => print(`${n}: ${v !== input} ${Array.isArray(v)} ${Object.getPrototypeOf(v) === Array.prototype}`));
});
test("holes and sparse input", (n) => {
  Promise.all([, 1, , 2]).then(...show(n));
});
test("non-iterables reject", (n) => {
  for (const bad of [undefined, null, 1, true, {}, Symbol("s"), { [Symbol.iterator]: 1 }]) Promise.all(bad).catch((e) => print(`${n}: ${e.name}: ${e.message}`));
  Promise.all({ [Symbol.iterator]: () => 1 }).catch((e) => print(`${n}: ${e.name}: ${e.message}`));
});
test("Promise.all on a non-constructor this throws synchronously", (n) => {
  for (const bad of [1, {}, () => {}]) {
    try {
      Promise.all.call(bad, []);
      print(`${n}: no throw`);
    } catch (e) {
      print(`${n}: ${e.name}: ${e.message}`);
    }
  }
});
test("a non-callable C.resolve rejects", (n) => {
  class P extends Promise {}
  P.resolve = 5;
  P.all([1]).then(...show(n));
});
test("allSettled reports each outcome in order", (n) => {
  Promise.allSettled([later("a", 3), laterReject("b", 1), "c", Promise.reject(new Error("d"))]).then((v) => {
    for (const r of v) print(`${n}: ${Object.keys(r).join(",")} ${r.status} ${r.status === "fulfilled" ? r.value : r.reason}`);
  });
});
test("allSettled of nothing", (n) => {
  Promise.allSettled([]).then(...show(n));
});
test("allSettled never rejects on element rejection, but does on a bad iterable", (n) => {
  Promise.allSettled([Promise.reject(1), Promise.reject(2)]).then(...show(n));
  Promise.allSettled(42).then(...show(n));
});
test("allSettled: an element settling twice through its thenable counts once", (n) => {
  Promise.allSettled([
    {
      then(res, rej) {
        rej("rejected");
        res("ignored");
      },
    },
  ]).then(...show(n));
});
test("many elements", (n) => {
  const input = [];
  for (let i = 0; i < 1000; i++) input.push(i % 3 === 0 ? i : later(i, i % 7));
  Promise.all(input).then((v) => {
    let ok = v.length === 1000;
    for (let i = 0; i < 1000; i++) if (v[i] !== i) ok = false;
    print(`${n}: ${v.length} values, all in place: ${ok}`);
  });
});

let chain = Promise.resolve();
for (const [name, f] of tests) {
  chain = chain.then(() => {
    f(name);
    return later(null, 12);
  });
}
chain.then(() => print("done"));
