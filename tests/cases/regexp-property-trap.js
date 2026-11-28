// expect-trap RegExp: Unicode property escapes (\p{...}) are not supported yet
import { print } from "jsos:intrinsics";

print(String(/a+/.test("aaa")));
new RegExp("\\p{L}+", "u");
