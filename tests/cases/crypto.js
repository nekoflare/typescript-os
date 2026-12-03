// crypto.getRandomValues and randomUUID (kernel/runtime/src/random.c).
import { print } from "jsos:intrinsics";

const a = new Uint8Array(64);
print(crypto.getRandomValues(a) === a);
print(a.some((x) => x !== 0));

// Every integer kind, filled whole; two draws differ.
for (const T of [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array]) {
  const x = crypto.getRandomValues(new T(32)), y = crypto.getRandomValues(new T(32));
  print(T.name + " " + x.some((v, i) => v !== y[i]) + " " + x.some((v) => v !== 0));
}

// A subarray: only its bytes.
const big = new Uint8Array(16);
crypto.getRandomValues(big.subarray(4, 8));
print(big.slice(0, 4).join(",") + " " + big.slice(8).every((x) => x === 0));

// Bytes look uniform: every value turns up in 64 KiB.
const counts = new Uint32Array(256);
const block = crypto.getRandomValues(new Uint8Array(65536));
for (const b of block) counts[b]++;
print(counts.every((c) => c > 150 && c < 370));
print(crypto.getRandomValues(new Uint8Array(0)).length);

for (const bad of [new Float32Array(1), new Float64Array(1), [1, 2], undefined, new Uint8Array(65537), new Uint32Array(16385)]) {
  try {
    crypto.getRandomValues(bad);
    print("no throw");
  } catch (e) {
    print((e instanceof Error) + " " + e.name);
  }
}

const u = crypto.randomUUID();
print(typeof u + " " + /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(u) + " " + (u !== crypto.randomUUID()));
print(typeof globalThis.crypto + " " + Object.prototype.toString.call(crypto));
