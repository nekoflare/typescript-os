import { print } from "jsos:intrinsics";
// %TypedArray%.prototype.copyWithin and fill, with every way of giving a range.
const a = new Int32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
print(a.copyWithin(2, 0, 4) === a);
print(a.join());
print(a.copyWithin(0, 5).join());
print(a.copyWithin(6, 2).join());
print(a.copyWithin(-3, -9, -6).join());
print(a.copyWithin(4, 4, 2).join());
print(a.copyWithin(20, 0).join());
print(new Uint8Array([1, 2, 3, 4]).copyWithin(1).join());
print(new Float64Array([1.5, NaN, -0, Infinity]).copyWithin(1, 2).join());
const whole = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
print(new Uint16Array(whole.buffer, 2, 2).copyWithin(0, 1).join(), whole.join());
print(Object.getPrototypeOf(Int8Array.prototype).copyWithin.length);
try {
  Object.getPrototypeOf(Int8Array.prototype).copyWithin.call([1, 2], 0, 1);
} catch (e) {
  print(e instanceof TypeError);
}
for (const C of [Int8Array, Uint8ClampedArray, Uint16Array, Int32Array, Float32Array, Float64Array]) {
  print(new C(9).fill(7.5).join());
  print(new C(9).fill(-1, 2, -2).join());
  print(new C(3).fill(300, 1).join(), new C(0).fill(1).length, new C(3).fill(9, 2, 1).join());
}
print(Object.is(new Float64Array(3).fill(-0)[2], -0));
