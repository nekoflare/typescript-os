// expect-trap Uncaught boom
import { print } from "jsos:intrinsics";

function outer() {
  inner();
}
function inner() {
  throw "boom";
}
try {
  print("caught one");
  throw 1;
} catch (e) {
  print("caught " + e);
}
outer();
