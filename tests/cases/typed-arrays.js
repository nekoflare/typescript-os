import { print } from "jsos:intrinsics";
const p = (...a) => print(a.join(" "));
const list = (t) => "[" + Array.from(t).map((x) => (Object.is(x, -0) ? "-0" : String(x))).join(",") + "]";

// Conversions on write.
const vals = [0, -0, 1.5, -1.5, 2.5, 255.5, 256, -129, 65535, 2 ** 31, -(2 ** 32) - 1, 1e20, NaN, Infinity, -Infinity, 0.1];
for (const C of [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array]) {
  const t = new C(vals.length);
  for (let i = 0; i < vals.length; i++) t[i] = vals[i];
  p(C.name, C.BYTES_PER_ELEMENT, t.BYTES_PER_ELEMENT, t.length, t.byteLength, list(t));
}
// Non-numbers convert with ToNumber.
const u = new Uint8Array(4);
u[0] = "7"; u[1] = true; u[2] = { valueOf: () => 9 }; u[3] = "x";
p(list(u));

// Out of range and non-index keys.
u[10] = 5; u[-1] = 5; u[1.5] = 5;
p(u[10], u[-1], u[1.5], u.length, Object.keys(u).join(","), 10 in u, 2 in u, "-1" in u);

// Views share a buffer.
const buf = new ArrayBuffer(16);
const bytes = new Uint8Array(buf);
const words = new Uint32Array(buf, 4, 2);
words[0] = 0x04030201; words[1] = 0xffffffff;
p(list(bytes), words.byteOffset, words.byteLength, words.buffer === buf, buf.byteLength);
const f64 = new Float64Array(buf, 8);
p(f64.length, f64[0] > 0, f64[0] < 1e-300);
const sub = bytes.subarray(2, 6);
sub[0] = 99;
p(list(sub), bytes[2], sub.byteOffset, sub.buffer === buf, list(bytes.subarray(-3)), list(bytes.subarray(5, 2)));

// Copies.
const a = Int16Array.from([1, 2, 3, 4, 5]);
const s = a.slice(1, -1);
s[0] = 100;
p(list(a), list(s), list(new Int16Array(a)), list(new Float32Array([1.1, 2.2])), list(new Uint8Array(new Set([3, 1, 2]))));
p(list(new Uint8Array({ length: 3, 0: 5, 2: 7 })), list(Uint8Array.of(1, 2, 300)), list(Float64Array.from([1, 2, 3], (x) => x / 2)));

// set(), including an overlapping view of the same buffer.
const t8 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
t8.set([9, 9], 6);
p(list(t8));
t8.set(t8.subarray(0, 4), 2);
p(list(t8));
const t16 = new Uint16Array(t8.buffer, 0, 2);
t8.set(t16, 4);
p(list(t8));

// Methods.
const m = new Int32Array([5, -3, 10, 0, 7]);
p(list(m.map((x) => x * 2)), list(m.filter((x) => x > 0)), m.indexOf(10), m.includes(7), m.join("|"), m.at(-1), String(m));
p(m.reduce((x, y) => x + y, 0), m.some((x) => x < 0), m.every((x) => x < 100), m.find((x) => x > 5), m.findIndex((x) => x === 0));
p(list(m.slice().sort()), list(m.slice().sort((x, y) => y - x)), list(m.slice().reverse()), list(m.fill(1, 1, 3)));
p(list(new Float64Array([3, -0, NaN, 0, -Infinity, 1]).sort()));
const seen = [];
m.forEach((v, i) => seen.push(i + ":" + v));
p(seen.join(" "), [...m].length, list(m.keys()), [...m.entries()].join(";"));
let sum = 0;
for (const v of new Uint8Array([1, 2, 3])) sum += v;
p(sum);

// Types and prototypes.
const proto = Object.getPrototypeOf(Uint8Array.prototype);
p(Object.prototype.toString.call(u), Object.prototype.toString.call(buf), u instanceof Uint8Array, u instanceof Int8Array,
  Array.isArray(u), ArrayBuffer.isView(u), ArrayBuffer.isView(buf), typeof Uint8Array, proto === Object.getPrototypeOf(Float32Array.prototype),
  Object.getPrototypeOf(Uint8Array) === Object.getPrototypeOf(Int32Array));
p(new Uint8Array(buf.slice(4, 8)).join(","), new Uint8Array(0).length, new Float32Array().length);

// Errors.
const tryIt = (f) => { try { f(); return "ok"; } catch (e) { return e.name + ": " + e.message; } };
p(tryIt(() => Uint8Array(2)));
p(tryIt(() => new Uint8Array(-1)));
p(tryIt(() => new Int32Array(buf, 3)));
p(tryIt(() => new Int32Array(new ArrayBuffer(6))));
p(tryIt(() => new Uint8Array(buf, 20)));
p(tryIt(() => new Uint8Array(buf, 8, 9)));
p(tryIt(() => new ArrayBuffer(-1)));
p(tryIt(() => t8.set([1, 2], 7)));
p(tryIt(() => delete u[0]).split(":")[0], delete u[9]);
