// expect-trap Uncaught custom object
import { print } from "jsos:intrinsics";

print("start");
throw { toString: () => "custom object" };
