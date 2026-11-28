import { print } from "jsos:intrinsics";
// Typed array views and counted loops (compiler/src/codegen/typed.rs): the
// specialised code must agree with the generic code on every input.
const p = (...a) => print(a.join(" "));
const list = (t) => "[" + Array.from(t, (x) => (Object.is(x, -0) ? "-0" : String(x))).join(",") + "]";

// Parameters indexed and never assigned: versions per kind, mixed, generic.
function blend(dst, src, n) {
  for (let i = 0; i < n; i++) {
    const c = src[i] >>> 0, a = c >>> 24;
    if (a === 255) dst[i] = c;
    else if (a !== 0) dst[i] = c + ((dst[i] & 0xff) * (255 - a) >>> 8);
  }
  return dst[0];
}
const src = new Uint32Array([0xff000001, 0x80000002, 0x00000003, 0x10203040, 0xffffffff]);
p(blend(new Uint32Array(5).fill(0x55), src, 5), blend(new Uint32Array(5).fill(0x55), src, 9));
p(list((() => { const d = new Float64Array(5).fill(7); blend(d, src, 5); return d; })()));
p(list((() => { const d = new Uint8Array(5).fill(7); blend(d, src, 5); return d; })()));
p(list((() => { const d = [1, 2, 3, 4, 5]; blend(d, src, 5); return d; })()));
p(list((() => { const d = new Int16Array(5); blend(d, [0xff000001, 0x80000002, "3", null, undefined], 5); return d; })()));
p(list((() => { const d = { length: 2 }; blend(d, src, 2); return [d[0], d[1], d[2]]; })()));

// Out of range, negative and fractional keys; values of assignments.
function edges(a) {
  const out = [];
  out.push(a[-1], a[a.length], a[1.5], a[0] + a[100], a[2] | 0);
  let x = (a[0] = "5");
  let y = (a[100] = 9);
  out.push(typeof x, x, y, a[0], a[100]);
  a[1] += 1.75; a[2] |= 6; a[3] -= 300; a[4] *= -1; a[5] = -0;
  out.push(list(a));
  let log = "";
  a[100] = { valueOf() { log += "v"; return 1; } };
  a[0] = { valueOf() { log += "w"; return 3; } };
  out.push(log, a[0]);
  return out.join(" ");
}
for (const C of [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint32Array, Float32Array, Float64Array])
  p(C.name, edges(new C([10, 20, 30, 40, 50, 60])));
p("Array", edges([10, 20, 30, 40, 50, 60]));

// Const locals made with the built-in constructors.
function locals() {
  const a = new Int16Array(4), b = new Uint8ClampedArray(4), f = new Float32Array(2);
  for (let i = 0; i < 4; i++) { a[i] = 40000 * i; b[i] = i * 100 - 50.5; }
  f[0] = 0.1; f[1] = 1e40;
  let s = 0;
  for (let i = 0; i <= a.length; i++) s += a[i] | 0;
  return [list(a), list(b), list(f), s, a[4], b[-1]].join(" ");
}
p(locals());
function shadowed() {
  const Uint8Array = Array;
  const a = new Uint8Array(3);
  a[0] = 300; a[5] = 1;
  return [a.length, a[0], Array.isArray(a)].join(" ");
}
p(shadowed());

// Counted loops: every kind of start and bound.
function count(start, bound) {
  let n = 0, last = "none";
  for (let i = start; i < bound; i++) { n++; last = Object.is(i, -0) ? "-0" : String(i); if (n > 20) break; }
  let m = 0;
  for (let i = start; i <= bound; i += 1) { m++; if (m > 20) break; }
  return n + "/" + m + "/" + last;
}
p(count(0, 5), count(0.5, 3), count(-0, 2), count(0, 2.5), count(3, 3), count(5, 0), count(0, NaN), count(-3, -1));
p(count(2147483640, 2147483647), count(-2147483648, -2147483646), count(0, 2 ** 40), count(0, Infinity), count(0, -Infinity));
let calls = 0;
p(count(0, { valueOf() { calls++; return 3; } }), calls);
p(count(0, "4"), count("1", 3), count(0, null));
function labels() {
  const out = [];
  outer: for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      if (j === 2) continue outer;
      if (i === 3) break outer;
      out.push(i * 10 + j);
    }
  }
  const fns = [];
  for (let i = 0; i < 3; i++) fns.push(() => i);
  let total = 0;
  for (let i = 0; i < 10; i++) { if (i % 2) continue; total += i; }
  return out.join(",") + " " + fns.map((f) => f()).join(",") + " " + total;
}
p(labels());
function grid(w, h) {
  const px = new Uint32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) px[y * w + x] = (x << 8) | y;
  let s = 0;
  for (let i = 0; i < px.length; i++) s = (s + px[i] * (i + 1)) | 0;
  return s;
}
p(grid(7, 5), grid(64, 48), grid(0, 3));

// Parameters used as numbers: a copy for numbers, the generic code otherwise.
function addAll(a, b, n) {
  let s = 0;
  for (let i = 0; i < n; i++) s += a + b * i;
  return s;
}
p(addAll(1, 2, 4), addAll("1", 2, 3), addAll(1, "2", 2), addAll({ valueOf() { return 3; } }, 1, 2), addAll(1, 2, "3"), addAll(1, 2, 2.5));
function rows(px, y0, y1, w, color) {
  let n = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * w;
    for (let x = row; x < row + w; x++) { px[x] = color; n++; }
  }
  return n + " " + typeof y0 + " " + list(px);
}
p(rows(new Uint8Array(6), 0, 2, 3, 7), rows(new Uint8Array(6), "1", 2, 3, 300), rows([0, 0, 0, 0], 0, 2, 2, "x"), rows(new Float32Array(4), 1, 2, 2, 0.1));

// Counted loops leave in-bounds accesses unchecked; the entry check must
// send everything else to the checked copy.
function windowed(a, off, n) {
  let s = 0;
  for (let i = 0; i < n; i++) s += a[off + i] | 0;
  return s;
}
const w5 = Int16Array.of(1, 2, 3, 4, 5);
p(windowed(w5, 1, 3), windowed(w5, 3, 4), windowed(w5, -1, 3), windowed(w5, 0.5, 2), windowed(w5, 1, 0), windowed(w5, 2 ** 31, 2), windowed([1, 2, 3], 0, 3));
function shiftDown(a, n) {
  for (let i = 0; i < n; i++) a[i] = a[i + 1];
  return list(a);
}
p(shiftDown(Uint8Array.of(1, 2, 3, 4), 3), shiftDown(Uint8Array.of(1, 2, 3, 4), 4), shiftDown(Float32Array.of(1, 2, 3), 3));
function valuesAt(a, from) {
  const out = [];
  for (let i = 0; i < 3; i++) out.push(a[from + i]);
  return out.join(",");
}
p(valuesAt(Uint32Array.of(7, 8, 9, 10), 0), valuesAt(Uint32Array.of(7, 8, 9, 10), 2), valuesAt(Uint32Array.of(7, 8, 9, 10), -2));
function bump(a) {
  for (let i = 0; i < a.length; i++) a[i] += i * 100;
  for (let i = 0; i < a.length; i++) a[i] |= 1;
  return list(a);
}
p(bump(new Uint8ClampedArray(4)), bump(new Int8Array(4)), bump(new Float64Array(3)));
