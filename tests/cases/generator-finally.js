// Generators with try/catch/finally under return() and throw(), and
// iterators closed by consumers.
import { print } from "jsos:intrinsics";

const r = (res) => `{${String(res.value)}, ${res.done}}`;
const attempt = (f) => {
  try {
    return f();
  } catch (e) {
    return `threw ${e}`;
  }
};

const tests = [];
const test = (name, f) => tests.push([name, f]);

test("return() runs finally", (out) => {
  function* g() {
    try {
      yield 1;
      out("not reached");
    } finally {
      out("finally");
    }
  }
  const it = g();
  it.next();
  out(r(it.return("R")));
  out(r(it.next()));
});
test("finally can yield while returning, then the return completes", (out) => {
  function* g() {
    try {
      yield 1;
    } finally {
      yield "from finally";
      out("after the finally's yield");
    }
  }
  const it = g();
  it.next();
  out(r(it.return("R")));
  out(r(it.next()));
  out(r(it.next()));
});
test("a return in finally overrides return()'s value", (out) => {
  function* g() {
    try {
      yield 1;
    } finally {
      return "from finally";
    }
  }
  const it = g();
  it.next();
  out(r(it.return("ignored")));
});
test("a throw in finally replaces the return", (out) => {
  function* g() {
    try {
      yield 1;
    } finally {
      throw "from finally";
    }
  }
  const it = g();
  it.next();
  out(attempt(() => r(it.return("lost"))));
  out(r(it.next()));
});
test("return() skips catch blocks", (out) => {
  function* g() {
    try {
      yield 1;
    } catch (e) {
      out(`caught (wrong) ${e}`);
    }
    out("after the try (not reached)");
  }
  const it = g();
  it.next();
  out(r(it.return("R")));
});
test("nested finally blocks all run, inside out", (out) => {
  function* g() {
    try {
      try {
        try {
          yield 1;
        } finally {
          out("inner");
        }
      } finally {
        out("middle");
      }
    } finally {
      out("outer");
    }
  }
  const it = g();
  it.next();
  out(r(it.return("R")));
});
test("throw() lands in the catch around the yield", (out) => {
  function* g() {
    while (true) {
      try {
        const v = yield "ready";
        out(`got ${v}`);
      } catch (e) {
        out(`caught ${e}`);
        yield `recovered from ${e}`;
      }
    }
  }
  const it = g();
  it.next();
  out(r(it.next("value")));
  out(r(it.throw("E1")));
  out(r(it.next()));
  out(r(it.throw("E2")));
});
test("throw() with only a finally passes through it", (out) => {
  function* g() {
    try {
      yield 1;
    } finally {
      out("finally on the way out");
    }
  }
  const it = g();
  it.next();
  out(attempt(() => r(it.throw("E"))));
  out(r(it.next()));
});
test("throw() at a yield inside a catch block", (out) => {
  function* g() {
    try {
      throw "first";
    } catch (e) {
      try {
        yield `in catch with ${e}`;
      } catch (e2) {
        out(`inner catch got ${e2}`);
      }
    }
    yield "after";
  }
  const it = g();
  out(r(it.next()));
  out(r(it.throw("second")));
});
test("return() while yielding from a finally (return pending), then throw()", (out) => {
  function* g() {
    try {
      yield 1;
    } finally {
      try {
        yield "cleanup step";
      } catch (e) {
        out(`finally's catch: ${e}`);
      }
    }
  }
  const it = g();
  it.next();
  out(r(it.return("R")));
  out(r(it.throw("during cleanup")));
});
test("yield in a loop with break/continue inside try/finally", (out) => {
  function* g() {
    for (let i = 0; i < 5; i++) {
      try {
        if (i === 1) continue;
        if (i === 3) break;
        yield i;
      } finally {
        out(`finally ${i}`);
      }
    }
    return "loop done";
  }
  out([...g()].join(","));
});
test("a for-of inside a generator is closed when the generator is returned", (out) => {
  const inner = {
    [Symbol.iterator]() {
      return this;
    },
    next() {
      return { value: "x", done: false };
    },
    return() {
      out("inner iterator closed");
      return {};
    },
  };
  function* g() {
    for (const v of inner) yield v;
  }
  const it = g();
  it.next();
  out(r(it.return("R")));
});
test("consumers close generators: break, spread of a partial, destructuring", (out) => {
  function* g(name) {
    try {
      yield 1;
      yield 2;
      yield 3;
    } finally {
      out(`${name} closed`);
    }
  }
  for (const v of g("for-of break")) if (v === 2) break;
  const [a] = g("destructuring");
  try {
    for (const v of g("for-of throw")) throw `thrown at ${v}`;
  } catch (e) {
    out(e);
  }
  out(`${[...g("spread (runs out, finally on its own)")]}`);
});
test("closing a generator that never started doesn't run its body", (out) => {
  function* g() {
    out("body (not reached)");
    try {
      yield 1;
    } finally {
      out("finally (not reached)");
    }
  }
  const it = g();
  out(r(it.return("R")));
});
test("variables changed between yields are seen by catch and finally", (out) => {
  function* g() {
    let state = "start";
    try {
      state = "first";
      yield 1;
      state = "second";
      yield 2;
      state = "third";
    } catch (e) {
      out(`catch sees ${state}`);
    } finally {
      out(`finally sees ${state}`);
    }
  }
  const it = g();
  it.next();
  it.next();
  out(r(it.throw("E")));
});

for (const [name, f] of tests) {
  const lines = [];
  try {
    f((s) => lines.push(s));
  } catch (e) {
    lines.push(`escaped: ${e}`);
  }
  print(`${name}:`);
  for (const l of lines) print(`  ${l}`);
}
