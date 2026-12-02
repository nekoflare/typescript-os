import { print } from "jsos:intrinsics";

const t = (f) => {
  try {
    print(f());
  } catch (e) {
    print(`${e.constructor.name}: ${e.message}`);
  }
};

// Private fields, methods and accessors, instance and static.
class Counter {
  #count = 0;
  #step;
  static #made = 0;
  constructor(step = 1) {
    this.#step = step;
    Counter.#made++;
  }
  #bump() {
    this.#count += this.#step;
    return this;
  }
  get #double() {
    return this.#count * 2;
  }
  set #value(v) {
    this.#count = v;
  }
  tick() {
    return this.#bump().#count;
  }
  get double() {
    return this.#double;
  }
  reset(v) {
    this.#value = v;
    return this.#count;
  }
  static get made() {
    return Counter.#made;
  }
  static #hidden() {
    return "static " + this.name;
  }
  static reveal() {
    return this.#hidden();
  }
  static has(o) {
    return [#count in o, #bump in o, #double in o, #made in o, #hidden in o];
  }
}

const c = new Counter(3);
print(c.tick());
print(c.tick());
print(c.double);
print(c.reset(10));
new Counter();
print(Counter.made);
print(Counter.reveal());
print(Counter.has(c).join());
print(Counter.has(Counter).join());
print(Counter.has({}).join());

// They aren't keys.
print(JSON.stringify(c));
print(Object.keys(c).length + " " + Object.getOwnPropertySymbols(c).length + " " + Object.getOwnPropertyNames(c).length);
print(JSON.stringify({ ...c }));

// Errors, with V8's messages.
class A {
  #x = 1;
  get #g() {
    return 1;
  }
  set #s(v) {}
  #m() {}
  static #sm() {}
  static get #sg() {
    return 2;
  }
  static run(o) {
    t(() => o.#x);
    t(() => {
      o.#x = 2;
    });
    t(() => o.#g);
    t(() => o.#m);
    t(() => o.#m());
    t(() => o.#x());
    t(() => {
      this.#m = 1;
    });
    t(() => this.#sm.name);
    t(() => o.#sm);
    t(() => new A().#s);
    t(() => {
      new A().#g = 1;
    });
    t(() => {
      A.#sm = 1;
    });
    t(() => A.#sg);
    t(() => {
      A.#sg = 1;
    });
    t(() => #x in 1);
    t(() => new A().#m.name);
    t(() => Object.getOwnPropertyDescriptor(A.prototype, "x"));
    t(() => null.#x);
    t(() => o?.#x);
    t(() => (void 0)?.#m());
    t(() => o?.#m());
    t(() => {
      const a = new A();
      [a.#x] = [5];
      ({ y: a.#x } = { y: 6 });
      a.#x += 1;
      a.#x++;
      a.#x ??= 0;
      a.#x ||= 0;
      return a.#x;
    });
  }
  static calls(o) {
    t(() => {
      o.#x();
    });
    t(() => {
      o.a.#x();
    });
  }
}
A.run({});
const a = new A();
a.a = a;
A.calls(a);

const B = class {
  #m() {}
  static t(o) {
    t(() => o.#m);
  }
};
B.t({});

// A class's private names are per evaluation.
const make = () =>
  class {
    #v = 1;
    static get(o) {
      return o.#v;
    }
  };
const K1 = make();
const K2 = make();
t(() => K1.get(new K1()));
t(() => K2.get(new K1()));

// Frozen and non-extensible objects still get fields: the return trick.
class Base {
  constructor(o) {
    return o;
  }
}
class Stamp extends Base {
  #stamp = "stamped";
  static read(o) {
    return o.#stamp;
  }
}
const frozen = Object.freeze({});
new Stamp(frozen);
print(Stamp.read(frozen));
t(() => new Stamp(frozen));
class Branded extends Base {
  #m() {}
}
const plain = {};
new Branded(plain);
t(() => new Branded(plain));

// Nested classes: an inner one's names shadow the outer's, and closures
// see the right ones.
class Outer {
  #x = "outer";
  #m() {
    return "outer m";
  }
  test() {
    const self = this;
    class Inner {
      #x = "inner";
      both(o) {
        return [this.#x, o.#m(), (() => self.#m())()];
      }
    }
    return new Inner().both(this);
  }
}
print(new Outer().test().join());

// Derived classes: fields after super().
class P {
  #p = "p";
  get p() {
    return this.#p;
  }
}
class Q extends P {
  #q = this.p + "q";
  get q() {
    return this.#q;
  }
}
print(new Q().q);

// Names of private methods and fields' functions.
class N {
  #f = () => {};
  #g() {}
  get #h() {
    return 0;
  }
  names() {
    return [this.#f.name, this.#g.name];
  }
}
print(new N().names().join());
