import { print } from "jsos:intrinsics";

// Calls before declaration work (function hoisting).
print(fib(20));

function fib(n) {
  if (n < 2) return n;
  return fib(n - 1) + fib(n - 2);
}

function add(a, b) {
  return a + b;
}

function nothing() {}

print(add(2, 3));
print(add(1));        // missing arg -> undefined -> NaN
print(add(1, 2, 99)); // extra arg ignored
print(nothing());
