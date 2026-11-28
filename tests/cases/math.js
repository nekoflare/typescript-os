import { print } from "jsos:intrinsics";

const show = (v) => (Object.is(v, -0) ? "-0" : String(v));
const row = (name, f, inputs) => print(name + ": " + inputs.map((x) => show(f(x))).join(" "));
const inputs = [0, -0, 0.4, 0.5, 0.6, 1.5, 2.5, -0.4, -0.5, -0.6, -1.5, -2.5, 4503599627370497, 0.49999999999999994, NaN, Infinity, -Infinity, "3.7", null, undefined];

row("floor", Math.floor, inputs);
row("ceil", Math.ceil, inputs);
row("round", Math.round, inputs);
row("trunc", Math.trunc, inputs);
row("sign", Math.sign, inputs);
row("abs", Math.abs, inputs);
row("sqrt", Math.sqrt, [0, -0, 2, 4, 1e-300, -1, NaN, Infinity]);
row("fround", Math.fround, [0.1, 1.5, 16777217, 1e40, -0, NaN]);
row("clz32", Math.clz32, [0, 1, -1, 0.5, 2 ** 31, 2 ** 32, 2 ** 32 + 1, -0, NaN, "8"]);

print(Math.max() + " " + Math.min());
print(Math.max(1, 3, 2) + " " + Math.min(1, 3, 2));
print(show(Math.max(-0, 0)) + " " + show(Math.max(0, -0)) + " " + show(Math.min(0, -0)) + " " + show(Math.min(-0, 0)));
print(Math.max(1, NaN, 3) + " " + Math.min(NaN) + " " + Math.max("7", 5));
print(Math.imul(3, 4) + " " + Math.imul(0xffffffff, 5) + " " + Math.imul(2 ** 31, 2) + " " + Math.imul(-5, 12));
print(Math.pow(2, 10) + " " + Math.pow(2, 0.5) + " " + Math.pow(NaN, 0) + " " + Math.pow(1, Infinity));

print([Math.E, Math.LN10, Math.LN2, Math.LOG10E, Math.LOG2E, Math.PI, Math.SQRT1_2, Math.SQRT2].join(" "));
print(Object.keys(Math).length);
print(Math.max.length + " " + Math.round.name);

// Every argument is converted, in order, even after a NaN.
const order = [];
const v = (n) => ({ valueOf: () => (order.push(n), n) });
Math.max(v(1), NaN, v(2));
print(order.join(","));

// random(): in [0, 1), and not stuck.
let ok = true;
const seen = new Set();
for (let i = 0; i < 1000; i++) {
  const r = Math.random();
  if (!(r >= 0 && r < 1)) ok = false;
  seen.add(r);
}
print(ok + " " + (seen.size > 990));

try {
  Math.PI = 3;
} catch (e) {
  print(e.name);
}
