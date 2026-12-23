import { log } from "./log.js";
import { double } from "./dep.js";
log("lazy evaluated");
export const name = "lazy";
export let count = 1;
export function bump() { count++; }
export function twice(x) { return double(x); }
