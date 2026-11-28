// expect-trap Uncaught ReferenceError: nope is not defined
import { print } from "jsos:intrinsics";

// An unknown name is only an error when the code reading it runs.
if (typeof nope === "undefined") print("typeof is fine");
function never() {
  return nope;
}
try {
  undeclared = 1;
} catch (e) {
  print(String(e));
}
print("before");
let a = nope;
