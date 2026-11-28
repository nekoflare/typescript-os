// expect-trap Uncaught ReferenceError: Cannot access 'y' before initialization
import { print } from "jsos:intrinsics";
let y = 1;
{
  let y = y + 1;
  print(y);
}
