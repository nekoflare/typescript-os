// Promises: exactly when things happen. Each scenario runs beside a clock,
// a chain of handlers printing "tick n", so the output shows in which tick
// (microtask) each event lands. Scenarios run one after another.
import { print } from "jsos:intrinsics";

function clock(n) {
  let p = Promise.resolve();
  for (let i = 1; i <= n; i++) p = p.then(() => print(`  tick ${i}`));
  return p;
}

const scenarios = [
  ["resolve with a value", () => {
    new Promise((r) => r(1)).then((v) => print(`  fulfilled ${v}`));
  }],
  ["resolve with a fulfilled native promise (2 extra ticks)", () => {
    new Promise((r) => r(Promise.resolve(1))).then((v) => print(`  fulfilled ${v}`));
  }],
  ["Promise.resolve of a native promise is the same promise (no extra ticks)", () => {
    const inner = Promise.resolve(1);
    const outer = Promise.resolve(inner);
    print(`  same: ${outer === inner}`);
    outer.then((v) => print(`  fulfilled ${v}`));
  }],
  ["a handler returning a value", () => {
    Promise.resolve().then(() => 1).then((v) => print(`  got ${v}`));
  }],
  ["a handler returning a native promise (2 extra ticks)", () => {
    Promise.resolve().then(() => Promise.resolve(1)).then((v) => print(`  got ${v}`));
  }],
  ["a handler returning a pending promise resolved later", () => {
    let later;
    Promise.resolve().then(() => new Promise((r) => (later = r))).then((v) => print(`  got ${v}`));
    Promise.resolve().then(() => {}).then(() => {
      print("  resolving the pending one");
      later("late");
    });
  }],
  ["resolve with a thenable object: its then runs in a job", () => {
    const thenable = {
      then(res) {
        print("  thenable.then called");
        res("from thenable");
      },
    };
    new Promise((r) => {
      r(thenable);
      print("  resolve returned");
    }).then((v) => print(`  fulfilled ${v}`));
  }],
  ["a thenable resolving asynchronously", () => {
    const thenable = {
      then(res) {
        print("  then called, resolving in a microtask");
        queueMicrotask(() => res("async thenable"));
      },
    };
    Promise.resolve(thenable).then((v) => print(`  fulfilled ${v}`));
  }],
  ["queueMicrotask and then share one queue", () => {
    queueMicrotask(() => print("  microtask A"));
    Promise.resolve().then(() => print("  then B"));
    queueMicrotask(() => print("  microtask C"));
    Promise.resolve().then(() => {
      print("  then D");
      queueMicrotask(() => print("  microtask queued by D"));
      Promise.resolve().then(() => print("  then queued by D"));
    });
    queueMicrotask(() => print("  microtask E"));
  }],
  ["catch and the ticks it costs", () => {
    Promise.reject("r").catch((e) => print(`  caught ${e}`));
    Promise.reject("r").then(() => {}).catch((e) => print(`  caught after a then ${e}`));
    Promise.reject("r").then(null, (e) => print(`  then's rejection handler ${e}`));
  }],
  ["finally and the ticks it costs", () => {
    Promise.resolve("v").finally(() => print("  finally runs")).then((v) => print(`  after finally: ${v}`));
    Promise.resolve("w").then((v) => print(`  plain then: ${v}`)).then(() => print("  plain then 2")).then(() => print("  plain then 3"));
  }],
  ["finally with a rejection", () => {
    Promise.reject("bad").finally(() => print("  finally (rejected)")).catch((e) => print(`  still rejected: ${e}`));
  }],
  ["Promise.all of resolved values", () => {
    Promise.all([1, 2]).then((v) => print(`  all: ${v}`));
  }],
  ["Promise.all of native promises", () => {
    Promise.all([Promise.resolve(1), Promise.resolve(2)]).then((v) => print(`  all: ${v}`));
  }],
  ["Promise.race: the first in the list wins a tie", () => {
    Promise.race([Promise.resolve("first"), Promise.resolve("second")]).then((v) => print(`  race: ${v}`));
  }],
  ["Promise.race: an earlier-settling later entry wins", () => {
    const slow = Promise.resolve().then(() => "slow");
    Promise.race([slow, "immediate"]).then((v) => print(`  race: ${v}`));
  }],
  ["rejecting with a promise doesn't unwrap it", () => {
    const inner = Promise.resolve("inner");
    Promise.reject(inner).catch((e) => print(`  reason is the promise: ${e === inner}`));
    new Promise((_, rej) => rej(inner)).catch((e) => print(`  reason is the promise again: ${e === inner}`));
  }],
  ["many handlers on one promise, interleaved with a second promise's", () => {
    const a = Promise.resolve("a");
    const b = Promise.resolve("b");
    a.then(() => print("  a1"));
    b.then(() => print("  b1"));
    a.then(() => print("  a2"));
    b.then(() => print("  b2"));
  }],
  ["a resolve that happens during a handler", () => {
    let resolveIt;
    const p = new Promise((r) => (resolveIt = r));
    p.then((v) => print(`  p fulfilled: ${v}`));
    Promise.resolve().then(() => {
      print("  resolving p from a handler");
      resolveIt("now");
      print("  resolve returned");
    });
  }],
  ["resolving with a promise that rejects", () => {
    new Promise((r) => r(Promise.reject("deep"))).catch((e) => print(`  rejected: ${e}`));
  }],
  ["a chain of promises resolving each other", () => {
    const p1 = Promise.resolve(1);
    const p2 = new Promise((r) => r(p1));
    const p3 = new Promise((r) => r(p2));
    p3.then((v) => print(`  p3: ${v}`));
    p2.then((v) => print(`  p2: ${v}`));
    p1.then((v) => print(`  p1: ${v}`));
  }],
];

let chain = Promise.resolve();
for (const [name, run] of scenarios) {
  chain = chain.then(() => {
    print(name);
    run();
    return clock(9);
  });
}
chain.then(() => print("done"));
print("scenarios queued");
