import { print } from "jsos:intrinsics";
// Math calls in each other's arguments, before and after a function of
// Math's is replaced: the function is read first, then the arguments are
// evaluated, once each and in order, and then it's called.
let trace = "";
const seen = (name, x) => {
  trace += name;
  return x;
};
function nested(a, b, c) {
  trace = "";
  const y = Math.floor(Math.max(seen("a", a), Math.min(seen("b", b), Math.abs(seen("c", c)))) * 2.5);
  return `${y} ${trace}`;
}
function loop(xs) {
  let sum = 0;
  for (let i = 0; i < xs.length; i++) sum += Math.sqrt(Math.max(0, Math.fround(xs[i])));
  return Math.round(sum * 1000) / 1000;
}
const xs = new Float64Array([1, 2.5, -3, 16]);
print([nested(1, 5, -3), nested(7, 5, -3), nested("2", null, NaN)].join(" "));
print([loop(xs)].join(" "));
const max = Math.max;
Math.max = function (...args) {
  trace += `[${args.length}:${this === Math}]`;
  return max(...args) + 1;
};
print([nested(1, 5, -3), nested(7, 5, -3)].join(" "));
print([loop(xs)].join(" "));
// Replaced while its arguments are evaluated: the one that was read is called.
const swap = () => {
  Math.min = () => -100;
  return 3;
};
print([Math.min(swap(), 4), Math.min(3, 4)].join(" "));
// An argument that throws, and a replacement that isn't a function.
Math.abs = undefined;
try {
  Math.abs(seen("x", 1));
} catch (e) {
  print([e.name, trace.endsWith("x")].join(" "));
}
Math.trunc = () => {
  throw new RangeError("no");
};
try {
  print([Math.trunc(Math.floor(1.5))].join(" "));
} catch (e) {
  print([e.name, e.message].join(" "));
}
