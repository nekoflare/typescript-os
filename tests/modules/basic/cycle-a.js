import { print } from "jsos:intrinsics";
import { pong } from "./cycle-b.js";
print(["cycle-a runs"].join(" "));
function ping(n) {
  return n === 0 ? "ping" : pong(n - 1);
}
export { ping };
