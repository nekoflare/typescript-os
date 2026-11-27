// expect-trap TypeError: arrow is not a constructor
import { print } from "jsos:intrinsics";

const arrow = () => {};
new arrow();
