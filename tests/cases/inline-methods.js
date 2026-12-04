// Calls of small methods compiled in place (inline.ts, tryInlineMethod),
// guarded by the method being the function called: replaced, shadowed or
// overridden ones are called instead.
import { print } from "jsos:intrinsics";
const p = (...a) => print(a.map(String).join(" "));

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pc = 0;
  }
  byte() {
    const b = this.bytes[this.pc++];
    if (b === undefined) throw new RangeError(`ran off the end at ${this.pc - 1}`);
    return b;
  }
  word() {
    return this.byte() | (this.byte() << 8);
  }
  add(a, b) {
    return a + b + this.pc;
  }
  self() {
    return this;
  }
  fact(n) {
    return n <= 1 ? 1 : n * this.fact(n - 1);
  }
  noReturn(x) {
    this.last = x;
  }
}
class Other {
  byte() {
    return "other's byte";
  }
}
class Sub extends Reader {
  byte() {
    return 7;
  }
}

class U64 {
  constructor(hi, lo) {
    this.h = hi | 0;
    this.l = lo | 0;
  }
  get hi() {
    return this.h >>> 0;
  }
  get lo() {
    return this.l >>> 0;
  }
  get bad() {
    throw new TypeError(`bad ${this.l}`);
  }
}
class Pair {
  get lo() {
    return "pair's lo";
  }
}
class U64x extends U64 {
  get lo() {
    return -1;
  }
}

// Only hot code (in loops) inlines them: all of this runs in one.
for (let once = 0; once < 1; once++) {
  const r = new Reader(new Uint8Array([1, 2, 3, 4, 5]));
  p(r.byte(), r.word(), r.pc, r.add(10, 20), r.self() === r, r.fact(10), r.noReturn(5), r.last);
  try {
    r.word();
    r.word();
  } catch (e) {
    p(e.name, e.message, r.pc);
  }

  // One site, receivers of several kinds.
  const readers = [new Reader([9, 10]), new Other(), new Sub([1]), Object.assign(new Reader([8]), { byte: () => "own" })];
  for (let round = 0; round < 2; round++) p(readers.map((x) => x.byte()).join(","));

  // The method replaced on the prototype, and put back.
  const original = Reader.prototype.byte;
  Reader.prototype.byte = function () {
    return "replaced";
  };
  p(new Reader([1]).byte(), new Reader([1, 2]).word());
  Reader.prototype.byte = original;
  p(new Reader([1]).byte(), new Reader([1, 2]).word());

  // Arguments in order, before the call, also when it's not the method.
  const log = [];
  const arg = (v) => (log.push(v), v);
  p(r.add(arg(1), arg(2)), new Sub([]).add(arg(3), arg(4)), log.join(""));
  const bogus = { add: 5 };
  try {
    bogus.add(arg(6));
  } catch (e) {
    p(e.message, log.join(""));
  }
  for (const v of [undefined, null]) {
    try {
      v.byte();
    } catch (e) {
      p(e.message);
    }
  }

  // In a loop: the hot case.
  const big = new Reader(new Uint8Array(4000).map((_, i) => i & 255));
  let sum = 0;
  for (let i = 0; i < 2000; i++) sum += big.word();
  p(sum, big.pc);

  // Getters, the same way: polymorphic reads, redefined, shadowed,
  // overridden, on primitives, throwing.
  const us = [new U64(1, -1), new U64(0, 5), new Pair(), new U64x(2, 3), { lo: "plain" }, "str", 7];
  for (let round = 0; round < 2; round++) p(us.map((u) => `${u.hi}/${u.lo}`).join(" "));
  const u = new U64(3, 4);
  let total = 0;
  for (let i = 0; i < 100; i++) total += u.lo + u.hi;
  p(total);
  Object.defineProperty(U64.prototype, "lo", { get() { return 1000; }, configurable: true });
  p(u.lo, new U64(0, 1).lo, new U64x(0, 1).lo);
  Object.defineProperty(u, "lo", { value: "own", configurable: true });
  p(u.lo, new U64(0, 2).lo);
  try {
    p(u.bad);
  } catch (e) {
    p(e.name, e.message);
  }
  for (const v of [null, undefined]) {
    try {
      p(v.lo);
    } catch (e) {
      p(e.message);
    }
  }
}
