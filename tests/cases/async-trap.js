// expect-trap
import { print } from "jsos:intrinsics";
async function later() { return 1; }
print(1);
later();
print(2);
