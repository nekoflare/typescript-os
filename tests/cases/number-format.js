import { print } from "jsos:intrinsics";

// Integers, including the 21-digit limit before exponent form.
print(0);
print(-0);
print(42);
print(-7);
print(9007199254740992);
print(9007199254740993);
print(123456789012345680000);
print(1e21);
print(-1e21);
print(2 ** 70);

// Fractions and shortest round-trip digits.
print(0.1);
print(0.1 + 0.2);
print(1 / 3);
print(-2 / 3);
print(4.35);
print(123.456);

// Small numbers: plain down to 1e-6, exponent form below.
print(0.000001);
print(0.0000012345);
print(0.0000001);
print(1.5e-7);
print(-1.5e-7);

// Extremes.
print(5e-324);
print(2.2250738585072014e-308);
print(1.7976931348623157e308);
print(1e300 * 10);
print(2 ** -1074 * 3);
print(1e23);

// Special values.
print(NaN);
print(Infinity);
print(-Infinity);
print(0 / 0);
