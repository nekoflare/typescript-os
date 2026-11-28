import { print } from "jsos:intrinsics";

// A return in finally overrides a return in try.
function overrideReturn() {
  try {
    return "try";
  } finally {
    return "finally";
  }
}
print(overrideReturn());

// A return in finally swallows an exception.
function swallow() {
  try {
    throw new Error("lost");
  } finally {
    return "swallowed";
  }
}
print(swallow());

// A throw in finally replaces a return.
function throwOverReturn() {
  try {
    return "try";
  } finally {
    throw "finally threw";
  }
}
try {
  throwOverReturn();
} catch (e) {
  print(e);
}

// A throw in finally replaces the exception in flight.
try {
  try {
    throw "first";
  } finally {
    throw "second";
  }
} catch (e) {
  print(e);
}

// break in finally cancels a return.
function breakOverReturn() {
  for (;;) {
    try {
      return "never";
    } finally {
      break;
    }
  }
  return "after loop";
}
print(breakOverReturn());

// continue in finally cancels an exception.
let tries = 0;
for (let i = 0; i < 3; i++) {
  try {
    tries++;
    throw "dropped " + i;
  } finally {
    continue;
  }
}
print("tries " + tries);

// break in finally cancels a break to an outer label.
outer: for (let i = 0; i < 2; i++) {
  for (let j = 0; j < 2; j++) {
    try {
      break outer;
    } finally {
      print("finally " + i + j);
      break;
    }
  }
  print("outer continues " + i);
}

// return in a catch block, overridden by finally.
function catchReturn() {
  try {
    throw 1;
  } catch (e) {
    return "catch";
  } finally {
    return "finally wins";
  }
}
print(catchReturn());

// The value returned from try is captured before finally changes the variable.
function captured() {
  let v = "before";
  try {
    return v;
  } finally {
    v = "after";
  }
}
print(captured());

// An object returned from try can still be mutated by finally.
function mutated() {
  const o = { v: "before" };
  try {
    return o;
  } finally {
    o.v = "after";
  }
}
print(mutated().v);

// A return in an inner finally, then an outer finally runs too.
function innerReturn() {
  try {
    try {
      throw "x";
    } finally {
      return "inner finally";
    }
  } finally {
    print("outer finally runs");
  }
}
print(innerReturn());

// A throw in an inner finally replaces a return, the outer catch sees it.
function innerThrow() {
  try {
    try {
      return "lost";
    } finally {
      throw "inner finally threw";
    }
  } catch (e) {
    return "caught " + e;
  }
}
print(innerThrow());

// The finally of a try in a loop with all kinds of exits.
function exits(k) {
  const log = [];
  for (let i = 0; i < 5; i++) {
    try {
      if (i === k) {
        if (k === 0) continue;
        if (k === 1) break;
        if (k === 2) return log.join("") + "r";
        if (k === 3) throw log.join("") + "t";
      }
      log.push(i);
    } finally {
      log.push("f");
    }
  }
  return log.join("");
}
for (let k = 0; k < 5; k++) {
  try {
    print(k + ": " + exits(k));
  } catch (e) {
    print(k + ": threw " + e);
  }
}

// Order of everything in a deeply nested case.
const order = [];
function deep() {
  try {
    order.push("t1");
    try {
      order.push("t2");
      try {
        order.push("t3");
        throw "e3";
      } catch (e) {
        order.push("c3:" + e);
        throw "e2";
      } finally {
        order.push("f3");
      }
    } catch (e) {
      order.push("c2:" + e);
      return "r2";
    } finally {
      order.push("f2");
    }
  } finally {
    order.push("f1");
  }
}
order.push(deep());
print(order.join(" "));

// Exceptions thrown in a catch while a finally is pending, then caught outside.
function catchThrows() {
  try {
    throw "a";
  } catch (e) {
    throw e + "b";
  } finally {
    print("pending finally");
  }
}
try {
  catchThrows();
} catch (e) {
  print("outside got " + e);
}

// A finally that runs, then the function keeps going.
function keepGoing() {
  let s = "";
  try {
    s += "t";
  } finally {
    s += "f";
  }
  s += "+";
  try {
    throw 0;
  } catch {
    s += "c";
  } finally {
    s += "f";
  }
  return s + "!";
}
print(keepGoing());
