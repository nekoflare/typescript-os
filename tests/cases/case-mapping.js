import { print } from "jsos:intrinsics";

// Unicode case mapping: beyond Latin-1, one to many, the final sigma, and
// every code point (a checksum of each block's mapping).
const show = (s) => [...s].map((c) => c.codePointAt(0).toString(16)).join(" ");

print("Ωμέγα ПРИВЕТ Բարեւ".toUpperCase());
print("Ωμέγα ПРИВЕТ Բարեւ".toLowerCase());
print("straße ﬃ ΐ ŉ".toUpperCase());
print(show("İ".toLowerCase()));
print(show("ǅ".toLowerCase() + "ǅ".toUpperCase()));
print("ı i İ I".toUpperCase() + "|" + "ı i İ I".toLowerCase());
print("ᏣᎳᎩ ꭰꭱ".toUpperCase() + "|" + "ᏣᎳᎩ".toLowerCase());
print(show("\u{10400}\u{10428}".toLowerCase()) + " | " + show("\u{10400}\u{10428}".toUpperCase()));

// Final sigma: a capital sigma ending a word (cased letter before, none after) is ς.
for (const s of ["ΣΑΣ", "Σ", "ΑΣ ΑΣ.", "Α.Σ", "ΑΣ'Α", "ΑΣ'", "ΑΣΑ", "(Σ)", "ΆΣ", "ΑΣ\u{1D16D}", "ΑΣ\u{10400}"]) print(s + " -> " + s.toLowerCase());

// Lone surrogates stay as they are.
print(show("a\uD800B\uDC00Ω".toLowerCase()) + " | " + show("a\uD800B\uDC00ω".toUpperCase()));

// Every code point, a block of 4096 at a time.
let all = 0;
const hash = (h, s) => {
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return h;
};
for (let base = 0; base < 0x110000; base += 4096) {
  const parts = [];
  for (let c = base; c < base + 4096; c++) parts.push(c >= 0xd800 && c <= 0xdfff ? "x" : String.fromCodePoint(c));
  const s = parts.join(" ");
  const lower = s.toLowerCase();
  const upper = s.toUpperCase();
  const h = hash(hash(lower.length, lower), upper) ^ upper.length;
  if (base < 0x20000) print(base.toString(16) + ": " + h);
  all = (Math.imul(all, 33) ^ h) | 0;
}
print("all: " + all);
