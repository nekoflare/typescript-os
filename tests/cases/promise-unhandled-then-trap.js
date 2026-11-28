// expect-trap Uncaught (in promise) 1
// A then() without a rejection handler passes the rejection on to a
// promise nobody handles.
import { print } from "jsos:intrinsics";
Promise.reject(1).then((v) => print(`not called ${v}`));
print("end of script");
