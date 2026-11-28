// expect-trap Uncaught (in promise) Error: nobody caught this
// A rejection nobody handles ends the program once the job queue is empty,
// after everything that was queued has run.
import { print } from "jsos:intrinsics";
Promise.reject(new Error("nobody caught this"));
Promise.resolve().then(() => print("jobs still run first"));
queueMicrotask(() => print("microtasks too"));
print("end of script");
