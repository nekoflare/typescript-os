import { print } from "jsos:intrinsics";

const s = "  Hello, World  ";
print("[" + s.trim() + "][" + s.trimStart() + "][" + s.trimEnd() + "]");
const t = s.trim();
print(t.indexOf("o") + " " + t.lastIndexOf("o") + " " + t.indexOf("o", 5) + " " + t.indexOf("zz") + " " + t.includes("World"));
print(t.slice(7) + "|" + t.slice(-5, -1) + "|" + t.substring(5, 0) + "|" + t.charAt(1) + "|" + t.at(-1) + "|" + t.charCodeAt(0));
print(t.startsWith("Hell") + " " + t.startsWith("World", 7) + " " + t.endsWith("World") + " " + t.endsWith("Hello", 5));
print("a,b,,c".split(",") + " | " + "abc".split("") + " | " + "a-b-c".split("-", 2) + " | " + "abc".split().length);
print("ab".repeat(3) + " " + "5".padStart(3, "0") + " " + "x".padEnd(4, "ab") + "|" + "abc".padStart(2));
print("a".concat("b", 1, null));
print("tea".length + " " + "x".toString() + " " + String(12).length);
print("Hello, Wörld".toUpperCase() + " " + "ÀÉÎ Straße".toLowerCase() + " " + "straße ÿ µ".toUpperCase());
