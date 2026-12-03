import { print } from "jsos:intrinsics";
// The transcendental Math functions (musl's, kernel/runtime/src/jsmath.c), through
// the native functions and compiled inline (numeric::MATH_LIBM). Where node
// differs it's by 1 ULP, and these are the correctly rounded ones (mpmath),
// but for tanh(-0.7), 1 ULP off as V8's is (the other way).
const p = (...a) => print(a.join(" "));
const show = (x) => (Object.is(x, -0) ? "-0" : String(x));
const special = [0, -0, Infinity, -Infinity, NaN, 1, -1, 0.5, -0.5, 2, 1e-300, 5e-324, 1e300, -1e300, 710, -745];
const vals = [0.1, -0.7, 3, 10, 100, 1e6, 3.141592653589793, 1.5707963267948966, 0.75, -2.5];
const names = ["sin", "cos", "tan", "asin", "acos", "atan", "sinh", "cosh", "tanh", "asinh", "acosh", "atanh", "exp", "expm1", "log", "log1p", "log2", "log10", "cbrt"];
for (const n of names) {
  const f = Math[n];
  p(n, f.length, special.map((x) => show(f(x))).join(","));
  p(n, vals.map((x) => show(f(x))).join(","));
}
// Typed: numeric locals, the direct calls.
let acc = 0;
for (let i = 0; i < 200; i++) {
  const x = i * 0.05 - 5;
  acc += Math.sin(x) * Math.cos(x) + Math.atan2(x, 2) + Math.exp(x * 0.1) + Math.log1p(i) + Math.tanh(x) + Math.cbrt(x);
}
p("acc", acc);
p("inline", show(Math.sin(-0)), show(Math.atan2(-0, 1)), Math.atan2(1, -0), Math.log(-1), Math.acosh(-1e5), Math.acosh(0.5), Math.exp(-Infinity));
p("atan2", Math.atan2.length, [[1, 1], [-1, -1], [0, -0], [-0, -0], [0, -1], [Infinity, Infinity], [-Infinity, Infinity], [1, Infinity], [1, -Infinity], [NaN, 1], [3, 4]].map(([y, x]) => show(Math.atan2(y, x))).join(","));
// hypot: any number of arguments; an infinity beats NaN.
p("hypot", Math.hypot.length, Math.hypot(), Math.hypot(-3), Math.hypot(3, 4), Math.hypot(1, 2, 2), Math.hypot(NaN, Infinity), Math.hypot(-Infinity, NaN), Math.hypot(NaN, 1), Math.hypot(1e200, 1e200, 1e200), Math.hypot(1e-200, 1e-200, 1e-200), show(Math.hypot(-0, -0)), Math.hypot(1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1));
// Arguments are converted once each, in order, extra ones too.
const log = [];
const o = (n) => ({ valueOf() { log.push(n); return n; } });
const r = Math.atan2(o(1), o(2), o(9)) + Math.hypot(o(3), o(4), o(5)) + Math.sin(o(0), o(7));
p("order", r, log.join(""));
p("strings", Math.exp("0"), Math.log("1"), Math.cos(null), Math.sin(undefined));
// Through a renamed Math: the generic calls.
const M = Math;
p("generic", M.sin(1) === Math.sin(1), [M.exp][0](1), M.atan2(1, 1) * 4);
