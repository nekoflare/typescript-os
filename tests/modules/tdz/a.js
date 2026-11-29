import { print } from "jsos:intrinsics";
import { late } from "./b.js";
// An import cycle: b runs first and reads a's `let` before it's declared.
let early = "early";
print(`a: ${late}`);
export { early };
