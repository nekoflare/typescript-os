// expect-trap Uncaught TypeError: Assignment to constant variable.
import { print } from "jsos:intrinsics";

const limit = 10;
function bump() {
  limit++;
}
print(limit);
bump();
print(limit);
