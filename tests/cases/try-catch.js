import { print } from "jsos:intrinsics";

// Every kind of value can be thrown and caught as itself.
function catchIt(v) {
  try {
    throw v;
  } catch (e) {
    return e;
  }
}
print(catchIt(42));
print(catchIt("boom"));
print(catchIt(true));
print(catchIt(null));
print(catchIt(undefined));
print(catchIt(-0) === 0);
print(Number.isNaN(catchIt(NaN)));
const obj = { tag: "obj" };
print(catchIt(obj) === obj);
const arr = [1, 2, 3];
print(catchIt(arr) === arr);
const fn = () => 7;
print(catchIt(fn)());

// Code after a throw doesn't run; code after the try statement does.
try {
  print("a");
  throw 1;
  print("not printed");
} catch (e) {
  print("caught " + e);
}
print("after");

// No exception: the catch block is skipped.
try {
  print("no throw");
} catch (e) {
  print("not printed");
}

// Optional catch binding.
try {
  throw "ignored";
} catch {
  print("catch without binding");
}

// The catch parameter shadows outer bindings and is block scoped.
let e = "outer";
try {
  throw "inner";
} catch (e) {
  print(e);
  e = "changed";
  print(e);
}
print(e);

// `let` inside the try block is not visible in the catch block.
let x = "outer x";
try {
  let x = "inner x";
  print(x);
  throw 0;
} catch (err) {
  print(x);
}

// `var` inside try and catch is function scoped.
function vars() {
  try {
    var a = 1;
    throw 2;
  } catch (err) {
    var b = err;
  }
  return a + b;
}
print(vars());

// Throw in the middle of an expression.
function boom() {
  throw "expr";
}
try {
  print(1 + boom());
} catch (err) {
  print("caught " + err);
}

// A try/catch inside a catch block.
try {
  throw "first";
} catch (a) {
  try {
    throw "second";
  } catch (b) {
    print(a + " " + b);
  }
  print(a);
}

// Nested try blocks: the innermost handler wins.
try {
  try {
    throw "deep";
  } catch (inner) {
    print("inner caught " + inner);
  }
  print("between");
  throw "shallow";
} catch (outer) {
  print("outer caught " + outer);
}

// An exception thrown from a catch block goes to the next handler out.
try {
  try {
    throw 1;
  } catch (one) {
    throw one + 1;
  }
} catch (two) {
  print("got " + two);
}

// Destructuring the catch parameter.
try {
  throw { code: 7, detail: { why: "because" } };
} catch ({ code, detail: { why } }) {
  print(code + " " + why);
}
try {
  throw [1, 2, 3];
} catch ([first, ...rest]) {
  print(first + " " + rest.length);
}

// A closure capturing the catch parameter keeps it after the catch block.
let saved;
try {
  throw "kept";
} catch (k) {
  saved = () => k;
}
print(saved());

// Closures from separate catches capture separate bindings.
const getters = [];
for (let i = 0; i < 3; i++) {
  try {
    throw i * 10;
  } catch (v) {
    getters.push(() => v);
  }
}
print(getters.map((g) => g()).join(","));

// try/catch in a block scope and in switch cases.
{
  try {
    throw "block";
  } catch (b) {
    print(b);
  }
}
switch (2) {
  case 1:
    print("no");
  case 2:
    try {
      throw "case";
    } catch (c) {
      print(c);
    }
  case 3:
    print("fell through");
}

// Throwing inside a conditional expression via an arrow.
const fail = (m) => {
  throw m;
};
try {
  const r = false ? 1 : fail("ternary");
  print(r);
} catch (m) {
  print(m);
}

// An empty try block, and an empty catch block.
try {
} catch (z) {
  print("not printed");
}
try {
  throw 1;
} catch (z) {}
print("done");
