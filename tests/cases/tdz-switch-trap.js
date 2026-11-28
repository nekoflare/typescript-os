// expect-trap Uncaught ReferenceError: Cannot access 's' before initialization
import { print } from "jsos:intrinsics";
function f(n) {
  switch (n) {
    case 1:
      let s = 5;
    case 2:
      print(s);
  }
}
f(1);
f(2);
