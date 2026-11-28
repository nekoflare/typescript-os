// Rejections handled in time are not reported, however late in the turn
// the handler comes.
import { print } from "jsos:intrinsics";
const p = Promise.reject("handled later in the same turn");
Promise.resolve()
  .then(() => {})
  .then(() => {})
  .then(() => p.catch((e) => print(`caught: ${e}`)));
// Handled by the second of two then() calls.
const q = Promise.reject("q");
q.then(() => {}).catch(() => print("the derived promise is handled"));
q.catch(() => print("q handled directly"));
// A promise that rejects and is handled through Promise.all.
Promise.all([Promise.reject("in all")]).catch((e) => print(`all: ${e}`));
// Handled by finally's derived promise being caught.
Promise.reject("f").finally(() => print("finally")).catch((e) => print(`after finally: ${e}`));
// A thenable that rejects, handled.
Promise.resolve({ then: (_, rej) => rej("thenable") }).catch((e) => print(`thenable: ${e}`));
print("end of script");
