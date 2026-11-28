import { print } from "jsos:intrinsics";
// expect-trap Uncaught TypeError: Class constructor Widget cannot be invoked without 'new'

class Widget {}
print("before");
const make = Widget;
make();
print("not reached");
