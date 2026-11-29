import { print } from "jsos:intrinsics";
// Number.prototype.toFixed: exact decimal rounding of the double's value,
// ties away from zero, and the RangeErrors.
const values = [0, -0, 1, -1, 0.5, 1.5, 2.5, -2.5, 1.005, 1.45, 8.345, 0.000001, -0.0000001, 123.456,
  1e20, 1e21, -1e21, 1.7976931348623157e308, 5e-324, 2 ** 53, 0.1, 0.3, 1000000000.5, 999.995,
  NaN, Infinity, -Infinity, 7.0313e-7, 5241304.25, 1048576 * 64 / 1048576];
for (const v of values) print([v.toFixed(), v.toFixed(0), v.toFixed(1), v.toFixed(2), v.toFixed(5), v.toFixed(20)].join(" "));
print((0.1).toFixed(100));
print((5e-324).toFixed(100));
print((123.456).toFixed(1.9));
print((123.456).toFixed("3"));
print((123.456).toFixed(undefined));
print((123.456).toFixed(NaN));
for (const f of [-1, 101, Infinity, -Infinity]) {
  try {
    (1).toFixed(f);
  } catch (e) {
    print(e instanceof RangeError);
  }
}
try {
  Number.prototype.toFixed.call("1", 2);
} catch (e) {
  print(e instanceof TypeError);
}
// Random doubles of every magnitude toFixed handles.
let seed = 12345;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
let h = 0;
for (let i = 0; i < 2000; i++) {
  const v = (rand() - 0.5) * 10 ** Math.floor(rand() * 40 - 18);
  const s = v.toFixed(Math.floor(rand() * 25));
  for (let j = 0; j < s.length; j++) h = (h * 31 + s.charCodeAt(j)) % 1000000007;
}
print(h);
print((48.25).toFixed(1) + "MB RAM");
