import { print } from "jsos:intrinsics";
import { early } from "./a.js";
let late;
try {
  late = early;
} catch (e) {
  late = `${e.name} before a ran`;
}
print(`b: ${late}`);
export { late };
