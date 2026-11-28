import { print } from "jsos:intrinsics";
// Calls to small top-level functions are compiled in place
// (compiler/src/codegen/inline.rs); they must behave exactly like calls.
const p = (...a) => print(a.join(" "));
const show = (x) => (Object.is(x, -0) ? "-0" : String(x));

function add(a, b) { return a + b; }
function three(a, b, c) { return [a, b, c].map(String).join("/"); }
function early(x) {
  if (x < 0) return "negative";
  for (let i = 0; i < 10; i++) if (i * i >= x) return i;
  return "big";
}
function nothing(x) { if (x) return; }
function fallOff(x) { const y = x * 2; }
function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); }
function bump(x) { x = x + 1; x *= 2; return x; }
function scale4(c, k) {
  const rb = (((c & 0xff00ff) * k + 0x800080) >>> 8) & 0xff00ff;
  const ag = ((((c >>> 8) & 0xff00ff) * k + 0x800080) >>> 8) & 0xff00ff;
  return ((ag << 8) | rb) >>> 0;
}
function sum(a, n) {
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i];
  return s;
}
function labelled(n) {
  let out = 0;
  outer: for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (j > i) continue outer;
      if (i * j > 6) break outer;
      out += i * j;
    }
  }
  return out;
}
function thrower(x) { if (x > 1) throw new RangeError("too big: " + x); return x; }
function either(x) { return x > 0 ? x : "none"; }
function negZero(x) { return x * -1; }
function shadow(v) { return v + top; }
const top = 100;
function deep1(x) { return deep2(x) + 1; }
function deep2(x) { return deep3(x) * 2; }
function deep3(x) { return deep4(x) - 3; }
function deep4(x) { return deep5(x) + 4; }
function deep5(x) { return x * 5; }

function main() {
  const log = [];
  const o = (n) => ({ valueOf() { log.push(n); return n; } });
  p(add(1, 2), add("a", 2), add(1.5, 2.25), add(o(3), o(4)), log.join(""));
  log.length = 0;
  p(three(1), three(1, 2, 3, log.push("extra")), log.join(""));
  p(early(-3), early(0), early(50), early(1000), show(nothing(1)), show(nothing(0)), show(fallOff(3)));
  p(fact(10), fact(1), bump(4), bump("4"), scale4(0x80ff8040, 128), scale4(0xffffffff, 255), scale4(0, 7));
  p(sum(new Uint8Array([1, 2, 3, 250]), 4), sum([1, 2, 3], 3), sum(new Float64Array([0.5, 0.25]), 3), sum("123", 3));
  p(labelled(5), either(3), either(-3), show(negZero(0)), show(negZero(-2)));
  let caught = "";
  try { thrower(1); thrower(5); } catch (e) { caught = e.name + ": " + e.message; }
  p(caught);
  const top = "shadowed";
  p(shadow(1), top);
  p(deep1(2), add(...[5, 6]));
  let acc = 0;
  for (let i = 0; i < 1000; i++) acc = (acc + scale4(i * 2654435761, i & 255)) | 0;
  p(acc);
}
main();
let swap = (a, b) => a - b;
function viaVar(a, b) { return swap(a, b); }
p(viaVar(10, 3));
swap = (a, b) => b - a;
p(viaVar(10, 3));
