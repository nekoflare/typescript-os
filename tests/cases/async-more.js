// Async functions: for...of and iterator closing across awaits, per-iteration
// bindings, super in async methods, awaiting odd things.
import { print } from "jsos:intrinsics";

const tick = (v) => Promise.resolve(v);

function iterable(name, n) {
  let i = 0;
  return {
    [Symbol.iterator]() {
      return this;
    },
    next() {
      i++;
      return i <= n ? { value: i, done: false } : { value: undefined, done: true };
    },
    return() {
      print(`  ${name}: return called at ${i}`);
      return {};
    },
  };
}

(async () => {
  print("for...of with awaits, to the end (no return call):");
  for (const v of iterable("full", 3)) await tick(v);
  print("break after an await closes the iterator:");
  for (const v of iterable("break", 5)) {
    await tick();
    if (v === 2) break;
  }
  print("a rejection in the body closes it, and the error goes on:");
  try {
    for (const v of iterable("throw", 5)) {
      if (v === 3) await Promise.reject("rejected in the body");
    }
  } catch (e) {
    print(`  caught ${e}`);
  }
  print("return from inside closes it:");
  const finder = async () => {
    for (const v of iterable("return", 5)) {
      if ((await tick(v)) === 4) return `found ${v}`;
    }
  };
  print(`  ${await finder()}`);
  print("continue with awaits keeps going:");
  const odd = [];
  for (const v of iterable("continue", 6)) {
    if ((await tick(v)) % 2 === 0) continue;
    odd.push(v);
  }
  print(`  odd: ${odd}`);
  print("nested loops, breaking the outer one from the inner:");
  outer: for (const a of iterable("outer", 3)) {
    for (const b of iterable("inner", 3)) {
      await tick();
      if (a === 2 && b === 2) break outer;
    }
  }

  print("each iteration's let binding, captured after an await:");
  const fns = [];
  for (let i = 0; i < 3; i++) {
    await tick();
    fns.push(() => i);
  }
  print(`  ${fns.map((f) => f())}`);
  const fns2 = [];
  for (const v of [10, 20, 30]) {
    const doubled = (await tick(v)) * 2;
    fns2.push(() => `${v}->${doubled}`);
  }
  print(`  ${fns2.map((f) => f())}`);

  print("super in async methods:");
  class Base {
    async greet(name) {
      await tick();
      return `hello ${name}`;
    }
    get kind() {
      return "base kind";
    }
  }
  class Derived extends Base {
    async greet(name) {
      const base = await super.greet(name);
      await tick();
      return `${base}, from derived (${super.kind})`;
    }
  }
  print(`  ${await new Derived().greet("you")}`);

  print("awaiting odd things:");
  class MyPromise extends Promise {}
  let thenCalls = 0;
  const mine = MyPromise.resolve("subclass value");
  const origThen = mine.then;
  mine.then = function (a, b) {
    thenCalls++;
    return origThen.call(this, a, b);
  };
  print(`  ${await mine}, its then called ${thenCalls} time(s) (wrapped: a different constructor)`);
  const native = Promise.resolve("native value");
  let nativeThenCalls = 0;
  native.then = function (a, b) {
    nativeThenCalls++;
    return Promise.prototype.then.call(this, a, b);
  };
  print(`  ${await native}, an own then on a native promise called ${nativeThenCalls} time(s)`);
  const poisoned = Promise.resolve("never");
  Object.defineProperty(poisoned, "constructor", {
    get() {
      throw new Error("constructor getter threw");
    },
  });
  try {
    await poisoned;
  } catch (e) {
    print(`  await of a promise whose constructor getter throws: ${e.message}`);
  }
  print(`  await of undefined: ${await undefined}, of a function: ${typeof (await (() => 1))}`);
  const thenableThrows = {
    then() {
      throw "then threw";
    },
  };
  try {
    await thenableThrows;
  } catch (e) {
    print(`  a thenable whose then throws: ${e}`);
  }
  const neverCalled = { then: 5 };
  print(`  an object with a non-callable then is the value itself: ${(await neverCalled) === neverCalled}`);

  print("async functions as callbacks:");
  const mapped = await Promise.all([1, 2, 3].map(async (v) => (await tick(v)) * 10));
  print(`  ${mapped}`);
  let total = 0;
  await Promise.all(
    [1, 2, 3].map(async (v) => {
      await tick();
      total += v;
    }),
  );
  print(`  total ${total}`);
  const sorted = [3, 1, 2];
  const results = [];
  for (const v of sorted) results.push(await (async () => v * v)());
  print(`  sequential: ${results}`);
  print("done");
})();
