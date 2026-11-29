// Async generators: forms, objects, the request queue, return/throw from
// every state, awaiting yield and return operands, timing.
import { print } from "jsos:intrinsics";

const r = (res) => (res && typeof res === "object" ? `{${String(res.value)}, ${res.done}}` : String(res));
const settle = (p) => p.then((v) => r(v), (e) => `rejected ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
const tick = (v) => Promise.resolve(v);

const tests = [];
const test = (name, f) => tests.push([name, f]);

test("forms", async (out) => {
  async function* declared() {
    yield "declared";
  }
  const expressed = async function* named() {
    yield `expressed (${typeof named})`;
  };
  const obj = {
    async *method() {
      yield `method ${this === obj}`;
    },
    async *[Symbol.asyncIterator]() {
      yield "obj is async iterable";
    },
  };
  class C {
    async *method() {
      yield "class method";
    }
    static async *staticMethod() {
      yield `static ${this === C}`;
    }
  }
  for (const g of [declared(), expressed(), obj.method(), new C().method(), C.staticMethod()]) out(r(await g.next()));
  for await (const v of obj) out(v);
});
test("what they are", async (out) => {
  async function* ag() {}
  const AGFP = Object.getPrototypeOf(ag);
  const AGP = AGFP.prototype;
  const AsyncIteratorPrototype = Object.getPrototypeOf(AGP);
  const g = ag();
  out(`${typeof ag} ${Object.prototype.toString.call(ag)} ${Object.prototype.toString.call(g)} ${AGFP.constructor.name}`);
  out(`chain ${Object.getPrototypeOf(g) === ag.prototype} ${Object.getPrototypeOf(ag.prototype) === AGP} ${Object.getPrototypeOf(AGFP) === Function.prototype}`);
  out(`async iterator: ${g[Symbol.asyncIterator]() === g} ${typeof AsyncIteratorPrototype[Symbol.asyncIterator]} ${Object.getPrototypeOf(AsyncIteratorPrototype) === Object.prototype}`);
  out(`not sync iterable: ${typeof g[Symbol.iterator]}, next returns a promise: ${g.next() instanceof Promise}`);
  out(`methods: ${["next", "return", "throw"].map((m) => `${AGP[m].name}/${AGP[m].length}`).join(" ")}`);
  try {
    new ag();
  } catch (e) {
    out(`new: ${e.name}: ${e.message}`);
  }
  for (const m of ["next", "return", "throw"]) out(`${m} on {}: ${await settle(AGP[m].call({}))}`);
});
test("parameters run at the call, the body at the first next", async (out) => {
  const seen = [];
  async function* g(a = seen.push("default")) {
    seen.push("body");
    yield a;
  }
  const it = g();
  out(`after the call: ${seen}`);
  await it.next();
  out(`after next: ${seen}`);
  async function* bad(x = (() => {
    throw new RangeError("default threw");
  })()) {}
  try {
    bad();
    out("no throw (wrong)");
  } catch (e) {
    out(`a throwing default throws at the call: ${e.name}`);
  }
});
test("requests queue up and settle in order", async (out) => {
  async function* g() {
    out("  body starts");
    const a = yield "one";
    out(`  got ${a}`);
    await tick();
    const b = yield "two";
    out(`  got ${b}`);
    return "end";
  }
  const it = g();
  const ps = [it.next("x"), it.next("A"), it.next("B"), it.next()];
  out("  all four requested");
  out((await Promise.all(ps.map(settle))).join(" "));
});
test("yield awaits its operand", async (out) => {
  async function* g() {
    yield tick("a promise's value");
    try {
      yield Promise.reject("rejected operand");
    } catch (e) {
      out(`  the rejection is thrown inside: ${e}`);
    }
    yield { then: (res) => res("a thenable's value") };
  }
  for await (const v of g()) out(v);
});
test("return awaits its operand", async (out) => {
  async function* g() {
    return tick("awaited return value");
  }
  out(await settle(g().next()));
  async function* h() {
    return Promise.reject("rejected return value");
  }
  out(await settle(h().next()));
});
test("return() from every state", async (out) => {
  async function* g() {
    yield 1;
    yield 2;
  }
  let it = g();
  out(`start: ${await settle(it.return("R"))} then ${await settle(it.next())}`);
  it = g();
  await it.next();
  out(`suspended: ${await settle(it.return("R"))} then ${await settle(it.next())}`);
  out(`done: ${await settle(it.return("again"))}`);
  it = g();
  out(`start, with a promise: ${await settle(it.return(tick("awaited")))}`);
  it = g();
  out(`start, with a rejected promise: ${await settle(it.return(Promise.reject("bad")))}`);
  it = g();
  const running = [it.next(), it.return("while running"), it.next()];
  out(`queued behind a next: ${(await Promise.all(running.map(settle))).join(" ")}`);
});
test("throw() from every state", async (out) => {
  async function* g() {
    try {
      yield 1;
    } catch (e) {
      out(`  caught ${e}`);
      yield "after the catch";
    }
  }
  let it = g();
  out(`start: ${await settle(it.throw("E"))} then ${await settle(it.next())}`);
  it = g();
  await it.next();
  out(`suspended: ${await settle(it.throw("E"))}`);
  out(`then: ${await settle(it.next())} ${await settle(it.next())}`);
  out(`done: ${await settle(it.throw("after"))}`);
});
test("a throw out of the body rejects, and later requests finish", async (out) => {
  async function* g() {
    yield 1;
    throw new TypeError("from the body");
  }
  const it = g();
  const ps = [it.next(), it.next(), it.next(), it.return("r")];
  out((await Promise.all(ps.map(settle))).join(" "));
});
test("timing against a clock", async (out) => {
  async function* g() {
    out("  body");
    yield "first";
    out("  after first");
    yield "second";
  }
  const it = g();
  let p = Promise.resolve();
  for (let i = 1; i <= 6; i++) p = p.then(() => out(`  tick ${i}`));
  it.next().then((v) => out(`  next 1 settled ${r(v)}`));
  it.next().then((v) => out(`  next 2 settled ${r(v)}`));
  it.next().then((v) => out(`  next 3 settled ${r(v)}`));
  await p;
});
test("a generator calling its own next while running queues it", async (out) => {
  let self;
  async function* g() {
    const later = self.next("from inside");
    out(`  queued, a promise: ${later instanceof Promise}`);
    const v = yield "first";
    out(`  resumed with ${v}`);
  }
  self = g();
  out(r(await self.next()));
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
