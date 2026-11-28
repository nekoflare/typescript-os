// expect-trap Uncaught ReferenceError: Cannot access 'c' before initialization
import { print } from "jsos:intrinsics";

// The TDZ check comes before the const check.
{
  c = 1;
  const c = 2;
}
