import { print } from "jsos:intrinsics";
// Locals that always hold numbers live unboxed (compiler/src/numeric.rs);
// these are the ways that could go wrong.
const p = (...a) => print(a.join(" "));
const show = (x) => (Object.is(x, -0) ? "-0" : String(x));

function basics() {
  let a = 1, b = -0, c = 0 / 0, d = 2 ** 53;
  let e = a - b;
  e *= 3; e /= 2; e %= 1; e -= 0.25;
  let f = ~a, g = a << 31, h = g >>> 0, i = g >> 31, j = -(a | 0);
  let k = c + 1;
  p(show(b), show(-b), c !== c, k !== k, d + 1, show(e), f, g, h, i, j, typeof c, typeof (c - c));
  let n = 0;
  for (let x = 0; x < 10; x++) n += x;
  let m = 10;
  while (m) m--;
  let q = 5;
  q ||= 9; q &&= 7; q ??= 3;
  p(n, m, q, show(0 * -1), 7 % -3, show(-6 % 3), 5.5 % 2);
}
basics();

// A name that some other binding of the same name could reach stays boxed.
const shadow = "outer";
function shadowed() {
  { let shadow = 1; shadow++; p(shadow); }
  return shadow + 1;
}
p(shadowed());

// Assigning a non-number anywhere keeps it boxed.
function mixed(flag) {
  let x = 1;
  if (flag) x = "s";
  let y = x + 1;
  return y;
}
p(mixed(false), mixed(true));

// Captured by a closure: boxed, still right.
function captured() {
  let count = 0;
  const inc = () => { count += 1; };
  inc(); inc();
  return count;
}
p(captured());

// ToNumber of the operands happens after both are evaluated, left first.
function order() {
  const log = [];
  const o = { valueOf() { log.push("o"); return 2; } };
  const t = { valueOf() { log.push("t"); return 3; } };
  const f = () => { log.push("f"); return t; };
  let r = o * f();
  let s = o - 1;
  let u = (o | 0) + (t & 3);
  p(r, s, u, log.join(""));
  let z = 0;
  p(o < 3, 1 < t, z < o, "10" < 9, 9 < "10", null < 1, undefined < 1, z == 0, z === -0);
}
order();

// TDZ still throws for numeric locals.
function tdz() {
  try { y = 1; } catch (e) { p(e.message); }
  try { p(y); } catch (e) { p(e.message); }
  let y = 2;
  return y;
}
p(tdz());

// Assignment to a const numeric local throws.
function constant() {
  const k = 1;
  try { k = 2; } catch (e) { p(e.message); }
  try { k++; } catch (e) { p(e.message); }
  return k;
}
p(constant());

// Numeric locals passed around, stored and compared.
function passing() {
  let a = 3, b = 0.1 + 0.2;
  const arr = [a, b, -a];
  const o = { a, b };
  let big = 0;
  for (let i = 0; i < 64; i++) big = big * 2 + 1;
  p(arr.join(","), o.a + o.b, b === 0.30000000000000004, big, big | 0, big >>> 0, (big + 1) / 2 ** 64);
  let s = 0;
  for (let i = 0; i < 1000; i++) s = (s + i * 2654435761) | 0;
  p(s, s >>> 28, (s ^ -1) & 0xffff);
}
passing();

// Conditions on numbers.
function conds() {
  let zero = 0, nan = 0 / 0, neg = -0, one = 1;
  p(zero ? "t" : "f", nan ? "t" : "f", neg ? "t" : "f", one ? "t" : "f", !zero, !one, nan < 1, nan >= 1, nan == nan, nan != nan);
}
conds();

// Bindings are told apart by symbol: one name, a numeric and a string binding.
function perBinding() {
  { let v = 1; v += 2; v *= 2; p(v); }
  { let v = "a"; v += 1; p(v); }
  let w = 0;
  for (let i = 0; i < 3; i++) { let w = "x" + i; p(w); }
  w += 5;
  { const w = "inner"; p(w); }
  return w;
}
p(perBinding());

// Captured and volatile are decided per binding too.
function shadowCapture() {
  let x = 1; // the arrow's x is its own parameter: this one isn't captured
  const f = (x) => x * 2;
  for (let i = 0; i < 3; i++) x += f(i);
  let y = 0;
  try { y = 5; throw new Error("e"); } catch (e) { y += 1; }
  let z = 0;
  try { z = 1; z = 2; } finally { z += 10; }
  return [x, y, z].join(" ");
}
p(shadowCapture());
function deep() {
  let n = 1;
  const outer = () => () => n++;
  const g = outer();
  g(); g();
  return n;
}
p(deep());

// ToInt32 of doubles beyond 2^63 (worked out from the bits, without a call).
function toInt32s() {
  const a = 2 ** 63, b = -(2 ** 63), c = 2 ** 64 + 2 ** 12, d = 1e300, e = -1.5e19, f = 2 ** 84 + 3 * 2 ** 52;
  const g = Infinity, h = -Infinity, k = NaN, m = 4294967296.5, n = -4294967297, q = 2 ** 63 + 2 ** 11 * 5, r = 1.7976931348623157e308;
  return [a | 0, b | 0, c | 0, d | 0, e | 0, f >>> 0, g | 0, h | 0, k | 0, m | 0, n | 0, ~a, a >> 1, c >>> 3, q | 0, q >>> 0, r | 0, (2 ** 31) | 0, (2 ** 32 - 1) | 0].join(",");
}
p(toInt32s());

// Integers with known bounds are computed in integer registers only when
// the result is exactly the double one.
function bounded(n, m) {
  const big = 2 ** 52, a = n & 0xffff, b = n >>> 8, s = n >> 3;
  const near = big * 2 + a; // 2^53 + a: past the exact range, a double
  const prod = (n >>> 0) * (m >>> 0); // up to 2^64: a double
  const z1 = 0 * -m, z2 = (a & 0) * -5, z3 = -(a & 0);
  const r1 = -7 % 3, r2 = (n & 7) % 3, r3 = (n & 7) % -3, r4 = -(n & 7) % 3;
  const k = 255 - (n >>> 24), mixed = ((n & 0xff00ff) * k + 0x800080) >>> 8;
  const wrap = (0xffffffff >>> 0) + 1, neg = -(n | 1), cmp = [a < b, a === (n & 0xffff), s >= -1, b > 2 ** 31];
  return [near, prod, show(z1), show(z2), show(z3), r1, r2, r3, show(r4), k, mixed, wrap, neg, cmp.join("/"), a + b * s].join(",");
}
p(bounded(0x12345678, 0xfedcba98), bounded(-1, -1), bounded(0, 3), bounded(0x80000000, 2 ** 32 - 1), bounded(7, 0));

// Reassigned lets get integer slots when every value they can take is a
// bounded integer (range analysis), and keep doubles otherwise.
function letRanges(n) {
  let rb = (n & 0xff00ff) * 200 + 0x800080;
  rb = ((rb + ((rb >>> 8) & 0xff00ff)) >>> 8) & 0xff00ff;
  let acc = 0;
  for (let i = 0; i < 50; i++) acc = (acc + i * 2654435761) | 0;
  let k = 7;
  for (let i = 0; i < 20; i++) k = (k * 3 + 1) % 1000;
  let down = 10;
  while (down > 0) down--;
  let grow = 1;
  for (let i = 0; i < 70; i++) grow = grow * 2; // past 2^53: doubles
  let z = 5;
  z = z * 0 - 0;
  let neg = 3;
  neg = -neg + 3; // could be 0, but - of 3 is fine
  let mixed = 1;
  if (n > 5) mixed = mixed / 2;
  let count = 0;
  for (const _ of [1, 2, 3]) count++;
  return [rb, acc, k, down, grow, show(z), neg, mixed, count].join(",");
}
p(letRanges(0x12345678), letRanges(3), letRanges(-1));
