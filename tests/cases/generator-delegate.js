// yield*: delegation, with next/throw/return passed on.
import { print } from "jsos:intrinsics";

const r = (res) => (res && typeof res === "object" ? `{${String(res.value)}, ${res.done}}` : String(res));
const attempt = (f) => {
  try {
    return f();
  } catch (e) {
    return `threw ${e instanceof Error ? `${e.name}: ${e.message}` : e}`;
  }
};
const tests = [];
const test = (name, f) => tests.push([name, f]);

test("values, next arguments and the final value", (out) => {
  function* inner() {
    const a = yield "i1";
    out(`inner got ${a}`);
    const b = yield "i2";
    out(`inner got ${b}`);
    return "inner result";
  }
  function* outer() {
    const v = yield* inner();
    out(`yield* gave ${v}`);
    yield "o1";
  }
  const it = outer();
  out(`${r(it.next("x"))} ${r(it.next("A"))} ${r(it.next("B"))} ${r(it.next())}`);
});
test("the inner result objects come out as they are", (out) => {
  const results = [];
  const inner = {
    [Symbol.iterator]() {
      return this;
    },
    next(v) {
      const res = { value: `v${results.length}`, done: results.length >= 2, extra: "kept" };
      results.push(res);
      return res;
    },
  };
  function* outer() {
    yield* inner;
  }
  const it = outer();
  const first = it.next();
  out(`identical: ${first === results[0]}, extra: ${first.extra}`);
  out(`second identical: ${it.next() === results[1]}`);
  out(r(it.next()));
});
test("throw() goes to the inner iterator", (out) => {
  function* inner() {
    try {
      yield 1;
    } catch (e) {
      out(`inner caught ${e}`);
      yield "inner recovered";
    }
  }
  function* outer() {
    yield* inner();
    yield "outer continues";
  }
  const it = outer();
  it.next();
  out(r(it.throw("E")));
  out(r(it.next()));
});
test("throw() to an inner iterator without throw closes it and throws a TypeError", (out) => {
  const inner = {
    [Symbol.iterator]() {
      return this;
    },
    next() {
      return { value: "x", done: false };
    },
    return() {
      out("inner closed");
      return {};
    },
  };
  function* outer() {
    try {
      yield* inner;
    } catch (e) {
      out(`outer caught ${e.name}: ${e.message}`);
    }
  }
  const it = outer();
  it.next();
  out(r(it.throw("E")));
});
test("return() goes to the inner iterator, and returns from the outer", (out) => {
  function* inner() {
    try {
      yield 1;
    } finally {
      out("inner finally");
    }
  }
  function* outer() {
    try {
      yield* inner();
    } finally {
      out("outer finally");
    }
  }
  const it = outer();
  it.next();
  out(r(it.return("R")));
});
test("return() to an inner iterator without return", (out) => {
  const inner = {
    [Symbol.iterator]() {
      return this;
    },
    next() {
      return { value: "x", done: false };
    },
  };
  function* outer() {
    try {
      yield* inner;
    } finally {
      out("outer finally");
    }
  }
  const it = outer();
  it.next();
  out(r(it.return("R")));
});
test("an inner return() that isn't done keeps delegating", (out) => {
  let n = 0;
  const inner = {
    [Symbol.iterator]() {
      return this;
    },
    next() {
      return { value: `next ${n++}`, done: false };
    },
    return(v) {
      out(`inner return(${v})`);
      return { value: "not done yet", done: false };
    },
  };
  function* outer() {
    yield* inner;
  }
  const it = outer();
  it.next();
  out(r(it.return("R")));
  out(r(it.next()));
});
test("an inner generator returning during return()", (out) => {
  function* inner() {
    try {
      yield 1;
    } finally {
      return "inner's own return";
    }
  }
  function* outer() {
    const v = yield* inner();
    out(`not reached ${v}`);
  }
  const it = outer();
  it.next();
  out(r(it.return("R")));
});
test("any iterable", (out) => {
  function* outer() {
    yield* [1, 2];
    yield* "ab";
    yield* new Set(["s"]);
    yield* new Map([["k", "v"]]);
    yield* (function* () {
      yield "nested";
    })();
  }
  out([...outer()].map(String).join(" "));
});
test("deep delegation", (out) => {
  function* level(n) {
    if (n === 0) {
      const v = yield "bottom";
      return `bottom got ${v}`;
    }
    const v = yield* level(n - 1);
    return `${n}(${v})`;
  }
  const it = level(5);
  out(r(it.next()));
  out(r(it.next("X")));
});
test("delegating to a generator that is already running is an error", (out) => {
  let self;
  function* g() {
    yield* self;
  }
  self = g();
  out(attempt(() => r(self.next())));
});
test("errors", (out) => {
  function* bad(x) {
    yield* x;
  }
  out(attempt(() => r(bad(5).next())));
  out(attempt(() => r(bad(undefined).next())));
  out(attempt(() => r(bad({}).next())));
  const nonObject = { [Symbol.iterator]: () => ({ next: () => 1 }) };
  out(attempt(() => r(bad(nonObject).next())));
});
test("recursive tree walk", (out) => {
  const tree = { v: 1, kids: [{ v: 2, kids: [{ v: 3, kids: [] }] }, { v: 4, kids: [] }] };
  function* walk(node) {
    yield node.v;
    for (const k of node.kids) yield* walk(k);
  }
  out([...walk(tree)].join(" "));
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
