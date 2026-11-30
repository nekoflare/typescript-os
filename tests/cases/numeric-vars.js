import { print as print1 } from "jsos:intrinsics";

const print = (...a) => print1(a.map(String).join(" "));

// `var`s that hold numbers: unboxed only where no read can see undefined.
function sum(n) {
  var s = 0;
  for (var i = 0; i < n; i++) s += i;
  return s;
}
print(sum(10));

// Read before the definition: undefined, then a number.
function early(n) {
  var out = [];
  for (var k = 0; k < n; k++) {
    out.push(String(x));
    var x = k * 2;
  }
  return out.join(",");
}
print(early(3));

// Defined in one branch only.
function branch(c) {
  if (c) var y = 1;
  return y;
}
print(branch(true), branch(false));

// Declared twice; the second declaration has no initialiser.
function twice() {
  var z = 5;
  var z;
  return z + 1;
}
print(twice());

// A switch case's var, read in another case.
function cases(v) {
  switch (v) {
    case 1:
      var w = 10;
    case 2:
      return w;
  }
  return -1;
}
print(cases(1), cases(2));

// `x = e;` as the definition.
function assigned(n) {
  var a;
  a = n * 3;
  return a + 1;
}
print(assigned(4));

// Assigned parameters stay numbers.
function step(off, n, stride) {
  var t = 0;
  for (var i = 0; i < n; i++) {
    t += off;
    off += stride;
  }
  return t;
}
print(step(1, 4, 3));
// ...unless something makes them something else.
function becomes(p) {
  p += 1;
  if (p > 2) p = "big";
  return p;
}
print(becomes(1), becomes(5));

// A module's typed arrays, indexed from functions.
const TABLE = new Int32Array(8);
var scratch = new Uint8Array(4);
function fill() {
  for (let i = 0; i < 8; i++) TABLE[i] = i * i;
  scratch[0] = 300;
  scratch[1] = -1;
  return TABLE[3] + TABLE[7] + scratch[0] + scratch[1];
}
print(fill());
// Out of range: undefined, writes dropped.
function outside() {
  TABLE[100] = 5;
  return [TABLE[100], TABLE[-1], TABLE[1.5], TABLE.length].join(",");
}
print(outside());

// Used before it's initialised: the TDZ is still there.
function tooSoon() {
  try {
    return LATE[0];
  } catch (e) {
    return e.constructor.name + ": " + e.message;
  }
}
function tooSoonWrite() {
  try {
    LATE[0] = 1;
    return "wrote";
  } catch (e) {
    return e.constructor.name + ": " + e.message;
  }
}
print(tooSoon());
print(tooSoonWrite());
const LATE = new Float64Array(2);
print(tooSoon());

// Elements held in locals: NaN does for undefined where they're only numbers.
function clampSum(px, off) {
  var p0 = px[off];
  var p1 = px[off + 1];
  var d = p0 - p1;
  return (d < 0 ? -d : d) + (p0 | 0);
}
const PX = new Uint8Array([9, 4, 7]);
print(clampSum(PX, 0), clampSum(PX, 2), clampSum(PX, 5));
// ...but not where undefined shows.
function shows(px, i) {
  var v = px[i];
  return v === undefined ? "none" : typeof v;
}
print(shows(PX, 0), shows(PX, 9));
function concat(px, i) {
  var v = px[i];
  return "v=" + v;
}
print(concat(PX, 1), concat(PX, 9));
function equal(px, i, j) {
  var a = px[i];
  var b = px[j];
  return a === b;
}
print(equal(PX, 8, 9), equal(PX, 0, 0));

// Sums with elements are numbers (NaN with undefined).
function total(px) {
  let s = 0;
  for (let i = 0; i <= px.length; i++) s += px[i];
  return s;
}
print(total(PX));

// A function compiled in copies per typed array kind: its vars in each.
function perKind(px, off, n) {
  var off = off + 1;
  var p = px[off];
  var q = px[off + n];
  var d = p - q;
  return d < 0 ? -d : d;
}
print(perKind(PX, 0, 1), perKind(new Float64Array([1.5, 2.5, 9]), 0, 1), perKind([1, 2, 3], 0, 1), perKind(PX, 5, 1));
function earlyRead(px, i) {
  var seen = typeof v;
  var v = px[i];
  return seen + " " + (v | 0);
}
print(earlyRead(PX, 1), earlyRead([4, 5], 1));
