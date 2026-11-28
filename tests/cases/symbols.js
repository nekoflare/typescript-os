import { print } from "jsos:intrinsics";

// Symbols are unique primitives.
const a = Symbol("tag");
const b = Symbol("tag");
const anon = Symbol();
print(typeof a);
print(a === a);
print(a === b);
print(a == b);
print(a.toString());
print(String(anon));
print(a.description);
print(anon.description);
print(String(Symbol(42)));
print(Symbol.prototype.toString.call(a));
print(a.valueOf() === a);
print(!!a);

// The registry.
const r1 = Symbol.for("app.key");
const r2 = Symbol.for("app.key");
print(r1 === r2);
print(Symbol.keyFor(r1));
print(Symbol.keyFor(a));
print(r1 === Symbol("app.key"));

// Well-known symbols.
print(typeof Symbol.iterator);
print(String(Symbol.iterator));
print(Symbol.iterator.description);
print(Symbol.iterator === Symbol.iterator);
print(String(Symbol.toPrimitive) + " " + String(Symbol.toStringTag) + " " + String(Symbol.hasInstance));

// As property keys: distinct from strings with the same text.
const o = { [a]: 1, tag: 2 };
o[b] = 3;
print(o[a] + " " + o[b] + " " + o.tag + " " + o["Symbol(tag)"]);
print(a in o);
print(o.hasOwnProperty(b));
print(Object.keys(o).join(","));
const syms = Object.getOwnPropertySymbols(o);
print(syms.length + " " + (syms[0] === a) + " " + (syms[1] === b));
for (const k in o) print("for-in: " + k);
print(delete o[a]);
print(a in o);
print(Object.getOwnPropertySymbols(o).length);

// Copied by Object.assign and spread.
const copy = Object.assign({}, { [r1]: "assigned" });
print(copy[r1]);
const spread = { ...{ [r2]: "spread" } };
print(spread[r1]);

// Symbol-keyed methods and getters.
const counter = {
  n: 0,
  [Symbol.for("inc")]() {
    return ++this.n;
  },
  get [anon]() {
    return "getter";
  },
};
counter[Symbol.for("inc")]();
print(counter[Symbol.for("inc")]());
print(counter[anon]);

// Map keys and Set members by identity.
const m = new Map([
  [a, "a"],
  [b, "b"],
]);
print(m.get(a) + m.get(b) + m.size);

// What isn't allowed.
function attempt(label, f) {
  try {
    print(label + ": " + f());
  } catch (e) {
    print(label + ": " + e.name + ": " + e.message);
  }
}
attempt("new Symbol", () => new Symbol());
attempt("concat", () => "x" + a);
attempt("template", () => `${a}`);
attempt("number", () => +a);
attempt("arith", () => a * 2);
attempt("keyFor", () => Symbol.keyFor("x"));
attempt("toString on string", () => Symbol.prototype.toString.call("x"));
attempt("property on symbol", () => a.description.length);
attempt("relational", () => a < 1);
attempt("loose equality", () => a == "Symbol(tag)");
