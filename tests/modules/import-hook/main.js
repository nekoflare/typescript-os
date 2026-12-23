// import() of what isn't a module of the program by its name: the program's
// hook says which it is (node-intrinsics.mjs has node do as the runtime).
import { print, setImportHook } from "jsos:intrinsics";

const attempt = async (name, f) => {
  try {
    const m = await f();
    print(name + " gives " + m.id);
    return m;
  } catch (e) {
    print(name + " rejects: " + e + ("cause" in e ? ", because of " + e.cause : ""));
  }
};
const name = (s) => s;

async function main() {
  await attempt("no hook", () => import("a package"));
  await attempt("no hook, not a literal", () => import(name("other")));
  await attempt("no such file", () => import("./nope.js"));
  const asked = [];
  setImportHook((specifier) => {
    asked.push(specifier);
    if (specifier === "throw") throw new RangeError("hook's");
    if (specifier === "number") return 1;
    if (specifier === "nothing") return;
    if (specifier === "no module") return "found/nope";
    return "found/" + specifier.slice(1);
  });
  const x = await attempt("x", () => import("/x"));
  const again = await attempt("x again", () => import(name("/x")));
  print(x === again);
  print(x === (await import("./found/x.js")));
  await attempt("y", () => import({ toString: () => "/y" }));
  for (const s of ["throw", "number", "nothing", "no module", ""]) await attempt(s, () => import(s));
  print(asked.join());
  setImportHook(undefined);
  await attempt("the hook gone", () => import("nothing now"));
}
main();
