// expect-trap Uncaught ReferenceError: Cannot access 'x' before initialization
import { print } from "jsos:intrinsics";
let x = 1;
{
  print(x);
  let x = 2;
}
