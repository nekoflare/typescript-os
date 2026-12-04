// Objects given room for their properties up front (object.c,
// jsos_object_create_sized): literals of many properties, and instances of
// classes, sized by what earlier instances had (function.c, props_seen).
import { gc, print } from "jsos:intrinsics";
const p = (...a) => print(a.map(String).join(" "));

const lit = () => ({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, a2: 8 });
for (let i = 0; i < 3; i++) {
  const o = lit();
  o.h = i;
  delete o.b;
  p(Object.keys(o).join(","), Object.values(o).join(","));
}

class Base {
  constructor(n) {
    for (let i = 0; i < n; i++) this[`p${i}`] = i;
  }
}
class Derived extends Base {
  x = "field";
  constructor(n) {
    super(n);
    this.y = n;
    this.z = n * 2;
  }
}
// Growing counts, then fewer: the room stays, and nothing else changes.
for (const n of [1, 6, 12, 3, 0]) {
  const b = new Base(n);
  const d = new Derived(n);
  p(n, Object.keys(b).length, Object.keys(d).join(","), d.y + d.z);
}

// A class whose instances are maps: past the most that's sized for.
class Bag {
  constructor(n) {
    for (let i = 0; i < n; i++) this[`k${i}`] = i;
  }
}
let sum = 0;
for (const n of [100, 5, 40]) {
  const b = new Bag(n);
  for (const k in b) sum += b[k];
}
p(sum);

// A constructor that returns another object; a function constructor.
class Other {
  constructor() {
    this.a = 1;
    return { b: 2, c: 3, d: 4, e: 5, f: 6 };
  }
}
p(JSON.stringify(new Other()), new Other() instanceof Other);
function F(n) {
  for (let i = 0; i < n; i++) this[`q${i}`] = i;
}
p(Object.keys(new F(7)).length, new F(2) instanceof F);
gc();
p(JSON.stringify(lit()), Object.keys(new Derived(9)).length);
