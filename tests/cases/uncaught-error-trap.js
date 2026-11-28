// expect-trap Uncaught Error: bad thing
import { print } from "jsos:intrinsics";

print("before");
function fail() {
  throw new Error("bad thing");
}
fail();
print("not printed");
