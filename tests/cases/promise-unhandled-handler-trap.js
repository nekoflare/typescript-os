// expect-trap Uncaught (in promise) TypeError: Cannot read properties of undefined (reading 'x')
// A throw in a handler rejects the promise then() returned.
import { print } from "jsos:intrinsics";
Promise.resolve().then(() => {
  print("handler runs");
  const o = undefined;
  return o.x;
});
