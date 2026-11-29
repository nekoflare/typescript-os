import { print } from "jsos:intrinsics";
import { ping } from "./cycle-a.js";
// Runs before cycle-a's body: ping is a hoisted function, already there.
print(["cycle-b runs", typeof ping, ping(0)].join(" "));
function pong(n) {
  return n === 0 ? "pong" : ping(n - 1);
}
export { pong };
