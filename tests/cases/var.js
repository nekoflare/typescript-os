import { print } from "jsos:intrinsics";

print(v);
var v = 1;
print(v);
var v;
print(v);

function f(flag) {
  if (flag) {
    var inner = 10;
  }
  return inner;
}
print(f(true));
print(f(false));

function sum(n) {
  for (var i = 0, t = 0; i < n; i++) t += i;
  return t + i;
}
print(sum(4));

function param(x) {
  var x;
  return x;
}
print(param(7));

function shadow() {
  var x = 1;
  {
    let x = 2;
  }
  return x;
}
print(shadow());
