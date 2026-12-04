// Conditions known at compile time compile only the branch that runs:
// physWrite is only in the kernel, so the host build of this case links
// only if none of the dead branches reference it (esbuild's --define makes
// such tests out of `__JSOS_ARCH__ === "..."`).
import { print, physWrite } from "jsos:intrinsics";

if ("x86_64" === "aarch64") physWrite(1, 0x80, 1);
else print("if: else");
if (true) print("if: then");
else physWrite(1, 0x80, 1);
if (!("a" !== "a")) print("if: !, !==");
if (false) { physWrite(1, 0x80, 1); }
if (false && physWrite(1, 0x80, 1)) physWrite(1, 0x80, 1);
if (true || physWrite(1, 0x80, 1)) print("if: ||");
if (null == undefined) print("if: null == undefined");
if (typeof null === "object" && -0 === 0 && !(NaN === NaN)) print("if: typeof, -0, NaN");
if (`t` === "t" && void 0 === undefined) print("if: template, void");

print(0 ? physWrite(1, 0x80, 1) : "?: alternate");
print("" || "||: right");
print(null ?? "??: right");
print("left" ?? physWrite(1, 0x80, 1));
print(false && physWrite(1, 0x80, 1));
print(1 && "&&: right");

switch ("aarch64") {
  case "x86_64":
    physWrite(1, 0x80, 1);
    break;
  case "aarch64":
    print("switch: aarch64");
  case "riscv64":
    print("switch: falls through");
    break;
  default:
    print("switch: not after break");
}
switch ("other") {
  case "x86_64":
    physWrite(1, 0x80, 1);
  default:
    print("switch: default");
  case "riscv64":
    print("switch: default falls through");
}
switch ("none") {
  case "x86_64":
    physWrite(1, 0x80, 1);
}
print("switch: none");

// What a dead branch declares is still declared.
if (false) {
  var hoisted = 1;
}
print(hoisted);

// Not constants: these compile both branches.
function f(undefined) {
  return undefined ? "shadowed undefined: truthy" : "shadowed undefined: falsy";
}
print(f(1));
let x = "1";
print(x == 1 ? "== with conversion" : "wrong");
print("1" == 1 ? "== literal with conversion" : "wrong");
