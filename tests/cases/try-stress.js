import { print } from "jsos:intrinsics";

// Lots of try statements entered and left in every way, so that a handler
// left registered (or popped twice) shows up as a wrong catch or a crash.

function viaReturn(i) {
  try {
    return i;
  } catch (e) {
    return -1;
  }
}
function viaReturnFinally(i) {
  try {
    return i;
  } finally {
    i++;
  }
}
function viaThrow(i) {
  try {
    throw i;
  } catch (e) {
    return e;
  }
}
function viaNested(i) {
  try {
    try {
      if (i % 3 === 0) throw i;
      return i;
    } finally {
      if (i % 5 === 0) throw -i;
    }
  } catch (e) {
    return e;
  }
}

let sum = 0;
for (let i = 0; i < 100000; i++) {
  sum += viaReturn(i) + viaReturnFinally(i) + viaThrow(i) + viaNested(i);
}
print(sum);

// break and continue out of try blocks inside a hot loop.
let hits = 0;
for (let i = 0; i < 100000; i++) {
  for (let j = 0; j < 3; j++) {
    try {
      if (j === 1) continue;
      if (j === 2) break;
      hits++;
    } catch (e) {
      print("never");
    }
  }
}
print(hits);

// After all of that, a throw still reaches the right handler.
function check() {
  try {
    throw "right handler";
  } catch (e) {
    return e;
  }
}
print(check());
try {
  (function () {
    throw "outermost";
  })();
} catch (e) {
  print(e);
}

// Deep recursion with a handler in every frame.
function deep(n) {
  try {
    if (n === 0) throw "deep";
    return deep(n - 1);
  } finally {
    sum--;
  }
}
const before = sum;
try {
  deep(5000);
} catch (e) {
  print(e + " " + (before - sum));
}

// Exceptions thrown and caught in a tight loop allocate error objects.
let caught = 0;
for (let i = 0; i < 20000; i++) {
  try {
    null.x;
  } catch (e) {
    if (e instanceof TypeError) caught++;
  }
}
print(caught);
