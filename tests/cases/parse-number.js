import { print } from "jsos:intrinsics";

const ints = ["42", "  -17px", "+8", "0x1F", "0X1f", "-0x10", "0b11", "08", "1e3", "3.99", "", "  ", "abc", "-", "0x", "12345678901234567890123", "9007199254740993",
  " \n 5", "-0", "  007  ", "1_000", "Infinity"];
for (const s of ints) print(JSON.stringify(s) + " " + parseInt(s) + " " + 1 / parseInt(s));
const radix = [["ff", 16], ["0xff", 16], ["0xff", 10], ["z", 36], ["Z", 36], ["101", 2], ["102", 2], ["10", 1], ["10", 37], ["10", 0], ["10", undefined], ["10", "8"], ["10", -1], ["10", 4294967306], ["11", 2.9], ["10", NaN]];
for (const [s, r] of radix) print(s + " " + r + " " + parseInt(s, r));
print(parseInt(15.99) + " " + parseInt(-0.0000005) + " " + parseInt(null) + " " + parseInt(null, 36) + " " + parseInt({ toString() { return "77"; } }));
const floats = ["3.14", "  -2.5e3xyz", "+.5", ".5.5", "-.e1", "1e", "1e+", "1e-2", "1.", "Infinity", "-Infinityx", "+Infinity", "infinity", "0x10", "", "abc", "-0",
  "1e400", "5e-325", "0.1234567890123456789", "  \t\n42", "1_000", "١"];
for (const s of floats) print(JSON.stringify(s) + " " + parseFloat(s) + " " + 1 / parseFloat(s));
print((Number.parseInt === parseInt) + " " + (Number.parseFloat === parseFloat) + " " + parseInt.length + " " + parseFloat.length + " " + parseInt.name);
print(["1", "2", "3"].map(parseInt).join());
