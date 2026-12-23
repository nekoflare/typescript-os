import { add } from "../a.dll/values.js";
import { log } from "../log.js";
log("c.dll/lazy evaluated");
export const lazy = () => `lazy ${add(20, 22)}`;
