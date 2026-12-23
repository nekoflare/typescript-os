// import() of modules of the program: evaluated once, when first asked for,
// in a job of its own, imports first; what it gives; and where it may be.
import { print } from "jsos:intrinsics";
import { log, seen } from "./log.js";
import "./static.js";

log("main starts");
const first = import("./lazy.js");
log("import() returned");
print(first instanceof Promise);

await_all();
async function await_all() {
  const lazy = await first;
  print(`${lazy.name} ${lazy.twice(4)} ${lazy.count}`);
  lazy.bump();
  print(lazy.count);
  const again = await import("./lazy.js");
  print(again === lazy);
  // A module that was imported statically is there already.
  const st = await import("./static.js");
  print(st.value);
  // From another directory, by another path, the same object.
  const { load, viaSelf } = await import("./lib/deeper.js");
  print((await load()) === lazy);
  print((await viaSelf()).marker);
  // Several at once: each once, in the order asked for.
  const many = await Promise.all([import("./one.js"), import("./two.js"), import("./one.js")]);
  print(many.map((m) => m.id).join());
  print(many[0] === many[2]);
  // Not a literal, but a constant template.
  print((await import(`./one.js`)).id);
  // Import cycles, one entered by import().
  const a = await import("./cycle-a.js");
  print(a.total() + " " + a.early);
  const b = await import("./cycle-b.js");
  print(b.fromA() + " " + (await b.aAgain()).total());
  // The entry itself.
  const me = await import("./main.js");
  print(me.exported + " " + Object.keys(me).join());
  // Exports that are a thenable make the promise what it resolves to.
  print(await import("./thenable.js"));
  // Expressions, functions of every kind, classes and loops.
  const arrow = () => import("./one.js");
  const o = { async *each() { for (const m of [import("./one.js"), import("./two.js")]) yield (await m).id; } };
  for await (const id of o.each()) print(id);
  print((await arrow()).id);
  class C {
    module = import("./two.js");
    static async load() { return (await new C().module).id; }
  }
  print(await C.load());
  print(typeof import("./one.js") + " " + (void import("./one.js")));
  let n = 0;
  for (let i = 0; i < 100; i++) n += (await import("./two.js")).id.length;
  print(n);
  const { default: def, "a name": named } = await import("./named.js");
  print(def() + " " + named);
  // Something exported again, from where it is.
  const facade = await import("./facade.js");
  print(Object.keys(facade).join() + " " + facade.again + " " + facade.call(3) + " " + facade.count2);
  lazy.bump();
  print(facade.count2 + " " + lazy.count);
  facade.print("an intrinsic exported again");
  print(Object.keys(await import("./empty.js")).length);
  print(seen.join("\n"));
}

export const exported = "main's";
log("main ends");
