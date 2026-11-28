// expect-trap Uncaught 42
import { print } from "jsos:intrinsics";

// Unwinds through a built-in (forEach) to the top.
[1, 2, 3].forEach((v) => {
  print(v);
  if (v === 2) throw 40 + v;
});
