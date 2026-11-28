// expect-trap RegExp matching is not supported yet
import { print } from "jsos:intrinsics";

const re = /a+/;
print("made " + String(re));
re.test("aaa");
