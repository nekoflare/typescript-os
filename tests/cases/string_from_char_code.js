// String.fromCharCode and String.fromCodePoint.
import { print } from "jsos:intrinsics";

print(String.fromCharCode());
print(String.fromCharCode(72, 105, 33));
print(String.fromCharCode(0x41 + 0x10000, 65.9, -1 & 0xff).length);
print(String.fromCharCode(0x263a, 0x20ac));
print(String.fromCharCode("82", "83").charCodeAt(1));
print(String.fromCharCode(0xd83d, 0xde00).length);
print(`${String.fromCodePoint(0x1f600).length} ${String.fromCodePoint(0x1f600) === "\u{1f600}"}`);
print(String.fromCodePoint(97, 98, 99));
let sig = "";
for (const c of [0x52, 0x53, 0x44, 0x20, 0x50, 0x54, 0x52, 0x20]) sig += String.fromCharCode(c);
print(`[${sig}]`);
for (const bad of [-1, 0x110000, 1.5, NaN]) {
  try {
    String.fromCodePoint(bad);
    print("no error");
  } catch (e) {
    print(`${e instanceof RangeError} ${e.message}`);
  }
}
