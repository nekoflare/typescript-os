// The program's circle.js imports this one, too, and runs before it: its
// variables are undefined then, a `let` can't be read, and functions are there.
import { seen } from "../circle.js";
export var v = "v";
export let l = "l";
export function f() {
  return "f";
}
export const circle = () => `${seen}; ${v} ${l} ${f()}`;
