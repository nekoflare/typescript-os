import { log } from "../log.js";
log("b.dll/twice evaluated");
export function twice(x) {
  return x + x;
}
