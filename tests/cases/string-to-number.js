import { print } from "jsos:intrinsics";

// StringToNumber through every operator that calls ToNumber.
// (The runtime's parser is fuzzed against V8 separately; this checks the wiring.)

// Unary plus
print(+"42");
print(+"  -3.25e2 \n");
print(+"");
print(+"   ");
print(+"0x1F");
print(+"0o17");
print(+"0b101");
print(+"-0x10");
print(+"Infinity");
print(+"-Infinity");
print(+"infinity");
print(+"1_000");
print(+".5");
print(+"5.");
print(+".");
print(+"1e");
print(+"12px");
print(1 / +"-0");
print(+"　﻿7 ");
print(+"١");                  // Arabic-Indic digit: not a decimal digit in JS
print(+"0.1" + +"0.2");
print(+"9007199254740993");       // rounds to even
print(+"2.4703282292062328e-324"); // just above half the smallest subnormal
print(+"1.7976931348623159e308");  // overflows

// Arithmetic and bitwise
print("5" * "2");
print("10" / 4);
print("7" - 2);
print("7" % "4");
print("2" ** "10");
print("12" | 0);
print("0xff" & 0x0f);
print("-1" >>> 0);
print(~"5");
print("3" + 1);  // + concatenates

// Increment and compound assignment
let s = "41";
s++;
print(s);
let t = "1.5";
t *= "2";
print(t);
let u = "x";
u--;
print(u);

// Equality and comparison
print(`${"1" == 1} ${1 == "1"} ${"1.0" == 1} ${"" == 0} ${" " == 0} ${"0x10" == 16}`);
print(`${"abc" == 0} ${"NaN" == NaN} ${true == "1"} ${false == ""} ${null == "0"}`);
print(`${"1" != 1} ${"2" != 1}`);
print(`${"10" < 9} ${"10" < "9"} ${9 < "10"} ${"a" < 1} ${"a" >= 1}`);
print(`${"" < 1} ${"-1" < 0}`);

// Conditions use truthiness, not ToNumber: "0" is truthy.
if ("0") print("\"0\" is truthy");
print(`${"0" ? 1 : 2} ${+"0" ? 1 : 2}`);
