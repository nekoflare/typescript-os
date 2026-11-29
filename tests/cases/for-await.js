// for await...of: over async generators, async iterators and sync
// iterables; closing on every way out; errors; an endpoint-style source.
import { print } from "jsos:intrinsics";

const tick = (v) => Promise.resolve(v);
const tests = [];
const test = (name, f) => tests.push([name, f]);

function asyncSource(out, name, values, { returnThrows = false, returnValue } = {}) {
  let i = 0;
  return {
    [Symbol.asyncIterator]() {
      out(`  ${name}: Symbol.asyncIterator`);
      return this;
    },
    next(...args) {
      out(`  ${name}: next(${args.length} args)`);
      return tick(i < values.length ? { value: values[i++], done: false } : { value: undefined, done: true });
    },
    return(...args) {
      out(`  ${name}: return(${args.length} args)`);
      if (returnThrows) throw new Error(`${name} return threw`);
      return returnValue !== undefined ? returnValue : tick({ done: true });
    },
  };
}

test("an async iterator to the end (no return call)", async (out) => {
  for await (const v of asyncSource(out, "src", [1, 2])) out(`got ${v}`);
});
test("break, return, continue outer, throw: return() awaited each time", async (out) => {
  for await (const v of asyncSource(out, "break", [1, 2, 3])) {
    if (v === 2) break;
  }
  const f = async () => {
    for await (const v of asyncSource(out, "return", [1, 2])) return `returned at ${v}`;
  };
  out(await f());
  outer: for (const n of [1, 2]) {
    for await (const v of asyncSource(out, `continue outer ${n}`, [1, 2])) continue outer;
  }
  try {
    for await (const v of asyncSource(out, "throw", [1])) throw `thrown at ${v}`;
  } catch (e) {
    out(`caught ${e}`);
  }
});
test("return() throwing: thrown on break, dropped on throw", async (out) => {
  try {
    for await (const v of asyncSource(out, "a", [1], { returnThrows: true })) break;
  } catch (e) {
    out(`break: ${e.message}`);
  }
  try {
    for await (const v of asyncSource(out, "b", [1], { returnThrows: true })) throw "original";
  } catch (e) {
    out(`throw: ${e}`);
  }
  try {
    for await (const v of asyncSource(out, "c", [1], { returnValue: tick(5) })) break;
  } catch (e) {
    out(`return() resolving to a non-object: ${e.name}: ${e.message}`);
  }
  try {
    for await (const v of asyncSource(out, "d", [1], { returnValue: Promise.reject("return rejected") })) break;
  } catch (e) {
    out(`return() rejecting: ${e}`);
  }
});
test("next rejecting or a bad result: no close", async (out) => {
  const rejecting = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      return Promise.reject("next rejected");
    },
    return() {
      out("  return (wrong)");
      return {};
    },
  };
  try {
    for await (const v of rejecting);
  } catch (e) {
    out(`caught ${e}`);
  }
  const bad = { [Symbol.asyncIterator]: () => ({ next: () => tick(5), return: () => (out("  return (wrong)"), {}) }) };
  try {
    for await (const v of bad);
  } catch (e) {
    out(`${e.name}: ${e.message}`);
  }
});
test("sync iterables: values awaited", async (out) => {
  for await (const v of [tick("promise"), "plain", { then: (res) => res("thenable") }]) out(`got ${v}`);
  function* gen() {
    yield tick(1);
    yield 2;
  }
  for await (const v of gen()) out(`from a generator ${v}`);
  for await (const ch of "hi") out(`char ${ch}`);
});
test("sync iterators: break closes them", async (out) => {
  function* gen() {
    try {
      yield 1;
      yield 2;
    } finally {
      out("  sync generator closed");
    }
  }
  for await (const v of gen()) break;
});
test("sync iterators: a rejected value closes them", async (out) => {
  function* gen() {
    try {
      yield Promise.reject("rejected value");
      yield "not reached";
    } finally {
      out("  closed after the rejection");
    }
  }
  try {
    for await (const v of gen()) out(`got ${v}`);
  } catch (e) {
    out(`caught ${e}`);
  }
});
test("errors", async (out) => {
  for (const v of [1, {}, null, undefined]) {
    try {
      for await (const x of v);
    } catch (e) {
      out(`${String(v)}: ${e.name}: ${e.message}`);
    }
  }
  try {
    for await (const x of { [Symbol.asyncIterator]: () => 1 });
  } catch (e) {
    out(`${e.name}: ${e.message}`);
  }
});
test("heads: destructuring, let per iteration, var, assignment", async (out) => {
  const fns = [];
  for await (const [a, { b }] of [[1, { b: 2 }], tick([3, { b: 4 }])]) {
    out(`destructured ${a} ${b}`);
  }
  for await (let i of [1, 2, 3]) {
    await tick();
    fns.push(() => i);
  }
  out(`closures ${fns.map((f) => f())}`);
  var last;
  for await (last of [7, 8]);
  out(`assignment target: ${last}`);
  const o = {};
  for await (o.prop of [9]);
  out(`member target: ${o.prop}`);
});
test("in an async generator", async (out) => {
  async function* doubled(src) {
    for await (const v of src) yield v * 2;
  }
  async function* nums() {
    yield 1;
    await tick();
    yield 2;
    yield 3;
  }
  const got = [];
  for await (const v of doubled(nums())) got.push(v);
  out(got.join(","));
});
test("an endpoint-style source: transfers queued, reports as they arrive", async (out) => {
  // Like a USB interrupt endpoint: a few transfers always queued; the
  // iterator hands out completed ones; leaving the loop cancels the rest.
  class Endpoint {
    constructor(reports) {
      this.reports = reports;
      this.pending = [];
      this.cancelled = 0;
      for (let i = 0; i < 3; i++) this.queue();
    }
    queue() {
      const n = this.reports.length;
      const report = this.reports.shift();
      this.pending.push(new Promise((res) => queueMicrotask(() => res(report))));
      return n;
    }
    async *[Symbol.asyncIterator]() {
      try {
        while (this.pending.length) {
          const report = await this.pending.shift();
          if (report === undefined) return;
          this.queue();
          yield report;
        }
      } finally {
        this.cancelled = this.pending.length;
        this.pending = [];
      }
    }
  }
  const ep = new Endpoint(["key down A", "key up A", "key down B", "key up B", "key down C"]);
  for await (const report of ep) {
    out(`report: ${report}`);
    if (report === "key up B") break;
  }
  out(`transfers cancelled on leaving: ${ep.cancelled}`);
});
test("ordering against a clock", async (out) => {
  let p = Promise.resolve();
  for (let i = 1; i <= 8; i++) p = p.then(() => out(`  tick ${i}`));
  (async () => {
    for await (const v of [1, 2]) out(`  sync iterable ${v}`);
  })();
  (async () => {
    async function* g() {
      yield "a";
      yield "b";
    }
    for await (const v of g()) out(`  async generator ${v}`);
  })();
  await p;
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
