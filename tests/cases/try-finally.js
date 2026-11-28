import { print } from "jsos:intrinsics";

// finally runs after a normal try block.
try {
  print("try");
} finally {
  print("finally");
}

// ... after a caught exception, after the catch block.
try {
  print("try");
  throw "x";
} catch (e) {
  print("catch " + e);
} finally {
  print("finally");
}

// ... when the exception isn't caught here, before the outer handler.
try {
  try {
    throw "inner";
  } finally {
    print("inner finally");
  }
} catch (e) {
  print("outer caught " + e);
}

// ... when the catch block itself throws.
try {
  try {
    throw 1;
  } catch (e) {
    print("catch " + e);
    throw 2;
  } finally {
    print("finally after catch threw");
  }
} catch (e) {
  print("outer caught " + e);
}

// ... on return from the try block, after the return value is evaluated.
function ret() {
  let x = 1;
  try {
    return x;
  } finally {
    x = 2;
    print("finally sees x = " + x);
  }
}
print("returned " + ret());

// ... on return from the catch block.
function retCatch() {
  try {
    throw "e";
  } catch (e) {
    return "from catch";
  } finally {
    print("finally after catch return");
  }
}
print(retCatch());

// ... on break and continue.
for (let i = 0; i < 4; i++) {
  try {
    if (i === 1) continue;
    if (i === 3) break;
    print("body " + i);
  } finally {
    print("finally " + i);
  }
}

// ... once per iteration of a while loop.
let n = 0;
while (n < 3) {
  try {
    n++;
  } finally {
    print("while finally " + n);
  }
}

// Nested finally blocks run innermost first.
function nested() {
  try {
    try {
      try {
        return "value";
      } finally {
        print("finally 1");
      }
    } finally {
      print("finally 2");
    }
  } finally {
    print("finally 3");
  }
}
print(nested());

// A labeled break through several finally blocks.
outer: for (let i = 0; i < 3; i++) {
  for (let j = 0; j < 3; j++) {
    try {
      try {
        if (j === 1) break outer;
        print("i=" + i + " j=" + j);
      } finally {
        print("inner finally " + j);
      }
    } finally {
      print("outer finally " + j);
    }
  }
}
print("after outer");

// A labeled continue through finally.
loop: for (let i = 0; i < 3; i++) {
  for (let j = 0; j < 3; j++) {
    try {
      if (j === 1) continue loop;
      print("cont i=" + i + " j=" + j);
    } finally {
      print("cont finally " + i + "," + j);
    }
  }
}

// break out of a labeled block through finally.
block: {
  try {
    print("in block");
    break block;
  } finally {
    print("block finally");
  }
}
print("after block");

// break out of a switch through finally.
switch (1) {
  case 1:
    try {
      print("case 1");
      break;
    } finally {
      print("switch finally");
    }
  case 2:
    print("not printed");
}

// A try/finally inside a finally block.
try {
  print("t");
} finally {
  try {
    print("inner t");
  } finally {
    print("inner f");
  }
}

// A try/catch inside finally catches its own exception.
try {
  print("t2");
} finally {
  try {
    throw "in finally";
  } catch (e) {
    print("caught " + e);
  }
}

// An empty finally block, and an empty try with finally.
function emptyFinally() {
  try {
    return "kept";
  } finally {
  }
}
print(emptyFinally());
try {
} finally {
  print("empty try");
}

// finally in a function called many times: each call runs it once.
let count = 0;
function counted(k) {
  try {
    if (k % 2) return k;
    if (k % 3 === 0) throw k;
  } catch (e) {
    return -e;
  } finally {
    count++;
  }
  return 0;
}
let sum = 0;
for (let k = 0; k < 10; k++) sum += counted(k);
print("sum " + sum + " count " + count);
