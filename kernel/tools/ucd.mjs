// The Unicode properties text shaping needs (src/font/ucd.ts), from the
// Unicode Character Database: writes src/font/ucd-data.ts.
//
//   node tools/ucd.mjs UCD > src/font/ucd-data.ts
//
// UCD is a directory with Unicode 16.0.0's UCD.zip unpacked
// (https://www.unicode.org/Public/16.0.0/ucd/UCD.zip).
//
// What's derived, a code point at a time: the bidi class (as the paragraph
// and run directions see it), flags, the grapheme cluster break class
// (Indic_Conjunct_Break and Extended_Pictographic folded in), the script or
// the set of scripts it's used with, the canonical combining class (with
// HarfBuzz's reordering of Hebrew, Arabic, Thai, Lao and Tibetan marks), the
// Arabic joining type and the Indic syllabic class and position; and,
// sparsely, canonical decompositions, what composes with what, and mirrored
// brackets.
import fs from "fs";
import path from "path";

// Scripts in the order text segmentation and shaping number them, with their
// OpenType tags and shapers (0 default, 1 Arabic, 2 Hangul, 3 Hebrew, 4 Indic,
// 5 Khmer, 6 Myanmar, 7 Tibetan, 8 USE). The first is no script at all
// (unassigned code points, and Braille).
export const SCRIPTS = [
  ["", "    ", 0],
  ["Adlam", "adlm", 8],
  ["Ahom", "ahom", 8],
  ["Anatolian_Hieroglyphs", "hluw", 0],
  ["Arabic", "arab", 1],
  ["Armenian", "armn", 0],
  ["Avestan", "avst", 8],
  ["Balinese", "bali", 8],
  ["Bamum", "bamu", 0],
  ["Bassa_Vah", "bass", 8],
  ["Batak", "batk", 8],
  ["Bengali", "bng2", 4],
  ["Bhaiksuki", "bhks", 8],
  ["Bopomofo", "bopo", 0],
  ["Brahmi", "brah", 8],
  ["Buginese", "bugi", 8],
  ["Buhid", "buhd", 8],
  ["Canadian_Aboriginal", "cans", 0],
  ["Carian", "cari", 0],
  ["Caucasian_Albanian", "aghb", 0],
  ["Chakma", "cakm", 8],
  ["Cham", "cham", 8],
  ["Cherokee", "cher", 0],
  ["Chorasmian", "chrs", 8],
  ["Han", "hani", 0],
  ["Coptic", "copt", 8],
  ["Cypriot", "cprt", 0],
  ["Cypro_Minoan", "cpmn", 8],
  ["Cyrillic", "cyrl", 0],
  ["Common", "DFLT", 0],
  ["Inherited", "DFLT", 0],
  ["Deseret", "dsrt", 0],
  ["Devanagari", "dev2", 4],
  ["Dives_Akuru", "diak", 8],
  ["Dogra", "dogr", 8],
  ["Duployan", "dupl", 8],
  ["Egyptian_Hieroglyphs", "egyp", 8],
  ["Elbasan", "elba", 0],
  ["Elymaic", "elym", 8],
  ["Ethiopic", "ethi", 0],
  ["Garay", "gara", 8],
  ["Georgian", "geor", 0],
  ["Glagolitic", "glag", 8],
  ["Gothic", "goth", 0],
  ["Grantha", "gran", 8],
  ["Greek", "grek", 0],
  ["Gujarati", "gjr2", 4],
  ["Gunjala_Gondi", "gong", 8],
  ["Gurmukhi", "gur2", 4],
  ["Gurung_Khema", "gukh", 8],
  ["Hangul", "hang", 2],
  ["Hanifi_Rohingya", "rohg", 8],
  ["Hanunoo", "hano", 8],
  ["Hatran", "hatr", 8],
  ["Hebrew", "hebr", 3],
  ["Hiragana", "kana", 0],
  ["Imperial_Aramaic", "armi", 8],
  ["Inscriptional_Pahlavi", "phli", 8],
  ["Inscriptional_Parthian", "prti", 8],
  ["Javanese", "java", 8],
  ["Kaithi", "kthi", 8],
  ["Kannada", "knd2", 4],
  ["Katakana", "kana", 0],
  ["Kawi", "kawi", 8],
  ["Kayah_Li", "kali", 8],
  ["Kharoshthi", "khar", 8],
  ["Khitan_Small_Script", "kits", 8],
  ["Khmer", "khmr", 5],
  ["Khojki", "khoj", 8],
  ["Khudawadi", "sind", 8],
  ["Kirat_Rai", "krai", 8],
  ["Lao", "lao ", 0],
  ["Latin", "latn", 0],
  ["Lepcha", "lepc", 8],
  ["Limbu", "limb", 8],
  ["Linear_A", "lina", 0],
  ["Linear_B", "linb", 0],
  ["Lisu", "lisu", 8],
  ["Lycian", "lyci", 8],
  ["Lydian", "lydi", 0],
  ["Mahajani", "mahj", 8],
  ["Makasar", "maka", 8],
  ["Malayalam", "mlm2", 4],
  ["Mandaic", "mand", 8],
  ["Manichaean", "mani", 8],
  ["Marchen", "marc", 8],
  ["Masaram_Gondi", "gonm", 8],
  ["Medefaidrin", "medf", 8],
  ["Meetei_Mayek", "mtei", 8],
  ["Mende_Kikakui", "mend", 8],
  ["Meroitic_Cursive", "merc", 8],
  ["Meroitic_Hieroglyphs", "mero", 8],
  ["Miao", "plrd", 8],
  ["Modi", "modi", 8],
  ["Mongolian", "mong", 8],
  ["Mro", "mroo", 0],
  ["Multani", "mult", 8],
  ["Myanmar", "mym2", 6],
  ["Nabataean", "nbat", 0],
  ["Nag_Mundari", "nagm", 8],
  ["Nandinagari", "nand", 8],
  ["Newa", "newa", 8],
  ["New_Tai_Lue", "talu", 8],
  ["Nko", "nko ", 8],
  ["Nushu", "nshu", 0],
  ["Nyiakeng_Puachue_Hmong", "hmnp", 8],
  ["Ogham", "ogam", 0],
  ["Ol_Chiki", "olck", 8],
  ["Ol_Onal", "onao", 8],
  ["Old_Italic", "ital", 0],
  ["Old_Hungarian", "hung", 0],
  ["Old_North_Arabian", "narb", 8],
  ["Old_Permic", "perm", 0],
  ["Old_Persian", "xpeo", 8],
  ["Old_Sogdian", "sogo", 8],
  ["Old_South_Arabian", "sarb", 0],
  ["Old_Turkic", "orkh", 0],
  ["Old_Uyghur", "ougr", 8],
  ["Oriya", "ory2", 4],
  ["Osage", "osge", 8],
  ["Osmanya", "osma", 0],
  ["Pahawh_Hmong", "hmng", 8],
  ["Palmyrene", "palm", 0],
  ["Pau_Cin_Hau", "pauc", 0],
  ["Phags_Pa", "phag", 8],
  ["Phoenician", "phnx", 0],
  ["Psalter_Pahlavi", "phlp", 8],
  ["Rejang", "rjng", 8],
  ["Runic", "runr", 0],
  ["Samaritan", "samr", 0],
  ["Saurashtra", "saur", 8],
  ["Sharada", "shrd", 8],
  ["Shavian", "shaw", 0],
  ["Siddham", "sidd", 8],
  ["SignWriting", "sgnw", 8],
  ["Sogdian", "sogd", 8],
  ["Sinhala", "sinh", 8],
  ["Sora_Sompeng", "sora", 0],
  ["Soyombo", "soyo", 8],
  ["Cuneiform", "xsux", 8],
  ["Sundanese", "sund", 8],
  ["Sunuwar", "sunu", 8],
  ["Syloti_Nagri", "sylo", 8],
  ["Syriac", "syrc", 1],
  ["Tagalog", "tglg", 8],
  ["Tagbanwa", "tagb", 8],
  ["Tai_Le", "tale", 8],
  ["Tai_Tham", "lana", 8],
  ["Tai_Viet", "tavt", 8],
  ["Takri", "takr", 8],
  ["Tamil", "tml2", 4],
  ["Tangsa", "tnsa", 8],
  ["Tangut", "tang", 8],
  ["Telugu", "tel2", 4],
  ["Thaana", "thaa", 0],
  ["Thai", "thai", 0],
  ["Tibetan", "tibt", 7],
  ["Tifinagh", "tfng", 8],
  ["Tirhuta", "tirh", 8],
  ["Todhri", "todr", 8],
  ["Toto", "toto", 8],
  ["Tulu_Tigalari", "tutg", 8],
  ["Ugaritic", "ugar", 0],
  ["Vai", "vai ", 0],
  ["Vithkuqi", "vith", 8],
  ["Wancho", "wcho", 8],
  ["Warang_Citi", "wara", 8],
  ["Yezidi", "yezi", 8],
  ["Yi", "yi  ", 0],
  ["Zanabazar_Square", "zanb", 8],
];

const N = 0x110000;

// Reads a UCD file's "range ; value" lines.
function each(file, fn) {
  for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    const f = line.split(";").map((s) => s.trim());
    const [a, b] = f[0].split("..").map((s) => parseInt(s, 16));
    fn(a, b ?? a, f);
  }
}

// Bidi classes, as the direction machinery groups them.
const BIDI = {
  L: 2,
  R: 3,
  NSM: 4,
  AL: 5,
  AN: 6,
  EN: 7,
  ES: 8,
  ET: 9,
  CS: 10,
  BN: 1,
};
export const FLAG = {
  MCM: 1, // modifier combining mark (Arabic's, UAX #53)
  IGNORABLE: 2, // Default_Ignorable_Code_Point
  OPEN: 4, // opening bracket; both bits: mirrored, not a bracket
  CLOSE: 8,
  WORD: 16, // a letter, mark or number: part of a word
  DIGIT: 32, // General_Category=Nd
  NSM: 64, // General_Category=Mn
  RHS: 128, // the second of a canonical composition
};
const GCB = {
  CR: 1,
  LF: 2,
  Control: 3,
  Extend: 4,
  ZWJ: 5,
  SpacingMark: 6,
  L: 7,
  V: 8,
  LV: 9,
  LVT: 10,
  T: 11,
  Prepend: 12,
  Regional_Indicator: 17,
};
const JT = { U: 0, L: 1, D: 2, C: 3, R: 4, T: 5 };
// Arabic's modifier combining marks (UAX #53).
const MCM = [
  0x0654, 0x0655, 0x0658, 0x06dc, 0x06e3, 0x06e7, 0x06e8, 0x08ca, 0x08cb,
  0x08cd, 0x08ce, 0x08cf, 0x08d3, 0x08f3,
];

// Combining classes reordered as HarfBuzz does, so that marks sort the way
// fonts expect (Hebrew's points, Arabic's harakat, shadda first).
const CCC_REMAP = {
  10: 22,
  11: 15,
  12: 16,
  13: 17,
  14: 23,
  15: 18,
  16: 19,
  17: 20,
  18: 21,
  19: 14,
  20: 24,
  21: 12,
  22: 25,
  23: 13,
  24: 10,
  25: 11,
  26: 26,
  27: 28,
  28: 29,
  29: 30,
  30: 31,
  31: 32,
  32: 33,
  33: 27,
  34: 34,
  35: 35,
  36: 36,
  84: 4,
  91: 5,
  103: 3,
  107: 107,
  118: 118,
  122: 122,
  129: 129,
  130: 132,
  132: 131,
};
// ...and a few code points' own.
const CCC_OVERRIDE = { 0x0f39: 127, 0x0fc6: 254, 0x1a60: 254 };
// Decompositions as shaping wants them: a few Indic letters with nukta stay
// whole (fonts have them), Khmer's split vowels are their pre-base part and
// themselves, and a non-breaking hyphen is a hyphen.
const DECOMP_REMOVE = [0x0931, 0x09dc, 0x09dd, 0x0b94];
const DECOMP_ADD = [
  [0x17be, 0x17c1, 0x17be],
  [0x17bf, 0x17c1, 0x17bf],
  [0x17c0, 0x17c1, 0x17c0],
  [0x17c4, 0x17c1, 0x17c4],
  [0x17c5, 0x17c1, 0x17c5],
  [0x2011, 0x2010],
];

export function derive(ucd) {
  const file = (f) => path.join(ucd, f);
  const gc = new Array(N).fill("Cn");
  const ccc = new Uint8Array(N);
  const decompRaw = new Map(); // cp -> [cps] (canonical)
  {
    let rangeStart = -1;
    for (const line of fs
      .readFileSync(file("UnicodeData.txt"), "utf8")
      .split("\n")) {
      if (!line) continue;
      const f = line.split(";");
      const cp = parseInt(f[0], 16);
      if (f[1].endsWith("First>")) {
        rangeStart = cp;
        continue;
      }
      const from = f[1].endsWith("Last>") ? rangeStart : cp;
      for (let c = from; c <= cp; c++) {
        gc[c] = f[2];
        ccc[c] = +f[3];
      }
      if (f[5] && !f[5].startsWith("<"))
        decompRaw.set(
          cp,
          f[5].split(" ").map((s) => parseInt(s, 16)),
        );
    }
  }
  const bidi = new Uint8Array(N);
  each(file("extracted/DerivedBidiClass.txt"), (a, b, f) => {
    for (let c = a; c <= b; c++) bidi[c] = BIDI[f[1]] ?? 0;
  });
  const flags = new Uint8Array(N);
  for (const c of MCM) flags[c] |= FLAG.MCM;
  each(file("DerivedCoreProperties.txt"), (a, b, f) => {
    if (f[1] === "Default_Ignorable_Code_Point")
      for (let c = a; c <= b; c++) flags[c] |= FLAG.IGNORABLE;
  });
  const bracket = new Map();
  each(file("BidiBrackets.txt"), (a, b, f) => bracket.set(a, f[2]));
  const mirror = new Map();
  each(file("BidiMirroring.txt"), (a, b, f) =>
    mirror.set(a, parseInt(f[1], 16)),
  );
  // Mirrored: what has a mirror image to be drawn with.
  each(file("extracted/DerivedBinaryProperties.txt"), (a, b, f) => {
    if (f[1] !== "Bidi_Mirrored") return;
    for (let c = a; c <= b; c++) {
      const t = bracket.get(c);
      if (t === undefined && !mirror.has(c)) continue;
      flags[c] |=
        t === "o" ? FLAG.OPEN : t === "c" ? FLAG.CLOSE : FLAG.OPEN | FLAG.CLOSE;
    }
  });
  for (let c = 0; c < N; c++) {
    const g = gc[c];
    if (g === "Nd") flags[c] |= FLAG.DIGIT;
    if (g === "Mn") flags[c] |= FLAG.NSM;
    if (g[0] === "L" || g[0] === "M" || g[0] === "N") flags[c] |= FLAG.WORD;
  }
  for (const c of DECOMP_REMOVE) decompRaw.delete(c);
  for (const [c, ...d] of DECOMP_ADD) decompRaw.set(c, d);
  for (const d of decompRaw.values())
    if (d.length === 2) flags[d[1]] |= FLAG.RHS;

  const gcb = new Uint8Array(N);
  each(file("auxiliary/GraphemeBreakProperty.txt"), (a, b, f) => {
    for (let c = a; c <= b; c++) gcb[c] = GCB[f[1]];
  });
  each(file("emoji/emoji-data.txt"), (a, b, f) => {
    if (f[1] === "Extended_Pictographic")
      for (let c = a; c <= b; c++) if (!gcb[c]) gcb[c] = 16;
  });
  each(file("DerivedCoreProperties.txt"), (a, b, f) => {
    if (f[1] !== "InCB") return;
    const v = { Consonant: 13, Extend: 14, Linker: 15 }[f[2]];
    for (let c = a; c <= b; c++)
      if (v === 13 || v === 15 || gcb[c] === GCB.Extend) gcb[c] = v;
  });

  // Scripts: Script_Extensions where given, else Script.
  const scriptIndex = new Map(SCRIPTS.map((s, i) => [s[0], i]));
  scriptIndex.delete("");
  const shortToLong = new Map();
  each(file("PropertyValueAliases.txt"), (a, b, f) => {});
  for (const raw of fs
    .readFileSync(file("PropertyValueAliases.txt"), "utf8")
    .split("\n")) {
    const f = raw
      .replace(/#.*/, "")
      .split(";")
      .map((s) => s.trim());
    if (f[0] === "sc") shortToLong.set(f[1], f[2]);
  }
  const script = new Array(N).fill(0);
  each(file("Scripts.txt"), (a, b, f) => {
    const i = scriptIndex.get(f[1]) ?? 0;
    for (let c = a; c <= b; c++) script[c] = i;
  });
  each(file("ScriptExtensions.txt"), (a, b, f) => {
    const set = f[1]
      .split(/\s+/)
      .map((s) => scriptIndex.get(shortToLong.get(s)) ?? 0)
      .sort((x, y) => x - y);
    for (let c = a; c <= b; c++) script[c] = set.length === 1 ? set[0] : set;
  });

  // Combining classes, reordered.
  for (let c = 0; c < N; c++)
    if (ccc[c] in CCC_REMAP) ccc[c] = CCC_REMAP[ccc[c]];
  for (const c in CCC_OVERRIDE) ccc[c] = CCC_OVERRIDE[c];

  const jt = new Uint8Array(N);
  each(file("extracted/DerivedJoiningType.txt"), (a, b, f) => {
    for (let c = a; c <= b; c++) jt[c] = JT[f[1]];
  });

  // Canonical decompositions into at most two code points, and the
  // compositions each code point starts (its parents).
  // A split vowel's second part is itself: it's not decomposed again.
  const decomp = new Map();
  for (const [cp, d] of decompRaw)
    decomp.set(cp, {
      size: d.length,
      a: d[0],
      b: d[1] ?? 0,
      noRecurse: d[1] === cp ? 2 : 0,
    });
  const parents = new Map();
  for (const [cp, d] of decompRaw) {
    if (d.length !== 2) continue;
    if (!parents.has(d[0])) parents.set(d[0], []);
    parents.get(d[0]).push(cp);
  }

  const scriptOf = new Array(N).fill("");
  each(file("Scripts.txt"), (a, b, f) => {
    for (let c = a; c <= b; c++) scriptOf[c] = f[1];
  });
  const { sylClass, sylPos } = indic(file, scriptOf);
  return {
    bidi,
    flags,
    mirror,
    gcb,
    script,
    decomp,
    ccc,
    jt,
    sylClass,
    sylPos,
    parents,
  };
}

// The Indic shaper's syllabic classes...
export const SYL = {
  OTHER: 0,
  CONSONANT: 1,
  VOWEL: 2,
  NUKTA: 3,
  HALANT: 4,
  ZWNJ: 5,
  ZWJ: 6,
  MATRA: 7,
  SYLLABLE_MODIFIER: 8,
  VEDIC_SIGN: 9,
  PLACEHOLDER: 10,
  DOTTED_CIRCLE: 11,
  REGISTER_SHIFTER: 12,
  MATRA_POST: 13,
  REPHA: 14,
  RA: 15,
  CONSONANT_MEDIAL: 16,
  SYMBOL: 17,
  CONSONANT_WITH_STACKER: 18,
  VARIATION_SELECTOR: 35,
};
// ...and positions in a syllable.
export const POS = {
  NONE: 0,
  RA_TO_BECOME_REPH: 1,
  PREBASE_MATRA: 2,
  PREBASE_CONSONANT: 3,
  SYLLABLE_BASE: 4,
  AFTER_MAIN: 5,
  ABOVEBASE_CONSONANT: 6,
  BEFORE_SUBJOINED: 7,
  BELOWBASE_CONSONANT: 8,
  AFTER_SUBJOINED: 9,
  BEFORE_POST: 10,
  POSTBASE_CONSONANT: 11,
  AFTER_POST: 12,
  FINAL_CONSONANT: 13,
  SMVD: 14,
};
const ISC = {
  Bindu: SYL.SYLLABLE_MODIFIER,
  Visarga: SYL.SYLLABLE_MODIFIER,
  Avagraha: SYL.SYMBOL,
  Nukta: SYL.NUKTA,
  Virama: SYL.HALANT,
  Pure_Killer: SYL.MATRA,
  Vowel_Independent: SYL.VOWEL,
  Vowel_Dependent: SYL.MATRA,
  Consonant_Placeholder: SYL.PLACEHOLDER,
  Consonant: SYL.CONSONANT,
  Consonant_Dead: SYL.CONSONANT,
  Consonant_With_Stacker: SYL.CONSONANT_WITH_STACKER,
  Consonant_Preceding_Repha: SYL.REPHA,
  Consonant_Medial: SYL.CONSONANT_MEDIAL,
  Gemination_Mark: SYL.SYLLABLE_MODIFIER,
  Cantillation_Mark: SYL.VEDIC_SIGN,
  Register_Shifter: SYL.REGISTER_SHIFTER,
  Syllable_Modifier: SYL.SYLLABLE_MODIFIER,
  Non_Joiner: SYL.ZWNJ,
  Joiner: SYL.ZWJ,
  Number: SYL.PLACEHOLDER,
};
// Where each Indic script puts its matras (right, above, below; pre-base
// ones go before the base everywhere): HarfBuzz's positions.
const MATRA_POS = {
  Devanagari: [POS.AFTER_SUBJOINED, POS.AFTER_SUBJOINED, POS.AFTER_SUBJOINED],
  Bengali: [POS.AFTER_POST, 0, POS.AFTER_SUBJOINED],
  Gurmukhi: [POS.AFTER_POST, POS.AFTER_POST, POS.AFTER_POST],
  Gujarati: [POS.AFTER_POST, POS.AFTER_SUBJOINED, POS.AFTER_POST],
  Oriya: [POS.AFTER_POST, POS.AFTER_MAIN, POS.AFTER_SUBJOINED],
  Tamil: [POS.AFTER_POST, POS.AFTER_SUBJOINED, POS.AFTER_POST],
  Telugu: [0, POS.BEFORE_SUBJOINED, POS.BEFORE_SUBJOINED],
  Kannada: [0, POS.BEFORE_SUBJOINED, POS.BEFORE_SUBJOINED],
  Malayalam: [POS.AFTER_POST, 0, POS.AFTER_POST],
};
// The consonant each Indic script's reph is made of.
const RA = [
  0x0930, 0x09b0, 0x0a30, 0x0ab0, 0x0b30, 0x0bb0, 0x0c30, 0x0cb0, 0x0d30,
];
// Classes that aren't what Indic_Syllabic_Category says.
const SYL_OVERRIDE = [
  [0x0953, 0x0954, SYL.SYLLABLE_MODIFIER],
  [0x09fc, 0x09fc, SYL.PLACEHOLDER],
  [0x0a40, 0x0a40, SYL.MATRA_POST],
  [0x0a51, 0x0a51, SYL.MATRA],
  [0x0a72, 0x0a73, SYL.CONSONANT],
  [0x0afb, 0x0afb, SYL.NUKTA],
  [0x0b55, 0x0b55, SYL.NUKTA],
  [0x0c80, 0x0c80, SYL.PLACEHOLDER],
  [0x0d04, 0x0d04, SYL.PLACEHOLDER],
  [0x1ce2, 0x1ce8, SYL.VEDIC_SIGN],
  [0x1ced, 0x1ced, SYL.VEDIC_SIGN],
  [0x1cf5, 0x1cf6, SYL.CONSONANT],
  [0x2015, 0x2015, SYL.PLACEHOLDER],
  [0x2022, 0x2022, SYL.PLACEHOLDER],
  [0x25cc, 0x25cc, SYL.DOTTED_CIRCLE],
  [0x25fb, 0x25fe, SYL.PLACEHOLDER],
  [0xa8f2, 0xa8f7, SYL.SYMBOL],
  [0xfe00, 0xfe0f, SYL.VARIATION_SELECTOR],
];
// Vedic symbols in the Vedic Extensions block are Other there.
const SYL_SYMBOLS = [
  0x1ce9, 0x1cea, 0x1ceb, 0x1cec, 0x1cee, 0x1cef, 0x1cf0, 0x1cf1, 0x1cfa,
];

function indic(file, scriptOf) {
  const sylClass = new Uint8Array(N);
  const sylPos = new Uint8Array(N);
  const ipc = new Map();
  each(file("IndicPositionalCategory.txt"), (a, b, f) => {
    for (let c = a; c <= b; c++) ipc.set(c, f[1]);
  });
  each(file("IndicSyllabicCategory.txt"), (a, b, f) => {
    for (let c = a; c <= b; c++) sylClass[c] = ISC[f[1]] ?? 0;
  });
  for (const c of RA) sylClass[c] = SYL.RA;
  for (const [a, b, v] of SYL_OVERRIDE)
    for (let c = a; c <= b; c++) sylClass[c] = v;
  for (const c of SYL_SYMBOLS) sylClass[c] = SYL.SYMBOL;
  for (let c = 0; c < N; c++) {
    const k = sylClass[c];
    if (!k) continue;
    switch (k) {
      case SYL.CONSONANT:
      case SYL.RA:
      case SYL.VOWEL:
      case SYL.PLACEHOLDER:
      case SYL.DOTTED_CIRCLE:
      case SYL.CONSONANT_WITH_STACKER:
      case SYL.CONSONANT_MEDIAL:
        sylPos[c] = POS.SYLLABLE_BASE;
        break;
      case SYL.SYLLABLE_MODIFIER:
      case SYL.VEDIC_SIGN:
      case SYL.SYMBOL:
        sylPos[c] = POS.SMVD;
        break;
      case SYL.MATRA:
      case SYL.MATRA_POST:
      case SYL.NUKTA:
      case SYL.HALANT:
      case SYL.REPHA: {
        const m = MATRA_POS[scriptOf[c]];
        const p = ipc.get(c) ?? "";
        if (p === "Left") sylPos[c] = POS.PREBASE_MATRA;
        else if (m) {
          let i = /Right/.test(p)
            ? 0
            : /Top/.test(p)
              ? 1
              : /Bottom/.test(p)
                ? 2
                : -1;
          if (i >= 0) sylPos[c] = m[i];
          // Telugu's and Kannada's right matras: before the subjoined
          // consonants up to their vocalic r, after them from there on.
          if (i === 0 && scriptOf[c] === "Telugu")
            sylPos[c] =
              c <= 0x0c42 ? POS.BEFORE_SUBJOINED : POS.AFTER_SUBJOINED;
          if (i === 0 && scriptOf[c] === "Kannada")
            sylPos[c] =
              c < 0x0cc3 || c > 0x0cd6
                ? POS.BEFORE_SUBJOINED
                : POS.AFTER_SUBJOINED;
        }
        break;
      }
    }
  }
  // Gurmukhi's udaat goes with below-base consonants, Oriya's candrabindu
  // before them.
  sylPos[0x0a51] = POS.BELOWBASE_CONSONANT;
  sylPos[0x0b01] = POS.BEFORE_SUBJOINED;
  return { sylClass, sylPos };
}

// Numbers as a string: 5 bits a character, least significant first, the
// sixth bit set on all but the last (src/font/ucd.ts reads them).
const DIGITS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function encode(values) {
  let s = "";
  for (let v of values) {
    if (v < 0 || v > 0xffffffff || v !== Math.floor(v))
      throw new Error(`can't encode ${v}`);
    while (v >= 32) {
      s += DIGITS[32 + (v % 32)];
      v = Math.floor(v / 32);
    }
    s += DIGITS[v];
  }
  return s;
}
const zigzag = (v) => (v < 0 ? -2 * v - 1 : 2 * v);

export function emit(d) {
  // Each code point's properties as two words, the distinct pairs numbered.
  const sets = [];
  const setIndex = new Map();
  const records = [];
  const recordIndex = new Map();
  const ranges = [];
  for (let c = 0; c < N; c++) {
    let s = d.script[c];
    if (Array.isArray(s)) {
      const key = s.join(",");
      if (!setIndex.has(key)) setIndex.set(key, sets.push(s) - 1);
      s = 256 + setIndex.get(key);
    }
    const w0 =
      d.bidi[c] |
      (d.flags[c] << 4) |
      (d.gcb[c] << 12) |
      (d.jt[c] << 17) |
      (d.sylClass[c] << 20) |
      (d.sylPos[c] << 26);
    const w1 = d.ccc[c] | (s << 8);
    const key = `${w0},${w1}`;
    let r = recordIndex.get(key);
    if (r === undefined) {
      r = records.push([w0 >>> 0, w1]) - 1;
      recordIndex.set(key, r);
    }
    if (!ranges.length || ranges[ranges.length - 1][1] !== r)
      ranges.push([c, r]);
  }
  const rangeValues = [ranges.length];
  let last = 0;
  for (const [c, r] of ranges) {
    rangeValues.push(c - last, r);
    last = c;
  }
  const setValues = [sets.length];
  for (const s of sets) setValues.push(s.length, ...s);
  const decomp = [...d.decomp].sort((a, b) => a[0] - b[0]);
  const decompValues = [decomp.length];
  last = 0;
  for (const [c, x] of decomp) {
    decompValues.push(c - last, x.size | (x.noRecurse << 2), x.a, x.b);
    last = c;
  }
  const mirror = [...d.mirror].sort((a, b) => a[0] - b[0]);
  const mirrorValues = [mirror.length];
  last = 0;
  for (const [c, m] of mirror) {
    mirrorValues.push(c - last, zigzag(m - c));
    last = c;
  }
  const str = (name, values) =>
    `export const ${name} =\n  "${encode(values)}";\n`;
  return (
    `// Generated by tools/ucd.mjs from the Unicode Character Database 16.0.0;\n` +
    `// src/font/ucd.ts reads it.\n\n` +
    `/** Each script's OpenType tag (4 characters), in script order. */\n` +
    `export const SCRIPT_TAGS =\n  ${JSON.stringify(SCRIPTS.map((s) => s[1]).join(""))};\n` +
    `/** Each script's shaper (a digit). */\n` +
    `export const SCRIPT_SHAPERS =\n  ${JSON.stringify(SCRIPTS.map((s) => s[2]).join(""))};\n` +
    `/** Properties: count, then two words each. */\n` +
    str("RECORDS", [records.length, ...records.flat()]) +
    `/** Code point ranges: count, then the distance from the previous start and the properties' number. */\n` +
    str("RANGES", rangeValues) +
    `/** Sets of scripts: count, then the size and the scripts of each. */\n` +
    str("SCRIPT_SETS", setValues) +
    `/** Canonical decompositions: count, then the distance from the previous code point, size | no-recursion << 2, and the two code points. */\n` +
    str("DECOMPOSITIONS", decompValues) +
    `/** Mirrored characters: count, then the distance from the previous one and the zigzagged distance to its mirror. */\n` +
    str("MIRRORS", mirrorValues)
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === new URL(import.meta.url).pathname
) {
  process.stdout.write(emit(derive(process.argv[2])));
}
