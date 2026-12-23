import { print } from "jsos:intrinsics";

const numbers = [
  0, -0, 1, -1, 12, 123, 1234, -12345, 123456, 1234567.891, 0.5, 0.0005, 0.0004, -0.0004, 1.0005, 999.9995, 999.9994, 9999.99951, 0.9996, 0.001, 0.01, 0.1, 1e21, 1.5e300,
  5e-324, 123456789012345680000, 2 ** 53, 1e3, 1.25, 100.125, 99.9999, NaN, Infinity, -Infinity, 10.0305, 65535.0625,
];
for (const n of numbers) print(n.toLocaleString());
print(Number.MAX_VALUE.toLocaleString());

print([1, 2.5, 10000, null, undefined, "a", [2000, 3]].toLocaleString());
print(new Uint32Array([1, 20000, 3]).toLocaleString());
print([].toLocaleString() === "");
print([{ toLocaleString: () => "mine" }, { toString: () => "text" }, true].toLocaleString());
print([{}.toLocaleString(), "text".toLocaleString(), true.toLocaleString()].join());
const cycle = [1];
cycle.push(cycle);
print(cycle.toLocaleString());
for (const f of [
  () => Number.prototype.toLocaleString.call("1"),
  () => Object.prototype.toLocaleString.call(null),
  () => [{ toLocaleString: 1 }].toLocaleString(),
])
  try {
    print(f());
  } catch (e) {
    print(e.name);
  }

const copied = (a, ...args) => {
  const r = a.copyWithin(...args);
  print(`${r === a} ${a.length} ${JSON.stringify(a)}`);
};
copied([1, 2, 3, 4, 5], 0, 3);
copied([1, 2, 3, 4, 5], 1, 0, 3);
copied([1, 2, 3, 4, 5], -2, -4, -3);
copied([1, 2, 3, 4, 5], 2, 0);
copied([1, 2, 3, 4, 5], 0, 4, 2);
copied([1, , 3], 0, 1);
copied([], 0, 0);
print([Array.prototype.copyWithin.length, Array.prototype.toLocaleString.length, Number.prototype.toLocaleString.length].join());
