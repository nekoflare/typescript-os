import { print } from "jsos:intrinsics";
function add(px, from, n) {
  let sum = 0;
  for (let i = 0; i < n; i++) {
    px[i] = px[i] + from[i];
    sum += px[i];
  }
  return sum;
}
function scale(a2, b) {
  let r = 0;
  for (let i = 0; i < 3; i++) r += Math.max(a2 * i, b);
  return r;
}
const p = new Uint32Array([1, 2, 4294967295]);
print([add(p, new Uint8Array([1, 2, 3]), 3), p.join()].join(" "));
const f = new Float64Array([0.5, 1.5, 2.5]);
print([add(f, new Int8Array([-1, -2, -3]), 3), f.join()].join(" "));
const a = [1, "2", 3];
print([add(a, [4, 5, 6], 3), a.join()].join(" "));
print([add(p, new Uint8Array(2), 4), p.join()].join(" "));
print([add(p, new Uint8Array([9]), "2"), p.join()].join(" "));
const c = new Uint8ClampedArray([250, 1]);
print([add(c, new Uint8Array([10, 10]), 2), c.join()].join(" "));
print([scale(2, 1), scale("3", 1), scale(void 0, 1)].join(" "));
print([scale({ valueOf: () => 4 }, null)].join(" "));
try {
  add(null, new Uint8Array(1), 1);
} catch (e) {
  print([e.name].join(" "));
}
