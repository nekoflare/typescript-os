import { print, gc } from "jsos:intrinsics";

// Local variables changed inside a try block keep their latest values in
// the catch and finally blocks and after the try statement.
function assignedInTry() {
  let a = 1;
  let b = "b0";
  var c = 0;
  try {
    a = 2;
    b = "b1";
    c++;
    a += 10;
    throw "x";
  } catch (e) {
    print("catch: " + a + " " + b + " " + c);
    a++;
  } finally {
    print("finally: " + a + " " + b + " " + c);
  }
  return a;
}
print("return " + assignedInTry());

// A loop counter inside try, read in catch.
function counter(limit) {
  let i = 0;
  try {
    for (;;) {
      i++;
      if (i === limit) throw "stop";
    }
  } catch (e) {
    return e + " at " + i;
  }
}
print(counter(7));
print(counter(1000));

// Parameters reassigned in try.
function params(x, y) {
  try {
    x = x * 2;
    y = y + "!";
    throw 0;
  } catch {
    return x + " " + y;
  }
}
print(params(21, "hi"));

// Variables changed in catch, read in finally and after.
function inCatch() {
  let state = "start";
  try {
    state = "try";
    throw 1;
  } catch (e) {
    state = state + ">catch";
  } finally {
    state = state + ">finally";
  }
  return state;
}
print(inCatch());

// Variables changed in a nested try, read by the outer catch.
function nestedTry() {
  let log = "";
  let depth = 0;
  try {
    depth = 1;
    try {
      depth = 2;
      log += "a";
      throw "inner";
    } catch (e) {
      depth = 3;
      log += "b";
      throw "outer";
    }
  } catch (e) {
    log += "c" + depth;
  }
  return log;
}
print(nestedTry());

// Values computed in a try that is left normally.
function normalExit() {
  let v = 0;
  try {
    v = 5;
  } catch (e) {
    v = -1;
  }
  return v;
}
print(normalExit());

// Many live variables at once, changed before a throw from a callee.
function many() {
  let a = 1, b = 2, c = 3, d = 4, e = 5, f = 6, g = 7, h = 8, i = 9, j = 10;
  let s = 0;
  try {
    a *= 2; b *= 2; c *= 2; d *= 2; e *= 2; f *= 2; g *= 2; h *= 2; i *= 2; j *= 2;
    s = a + b + c + d + e + f + g + h + i + j;
    fail();
  } catch (err) {
    return [a, b, c, d, e, f, g, h, i, j, s].join(",");
  }
}
function fail() {
  throw "fail";
}
print(many());

// Floating-point values (live in vector registers) survive too.
function floats() {
  let x = 0.5;
  let y = 1.25;
  try {
    x = x * 3;
    y = y / 2;
    fail();
  } catch {
    return x + y;
  }
}
print(floats());

// Variables captured by closures (boxed) and changed in try.
function boxedVars() {
  let count = 0;
  const inc = () => count++;
  try {
    inc();
    inc();
    count += 10;
    fail();
  } catch {
    inc();
  }
  return count;
}
print(boxedVars());

// Top-level bindings changed in try.
let topLevel = 0;
try {
  topLevel = 1;
  fail();
} catch {
  topLevel += 10;
}
print("top " + topLevel);

// Block-scoped bindings in top-level code, changed in try.
{
  let blockVar = "a";
  try {
    blockVar = "b";
    fail();
  } catch {
    print("block " + blockVar);
  }
}

// A try in a loop: each iteration sees the previous ones' changes.
function loopTry() {
  let acc = "";
  for (let i = 0; i < 5; i++) {
    try {
      acc += i;
      if (i % 2) throw "-";
      acc += "+";
    } catch (e) {
      acc += e;
    }
  }
  return acc;
}
print(loopTry());

// A for-in loop inside try, interrupted.
function forInTry() {
  const seen = [];
  let last = "";
  try {
    for (const key in { a: 1, b: 2, c: 3, d: 4 }) {
      last = key;
      seen.push(key);
      if (key === "c") throw "stop";
    }
  } catch {
    return seen.join("") + " last " + last;
  }
}
print(forInTry());

// Destructuring assignment in try.
function destructured() {
  let p = 0, q = 0;
  try {
    [p, q] = [1, 2];
    ({ p, q } = { p: p + 10, q: q + 10 });
    fail();
  } catch {
    return p + q;
  }
}
print(destructured());

// Recursion: each frame's locals stay its own.
function recurse(n) {
  let mine = "r" + n;
  try {
    if (n > 0) recurse(n - 1);
    mine += "!";
    throw mine;
  } catch (e) {
    if (n === 3) return e;
    throw e;
  }
}
print(recurse(3));

// Garbage collection while an exception is in flight and in catch blocks.
function churn() {
  let s = "";
  for (let i = 0; i < 2000; i++) s += i;
  return s.length;
}
function throwGarbage(n) {
  const big = [];
  for (let i = 0; i < 100; i++) big.push({ i, s: "item" + i });
  if (n === 0) {
    gc();
    throw { big, tag: "garbage" };
  }
  return throwGarbage(n - 1);
}
try {
  throwGarbage(20);
} catch (e) {
  gc();
  churn();
  gc();
  print(e.tag + " " + e.big.length + " " + e.big[99].s);
}
