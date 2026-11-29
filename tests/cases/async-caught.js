// Async rejections that are handled in time aren't reported.
import { print } from "jsos:intrinsics";
async function fails(msg) {
  await null;
  throw new Error(msg);
}
fails("caught with catch").catch((e) => print(`1: ${e.message}`));
(async () => {
  try {
    await fails("caught by an awaiting try");
  } catch (e) {
    print(`2: ${e.message}`);
  }
})();
const p = fails("handled two ticks later");
Promise.resolve()
  .then(() => {})
  .then(() => p.catch((e) => print(`3: ${e.message}`)));
// An async function awaiting a rejection it handles.
(async () => {
  const r = await fails("turned into a value").catch((e) => `value from ${e.message}`);
  print(`4: ${r}`);
})();
print("end of script");
