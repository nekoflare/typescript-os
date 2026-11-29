// yield in expressions: precedence, evaluation order, every position.
import { print } from "jsos:intrinsics";

// Drives a generator, answering each yield with `answer(value)`; returns the log of what it yielded.
function drive(gen, answer = (v) => v) {
  const seen = [];
  let res = gen.next();
  while (!res.done) {
    seen.push(String(res.value));
    res = gen.next(answer(res.value));
  }
  return `yielded [${seen.join(", ")}] -> ${String(res.value)}`;
}

const order = [];
const note = (s, v) => (order.push(s), v);

print(drive((function* () {
  return (yield 1) + (yield 2);
})(), (v) => v * 10));
print(drive((function* () {
  return yield yield "inner";
})(), (v) => `answer(${v})`));
print(drive((function* () {
  const a = [yield "a", note("between", 0), yield "b"];
  return a.join("|");
})()));
print(`order: ${order.join(" ")}`);
order.length = 0;
print(drive((function* () {
  let x = 1;
  x += yield "x";
  return x;
})(), () => 41));
print(drive((function* () {
  const o = { a: yield "a", [yield "key"]: "computed", b: note("b", "B") };
  return Object.keys(o).join(",");
})(), (v) => (v === "key" ? "k" : v)));
print(drive((function* () {
  const f = (a, b, c) => `${a}${b}${c}`;
  return f(note("arg1", 1), yield "arg2", note("arg3", 3));
})(), () => 2));
print(`order: ${order.join(" ")}`);
print(drive((function* () {
  return (yield "test") ? yield "then" : yield "else";
})(), (v) => (v === "test" ? 0 : `${v}!`)));
print(drive((function* () {
  return (yield "a") && (yield "not reached");
})(), () => 0));
print(drive((function* () {
  const { p, q = yield "default q" } = yield "object";
  return `${p} ${q}`;
})(), (v) => (v === "object" ? { p: "P" } : "Q")));
print(drive((function* () {
  const [m, n = yield "default n"] = yield "array";
  return `${m} ${n}`;
})(), (v) => (v === "array" ? ["M"] : "N")));
print(drive((function* () {
  return `template ${yield "t1"} and ${yield "t2"}`;
})(), (v) => v.toUpperCase()));
print(drive((function* () {
  let s = 0;
  for (let i = yield "start"; i < (yield "limit"); i++) s += yield `step ${i}`;
  return s;
})(), (v) => (v === "start" ? 0 : v === "limit" ? 3 : 1)));
print(drive((function* () {
  switch (yield "sw") {
    case yield "case1":
      return "matched case 1";
    default:
      return "default";
  }
})(), (v) => (v === "sw" ? "x" : "x")));
print(drive((function* () {
  const arr = [1, 2, 3];
  return arr.map((v) => v * 2).concat(yield "concat").join(",");
})(), () => [7]));
print(drive((function* () {
  yield;
  return typeof (yield);
})(), () => undefined));
print(drive((function* () {
  const v = yield* [1, 2, 3];
  return `yield* of an array gives ${v}`;
})()));
// A yield as an argument to another generator call, and generators closing over variables.
function* counter() {
  let n = 0;
  while (true) {
    const reset = yield n++;
    if (reset) n = 0;
  }
}
const c = counter();
print([c.next().value, c.next().value, c.next().value, c.next(true).value, c.next().value].join(" "));
function* fibs() {
  let [a, b] = [0, 1];
  while (true) {
    yield a;
    [a, b] = [b, a + b];
  }
}
const first10 = [];
for (const f of fibs()) {
  if (first10.length === 10) break;
  first10.push(f);
}
print(`fibs ${first10}`);
function* zip(...its) {
  const iters = its.map((x) => x[Symbol.iterator]());
  while (true) {
    const step = iters.map((i) => i.next());
    if (step.some((s) => s.done)) return;
    yield step.map((s) => s.value);
  }
}
print([...zip([1, 2, 3], "abc", fibs())].map((t) => t.join(":")).join(" "));
function* take(n, it) {
  for (const v of it) {
    if (n-- <= 0) return;
    yield v;
  }
}
function* map(f, it) {
  for (const v of it) yield f(v);
}
print(`pipeline ${[...take(5, map((x) => x * x, fibs()))]}`);
