import { log } from "../log.js";
log("deeper evaluated");
export const load = () => import("../lazy.js");
export const viaSelf = () => import("./deeper.js");
export const marker = "deeper itself";
