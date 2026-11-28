import { print } from "jsos:intrinsics";

const show = (...values) => print(values.map(String).join(" "));

// extends, super() and super.x, with instance and static members.
class Animal {
  legs = 4;
  constructor(name) {
    this.name = name;
  }
  speak() {
    return `${this.name} makes a sound`;
  }
  get kind() {
    return "animal";
  }
  static create(name) {
    return new this(name);
  }
  static describe() {
    return "Animals";
  }
}

class Dog extends Animal {
  tricks = [];
  constructor(name, breed) {
    super(name);
    this.breed = breed;
  }
  speak() {
    return `${super.speak()}: woof (${this.breed}, ${this.legs} legs)`;
  }
  get kind() {
    return `dog, an ${super.kind}`;
  }
  static describe() {
    return `${super.describe()} > Dogs`;
  }
}

const d = new Dog("Rex", "collie");
show(d.speak());
show(d.kind);
show(Dog.describe());
show(d instanceof Dog, d instanceof Animal, d.constructor === Dog);
show(Object.getPrototypeOf(Dog) === Animal, Object.getPrototypeOf(Dog.prototype) === Animal.prototype);
show(Object.keys(d).join());

// A default derived constructor passes all arguments on; static methods are inherited.
class Puppy extends Dog {}
const p = Puppy.create("Bit");
show(p.name, p.breed, p instanceof Puppy, p.speak());
const q = new Puppy("Ace", "pug");
show(q.speak());

// Fields of a derived class are defined when super() returns.
class Base {
  constructor() {
    show("Base sees", this.extra);
  }
}
class Derived extends Base {
  extra = "field";
  constructor() {
    super();
    show("Derived sees", this.extra);
  }
}
new Derived();

// super() from an arrow function, and `this` in arrows after it.
class Lazy extends Base {
  constructor(early) {
    const init = () => super();
    const get = () => this.v;
    init();
    this.v = early;
    show("lazy", get());
  }
}
new Lazy(7);

// Errors.
function report(f) {
  try {
    f();
  } catch (e) {
    show(e.name + ": " + e.message);
  }
}
report(() => {
  class NoSuper extends Base {
    constructor() {}
  }
  new NoSuper();
});
report(() => {
  class Early extends Base {
    constructor() {
      this.x = 1;
      super();
    }
  }
  new Early();
});
report(() => {
  class Twice extends Base {
    constructor() {
      super();
      super();
    }
  }
  new Twice();
});
report(() => {
  class BadReturn extends Base {
    constructor() {
      super();
      return 1;
    }
  }
  new BadReturn();
});
report(() => {
  class Bad extends 5 {}
});
report(() => {
  function F() {}
  F.prototype = 3;
  class Bad extends F {}
});
report(() => {
  class FromNull extends null {}
  new FromNull();
});
report(() => {
  class Named extends Base {}
  Object.setPrototypeOf(Named, null);
  new Named();
});

// A derived constructor returning an object; extends null with its own object.
class Swap extends Base {
  constructor() {
    return { swapped: true };
  }
}
show(new Swap().swapped);
class Bare extends null {
  constructor() {
    return Object.create(Bare.prototype);
  }
  hi() {
    return "bare";
  }
}
show(new Bare().hi(), Object.getPrototypeOf(Bare.prototype));

// Subclassing built-ins: the object gets the subclass's prototype.
class AppError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "AppError";
    this.code = code;
  }
  describe() {
    return `${this.name}(${this.code}): ${this.message}`;
  }
}
const e = new AppError("disk full", 28);
show(e.describe(), e instanceof AppError, e instanceof Error, `${e}`);
try {
  throw new AppError("boom", 1);
} catch (err) {
  show(err.describe());
}
class Registry extends Map {
  register(k, v) {
    return this.set(k, v);
  }
}
const r = new Registry();
r.register("a", 1).register("b", 2);
show(r.size, r.get("b"), r instanceof Map, [...r.keys()].join());

// Class expressions, with a computed parent.
const Mixed = class extends (Math.random() < 2 ? Animal : Object) {
  speak() {
    return "mixed " + super.speak();
  }
};
show(new Mixed("M").speak(), Mixed.name);
// Bound functions are constructors but have no prototype property.
report(() => {
  class FromBound extends Animal.bind(null) {}
});

// super[k] with a computed key, and super in field initialisers and arrows.
class Keys extends Animal {
  label = super.kind + "!";
  speak() {
    const k = "speak";
    const f = () => super[k]();
    return f() + " / " + this.label;
  }
}
show(new Keys("K").speak());

// Object and Array as parents.
class Plain extends Object {
  m() {
    return "plain";
  }
}
show(new Plain().m(), new Plain() instanceof Plain, new Object() instanceof Object);
class List extends Array {
  sum() {
    return this.reduce((a, b) => a + b, 0);
  }
}
const list = new List(1, 2, 3);
list.push(4);
show(list.sum(), list.length, list instanceof List, Array.isArray(list));
