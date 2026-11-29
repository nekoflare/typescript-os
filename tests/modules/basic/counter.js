import { print } from "jsos:intrinsics";
import "./log.js";
print(["counter runs"].join(" "));
let count = 0;
function increment() {
  count++;
}
const tag = (who) => `${who} tagged`;
export { count, count as total, increment, tag };
