import { print } from "jsos:intrinsics";

// RegExp objects (no matching yet: see regexp-exec-trap.js).
const re = /ab+c/gi;
print(typeof re);
print(re.source + " " + re.flags + " " + re.global + " " + re.ignoreCase + " " + re.multiline + " " + re.sticky);
print(String(re));
print(re.lastIndex);
print(re instanceof RegExp);
print(Object.prototype.toString.call(re));
print(/[/]\//.source);
print(/x/ymgsiud.flags);
print(/a/ === /a/);

const made = new RegExp("a/b", "m");
print(made.source + " " + made.flags + " " + String(made));
print(new RegExp("").source + " " + String(new RegExp()));
print(new RegExp(re).flags + " " + new RegExp(re, "y").flags);
print(RegExp(re) === re);
print(RegExp("x", "g").global);
print(new RegExp("line\nbreak").source);

// Each evaluation of a literal makes a new object.
const make = () => /same/;
print(make() === make());

re.lastIndex = 5;
print(re.lastIndex);
print(Object.keys(re).length);

try {
  new RegExp("a", "gg");
} catch (e) {
  print(e.name + ": " + e.message);
}
try {
  new RegExp("a", "z");
} catch (e) {
  print(e.name + ": " + e.message);
}
