// import() in a program of one module: there's nothing it could give, so it
// rejects (in node with another message; tests/modules/import-* have what
// there is of a program of several), but it's an expression like any other.
import { print } from "jsos:intrinsics";

const order = [];
async function attempt(name, f) {
  try {
    await f();
    print(name + " resolved");
  } catch (e) {
    print(name + " " + (e instanceof Error) + " " + String(e.message).slice(0, 11));
  }
}
const said = (s) => (order.push(s), s);
async function main() {
  await attempt("package", () => import("no-such-package"));
  await attempt("computed", () => import(said("no-") + said("package")));
  await attempt("symbol", () => import(Symbol.iterator));
  await attempt("options", () => import("no-package", 1));
  const p = import({ toString: () => said("specifier") }, void said("options"));
  said("after");
  await attempt("object", () => p);
  const many = [];
  for (let i = 0; i < 100; i++) many.push(import(`no-package-${i % 3}`));
  print((await Promise.allSettled(many)).every((r) => r.status === "rejected"));
  print(order.join());
  // One that throws where it is, before there's a promise.
  try {
    import(order.missing.property);
  } catch (e) {
    print(e.name);
  }
}
main();
