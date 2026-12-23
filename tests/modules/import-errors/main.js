// Errors of import(): what a module throws while it's evaluated, once, the
// same each time; what depends on it; and import()'s arguments.
import { print } from "jsos:intrinsics";
import { log } from "./log.js";

const caught = async (name, f) => {
  try {
    const v = await f();
    print(name + " gives " + typeof v);
    return v;
  } catch (e) {
    print(name + " rejects: " + e);
    return e;
  }
};

async function main() {
  const first = await caught("throws", () => import("./throws.js"));
  const second = await caught("again", () => import("./throws.js"));
  print(first === second);
  // Its imports ran, once, and are fine.
  print((await import("./fine.js")).value);
  // What imports it gets its error, without being evaluated.
  const third = await caught("an importer", () => import("./importer.js"));
  print(first === third);
  const fourth = await caught("the importer again", () => import("./importer.js"));
  print(first === fourth);
  // A cycle: the error of any is that of all.
  const x = await caught("cycle x", () => import("./cycle-x.js"));
  const y = await caught("cycle y", () => import("./cycle-y.js"));
  const z = await caught("cycle z", () => import("./cycle-z.js"));
  print(x === y && y === z);
  print((await import("./leaf.js")).leaf);
  // Anything can be thrown.
  print((await caught("undefined thrown", () => import("./throws-undefined.js"))) === undefined);
  await caught("undefined thrown again", () => import("./throws-undefined.js"));
  // A `then` that throws.
  await caught("then", () => import("./then-throws.js"));
  // import()'s arguments.
  await caught("a symbol", () => import(Symbol("x")));
  await caught("toString throws", () => import({ toString() { throw new RangeError("no string"); } }));
  await caught("options undefined", () => import("./fine.js", undefined));
  await caught("options {}", () => import("./fine.js", {}));
  await caught("options null", () => import("./fine.js", null));
  await caught("options 1", () => import("./fine.js", 1));
  await caught("with undefined", () => import("./fine.js", { with: undefined }));
  await caught("with {}", () => import("./fine.js", { with: {} }));
  await caught("with 1", () => import("./fine.js", { with: 1 }));
  await caught("with a number", () => import("./fine.js", { with: { type: 1 } }));
  await caught("with a getter", () => import("./fine.js", { get with() { throw new RangeError("got"); } }));
  // Evaluating the arguments throws at once; what's wrong with them doesn't.
  try {
    import((() => { throw new Error("at once"); })());
  } catch (e) {
    print("caught " + e);
  }
  const p = import((log("specifier"), { toString() { log("toString"); throw 1; } }), log("options"));
  log("returned");
  await p.catch((e) => log("rejected " + e));
  print(log.all.join());
}
main();
