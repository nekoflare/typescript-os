// expect-trap Uncaught (in promise) first
// With several unhandled rejections, the first one reported is the oldest.
import { print } from "jsos:intrinsics";
Promise.reject("first");
Promise.reject("second");
Promise.reject("third").catch(() => print("third handled"));
