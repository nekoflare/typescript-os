// A module's namespace object: its keys, attributes, and what every
// operation on it does, with V8's messages.
import { print } from "jsos:intrinsics";

function show(v) {
  if (typeof v === "symbol") return v.toString();
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}
function t(name, f) {
  try {
    print(name + ": " + show(f()));
  } catch (e) {
    print(name + " throws " + e);
  }
}

async function main() {
  const ns = await import("./m.js");
  const tag = Symbol.toStringTag;
  t("ownKeys", () => Reflect.ownKeys(ns).map(String));
  t("keys", () => Object.keys(ns));
  t("values", () => Object.values(ns).map(String));
  t("for in", () => {
    const out = [];
    for (const k in ns) out.push(k);
    return out;
  });
  t("prototype", () => Object.getPrototypeOf(ns));
  t("isExtensible", () => Object.isExtensible(ns));
  t("isSealed", () => Object.isSealed(ns));
  t("isFrozen", () => Object.isFrozen(ns));
  t("freeze", () => Object.freeze(ns) === ns);
  t("seal", () => Object.seal(ns) === ns);
  t("preventExtensions", () => Object.preventExtensions(ns) === ns);
  t("descriptor", () => Object.getOwnPropertyDescriptor(ns, "a"));
  t("descriptor of the tag", () => Object.getOwnPropertyDescriptor(ns, tag));
  t("no descriptor", () => Object.getOwnPropertyDescriptor(ns, "q"));
  t("set", () => { ns.a = 1; });
  t("set a new one", () => { ns.q = 1; });
  t("set the tag", () => { ns[tag] = 1; });
  t("set an index", () => { ns[5] = 1; });
  t("Reflect.set", () => Reflect.set(ns, "a", 2));
  t("Reflect.set a new one", () => Reflect.set(ns, "q", 2));
  t("delete", () => delete ns.a);
  t("delete nothing", () => delete ns.q);
  t("delete the tag", () => delete ns[tag]);
  t("deleteProperty", () => Reflect.deleteProperty(ns, "a"));
  t("deleteProperty nothing", () => Reflect.deleteProperty(ns, "q"));
  t("define the same", () => Object.defineProperty(ns, "a", { value: 2 }) === ns);
  t("define all the same", () => Object.defineProperty(ns, "a", { value: 2, writable: true, enumerable: true, configurable: false }) === ns);
  t("define nothing", () => Object.defineProperty(ns, "a", {}) === ns);
  t("define NaN", () => Object.defineProperty(ns, "n", { value: NaN }) === ns);
  t("define another value", () => Object.defineProperty(ns, "a", { value: 3 }));
  t("define read-only", () => Object.defineProperty(ns, "a", { writable: false }));
  t("define not enumerable", () => Object.defineProperty(ns, "a", { enumerable: false }));
  t("define configurable", () => Object.defineProperty(ns, "a", { configurable: true }));
  t("define an accessor", () => Object.defineProperty(ns, "a", { get() {} }));
  t("define a new one", () => Object.defineProperty(ns, "q", { value: 3 }));
  t("define the tag", () => Object.defineProperty(ns, tag, { value: "Module" }) === ns);
  t("define another tag", () => Object.defineProperty(ns, tag, { value: "x" }));
  t("Reflect.defineProperty", () => Reflect.defineProperty(ns, "a", { value: 3 }));
  t("Reflect.defineProperty the same", () => Reflect.defineProperty(ns, "a", { value: 2 }));
  t("Reflect.defineProperty a new one", () => Reflect.defineProperty(ns, "q", { value: 3 }));
  t("setPrototypeOf null", () => Object.setPrototypeOf(ns, null) === ns);
  t("setPrototypeOf", () => Object.setPrototypeOf(ns, {}));
  t("toString", () => Object.prototype.toString.call(ns));
  t("String", () => String(ns));
  t("typeof", () => typeof ns);
  t("call a missing one", () => ns.nope());
  t("call a number", () => ns.a());
  t("read of a missing one", () => ns.nope.x);
  t("index", () => ns[10] + ns["2"]);
  t("no index", () => ns[3]);
  t("in", () => "a" in ns && 10 in ns && tag in ns && !("q" in ns));
  t("hasOwn", () => Object.hasOwn(ns, "a") && !Object.hasOwn(ns, "q"));
  t("a symbol it lacks", () => ns[Symbol.iterator]);
  t("JSON", () => ns);
  t("spread", () => Object.keys({ ...ns }));
  t("Object.assign", () => Object.assign({}, ns));
  t("Object.assign to it", () => Object.assign(ns, { a: 1 }));
  t("rest", () => {
    const { a, ...rest } = ns;
    return [a, Object.keys(rest)];
  });
  // What inherits from one.
  const o = Object.create(ns);
  t("inherited", () => o.a);
  t("inherited in", () => "a" in o);
  t("inherited set", () => { o.a = 1; });
  t("inherited set of a new one", () => { o.q = 1; });
  t("inherited Reflect.set", () => Reflect.set(o, "q", 1));
  // Its bindings are live, also where the same place in the code reads them.
  const reads = [];
  for (let i = 0; i < 4; i++) {
    reads.push(ns.b, o.b, ns["b"]);
    ns.bump();
  }
  t("live", () => reads);
  // Kept by the namespace, and it by its module, through collections.
  for (let i = 0; i < 200000; i++) reads[i % 10] = { i };
  t("later", () => ns.later === undefined);
  ns.setLater({ deep: ["value"] });
  for (let i = 0; i < 200000; i++) reads[i % 10] = { i };
  t("later set", () => ns.later);
  print((await import("./m.js")) === ns);
}
main();
