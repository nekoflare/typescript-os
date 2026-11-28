import { print } from "jsos:intrinsics";

// Errors raised by the language itself are ordinary catchable exceptions.
function check(label, f) {
  try {
    f();
    print(label + ": no error");
  } catch (e) {
    const kind = e instanceof TypeError ? "TypeError" : e instanceof RangeError ? "RangeError" : e instanceof ReferenceError ? "ReferenceError" : "other";
    print(label + ": " + kind + " " + (e instanceof Error) + " | " + String(e));
  }
}

function checkType(label, f) {
  try {
    f();
    print(label + ": no error");
  } catch (e) {
    print(label + ": " + e.name + " " + (e instanceof TypeError));
  }
}

const u = undefined;
const n = null;
const o = { f: 1, get only() { return 1; } };
const arrow = () => 1;
class Widget {}

check("call undefined", () => u());
check("call number property", () => o.f());
check("call missing method", () => o.missing());
check("call computed", () => o["f"]());
check("call nested computed", () => o["f"][`g`]());
check("call index", () => o[0]());
check("read of undefined", () => u.x);
check("read of null", () => n.x);
check("read computed of null", () => n[1 + 1]);
check("write to null", () => {
  n.x = 1;
});
check("write to undefined", () => {
  u[0] = 1;
});
check("write to string", () => {
  "abc".x = 1;
});
check("getter only", () => {
  o.only = 2;
});
check("new arrow", () => new arrow());
check("new non-function", () => new o.f());
check("class without new", () => Widget());
check("instanceof non-callable", () => 1 instanceof o);
// (V8's messages for these quote the source text; only the type is checked.)
checkType("destructure null", () => {
  const { a } = n;
});
checkType("destructure undefined param", () => {
  (({ a }) => a)();
});
check("reduce empty", () => [].reduce((a, b) => a + b));
check("repeat negative", () => "x".repeat(-1));
check("radix", () => (255).toString(1));
check("array length", () => {
  [].length = -1;
});
check("array length fraction", () => {
  const a = [];
  a.length = 1.5;
});
check("Map without new", () => Map());
check("Map bad entry", () => new Map([1]));
check("Object.create", () => Object.create(1));
check("Object.keys null", () => Object.keys(null));
check("setPrototypeOf cycle", () => {
  const a = {};
  const b = Object.create(a);
  Object.setPrototypeOf(a, b);
});
check("to primitive", () => Object.create(null) + "");
check("apply non-object", () => arrow.apply(null, 1));
check("Function toString", () => Function.prototype.toString.call({}));
check("in primitive", () => "x" in 1);

// The temporal dead zone, checked at compile time and at run time.
check("tdz static", () => {
  z1;
  let z1 = 1;
});
check("tdz dynamic", () => {
  const read = () => z2;
  read();
  let z2 = 1;
});
check("tdz in switch", () => {
  switch (1) {
    case 0:
      let s = 1;
    case 1:
      s;
  }
});
check("tdz top-level from function", () => readLate());
function readLate() {
  return late;
}
let late = 1;
check("tdz top-level after init", () => readLate());

// Assigning to a constant.
const k = 1;
check("const assign", () => {
  k = 2;
});
check("const compound assign", () => {
  const c = 1;
  c += 1;
});
check("const increment", () => {
  const c = 1;
  c++;
});

// Programs keep running normally after each of these.
let total = 0;
for (let i = 0; i < 5; i++) {
  try {
    if (i % 2) u.x;
    total += i;
  } catch (e) {
    total += 100;
  }
}
print("total " + total);

// finally blocks run for runtime errors too.
try {
  try {
    n.x;
  } finally {
    print("finally ran");
  }
} catch (e) {
  print("then caught " + e.name);
}
