import { print } from "jsos:intrinsics";
import "./fine.js";
print("throws runs");
export const before = 1;
throw new TypeError("while evaluated");
