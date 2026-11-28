// expect-trap Uncaught RangeError: from catch
import { print } from "jsos:intrinsics";

try {
  throw new TypeError("first");
} catch (e) {
  print("caught " + e.message);
  throw new RangeError("from catch");
}
