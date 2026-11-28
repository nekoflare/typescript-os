// expect-trap Uncaught #<Object>
import { print } from "jsos:intrinsics";

// Reporting the exception can't run more JS that throws again.
print("start");
throw {
  toString() {
    throw "again";
  },
};
