// Promise.prototype.finally and catch, including on thenables and odd receivers.
import { print } from "jsos:intrinsics";

const show = (name) => [(v) => print(`${name}: fulfilled ${String(v)}`), (e) => print(`${name}: rejected ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`)];
const later = (v, ticks) => {
  let p = Promise.resolve();
  for (let i = 0; i < ticks; i++) p = p.then(() => {});
  return p.then(() => v);
};

const tests = [];
const test = (name, f) => tests.push([name, f]);

test("finally passes the value through", (n) => {
  Promise.resolve("kept").finally(() => "ignored").then(...show(n));
});
test("finally passes the reason through", (n) => {
  Promise.reject("kept reason").finally(() => "ignored").then(...show(n));
});
test("finally's callback gets no arguments", (n) => {
  Promise.resolve(1).finally(function (...a) {
    print(`${n}: ${a.length} arguments, this ${this}`);
  });
});
test("a throw in finally replaces the outcome", (n) => {
  Promise.resolve("lost").finally(() => {
    throw new Error("from finally");
  }).then(...show(n));
  Promise.reject("lost too").finally(() => {
    throw "also from finally";
  }).then(...show(n));
});
test("a rejected promise from finally replaces the outcome", (n) => {
  Promise.resolve("lost").finally(() => Promise.reject("rejected in finally")).then(...show(n));
});
test("finally waits for a promise it returns", (n) => {
  Promise.resolve("value").finally(() => {
    print(`${n}: finally runs`);
    return later("ignored", 3).then(() => print(`${n}: finally's promise settles`));
  }).then(...show(n));
});
test("finally with a thenable returned", (n) => {
  Promise.resolve("value").finally(() => ({
    then(res) {
      print(`${n}: the thenable's then runs`);
      res("ignored");
    },
  })).then(...show(n));
});
test("finally with something not callable is then(x, x)", (n) => {
  Promise.resolve("v").finally(42).then(...show(n));
  Promise.reject("r").finally(undefined).then(...show(n));
});
test("finally on a thenable calls its then with two functions", (n) => {
  const thenable = {
    then(a, b) {
      print(`${n}: then(${typeof a}, ${typeof b}) ${a.length} ${a.name === ""}`);
      a("thenable value");
    },
  };
  Promise.prototype.finally.call(thenable, () => print(`${n}: callback`));
});
test("finally with a non-function on a thenable passes it straight to then", (n) => {
  const thenable = {
    then(a, b) {
      print(`${n}: then(${a}, ${b})`);
    },
  };
  Promise.prototype.finally.call(thenable, "x");
});
test("finally's result promise comes from the species constructor", (n) => {
  class P extends Promise {}
  const p = P.resolve(1).finally(() => {});
  print(`${n}: ${p instanceof P}`);
});
test("finally on odd receivers", (n) => {
  for (const bad of [1, undefined, "s"]) {
    try {
      Promise.prototype.finally.call(bad, () => {});
    } catch (e) {
      print(`${n}: ${e.name}: ${e.message}`);
    }
  }
  try {
    Promise.prototype.finally.call({}, () => {});
  } catch (e) {
    print(`${n}: on {}: ${e.name}: ${e.message}`);
  }
});
test("catch calls this.then(undefined, f) on anything", (n) => {
  const thenable = {
    then(a, b) {
      print(`${n}: then(${a}, ${typeof b})`);
      return "then's result";
    },
  };
  print(`${n}: catch returned ${Promise.prototype.catch.call(thenable, () => {})}`);
  for (const bad of [{}, 1, { then: 1 }]) {
    try {
      Promise.prototype.catch.call(bad, () => {});
    } catch (e) {
      print(`${n}: ${e.name}: ${e.message}`);
    }
  }
});
test("catch uses an overridden then", (n) => {
  const p = Promise.reject("r");
  p.then = function (a, b) {
    print(`${n}: own then called with ${a} and ${typeof b}`);
    return Promise.prototype.then.call(this, a, b);
  };
  p.catch((e) => print(`${n}: caught ${e}`));
});
test("finally inside a long chain", (n) => {
  Promise.resolve(1)
    .then((v) => v + 1)
    .finally(() => print(`${n}: finally 1`))
    .then((v) => {
      throw v + 1;
    })
    .finally(() => print(`${n}: finally 2`))
    .catch((e) => e + 1)
    .finally(() => print(`${n}: finally 3`))
    .then(...show(n));
});

let chain = Promise.resolve();
for (const [name, f] of tests) {
  chain = chain.then(() => {
    f(name);
    return later(null, 12);
  });
}
chain.then(() => print("done"));
