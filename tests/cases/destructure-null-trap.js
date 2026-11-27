import { print } from "jsos:intrinsics";
// expect-trap TypeError: Cannot destructure 'null' as it is null.

function f({ a }) {
  return a;
}
print(f({ a: "ok" }));
print(f(null));
