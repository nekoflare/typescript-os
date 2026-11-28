// Promises: resolving with thenables, the resolve function's algorithm.
import { print } from "jsos:intrinsics";

const tests = [];
const test = (name, f) => tests.push([name, f]);
const report = (name) => [(v) => print(`${name}: fulfilled ${String(v)}`), (e) => print(`${name}: rejected ${String(e)}`)];

test("then is read once, when resolving", (name) => {
  let reads = 0;
  const thenable = {
    get then() {
      reads++;
      print(`${name}: reading then (${reads})`);
      return (res) => res("ok");
    },
  };
  const p = Promise.resolve(thenable);
  print(`${name}: then read ${reads} time(s) before any job`);
  p.then(...report(name));
});

test("a then getter that throws rejects", (name) => {
  const thenable = {
    get then() {
      throw new Error("getter threw");
    },
  };
  Promise.resolve(thenable).then(...report(name));
});

test("a then that throws rejects", (name) => {
  Promise.resolve({
    then() {
      throw "then threw";
    },
  }).then(...report(name));
});

test("a then that throws after resolving keeps the resolution", (name) => {
  Promise.resolve({
    then(res) {
      res("resolved first");
      throw "ignored";
    },
  }).then(...report(name));
});

test("then's resolve and reject only work once, together", (name) => {
  Promise.resolve({
    then(res, rej) {
      rej("rejected first");
      res("ignored");
      rej("ignored too");
    },
  }).then(...report(name));
});

test("then gets the thenable as this and two functions", (name) => {
  const thenable = {
    then(res, rej) {
      print(`${name}: this is the thenable: ${this === thenable}, ${typeof res} ${typeof rej}, ${arguments.length} arguments`);
      res(1);
    },
  };
  Promise.resolve(thenable).then(...report(name));
});

test("a non-callable then fulfills with the object", (name) => {
  const o = { then: 42, tag: "plain" };
  Promise.resolve(o).then((v) => print(`${name}: fulfilled with the object itself: ${v === o}, ${v.tag}`));
});

test("then: null fulfills with the object", (name) => {
  const o = { then: null };
  Promise.resolve(o).then((v) => print(`${name}: ${v === o}`));
});

test("functions can be thenables", (name) => {
  const f = () => "not called";
  f.then = (res) => res("function thenable");
  Promise.resolve(f).then(...report(name));
});

test("primitives never have then looked up", (name) => {
  let called = false;
  Number.prototype.then = function () {
    called = true;
  };
  String.prototype.then = function () {
    called = true;
  };
  Promise.resolve(5)
    .then((v) => {
      print(`${name}: fulfilled ${v}, then called: ${called}`);
      return "str";
    })
    .then((v) => {
      print(`${name}: fulfilled ${v}, then called: ${called}`);
      delete Number.prototype.then;
      delete String.prototype.then;
    });
});

test("a thenable resolving with another thenable", (name) => {
  const inner = {
    then(res) {
      print(`${name}: inner then`);
      res("innermost");
    },
  };
  const outer = {
    then(res) {
      print(`${name}: outer then`);
      res(inner);
    },
  };
  Promise.resolve(outer).then(...report(name));
});

test("a thenable resolving with a rejected promise", (name) => {
  Promise.resolve({
    then(res) {
      res(Promise.reject("inner rejection"));
    },
  }).then(...report(name));
});

test("a thenable that never calls back stays pending", (name) => {
  let settled = false;
  Promise.resolve({ then() {} }).then(
    () => (settled = true),
    () => (settled = true),
  );
  Promise.resolve()
    .then(() => {})
    .then(() => {})
    .then(() => print(`${name}: settled: ${settled}`));
});

test("then is called with a thenable inherited from the prototype", (name) => {
  class Thenable {
    then(res) {
      res(`instance of ${this.constructor.name}`);
    }
  }
  Promise.resolve(new Thenable()).then(...report(name));
});

test("a handler returning a thenable", (name) => {
  Promise.resolve()
    .then(() => ({
      then(res) {
        res("from a handler's thenable");
      },
    }))
    .then(...report(name));
});

test("resolve functions are resolved once even before the thenable settles", (name) => {
  let res;
  const p = new Promise((r) => (res = r));
  let laterResolve;
  res({
    then(r) {
      laterResolve = r;
    },
  });
  res("second resolve ignored");
  p.then(...report(name));
  Promise.resolve().then(() => {}).then(() => laterResolve("from the thenable"));
});

test("a native promise with its then replaced", (name) => {
  const p = Promise.resolve("original");
  p.then = function (res) {
    print(`${name}: the replaced then runs`);
    res("replaced");
  };
  new Promise((r) => r(p)).then(...report(name));
  print(`${name}: Promise.resolve still returns p: ${Promise.resolve(p) === p}`);
});

test("Promise.prototype.then replaced for a while", (name) => {
  const original = Promise.prototype.then;
  let calls = 0;
  Promise.prototype.then = function (a, b) {
    calls++;
    return original.call(this, a, b);
  };
  const p = new Promise((r) => r(Promise.resolve("x")));
  Promise.prototype.then = original;
  p.then((v) => print(`${name}: ${v}, the replaced then ran ${calls} time(s) during resolution`));
});

test("thenables whose then is on Object.prototype", (name) => {
  Object.prototype.then = function (res) {
    delete Object.prototype.then;
    res("from Object.prototype.then");
  };
  Promise.resolve({}).then(...report(name));
});

let chain = Promise.resolve();
for (const [name, f] of tests) {
  chain = chain.then(() => {
    f(name);
    let p = Promise.resolve();
    for (let i = 0; i < 8; i++) p = p.then(() => {});
    return p;
  });
}
chain.then(() => print("done"));
