// expect-trap Uncaught (in promise) Error: nobody caught this async failure
// An async function's rejection nobody handles ends the program, as node does.
import { print } from "jsos:intrinsics";
async function fails() {
  print("fails starts");
  await null;
  print("fails resumed");
  throw new Error("nobody caught this async failure");
}
fails();
Promise.resolve().then(() => print("other jobs still run"));
print("end of script");
