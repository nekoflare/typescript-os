import { print } from "jsos:intrinsics";

// Unicode normalization: the four forms, marks put in order and composed,
// Hangul, compatibility mappings, every code point (a checksum of each
// block's), and runs of marks.
const show = (s) => [...s].map((c) => c.codePointAt(0).toString(16)).join(" ");

print(show("é".normalize()) + " | " + show("é".normalize("NFD")));
print(show("ą́".normalize("NFC")) + " | " + show("ą́".normalize("NFD")));
print(show("ﬁ ① ½ x²".normalize("NFKC")) + " | " + show("ﬁ".normalize("NFKD")));
print(show("ﷺ".normalize("NFKD")));
print(show("한국어".normalize("NFD")) + " | " + show("한".normalize("NFC")) + " | " + show("가".normalize()));
print(show("क़".normalize()) + " | " + show("Å".normalize()) + " | " + show("̈́".normalize()));
print(show("ạ̈́".normalize("NFC")) + " | " + show("ợ́".normalize()));
print(show("a\uD800b\uDC00́".normalize()));
print("plain ascii".normalize("NFKD") + " " + "Ünïcödé".normalize().length + " " + "Ünïcödé".normalize("NFD").length);
for (const f of ["nfc", "NFX", "", null]) {
  try {
    "a".normalize(f);
    print(f + ": no error");
  } catch (e) {
    print(f + ": " + e.constructor.name + ": " + e.message);
  }
}
try {
  String.prototype.normalize.call(undefined);
} catch (e) {
  print(e.constructor.name);
}

const hash = (h, s) => {
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return h;
};
// Every code point, a block of 4096 at a time, each form.
let all = 0;
for (let base = 0; base < 0x110000; base += 4096) {
  const parts = [];
  for (let c = base; c < base + 4096; c++) parts.push(c >= 0xd800 && c <= 0xdfff ? "x" : String.fromCodePoint(c));
  const s = parts.join(" ");
  let h = 0;
  for (const f of ["NFC", "NFD", "NFKC", "NFKD"]) {
    const n = s.normalize(f);
    h = hash(h ^ n.length, n);
  }
  if (base < 0x20000) print(base.toString(16) + ": " + h);
  all = (Math.imul(all, 33) ^ h) | 0;
}
print("all: " + all);

// Runs of marks after bases, the same each time.
let seed = 7;
const rand = (n) => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return (seed >>> 8) % n;
};
const bases = "aeiouAEOUnsczgkwyLRÅÆØ각가कେெെෙうかハ";
const marks = "̴़ְּ̧̨̛̣̤̱̀́̂̃̄̆̇̈̊̋̌͂̓̔ͅାୖாௗാ්ාෟ゙゚ᅡᆨ";
let runs = 0;
for (let i = 0; i < 20000; i++) {
  let s = bases[rand(bases.length)];
  for (let n = rand(6); n >= 0; n--) s += marks[rand(marks.length)];
  for (const f of ["NFC", "NFD", "NFKC", "NFKD"]) runs = hash(runs, s.normalize(f));
}
print("runs: " + runs);
