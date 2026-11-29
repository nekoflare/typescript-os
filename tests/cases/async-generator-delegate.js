// Async yield* and async generators against try/finally.
import { print } from "jsos:intrinsics";

const r = (res) => (res && typeof res === "object" ? `{${String(res.value)}, ${res.done}}` : String(res));
const settle = (p) => p.then((v) => r(v), (e) => `rejected ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
const tick = (v) => Promise.resolve(v);
const tests = [];
const test = (name, f) => tests.push([name, f]);

test("values, next arguments, the final value", async (out) => {
  async function* inner() {
    const a = yield "i1";
    out(`  inner got ${a}`);
    await tick();
    return "inner result";
  }
  async function* outer() {
    const v = yield* inner();
    out(`  yield* gave ${v}`);
  }
  const it = outer();
  out(`${await settle(it.next())} ${await settle(it.next("A"))}`);
});
test("throw() and return() go to the inner generator", async (out) => {
  async function* inner() {
    try {
      yield 1;
    } catch (e) {
      out(`  inner caught ${e}`);
      yield "inner recovered";
    } finally {
      out("  inner finally");
    }
  }
  async function* outer() {
    try {
      yield* inner();
    } finally {
      out("  outer finally");
    }
  }
  let it = outer();
  await it.next();
  out(await settle(it.throw("E")));
  out(await settle(it.return("R")));
});
test("an inner iterator without throw is closed, then a TypeError", async (out) => {
  const inner = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      return tick({ value: "x", done: false });
    },
    return() {
      out("  inner return called");
      return tick({ done: true });
    },
  };
  async function* outer() {
    yield* inner;
  }
  const it = outer();
  await it.next();
  out(await settle(it.throw("E")));
});
test("an inner iterator without return: return() returns from the outer", async (out) => {
  const inner = { [Symbol.asyncIterator]: () => ({ next: () => tick({ value: "x", done: false }) }) };
  async function* outer() {
    try {
      yield* inner;
    } finally {
      out("  outer finally");
    }
  }
  const it = outer();
  await it.next();
  out(await settle(it.return(tick("awaited R"))));
});
test("sync iterables are delegated to as async ones", async (out) => {
  async function* outer() {
    yield* [tick("a"), "b"];
    yield* (function* () {
      yield "from a sync generator";
    })();
  }
  const got = [];
  for await (const v of outer()) got.push(v);
  out(got.join(", "));
});
test("deep delegation", async (out) => {
  async function* level(n) {
    if (n === 0) {
      const v = yield "bottom";
      return `got ${v}`;
    }
    return `${n}(${yield* level(n - 1)})`;
  }
  const it = level(4);
  out(`${await settle(it.next())} ${await settle(it.next("X"))}`);
});
test("errors", async (out) => {
  async function* bad(x) {
    yield* x;
  }
  out(await settle(bad(5).next()));
  const nonObject = { [Symbol.asyncIterator]: () => ({ next: () => tick(1) }) };
  out(await settle(bad(nonObject).next()));
});
test("finally with awaits runs on return()", async (out) => {
  async function* g() {
    try {
      yield 1;
    } finally {
      await tick();
      out("  finally after an await");
      yield "from finally";
      out("  finally done");
    }
  }
  const it = g();
  await it.next();
  out(await settle(it.return("R")));
  out(await settle(it.next()));
});
test("return() requested while the generator awaits", async (out) => {
  async function* g() {
    try {
      await tick();
      out("  still running when return() came");
      yield "first";
      out("  not reached");
    } finally {
      out("  finally");
    }
  }
  const it = g();
  const ps = [it.next(), it.return("R"), it.next()];
  out((await Promise.all(ps.map(settle))).join(" "));
});
test("a return in finally overrides", async (out) => {
  async function* g() {
    try {
      yield 1;
    } finally {
      return "from finally";
    }
  }
  const it = g();
  await it.next();
  out(await settle(it.return("ignored")));
});

(async () => {
  for (const [name, f] of tests) {
    const lines = [];
    try {
      await f((s) => lines.push(s));
    } catch (e) {
      lines.push(`escaped: ${e}`);
    }
    print(`${name}:`);
    for (const l of lines) print(`  ${l}`);
  }
})();
