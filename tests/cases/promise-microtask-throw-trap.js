// expect-trap Uncaught boom
// A microtask that throws is an uncaught exception: the program ends there,
// and later microtasks don't run.
import { print } from "jsos:intrinsics";
queueMicrotask(() => print("before"));
queueMicrotask(() => {
  throw "boom";
});
queueMicrotask(() => print("after (not printed)"));
Promise.resolve().then(() => print("promise job after (not printed)"));
print("end of script");
