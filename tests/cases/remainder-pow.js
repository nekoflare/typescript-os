import { print } from "jsos:intrinsics";

// % is fmod: exact, sign of the dividend.
print(7 % 3);
print(-7 % 3);
print(7 % -3);
print(5.5 % 2);
print(-0 % 5);
print(0.3 % 0.1);
print(1e308 % 3);
print(5e-324 % 3);
print(4 % 1e-300);
print(5 % Infinity);
print(-5 % Infinity);
print(Infinity % 5);
print(5 % 0);
print(NaN % 1);
print(2 ** 53 % 7);

// ** with exact integer results and the special cases.
print(2 ** 10);
print(3 ** 33);
print(10 ** 21);
print(10 ** -2);
print(7 ** -2);
print(2 ** -1074);
print(2 ** -1075);
print(2 ** 1024);
print((-2) ** 3);
print((-8) ** (1 / 3));
print(0 ** -1);
print((-0) ** -1);
print((-0) ** -2);
print(Infinity ** -1);
print((-Infinity) ** 3);
print(4 ** 0.5);
print(2 ** 0.5);
print(1.0000001 ** 1e9);
print(NaN ** 0);
print(1 ** NaN);
print(1 ** Infinity);
print((-1) ** -Infinity);
print(0.5 ** Infinity);
print(0.5 ** -Infinity);
