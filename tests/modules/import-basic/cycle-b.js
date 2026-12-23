import { total, early } from "./cycle-a.js";
export const half = 21;
// A function of a's is there; its bindings aren't yet.
export let seesA = "a's total: " + total();
try { early; } catch (e) { seesA += ", " + e.name; }
export function fromA() { return early; }
export const aAgain = () => import("./cycle-a.js");
