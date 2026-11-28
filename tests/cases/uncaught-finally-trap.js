// expect-trap Uncaught TypeError: Cannot read properties of null (reading 'x')
import { print } from "jsos:intrinsics";

// finally blocks run before an exception escapes the program.
const n = null;
function f() {
  try {
    try {
      n.x;
    } finally {
      print("finally 1");
    }
  } catch (e) {
    print("caught " + e.name);
    throw e;
  } finally {
    print("finally 2");
  }
}
try {
  f();
} finally {
  print("finally 3");
}
