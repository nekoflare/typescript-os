import { print } from "jsos:intrinsics";

// `this` is the object a method was called on.
const point = {
  x: 3,
  y: 4,
  length() { return Math2.sqrt(this.x * this.x + this.y * this.y); },
  scale(k) { this.x *= k; this.y *= k; return this; },
};
const Math2 = { sqrt(v) { let r = v; for (let i = 0; i < 30; i++) r = (r + v / r) / 2; return r; } };
print(point.length());
print(point.scale(2).length());

// A detached method gets `this` undefined (strict mode).
function who() { return this === undefined ? "undefined" : this.name; }
print(who());
print(who.call({ name: "call" }));
print(who.apply({ name: "apply" }, []));
const bound = who.bind({ name: "bound" });
print(bound() + " " + bound.name + " " + bound.length);
function add3(a, b, c) { return a + b + c; }
const add1 = add3.bind(null, 1);
print(add1(2, 3) + " " + add1.length);
print(add3.apply(null, [1, 2, 3]));

// Constructors and prototypes.
function Point(x, y) {
  this.x = x;
  this.y = y;
}
Point.prototype.toString = function () { return `(${this.x}, ${this.y})`; };
Point.prototype.plus = function (o) { return new Point(this.x + o.x, this.y + o.y); };
const p = new Point(1, 2).plus(new Point(10, 20));
print(p);
print(p instanceof Point);
print({} instanceof Point);
print(p.constructor === Point);
print(Object.getPrototypeOf(p) === Point.prototype);
print(Object.keys(p).join(","));
print(p.hasOwnProperty("x") + " " + p.hasOwnProperty("plus") + " " + ("plus" in p));

// A constructor returning an object replaces `this`.
function Factory() { this.lost = true; return { made: "here" }; }
print(new Factory().made + " " + new Factory().lost);

// User-defined valueOf/toString drive conversions.
const money = { cents: 250, valueOf() { return this.cents / 100; }, toString() { return "$" + this.valueOf(); } };
print(money + 1);
print(`${money}`);
print(money > 2);
print(String(money));

// Object.create and inheritance chains.
const base = { greet() { return "hi from " + this.name; } };
const child = Object.create(base);
child.name = "child";
print(child.greet());
const bare = Object.create(null);
bare.k = 1;
print(Object.keys(bare));

// Getters and setters in object literals.
const temp = {
  celsius: 20,
  get fahrenheit() { return this.celsius * 9 / 5 + 32; },
  set fahrenheit(f) { this.celsius = (f - 32) * 5 / 9; },
};
print(temp.fahrenheit);
temp.fahrenheit = 212;
print(temp.celsius);
print(Object.keys(temp).join(","));

// delete
const d = { a: 1, b: 2, c: 3 };
print(delete d.b);
print(Object.keys(d).join(",") + " " + ("b" in d) + " " + d.b);
const arr = [1, 2, 3];
delete arr[1];
print(arr.length + " " + (1 in arr) + " " + arr);

// Functions are objects with properties.
function tagged() {}
tagged.label = "fn";
print(tagged.label + " " + Object.keys(tagged));
print(typeof Function.prototype + " " + (tagged instanceof Function) + " " + (tagged instanceof Object));

// Built-in toString and friends.
print(Object.prototype.toString.call([]) + " " + Object.prototype.toString.call(null) + " " + Object.prototype.toString.call(tagged));
print(String(function named(a, b) { return a + b; }));
print(String([].push));
print((255).toString(16) + " " + (-255).toString(2) + " " + (3.5).toString() + " " + true.toString());
