import { log } from "./log.js";
import { add, bump, count, Counter, later, list, shout as call, table } from "./a.dll/values.js";
import { circle } from "./a.dll/circle.js";

log(`user: ${add(1, 2)} ${call("x")} ${list.join()} ${later}`);
// Live bindings.
log(`${count} ${bump()} ${count}`);
class More extends Counter {
  next() {
    return super.next() * 10;
  }
}
const m = new More(4);
log(`${m.next()} ${m.next()} ${m instanceof Counter} ${add.name} ${add.length}`);
// In a loop, through its inline caches.
let sum = 0;
for (let i = 0; i < 1000; i++) sum = add(sum, table[i & 7]);
log(`${sum} ${[1, 2, 3].map(bump)} ${count}`);
try {
  table = 1;
} catch (e) {
  log(`${e.name}: ${e.message}`);
}
log(circle());
export const used = [add, Counter];
