import { print } from "jsos:intrinsics";

// Strings built a piece at a time (join, concat, padStart/padEnd, case
// mapping): Latin-1 until a unit that isn't, and equal to the same string
// made any other way.
const units = (s) => [...s].map((c) => c.codePointAt(0).toString(16)).join(" ");

print(["a", "b", "c"].join() + " " + ["a", null, undefined, "d"].join("-") + " [" + [].join() + "]");
print(units(["a", "Ā", "b"].join("")) + " | " + units(["a", "b"].join("Ω")));
print(["x", 1, true, [2, 3]].join(" ") === "x 1 true 2,3");

// A wide fill's slice that has only Latin-1 units is Latin-1 again.
const padded = "a".padEnd(2, "xĀ");
print([padded === "ax", padded.length, "ab".padStart(7, "12345678"), "ab".padEnd(6, "Ωé")].join(" "));
print("abc".padStart(2, "z") + " " + "abc".padEnd(5, "") + "|");
print("é".concat("a", 1, "Ā", null) === "éa1Ānull");

// Latin-1 case mapping: ß, ÿ and µ go beyond Latin-1 or grow.
print(units("straße ÿ µ".toUpperCase()) + " | " + "ÀÉÎ ABC".toLowerCase());

// Long ones: the buffer grows many times.
const many = [];
for (let i = 0; i < 20000; i++) many.push(i % 7 === 0 ? "Ω" + i : "n" + i);
const long = many.join(",");
let h = 0;
for (let i = 0; i < long.length; i++) h = (Math.imul(h, 31) + long.charCodeAt(i)) | 0;
print([long.length, h, long === many.join(","), "x".repeat(70000).toUpperCase() === "X".repeat(70000)].join(" "));
print("".padEnd(100000, "ab").length + " " + "q".concat(...many).length);

// Too long: a RangeError, as V8 says it.
try {
  "a".padEnd(2 ** 29);
  print("no error");
} catch (e) {
  print(e.constructor.name + ": " + e.message);
}
