import { print } from "jsos:intrinsics";

function add(a, b = 10) { return a + b; }
print(add(1));
print(add(1, 2));
print(add(1, undefined));
print(add(1, null));

// Defaults see earlier parameters and run only when needed.
let calls = 0;
function bump() { calls++; return 100; }
function f(a, b = a * 2, c = bump()) { return a + b + c; }
print(f(1));
print(f(1, 1, 1));
print(calls);

// Defaults resolve outside the body, so a body `var` doesn't shadow them.
let k = 7;
function g(x = k) { var k = 1; return x + k; }
print(g());

// A body `var` with a parameter's name starts with the parameter's value.
function h(x = 3) { var x; return x; }
print(h());
