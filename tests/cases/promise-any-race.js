// Promise.any (and AggregateError) and Promise.race.
import { print } from "jsos:intrinsics";

const show = (name) => [(v) => print(`${name}: fulfilled ${String(v)}`), (e) => print(`${name}: rejected ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`)];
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

test("any: the first fulfillment wins", (n) => {
  Promise.any([laterReject("r1", 1), later("slow", 4), later("fast", 2)]).then(...show(n));
});
test("any: all rejected gives an AggregateError with the reasons in input order", (n) => {
  Promise.any([laterReject("late", 3), laterReject("early", 1), Promise.reject("now")]).catch((e) => {
    print(`${n}: ${e instanceof AggregateError} ${e instanceof Error} ${e.name}: ${e.message}`);
    print(`${n}: errors ${Array.isArray(e.errors)} [${e.errors.join(", ")}]`);
    const d = Object.getOwnPropertyDescriptor(e, "errors");
    print(`${n}: errors is own, writable ${d.writable}, enumerable ${d.enumerable}, configurable ${d.configurable}`);
  });
});
test("any: an empty list rejects with an empty AggregateError", (n) => {
  Promise.any([]).catch((e) => print(`${n}: ${e.name}: ${e.message}, ${e.errors.length} errors`));
});
test("any: plain values fulfill", (n) => {
  Promise.any([Promise.reject(1), 2, 3]).then(...show(n));
});
test("any: a bad iterable rejects with a TypeError", (n) => {
  Promise.any(7).then(...show(n));
});
test("race: the first to settle, either way", (n) => {
  Promise.race([later("slow", 3), laterReject("fast rejection", 1)]).then(...show(n));
  Promise.race([laterReject("slow rejection", 3), later("fast", 1)]).then(...show(n));
});
test("race: an empty list stays pending", (n) => {
  let settled = false;
  Promise.race([]).then(
    () => (settled = true),
    () => (settled = true),
  );
  later(null, 5).then(() => print(`${n}: settled: ${settled}`));
});
test("race: plain values", (n) => {
  Promise.race([1, 2]).then(...show(n));
});
test("race: a bad iterable rejects", (n) => {
  Promise.race(null).then(...show(n));
});
test("race: losers still run their handlers", (n) => {
  const loser = later("loser", 2);
  loser.then((v) => print(`${n}: ${v} settled anyway`));
  Promise.race([later("winner", 1), loser]).then(...show(n));
});
test("race uses C.resolve and then", (n) => {
  class P extends Promise {}
  let resolves = 0;
  P.resolve = function (v) {
    resolves++;
    return Promise.resolve(v);
  };
  P.race([1, 2, 3]).then((v) => print(`${n}: ${v}, C.resolve called ${resolves} times`));
});
test("AggregateError itself", (n) => {
  const e = new AggregateError([1, 2], "msg");
  print(`${n}: ${e.name} ${e.message} [${e.errors}] ${Object.prototype.toString.call(e)} ${String(e)}`);
  const e2 = new AggregateError(new Set(["a"]));
  print(`${n}: ${e2.message === ""} [${e2.errors}] own errors: ${Object.prototype.hasOwnProperty.call(e2, "errors")}, own message: ${Object.prototype.hasOwnProperty.call(e2, "message")}`);
  const e3 = AggregateError([], "no new", { cause: "why" });
  print(`${n}: ${e3 instanceof AggregateError} ${e3.message} ${e3.cause}`);
  print(`${n}: length ${AggregateError.length}, prototype chain ok: ${Object.getPrototypeOf(AggregateError.prototype) === Error.prototype}, ${Object.getPrototypeOf(AggregateError) === Error}`);
  try {
    new AggregateError(5);
  } catch (err) {
    print(`${n}: non-iterable errors: ${err.name}`);
  }
});

let chain = Promise.resolve();
for (const [name, f] of tests) {
  chain = chain.then(() => {
    f(name);
    return later(null, 10);
  });
}
chain.then(() => print("done"));
