// Async functions: in which tick each await resumes and each call settles,
// beside a clock (a chain of handlers printing "tick n").
import { print } from "jsos:intrinsics";

function clock(n) {
  let p = Promise.resolve();
  for (let i = 1; i <= n; i++) p = p.then(() => print(`  tick ${i}`));
  return p;
}

const scenarios = [
  ["await a plain value (1 tick)", async () => {
    await 1;
    print("  resumed");
  }],
  ["await a fulfilled native promise (1 tick)", async () => {
    await Promise.resolve();
    print("  resumed");
  }],
  ["await a pending promise resolved two ticks later", async () => {
    const p = Promise.resolve().then(() => {}).then(() => "late");
    print(`  resumed with ${await p}`);
  }],
  ["await a thenable (2 ticks: the then job, then the reaction)", async () => {
    const v = await {
      then(res) {
        print("  then called");
        res("thenable");
      },
    };
    print(`  resumed with ${v}`);
  }],
  ["await a rejected promise", async () => {
    try {
      await Promise.reject("no");
    } catch (e) {
      print(`  caught ${e}`);
    }
  }],
  ["three awaits in a row", async () => {
    await null;
    print("  after await 1");
    await null;
    print("  after await 2");
    await null;
    print("  after await 3");
  }],
  ["an async function's promise settles a tick after its return", async () => {
    const f = async () => "v";
    f().then((v) => print(`  f() fulfilled with ${v}`));
  }],
  ["returning a native promise costs 2 more ticks", async () => {
    const f = async () => Promise.resolve("v");
    f().then((v) => print(`  f() fulfilled with ${v}`));
  }],
  ["awaiting another async function", async () => {
    const inner = async () => {
      print("  inner runs");
      await null;
      print("  inner resumed");
      return "inner value";
    };
    print(`  outer got ${await inner()}`);
  }],
  ["two async functions interleave", async () => {
    const worker = async (name) => {
      for (let i = 1; i <= 3; i++) {
        print(`  ${name} step ${i}`);
        await null;
      }
    };
    worker("A");
    worker("B");
  }],
  ["await and then chains interleave", async () => {
    Promise.resolve().then(() => print("  then 1")).then(() => print("  then 2"));
    await null;
    print("  after await 1");
    await null;
    print("  after await 2");
  }],
  ["queueMicrotask and await", async () => {
    queueMicrotask(() => print("  microtask queued before the await"));
    await null;
    print("  resumed");
    queueMicrotask(() => print("  microtask queued after resuming"));
    await null;
    print("  resumed again");
  }],
  ["Promise.all of async calls", async () => {
    const slow = async (v, n) => {
      for (let i = 0; i < n; i++) await null;
      return v;
    };
    const r = await Promise.all([slow("a", 3), slow("b", 1), slow("c", 2)]);
    print(`  all: ${r}`);
  }],
  ["the caller doesn't wait unless it awaits", async () => {
    const f = async () => {
      await null;
      print("  f resumed");
    };
    f();
    print("  the caller carries on");
  }],
  ["await in an argument list", async () => {
    const show = (a, b, c) => print(`  args ${a} ${b} ${c}`);
    show("first", await "second", "third");
  }],
  ["a throw after an await rejects, a tick later than a return would fulfil", async () => {
    const ok = async () => {
      await null;
      return "ok";
    };
    const bad = async () => {
      await null;
      throw "bad";
    };
    bad().catch((e) => print(`  bad rejected: ${e}`));
    ok().then((v) => print(`  ok fulfilled: ${v}`));
  }],
];

(async () => {
  for (const [name, run] of scenarios) {
    print(name);
    run();
    await clock(9);
    await null;
  }
  print("done");
})();
print("scenarios started");
