import { print } from "jsos:intrinsics";

// Rethrowing the caught value keeps its identity.
const original = new Error("original");
try {
  try {
    throw original;
  } catch (e) {
    throw e;
  }
} catch (e) {
  print((e === original) + " " + e.message);
}

// Rethrow through several levels, each one adding a note.
function level(n) {
  try {
    if (n === 0) throw { notes: [] };
    level(n - 1);
  } catch (e) {
    e.notes.push(n);
    throw e;
  }
}
try {
  level(3);
} catch (e) {
  print(e.notes.join(","));
}

// Wrapping: throw a new error that carries the old one as its cause.
function wrap() {
  try {
    throw new TypeError("low level");
  } catch (e) {
    throw new Error("high level", { cause: e });
  }
}
try {
  wrap();
} catch (e) {
  print(e.message + " <- " + e.cause.message + " " + (e.cause instanceof TypeError));
}

// Conditional rethrow: handle some errors, pass the rest on.
function handleRange(f) {
  try {
    return f();
  } catch (e) {
    if (e instanceof RangeError) return "handled " + e.message;
    throw e;
  }
}
print(handleRange(() => {
  throw new RangeError("range");
}));
try {
  handleRange(() => {
    throw new TypeError("type");
  });
} catch (e) {
  print("passed on " + e.name + ": " + e.message);
}

// Rethrow after a finally block ran.
const log = [];
try {
  try {
    throw "x";
  } catch (e) {
    log.push("catch");
    throw e;
  } finally {
    log.push("finally");
  }
} catch (e) {
  log.push("outer " + e);
}
print(log.join(" "));

// Rethrow from inside a nested function in the catch block.
try {
  try {
    throw "from nested";
  } catch (e) {
    const again = () => {
      throw e;
    };
    again();
  }
} catch (e) {
  print(e);
}

// Rethrow from a callback in a built-in.
try {
  try {
    throw "via forEach";
  } catch (e) {
    [1].forEach(() => {
      throw e;
    });
  }
} catch (e) {
  print(e);
}

// Catch, replace the value, rethrow, many times in a loop.
let v = 0;
for (let i = 0; i < 5; i++) {
  try {
    try {
      throw v;
    } catch (e) {
      throw e + 1;
    }
  } catch (e) {
    v = e;
  }
}
print("v " + v);

// A finally block rethrows by not returning; the original exception survives.
function passThrough() {
  try {
    throw "survives";
  } finally {
    print("cleanup");
  }
}
try {
  passThrough();
} catch (e) {
  print(e);
}

// Rethrow the same object twice from different places.
const shared = { count: 0 };
function bump() {
  shared.count++;
  throw shared;
}
for (let i = 0; i < 3; i++) {
  try {
    try {
      bump();
    } catch (e) {
      throw e;
    }
  } catch (e) {
    if (e !== shared) print("wrong object");
  }
}
print("count " + shared.count);
