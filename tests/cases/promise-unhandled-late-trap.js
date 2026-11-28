// expect-trap Uncaught (in promise) late
// A handler attached only after the queue has emptied is too late (node
// checks once the microtasks of the turn are done).
import { print } from "jsos:intrinsics";
const p = Promise.reject("late");
let attach;
attach = () => p.catch(() => print("caught (wrong)"));
// Nothing ever calls attach: there is no event loop in a case.
print("end of script");
