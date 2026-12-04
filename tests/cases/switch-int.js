// Switches whose cases are all int32 constants are C switches (stmt.ts,
// int32Cases): what isn't a number of int32 value matches none of them.
import { print } from "jsos:intrinsics";
const p = (...a) => print(a.map(String).join(" "));

function f(x) {
  switch (x) {
    case 0:
      return "zero";
    case 1:
    case 2:
      return "one or two";
    case -1:
      return "minus one";
    case 2147483647:
      return "max";
    case -2147483648:
      return "min";
    case 1 + 2:
      return "three";
    case 1:
      return "unreachable duplicate";
    default:
      return "default";
  }
}
const inputs = [0, -0, 1, 2, 3, -1, 0.5, 1.0000001, NaN, Infinity, -Infinity, 2147483647, 2147483648,
  -2147483648, -2147483649, 4294967296, "1", true, null, undefined, {}, 1n, [1]];
p(inputs.map((x) => `${typeof x === "bigint" ? x + "n" : Object.is(x, -0) ? "-0" : String(x)}:${f(x)}`).join(" "));

// Fall-through, default in the middle, no default, and `let` in cases.
function g(x) {
  const out = [];
  switch (x) {
    case 5:
      out.push(5);
    default:
      out.push("d");
    case 6: {
      let y = x * 2;
      out.push(y);
    }
    case 7:
      out.push(7);
      break;
    case 8:
      out.push(8);
  }
  return out.join(",");
}
p([5, 6, 7, 8, 9, "6"].map(g).join(" | "));
function h(x) {
  let r = "none";
  switch (x) {
    case 10:
      r = "ten";
      break;
    case 20:
      r = "twenty";
  }
  return r;
}
p(h(10), h(20), h(30), h(10.5));

// The discriminant is evaluated once; a dense switch in a loop.
let calls = 0;
const next = () => (calls++, 3);
p(f(next()), calls);
let acc = 0;
for (let i = 0; i < 1000; i++) {
  switch (i % 7) {
    case 0: acc += 1; break;
    case 1: acc += 10; break;
    case 2: acc += 100; break;
    case 3: acc += 1000; break;
    case 4: acc -= 1; break;
    case 5: acc *= 1; break;
    default: acc += 0.5;
  }
}
p(acc);

// In a generator, across a yield.
function* gen(xs) {
  for (const x of xs) {
    switch (x) {
      case 1: yield "a"; break;
      case 2: yield "b";
      case 3: yield "c"; break;
      default: yield "?";
    }
  }
}
p([...gen([1, 2, 3, 4, 2.5])].join(""));
