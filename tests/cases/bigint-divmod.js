import { print } from "jsos:intrinsics";
const p = (...xs) => print(xs.join(" "));

// Division and remainder over sizes from one limb to past the stack's working space.
const prime = 2n ** 255n - 19n;
let x = 0x1234567890abcdef1234567890abcdefn;
for (let i = 0; i < 50; i++) x = (x * x + 7n) % prime;
p(x.toString(16));
const big = 3n ** 20000n, m = 7n ** 3000n + 1n;
p((big % m) % 1000000007n, (big / m) % 1000000007n);
p(-17n % 5n, 17n % -5n, -17n / 5n, 17n / -5n, 5n % 17n, 5n / 17n);
p((2n ** 64n + 3n) % 2n ** 32n, (2n ** 128n) / (2n ** 64n - 1n), (10n ** 40n) % 99999999977n);
