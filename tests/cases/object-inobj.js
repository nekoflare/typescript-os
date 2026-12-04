// Objects made with room for their properties keep them in themselves
// (object.c, SH_INOBJ): literals, class instances; past that room, and
// then deleted, frozen, used as prototypes, read through caches.
import { print } from "jsos:intrinsics";
import { gc } from "jsos:intrinsics";

const show = (o) => JSON.stringify(o);

// Literals of each size, then grown past it.
for (let round = 0; round < 2; round++) {
  const a = { x: 1 };
  const b = { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 };
  a.y = 2;
  a.z = 3;
  b.g = 7;
  for (let i = 0; i < 40; i++) b["k" + i] = i;
  print(`${show(a)} ${Object.keys(b).length} ${b.a + b.f + b.g + b.k39}`);
}

// A literal of more than 32.
const big = { p0: 0, p1: 1, p2: 2, p3: 3, p4: 4, p5: 5, p6: 6, p7: 7, p8: 8, p9: 9, p10: 10, p11: 11, p12: 12, p13: 13, p14: 14, p15: 15, p16: 16, p17: 17, p18: 18, p19: 19, p20: 20, p21: 21, p22: 22, p23: 23, p24: 24, p25: 25, p26: 26, p27: 27, p28: 28, p29: 29, p30: 30, p31: 31, p32: 32, p33: 33, p34: 34, p35: 35 };
let s = 0;
for (let i = 0; i < 36; i++) s += big["p" + i];
for (let r = 0; r < 3; r++) s += big.p0 + big.p31 + big.p32 + big.p35;
print(`${s} ${Object.keys(big).slice(30).join(",")}`);

// Class instances: the first one before the class knows its size, then
// the rest; one that gets more after its constructor.
class P {
  constructor(i) {
    this.a = i;
    this.b = i * 2;
    this.c = `c${i}`;
  }
  sum() {
    return this.a + this.b;
  }
}
const ps = [];
for (let i = 0; i < 5; i++) ps.push(new P(i));
ps[3].extra = "more";
ps[4].a = 100;
let t = 0;
for (const p of ps) t += p.sum();
print(`${t} ${show(ps[3])} ${show(ps[4])}`);

// Deleted from (a dictionary from then on), with reads through the same sites.
for (let round = 0; round < 2; round++) {
  const o = { a: 1, b: 2, c: 3 };
  if (round) delete o.b;
  o.d = 4;
  print(`${o.a} ${o.b} ${o.c} ${o.d} ${show(o)}`);
}

// Frozen and sealed: still read; writes refused.
const f = Object.freeze({ a: 1, b: 2 });
try {
  f.a = 5;
} catch (e) {
  print(e.constructor.name);
}
const sealed = Object.seal({ q: 1 });
sealed.q = 2;
print(`${f.a} ${f.b} ${Object.isFrozen(f)} ${sealed.q}`);

// A literal as a prototype: its data and getters, read through caches.
const proto = {
  base: 10,
  get twice() {
    return this.own * 2;
  },
};
const kids = [];
for (let i = 0; i < 3; i++) {
  const k = Object.create(proto);
  k.own = i;
  kids.push(k);
}
for (let r = 0; r < 2; r++) print(kids.map((k) => `${k.base}/${k.twice}`).join(" "));
proto.base = 20;
Object.defineProperty(proto, "twice", { get() { return -1; } });
print(kids.map((k) => `${k.base}/${k.twice}`).join(" "));

// Many objects, collections between: values kept alive by the objects.
let objs = [];
for (let i = 0; i < 2000; i++) objs.push({ i, s: `s${i}`, arr: [i] });
gc();
let check = 0;
for (const o of objs) check += o.i + o.s.length + o.arr[0];
print(String(check));
