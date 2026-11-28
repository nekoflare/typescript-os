import { print } from "jsos:intrinsics";

// Thrown in a callee, caught in the caller.
function thrower(v) {
  throw v;
}
try {
  thrower("from callee");
} catch (e) {
  print(e);
}

// Unwinds through many frames, skipping the rest of each.
function depth(n) {
  if (n === 0) throw "bottom";
  depth(n - 1);
  print("not printed");
}
try {
  depth(50);
} catch (e) {
  print("unwound from " + e);
}

// Each recursion level has its own handler.
function levels(n) {
  if (n === 0) throw 0;
  try {
    levels(n - 1);
  } catch (e) {
    if (e < 3) throw e + 1;
    return "stopped at " + e + " in level " + n;
  }
}
print(levels(10));

// Recursion where every frame catches and rethrows with more context.
function trail(n) {
  try {
    if (n === 0) throw "0";
    return trail(n - 1);
  } catch (e) {
    throw e + "<" + n;
  }
}
try {
  trail(4);
} catch (e) {
  print(e);
}

// Arrow functions and function expressions.
const arrow = () => {
  throw "arrow";
};
const expr = function () {
  throw "expression";
};
const named = function self(n) {
  if (n > 0) return self(n - 1);
  throw "named";
};
[arrow, expr, () => named(3)].forEach((f) => {
  try {
    f();
  } catch (e) {
    print(e);
  }
});

// Closures that throw a captured value.
function makeThrower(msg) {
  let count = 0;
  return () => {
    count++;
    throw msg + count;
  };
}
const t = makeThrower("closure ");
for (let i = 0; i < 2; i++) {
  try {
    t();
  } catch (e) {
    print(e);
  }
}

// Immediately invoked function expressions.
try {
  (function () {
    throw "iife";
  })();
} catch (e) {
  print(e);
}
try {
  (() => {
    throw "arrow iife";
  })();
} catch (e) {
  print(e);
}

// Methods, getters and setters.
const o = {
  name: "o",
  method() {
    throw this.name + ".method";
  },
  get prop() {
    throw "getter";
  },
  set prop(v) {
    throw "setter " + v;
  },
};
try {
  o.method();
} catch (e) {
  print(e);
}
try {
  print(o.prop);
} catch (e) {
  print(e);
}
try {
  o.prop = 5;
} catch (e) {
  print(e);
}

// Constructors: `new` doesn't return the object.
function Ctor(fail) {
  this.made = true;
  if (fail) throw "ctor failed";
}
let made = "unset";
try {
  made = new Ctor(true);
} catch (e) {
  print(e + ", made is " + made);
}
print(new Ctor(false).made);

// Classes: constructor, method, static method, field initialiser, accessor.
class Widget {
  size = Widget.check(this);
  static check(w) {
    if (Widget.failField) throw "field initialiser";
    return 1;
  }
  constructor(fail) {
    if (fail) throw "class ctor";
  }
  grow() {
    throw "method";
  }
  static make() {
    throw "static";
  }
  get area() {
    throw "class getter";
  }
}
const widgetCases = [
  () => new Widget(true),
  () => new Widget(false).grow(),
  () => Widget.make(),
  () => new Widget(false).area,
  () => {
    Widget.failField = true;
    return new Widget(false);
  },
];
for (let i = 0; i < widgetCases.length; i++) {
  try {
    widgetCases[i]();
  } catch (e) {
    print(e);
  }
}

// Default parameter expressions that throw.
function needs(x = thrower("missing argument")) {
  return x;
}
print(needs(1));
try {
  needs();
} catch (e) {
  print(e);
}

// Throws in template substitutions, array and object literals, arguments.
try {
  print(`a ${thrower("template")} b`);
} catch (e) {
  print(e);
}
try {
  print([1, thrower("array literal"), 3]);
} catch (e) {
  print(e);
}
try {
  print({ a: 1, b: thrower("object literal") });
} catch (e) {
  print(e);
}
function two(a, b) {
  return a + b;
}
const evaluated = [];
try {
  two((evaluated.push("first"), 1), thrower("second argument"));
} catch (e) {
  print(e + " after " + evaluated.join(","));
}

// Throwing from inside loops of all kinds.
function fromFor() {
  for (let i = 0; ; i++) if (i === 5) throw "for " + i;
}
function fromWhile() {
  let i = 0;
  while (true) if (++i === 3) throw "while " + i;
}
function fromDo() {
  let i = 0;
  do {
    if (i === 2) throw "do " + i;
  } while (++i);
}
function fromForIn() {
  for (const k in { a: 1, b: 2, c: 3 }) if (k === "b") throw "for-in " + k;
}
function fromSwitch(v) {
  switch (v) {
    case 1:
      throw "switch 1";
    default:
      throw "switch default";
  }
}
[fromFor, fromWhile, fromDo, fromForIn, () => fromSwitch(1), () => fromSwitch(2)].forEach((f) => {
  try {
    f();
  } catch (e) {
    print(e);
  }
});

// call, apply and bind.
function withThis(a, b) {
  throw this.tag + a + b;
}
const ctx = { tag: "ctx" };
try {
  withThis.call(ctx, 1, 2);
} catch (e) {
  print(e);
}
try {
  withThis.apply(ctx, [3, 4]);
} catch (e) {
  print(e);
}
try {
  withThis.bind(ctx, 5)(6);
} catch (e) {
  print(e);
}
try {
  new (function () {
    throw "bound constructor";
  }.bind(null))();
} catch (e) {
  print(e);
}

// Functions using `arguments` and rest parameters.
function argsThrow() {
  throw arguments.length + " args";
}
function restThrow(...rest) {
  throw rest.join("+");
}
try {
  argsThrow(1, 2, 3);
} catch (e) {
  print(e);
}
try {
  restThrow(1, 2, 3);
} catch (e) {
  print(e);
}

// A function that catches and returns normally leaves its caller unaffected.
function safe() {
  try {
    thrower("contained");
  } catch (e) {
    return "safe: " + e;
  }
}
function caller() {
  const r = safe();
  return r + " / caller continues";
}
print(caller());
