import { print } from "jsos:intrinsics";
// Math functions compiled inline (compiler/src/codegen/typed.rs) must agree
// with the runtime's, and stop being inline once Math changes.
const p = (...a) => print(a.join(" "));
const show = (x) => (Object.is(x, -0) ? "-0" : String(x));
const vals = [0, -0, 0.5, -0.5, 0.49999999999999994, -0.49999999999999994, 1.5, -1.5, 2.5, -2.5, 3.7, -3.7, 2 ** 52 + 0.5, 2 ** 53, 1e300, -1e300, Infinity, -Infinity, NaN, 4294967296.5, -1, 0x80000000];
function each(f) {
  const out = [];
  for (const v of vals) out.push(show(f(v)));
  return out.join(",");
}
function inline() {
  p("sqrt", each((v) => { const x = Math.sqrt(v); return x; }));
  p("floor", each((v) => Math.floor(v)));
  p("ceil", each((v) => Math.ceil(v)));
  p("trunc", each((v) => Math.trunc(v)));
  p("round", each((v) => Math.round(v)));
  p("abs", each((v) => Math.abs(v)));
  p("sign", each((v) => Math.sign(v)));
  p("fround", each((v) => Math.fround(v)));
  p("clz32", each((v) => Math.clz32(v)));
  p("imul", each((v) => Math.imul(v, 3) + Math.imul(v, -0x7fffffff)));
  p("min/max", show(Math.min()), show(Math.max()), show(Math.min(0, -0)), show(Math.max(-0, 0)), Math.min(1, NaN, 2), Math.max(3, "7", 5), Math.min(-Infinity, 4));
  // Typed code: numeric locals and loops built on Math.
  let acc = 0;
  for (let i = 0; i < 100; i++) {
    const d = Math.sqrt(i * i + 1) - Math.floor(i / 3);
    acc += Math.round(d * 10) / 10 + Math.max(0, Math.min(255, i * 7 - 300));
  }
  p("acc", acc);
  // Arguments are evaluated (and converted) in order, extra ones too.
  const log = [];
  const o = (n) => ({ valueOf() { log.push(n); return n; } });
  const r = Math.max(o(1), o(5), o(3)) + Math.sqrt(o(16), o(99));
  p("order", r, log.join(""));
  p("strings", Math.floor("3.9"), Math.abs("-2"), Math.sqrt(), Math.max(null, -1), Math.round(undefined));
}
inline();
// A local Math is just an object.
function shadowed() {
  const Math = { floor: (x) => "floor of " + x };
  return Math.floor(2.5);
}
p(shadowed());
// Once Math changes, calls go through it.
function later() {
  return Math.floor(2.5) + Math.sqrt(4);
}
p(later());
Math.floor = (x) => x * 100;
p(later(), Math.ceil(1.2));
