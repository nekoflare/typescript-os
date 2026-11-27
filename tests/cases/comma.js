import { print } from "jsos:intrinsics";

let a = 0, b = 0;
function f(x) { return (a += x, a * 10); }

// Expression statement, assignment, nested and parenthesised.
a = 1, b = 2;
print(a + b);
let c = (a++, b++, a + b);
print(c);
print((1, 2, (3, 4)));

// Conditions and loops.
if ((a = 0, a)) print(-1); else print(-2);
for (let i = 0, j = 10; i < j; i += 3, j -= 3) print(i * 100 + j);
let n = 0;
while ((n++, n < 3)) print(n);
do print(n); while ((n--, n > 1));

// Return, arguments, conditional, logical, default parameters.
print(f(5));
print(f((1, 2)));
print(true ? (a = 1, a + 1) : 0);
print((0, null) ?? (a = 7, a));
function g(x = (a = 100, a + 1)) { return x; }
print(g());
print(a);

// switch discriminant and case tests.
switch ((a = 2, a)) {
  case (0, 2): print(22); break;
  default: print(-3);
}

// Left to right, and the value is the last operand.
let log = 0;
const r = (log = log * 10 + 1, log = log * 10 + 2, log = log * 10 + 3);
print(r);
