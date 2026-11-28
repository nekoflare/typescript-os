// Loops that can't change Math get a copy with unguarded inline Math calls
// (compiler/src/codegen/purity.rs), taken while Math is untouched; the
// guarded copy is used once it has been changed, and loops that could
// change it keep their guards.
import { print } from "jsos:intrinsics";
const p = (...a) => print(a.map(String).join(" "));

function smooth(d) {
  return Math.min(Math.max(0.5 - d, 0), 1);
}
function sum(px, n, k) {
  let s = 0;
  for (let i = 0; i < n; i++) {
    px[i] = Math.floor(smooth(i / k - 2) * 255 + 0.5);
    s += px[i] + Math.abs(i - 5) + Math.sqrt(i);
  }
  return s;
}
const px = new Uint32Array(16);
p(sum(px, 16, 4), Array.from(px).join(","));

// min/max corner cases, in a pure loop and outside one.
const xs = [0, -0, NaN, 1, -1, Infinity, -Infinity];
const out = [];
for (let i = 0; i < xs.length; i++) {
  for (let j = 0; j < xs.length; j++) {
    const a = xs[i], b = xs[j];
    out.push(Object.is(Math.max(a, b), -0) ? "-0" : String(Math.max(a, b)));
    out.push(Object.is(Math.min(a, b), -0) ? "-0" : String(Math.min(a, b)));
  }
}
p(out.join(","));
p(Math.max(), Math.min(), Object.is(Math.max(-0, 0), 0), Object.is(Math.min(0, -0), -0), Math.max(1, NaN, 3));

// A loop calling something that changes Math midway is not pure: every
// call after the change sees it.
let calls = 0;
function sneaky(i) {
  if (i === 3) Math.max = (a, b) => (calls++, -1);
  return i;
}
const seen = [];
for (let i = 0; i < 6; i++) seen.push(Math.max(sneaky(i), 0));
p(seen.join(","), calls);

// Math changed before a pure loop: the guarded copy uses the replacement.
Math.floor = (x) => 7;
p(sum(px, 4, 4), Array.from(px.subarray(0, 4)).join(","));
