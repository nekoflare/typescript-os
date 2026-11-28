// Promises: subclasses, Symbol.species, capabilities from other constructors.
import { print } from "jsos:intrinsics";

const show = (name) => [(v) => print(`${name}: fulfilled ${String(v)}`), (e) => print(`${name}: rejected ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`)];
const later = (v, ticks) => {
  let p = Promise.resolve();
  for (let i = 0; i < ticks; i++) p = p.then(() => {});
  return p.then(() => v);
};

const tests = [];
const test = (name, f) => tests.push([name, f]);

test("a subclass instance", (n) => {
  let constructed = 0;
  class MyPromise extends Promise {
    constructor(executor) {
      constructed++;
      super(executor);
      this.tag = "mine";
    }
    extra() {
      return "extra method";
    }
  }
  const p = new MyPromise((r) => r("v"));
  print(`${n}: ${p instanceof MyPromise} ${p instanceof Promise} ${p.tag} ${p.extra()} ${Object.prototype.toString.call(p)}`);
  const q = p.then((v) => v + "!");
  print(`${n}: then returns a MyPromise: ${q instanceof MyPromise}, ${q.tag}, constructed ${constructed}`);
  q.then(...show(n));
});
test("static methods construct the subclass", (n) => {
  class P extends Promise {}
  for (const [name, p] of [
    ["resolve", P.resolve(1)],
    ["reject", P.reject(1)],
    ["all", P.all([])],
    ["allSettled", P.allSettled([])],
    ["any", P.any([1])],
    ["race", P.race([])],
    ["withResolvers", P.withResolvers().promise],
    ["try", P.try(() => 1)],
  ]) {
    print(`${n}: P.${name} -> ${p instanceof P}`);
    p.catch(() => {});
  }
  print(`${n}: P.resolve of a Promise wraps it: ${P.resolve(Promise.resolve()) instanceof P}`);
  const own = P.resolve(1);
  print(`${n}: P.resolve of a P is the same: ${P.resolve(own) === own}, Promise.resolve of it wraps: ${Promise.resolve(own) !== own}`);
});
test("Symbol.species picks the constructor then uses", (n) => {
  class P extends Promise {
    static get [Symbol.species]() {
      return Promise;
    }
  }
  const p = P.resolve(1);
  const q = p.then(() => {});
  print(`${n}: p is P: ${p instanceof P}, then gives a plain Promise: ${!(q instanceof P) && q instanceof Promise}`);
  print(`${n}: finally too: ${!(p.finally(() => {}) instanceof P)}`);
});
test("species null or undefined falls back to Promise", (n) => {
  for (const s of [null, undefined]) {
    const p = Promise.resolve(1);
    p.constructor = { [Symbol.species]: s };
    print(`${n}: species ${s}: ${p.then().constructor === Promise}`);
  }
  const p = Promise.resolve(1);
  p.constructor = undefined;
  print(`${n}: constructor undefined: ${p.then() instanceof Promise}`);
});
test("bad constructors and species throw from then", (n) => {
  const cases = [
    ["constructor is 1", 1],
    ["constructor is a string", "s"],
    ["species is 1", { [Symbol.species]: 1 }],
    ["species is an arrow", { [Symbol.species]: () => {} }],
    ["species is a plain object", { [Symbol.species]: {} }],
  ];
  for (const [label, c] of cases) {
    const p = Promise.resolve(1);
    p.constructor = c;
    try {
      p.then();
      print(`${n}: ${label}: no throw`);
    } catch (e) {
      print(`${n}: ${label}: ${e.name}: ${e.message}`);
    }
  }
});
test("a constructor that doesn't call its executor", (n) => {
  function NotAPromise(executor) {
    print(`${n}: NotAPromise called with ${typeof executor}, length ${executor.length}`);
  }
  try {
    Promise.resolve.call(NotAPromise, 1);
  } catch (e) {
    print(`${n}: ${e.name}: ${e.message}`);
  }
});
test("a constructor that passes non-functions", (n) => {
  try {
    Promise.reject.call(function (ex) {
      ex(1, 2);
    }, 0);
  } catch (e) {
    print(`${n}: ${e.name}: ${e.message}`);
  }
});
test("the executor called twice", (n) => {
  try {
    Promise.resolve.call(function (ex) {
      ex(() => {}, undefined);
      ex(() => {}, () => {});
    }, 0);
  } catch (e) {
    print(`${n}: ${e.name}: ${e.message}`);
  }
  const ok = Promise.resolve.call(function (ex) {
    ex(undefined, undefined);
    ex(
      (v) => print(`${n}: resolved with ${v} after a first call with undefined`),
      () => {},
    );
  }, "fine");
  print(`${n}: no throw for (undefined, undefined) first: ${typeof ok}`);
});
test("a hand-made capability: resolve/reject are called, not the promise's own", (n) => {
  function Deferred(executor) {
    this.log = [];
    executor(
      (v) => print(`${n}: Deferred's resolve got ${String(v)}`),
      (e) => print(`${n}: Deferred's reject got ${String(e)}`),
    );
  }
  const r = Promise.resolve.call(Deferred, "value");
  print(`${n}: got the Deferred: ${r instanceof Deferred}`);
  Promise.reject.call(Deferred, "reason");
  const p = Promise.resolve(5);
  p.constructor = { [Symbol.species]: Deferred };
  const t = p.then((v) => v * 2);
  print(`${n}: then made a Deferred: ${t instanceof Deferred}`);
});
test("then on a subclass with a constructor that records", (n) => {
  const made = [];
  class Logged extends Promise {
    constructor(ex) {
      super(ex);
      made.push(this);
    }
  }
  Logged.resolve(1)
    .then((v) => v + 1)
    .then((v) => v + 1)
    .then((v) => print(`${n}: ${v}, ${made.length} Logged promises made`));
});
test("subclass with a custom then is used when resolving", (n) => {
  class Spy extends Promise {
    then(a, b) {
      print(`${n}: Spy.then called`);
      return super.then(a, b);
    }
  }
  const s = Spy.resolve("spied");
  new Promise((r) => r(s)).then(...show(n));
});
test("a subclass's executor sees the resolving functions", (n) => {
  class Exposed extends Promise {
    constructor(ex) {
      let res;
      super((r, j) => {
        res = r;
        ex(r, j);
      });
      this.resolveLater = res;
    }
  }
  const e = new Exposed(() => {});
  e.then(...show(n));
  e.resolveLater("resolved via the saved function");
});

let chain = Promise.resolve();
for (const [name, f] of tests) {
  chain = chain.then(() => {
    f(name);
    return later(null, 10);
  });
}
chain.then(() => print("done"));
