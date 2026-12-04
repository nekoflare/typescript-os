import { print } from "jsos:intrinsics";
const p = (...xs) => print(xs.join(" "));

// t.length at one site, as compiled code caches it, while what it means changes.
const len = (o) => o.length;
const holder = { a: new Int16Array(5) };
let sum = 0;
for (let i = 0; i < 1000; i++) sum += len(holder.a);
p(sum, len(new Float32Array(3)), len(new Int16Array(0)));

// Other kinds and other shapes of receiver at the same site.
p(len(new Uint8Array(7)), len([1, 2]), len("abc"), len({ length: 9 }));

// A length of its own.
const own = new Int16Array(4);
Object.defineProperty(own, "length", { value: 42 });
p(len(own), len(new Int16Array(4)));

// Int16Array.prototype gets one.
Object.defineProperty(Int16Array.prototype, "length", { value: -1, configurable: true });
p(len(new Int16Array(4)), len(new Uint16Array(4)));
delete Int16Array.prototype.length;
p(len(new Int16Array(4)));

// %TypedArray%.prototype's getter replaced, deleted, then put back.
const TA = Object.getPrototypeOf(Int16Array.prototype);
const d = Object.getOwnPropertyDescriptor(TA, "length");
Object.defineProperty(TA, "length", { get() { return "replaced"; }, configurable: true });
p(len(new Int16Array(4)), len(new Float64Array(2)));
delete TA.length;
p(len(new Int16Array(4)), len(new Float64Array(2)));
Object.defineProperty(TA, "length", d);
p(len(new Int16Array(4)), len(new Float64Array(2)));

// A subclass, and a view of part of a buffer.
class Ring extends Int16Array {}
p(len(new Ring(6)), len(new Int16Array(new ArrayBuffer(16), 4, 3)));
