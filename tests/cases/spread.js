import { print } from "jsos:intrinsics";

// Spread in array literals.
const a = [1, 2];
print([...a, 3, ...a].join(","));
print([...[]].length);
print([0, ...a, , 5].length);
print([..."héllo"].join("|"));
print([..."😀x"].length);
print([...new Set([3, 3, 4])].join(","));
print([...new Map([["k", "v"]])][0].join("="));
print([...new Map([["k", "v"]]).keys()].join(""));
const copy = [...a];
copy.push(9);
print(a.length + " " + copy.length);
const holes = [...[1, , 3]];
print(holes.length + " " + (1 in holes) + " " + holes[1]);

// Spread arguments.
function sum(...xs) {
  return xs.reduce((s, x) => s + x, 0);
}
function count() {
  return arguments.length;
}
print(sum(...a));
print(sum(1, ...a, 10, ...[100]));
print(count(...[]));
print(count(...[undefined, undefined]));
print(Math.max(...[3, 9, 2]));
print(String.prototype.concat.call("a", ..."bc"));

// Method calls keep `this`.
const o = {
  base: 100,
  add(...xs) {
    return this.base + sum(...xs);
  },
};
print(o.add(...[1, 2]));
print(o["add"](...a));

// new with spread.
function Point(x, y) {
  this.x = x;
  this.y = y;
}
const p = new Point(...[3, 4]);
print(p.x + "," + p.y + " " + (p instanceof Point));
class Box {
  constructor(...items) {
    this.items = items;
  }
}
print(new Box(...a, "z").items.join(""));
const d = new Map(...[[["only", 1]]]);
print(d.get("only"));

// Evaluation order: left to right, the spread's iteration in its place.
const order = [];
const it = {
  [Symbol.iterator]() {
    order.push("iterate");
    return [1, 2][Symbol.iterator]();
  },
};
function note(x) {
  order.push("arg " + x);
  return x;
}
sum(note(0), ...it, note(3));
print(order.join(", "));

// An intrinsic called with spread goes through its function value.
print(...["print with spread"]);

// Errors.
function attempt(label, f) {
  try {
    f();
  } catch (e) {
    print(label + ": " + e.name + ": " + e.message);
  }
}
const obj = {};
attempt("array spread", () => [...obj]);
attempt("call spread", () => sum(...obj));
attempt("new spread", () => new Point(...obj));
attempt("not callable", () => obj.missing(...a));
