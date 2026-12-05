import { print } from "jsos:intrinsics";
const p = (...xs) => print(xs.join(" "));

// Which iterators a throw closes on its way out of for...of loops, and when.
function iter(name, n, { throwAt = -1, returnThrows = false } = {}) {
  let i = 0;
  return {
    [Symbol.iterator]() { return this; },
    next() {
      if (i === throwAt) throw new Error(`${name}.next threw`);
      return i < n ? { value: i++, done: false } : { value: undefined, done: true };
    },
    return() {
      p(`  ${name} closed at ${i}`);
      if (returnThrows) throw new Error(`${name}.return threw`);
      return {};
    },
  };
}
const attempt = (title, f) => {
  p(title);
  try { p("  result", f()); } catch (e) { p("  caught", e.message); }
};

attempt("body throws", () => { for (const x of iter("a", 5)) if (x === 2) throw new Error("body threw"); });
attempt("caught in the body", () => {
  let n = 0;
  for (const x of iter("a", 3)) { try { throw new Error("inner"); } catch { n += x; } }
  return n;
});
attempt("nested, caught between", () => {
  let log = [];
  for (const x of iter("outer", 2)) {
    try { for (const y of iter("inner", 3)) if (y === 1) throw new Error("deep"); } catch (e) { log.push(x + e.message); }
  }
  return log.join();
});
attempt("nested, caught outside", () => { for (const x of iter("o", 2)) for (const y of iter("i", 2)) throw new Error("both"); });
attempt("next throws", () => { for (const x of iter("a", 5, { throwAt: 2 })) {} });
attempt("return throws too", () => { for (const x of iter("a", 5, { returnThrows: true })) throw new Error("first"); });
attempt("break and return", () => {
  for (const x of iter("b", 5)) if (x === 1) break;
  return (() => { for (const x of iter("r", 5)) if (x === 3) return x; })();
});
attempt("labelled", () => {
  let n = 0;
  outer: for (const x of iter("o", 3)) for (const y of iter("i", 3)) { n++; if (y === 1) continue outer; }
  done: for (const x of iter("o2", 3)) for (const y of iter("i2", 3)) if (x + y === 2) break done;
  return n;
});
const thrower = (v) => { if (v === 1) throw new Error("callee threw"); return v; };
attempt("callee throws", () => { let s = 0; for (const x of iter("a", 4)) s += thrower(x); return s; });
attempt("array, plain", () => { let s = 0; for (const x of [1, 2, 3]) { if (x === 2) throw new Error("array body"); s += x; } return s; });
const ArrayIterator = Object.getPrototypeOf([][Symbol.iterator]());
ArrayIterator.return = function () { p("  array iterator closed"); return {}; };
attempt("array, with a return", () => { for (const x of [1, 2, 3]) if (x === 2) throw new Error("array body"); });
attempt("array, caught inside", () => { let s = 0; for (const x of [1, 2, 3]) { try { if (x === 2) throw 0; } catch { s += 10; } s += x; } return s; });
delete ArrayIterator.return;
attempt("generator", () => {
  function* g() { try { yield 1; yield 2; } finally { p("  generator finally"); } }
  for (const x of g()) throw new Error("gen body");
});
