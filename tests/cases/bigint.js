import { print } from "jsos:intrinsics";

const p = (...xs) => print(xs.join(" "));

// Literals, typeof, ToString.
p(typeof 1n);
p(0n);
p(123456789012345678901234567890n);
p(-42n);
p(String(2n ** 100n));
p(`${-(2n ** 64n)}`);
p("x" + 5n);
p(5n + "x");

// Arithmetic.
const a = 123456789012345678901234567890n, b = 987654321987654321n;
p(a + b);
p(a - b);
p(b - a);
p(a * b);
p(a / b);
p(a % b);
p(-a / b);
p(-a % b);
p(a / -b);
p(7n / 2n);
p(-7n / 2n);
p(-7n % 2n);
p(2n ** 0n);
p((-3n) ** 3n);
p((-1n) ** 1001n);
p(0n ** 5n);
p(-a);
p(-0n);
p(1n - 1n);
const big = 2n ** 521n - 1n;
p(big % 1000000007n);
p((big * big) / big === big);
p(big.toString(16));
p((big * 12345n) % (2n ** 127n - 1n));

// Increments.
let i = 10n;
i++;
++i;
i--;
p(i);
i += 5n;
i *= 3n;
i -= 1n;
i **= 2n;
p(i);
const o = { n: 1n };
o.n++;
o.n += 10n;
p(o.n);
let j = 5n;
p(j++, j);
p(-j);

// Bitwise and shifts (two's complement).
p(5n & 3n, 5n | 3n, 5n ^ 3n, ~5n);
p(-5n & 3n, -5n | 3n, -5n ^ 3n, ~-5n);
p(-5n & -3n, -5n | -3n, -5n ^ -3n);
p(1n << 100n);
p((1n << 100n) >> 99n);
p(-1n >> 10n);
p(-5n >> 1n);
p(-4n >> 1n);
p(5n << -1n);
p(-(2n ** 70n) >> 3n);
p((2n ** 64n - 1n) & -(2n ** 32n));

// Comparisons and equality.
p(1n < 2n, 2n < 1n, 1n <= 1n, -1n > 1n, 3n >= 3n);
p(1n < 2, 2 < 1n, 1n <= 1, 1.5 > 1n, 2n > 1.5);
p(1n == 1, 1n === 1, 1n == 1n, 1n === 1n, 2n != 1n, 0n == "", 1n == "1", 10n == "0xa", 1n == "x");
p(1n < "2", "3" > 2n, 1n < "x");
p(2n ** 64n > 18446744073709551615, 2n ** 53n + 1n > 2 ** 53, 2n ** 53n + 1n == 2 ** 53);
p(1n < NaN, 1n > -Infinity, 1n < Infinity);
p(0n ? "t" : "f", 1n ? "t" : "f", !0n, !!-3n);
p([1n, 2n, 3n].includes(2n), [1n, 2n].indexOf(2n));
p(Object.is(5n, 5n));
const m = new Map([[1n, "one"], [2n ** 80n, "big"]]);
p(m.get(1n), m.get(2n ** 80n), m.has(3n));
const s = new Set([1n, 1n, 2n]);
p(s.size);
let sw = "none";
switch (3n) {
  case 3: sw = "number"; break;
  case 3n: sw = "bigint"; break;
}
p(sw);

// BigInt() and conversions.
p(BigInt(42), BigInt(-1e20), BigInt("0x1f"), BigInt("  -123  "), BigInt(""), BigInt(true), BigInt("0b101"), BigInt("0o17"));
p(Number(2n ** 64n), Number(-5n), Number(2n ** 1100n), Number(2n ** 53n + 1n), Number(2n ** 53n + 3n));
p(parseInt("12n"), String(10n), (255n).toString(2), (-255n).toString(36), (0n).toString(7));
p(BigInt.asUintN(8, 257n), BigInt.asUintN(8, -1n), BigInt.asIntN(8, 255n), BigInt.asIntN(8, 127n), BigInt.asIntN(8, 128n));
p(BigInt.asUintN(64, -1n), BigInt.asIntN(64, 2n ** 63n), BigInt.asIntN(0, 5n), BigInt.asUintN(200, -1n));
p(Object.prototype.toString.call(1n), (1n).valueOf() === 1n, typeof BigInt, BigInt.name);
p({ valueOf() { return 7n; } } * 2n);

// Errors.
const tries = [
  () => 1n + 1,
  () => 1n * 2,
  () => 2 - 1n,
  () => +1n,
  () => Math.sqrt(4n),
  () => 1n >>> 0n,
  () => 1n / 0n,
  () => 1n % 0n,
  () => 2n ** -1n,
  () => BigInt(1.5),
  () => BigInt("1.5"),
  () => BigInt(undefined),
  () => JSON.stringify({ a: 1n }),
  () => new BigInt(1),
  () => BigInt.prototype.toString.call(1),
  () => { const x = 1n; return x | 1; },
];
for (const f of tries) {
  try {
    p(f());
  } catch (e) {
    p(e.constructor.name + ": " + e.message);
  }
}

// Mixed into typed code: numbers stay fast, BigInts go generic.
function sum(xs) {
  let t = xs[0] - xs[0];
  for (let k = 0; k < xs.length; k++) t += xs[k];
  return t;
}
p(sum([1, 2, 3]), sum([1n, 2n, 3n]));
function mul(p, q) { return p * q - q; }
p(mul(3, 4), mul(3n, 4n));
function neg(p) { return -p; }
p(neg(3), neg(3n));
function less(p, q) { return p < q + 1; }
p(less(1, 1), less(5n, 3));
const u8 = new Uint8Array([10, 20]);
p(u8[0] * u8[1]);
