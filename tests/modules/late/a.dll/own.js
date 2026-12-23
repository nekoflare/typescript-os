import { log } from "../log.js";
log("a.dll/own evaluated");
// (Nothing outside imports it: called directly.)
export const own = (x) => x;
