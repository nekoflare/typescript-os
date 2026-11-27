import { print } from "jsos:intrinsics";

// A counter: the captured variable outlives the call that made it.
function counter() {
  let n = 0;
  return () => ++n;
}
const a = counter(), b = counter();
a(); a();
print(a() + " " + b());

// Closures share the variable, not a copy.
function pair() {
  let x = 1;
  const get = () => x;
  const set = (v) => { x = v; };
  set(42);
  return get();
}
print(pair());

// Parameters are captured too, and may be reassigned (like mitt's `n = n || new Map`).
function withDefault(m) {
  return { m: m = m || "fresh", read: function () { return m; }, write(v) { m = v; } };
}
const w = withDefault();
w.write("changed");
print(w.m + " " + w.read());

// Each `let` iteration gets its own binding; `var` is shared.
const lets = [], vars = [];
for (let i = 0; i < 3; i++) lets.push(() => i);
for (var j = 0; j < 3; j++) vars.push(() => j);
print(lets.map((f) => f()).join(",") + " " + vars.map((f) => f()).join(","));
const keys = [];
for (const k in { p: 1, q: 2 }) keys.push(() => k);
print(keys.map((f) => f()).join(","));

// Nested three deep: the middle function passes the box along.
function outer() {
  let depth = "outer";
  return function middle() {
    return () => depth + "!";
  };
}
print(outer()()());

// Hoisted nested function declarations see later `let`s once initialised.
function hoisting() {
  const r = inner();
  let late = "late";
  function inner() { return typeof late === "string" ? "no" : "called before"; }
  return r === undefined ? "?" : late + " " + later();
  function later() { return late.length; }
}
print(hoisting.length + " " + hoisting.name);

// Function expressions: names, recursion through their own name.
const fact = function f(n) { return n <= 1 ? 1 : n * f(n - 1); };
print(fact(10) + " " + fact.name);
const anon = () => 0;
const obj = { method() {}, prop: function () {}, arrow: () => {} };
print(anon.name + " " + obj.method.name + " " + obj.prop.name + " " + obj.arrow.name);
print((function () {}).name === "");

// Arrows take `this` and `arguments` from where they are written.
function lexical() {
  const f = () => this.tag + " " + arguments.length;
  return f();
}
print(lexical.call({ tag: "lexical" }, 1, 2, 3));

// Functions are values: passed, returned, stored, compared.
function apply(f, x) { return f(x); }
print(apply((v) => v * 2, 21));
print(typeof apply + " " + (apply === apply) + " " + (counter() === counter()));
const table = { double: (x) => x * 2, square: (x) => x * x };
print(table.double(4) + table["square"](3));

// Rest parameters and length.
function rest(first, ...others) { return first + ":" + others.join("|") + ":" + others.length; }
print(rest(1, 2, 3) + " " + rest(1) + " " + rest.length);
function defaults(a, b = 2, c) {}
print(defaults.length);

// Intrinsics are values too.
[1, 2].forEach(print);
