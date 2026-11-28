import { print } from "jsos:intrinsics";
// Edge cases of the compiler's inline number fast paths (fastpath.rs),
// checked against the generic runtime operators on the same values.
const p = (...a) => print(a.join(" "));
const show = (x) => (Object.is(x, -0) ? "-0" : String(x));
const nums = [0, -0, 1, -1, 2.5, -2.5, 3, -6, 7, 0.1, 2 ** 31, -(2 ** 31), 2 ** 32 + 5, 2 ** 53, -(2 ** 53) - 2, 2 ** 63, 1e300, -1e300, Infinity, -Infinity, NaN];
const ops = {
  "+": (a, b) => a + b, "-": (a, b) => a - b, "*": (a, b) => a * b, "/": (a, b) => a / b, "%": (a, b) => a % b,
  "<": (a, b) => a < b, ">": (a, b) => a > b, "<=": (a, b) => a <= b, ">=": (a, b) => a >= b,
  "===": (a, b) => a === b, "!==": (a, b) => a !== b, "==": (a, b) => a == b, "!=": (a, b) => a != b,
  "&": (a, b) => a & b, "|": (a, b) => a | b, "^": (a, b) => a ^ b, "<<": (a, b) => a << b, ">>": (a, b) => a >> b, ">>>": (a, b) => a >>> b,
};
for (const name in ops) {
  const f = ops[name];
  const out = [];
  for (const a of nums) for (const b of nums) out.push(show(f(a, b)));
  print(name + " " + out.join(","));
}
const un = [];
for (const a of nums) un.push(show(-a) + "/" + show(+a) + "/" + show(~a) + "/" + show(!a) + "/" + (a ? "t" : "f"));
print(un.join(" "));
// NaN results are canonical: they still behave as numbers.
const z = 0 / 0;
p(typeof (z - z), typeof -z, z === z, (Infinity - Infinity) + 1);
// Mixed operands take the slow path.
p("5" * "2", "5" + 2, 5 - "2", "3" < 10, "10" < "9", null + 1, undefined + 1, true + true, "a" === "a", 1 == "1", null == 0, null == undefined);
p(-7 % 2, show(-4 % 2), 5.5 % 2, 2 ** 60 % 7, 7 % -3, show(0 % 5), 5 % 0);
let i = 0, s = "";
for (; i < 5; i++) s += i;
let j = "4";
j++;
p(s, i, j, typeof j);
let k = 1;
k += 2; k -= 0.5; k *= 4; k /= 2; k %= 3; k <<= 4; k >>= 1; k >>>= 0; k &= 0xff; k |= 1; k ^= 3;
p(k);
const o = { v: 1 };
o.v++; o.v += 10;
p(o.v, [true, false, null, undefined, "", "x", {}, [], 0, NaN, 1].map((v) => (v ? 1 : 0)).join(""));
