import { print } from "jsos:intrinsics";
// expect-trap Math.sqrt was replaced by a function that returned a non-number (not supported)
// Code may treat Math.sqrt's result as a number, so a replacement that
// returns something else is not supported.
function f(x) {
  const y = Math.sqrt(x);
  return y + 1;
}
print(f(4));
Math.sqrt = (x) => "root of " + x;
print(f(4));
