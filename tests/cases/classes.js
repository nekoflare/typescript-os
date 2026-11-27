import { print } from "jsos:intrinsics";

// A class with a constructor, methods, an accessor pair and static members.
class Point {
  constructor(x, y = 0) {
    this.x = x;
    this.y = y;
  }
  norm2() {
    return this.x * this.x + this.y * this.y;
  }
  get sum() {
    return this.x + this.y;
  }
  set sum(v) {
    this.x = v - this.y;
  }
  toString() {
    return `(${this.x}, ${this.y})`;
  }
  static origin() {
    return new Point(0);
  }
}

const p = new Point(3, 4);
print(p.norm2());
print(p.sum);
p.sum = 10;
print(`${p}`);
print(`${Point.origin()}`);
print(p instanceof Point);
print(Object.getPrototypeOf(p) === Point.prototype);
print(Point.prototype.constructor === Point);
print(typeof Point);
print(Point.name + " " + Point.length);

// Methods, accessors and `constructor` are not enumerable; fields are.
print(Object.keys(Point.prototype).length);
for (const k in p) print("own key " + k);

// Fields: initialised in order before the constructor body, with `this`.
let made = 0;
class Counter {
  id = ++made;
  count = 0;
  step;
  label = `counter ${this.id}`;
  bump = () => {
    this.count += this.step ?? 1;
    return this;
  };
  static instances = 0;
  static kind = "Counter";
  constructor(step) {
    this.step = step;
    Counter.instances++;
  }
}
const c1 = new Counter();
const c2 = new Counter(5);
c1.bump().bump();
const bump = c2.bump;
bump();
print(`${c1.label}: ${c1.count}, ${c2.label}: ${c2.count}`);
print(`${Counter.kind} x${Counter.instances}`);
print(Object.keys(c2).join(","));
print(c1.bump.name);

// Class expressions, named and anonymous; the inner name is the class.
const Anon = class {};
print(Anon.name);
const Named = class Inner {
  who() {
    return Inner.name;
  }
};
print(new Named().who());

// Computed method names, numeric keys and a class without a constructor.
const m = "dyn";
class Keys {
  [m + "amic"]() {
    return "computed";
  }
  42() {
    return "numeric";
  }
  "quoted key"() {
    return "string";
  }
}
const k = new Keys();
print(k.dynamic() + " " + k[42]() + " " + k["quoted key"]());
print(Keys.length);

// Classes in functions capture variables; each evaluation is a new class.
function makeClass(tag) {
  return class {
    tag = tag;
    hello() {
      return "hello from " + this.tag;
    }
  };
}
const A = makeClass("a");
const B = makeClass("b");
print(new A().hello() + ", " + new B().hello() + ", " + (A === B));

// A constructor that returns an object replaces `this`.
class Factory {
  constructor() {
    return { made: "elsewhere" };
  }
}
print(new Factory().made);

// Class declarations in blocks are block-scoped.
{
  class Local {
    static hi() {
      return "local";
    }
  }
  print(Local.hi());
}
print(typeof Local);

// toString gives the class source.
class Tiny {}
print(Tiny.toString());
print(String(Tiny.prototype.constructor === Tiny));
