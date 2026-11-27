import { print, gc } from "jsos:intrinsics";

// Literals and escapes
print("hello");
print('single');
print("");
print("tab\there, quote \" and \\ backslash");
print("café \xff");            // Latin-1
print("snow ☃ and \u{1F600}");  // UTF-16, with a surrogate pair
print("lone \uD800 surrogate");      // printed as U+FFFD

// Concatenation and ToString
print("a" + "b");
print("n=" + 42);
print(1.5 + "x");
print("" + -0);
print("" + 1e21 + " " + 1e-7 + " " + 0.1);
print(null + "|" + undefined + "|" + true + "|" + false);
print(1 + 2 + "3");
print("1" + 2 + 3);
print("wide ☃" + " and narrow");
print("narrow and " + "wide ☃");
let s = "";
for (let i = 0; i < 10; i++) s += i;
print(s);

// Template literals
const name = "world";
print(`hello ${name}!`);
print(`${1}${2}${"3"}`);
print(`${null} ${undefined} ${1 / 3} ${true}`);
print(`no substitutions`);
print(``);
print(`nested ${`inner ${name}`} end`);
print(`multi
line`);

// Equality
print("abc" === "abc");
print("abc" === "abd");
print("abc" !== "ab");
print("" === "");
print("☃" === "☃");
print(("a" + "b") === "ab");
print("1" === 1);
print("abc" == "abc");
print(null == "");
print(undefined == "undefined");

// Relational comparison by UTF-16 code units
print("a" < "b");
print("a" < "a");
print("a" <= "a");
print("ab" < "a");
print("a" < "ab");
print("B" < "a");
print("" < "a");
print("z" > "☃");
print("\u{1F600}" < "￿");  // surrogate 0xD83D < 0xFFFF
print("b" >= "a");

// Truthiness
print(!"");
print(!"0");
print("" || "fallback");
print("x" && "y");
print("" ?? "not used");

// typeof
print(typeof "s");
print(typeof 1);
print(typeof true);
print(typeof undefined);
print(typeof null);
print(typeof notDeclaredAnywhere);
print(typeof print);
function f() { return 1; }
print(typeof f);
print(typeof typeof 1);

// switch on strings
function color(c) {
  switch (c) {
    case "red": return 1;
    case "gr" + "een": return 2;
    default: return 0;
  }
}
print(color("red"));
print(color("green"));
print(color("blue"));

// Strings survive collections
let keep = "kept " + 1;
let parts = "";
for (let i = 0; i < 2000; i++) parts = "" + i + "/" + i;
gc();
print(keep);
print(parts);
