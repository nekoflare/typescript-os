import { print } from "jsos:intrinsics";
// What type-hints.js was made of (its source map says so): jsosc reads the
// parameters' types here, as hints of which copies of a function to make.
// They aren't true of every call below.
function add(px: Uint32Array, from: Uint8Array, n: number): number {
  let sum = 0;
  for (let i = 0; i < n; i++) {
    px[i] = px[i] + from[i];
    sum += px[i];
  }
  return sum;
}
function scale(a: number, b: number): number {
  let r = 0;
  for (let i = 0; i < 3; i++) r += Math.max(a * i, b);
  return r;
}
const p = new Uint32Array([1, 2, 0xffffffff]);
print([add(p, new Uint8Array([1, 2, 3]), 3), p.join()].join(" "));
const f = new Float64Array([0.5, 1.5, 2.5]);
print([add(f as never, new Int8Array([-1, -2, -3]) as never, 3), f.join()].join(" "));
const a = [1, "2", 3];
print([add(a as never, [4, 5, 6] as never, 3), a.join()].join(" "));
print([add(p, new Uint8Array(2), 4), p.join()].join(" "));
print([add(p, new Uint8Array([9]), "2" as never), p.join()].join(" "));
const c = new Uint8ClampedArray([250, 1]);
print([add(c as never, new Uint8Array([10, 10]), 2), c.join()].join(" "));
print([scale(2, 1), scale("3" as never, 1), scale(undefined as never, 1)].join(" "));
print([scale({ valueOf: () => 4 } as never, null as never)].join(" "));
try {
  add(null as never, new Uint8Array(1), 1);
} catch (e) {
  print([(e as Error).name].join(" "));
}
