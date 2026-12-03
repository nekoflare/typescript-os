// OpenType shaping of a run (text in one font, script and direction): its
// glyphs normalized (decomposed where the font has the parts, composed back
// where it has the whole, marks in order), the font's GSUB features applied
// stage by stage as the script's shaper orders them (Arabic joining forms,
// Indic syllables reordered and their forms chosen), then GPOS positioning
// them (kerning, marks on bases, ligatures and marks, cursive joins).
// Lookups apply in stages to each glyph in turn (in the order of the text),
// and a glyph a lookup matched as part of a sequence isn't tried again by
// it.
import type { Face } from "./sfnt";
import { classOf, coverage, GlyphClass, s16, u16, u32 } from "./sfnt";
import {
  FEATURE_MASK,
  freeGlyphNode,
  GFlag,
  Glyph,
  glyphFor,
  insertAfter,
  insertBefore,
  JOINING_MASK,
  newGlyph,
  setClasses,
  sortByMarkOrdering,
  sortBySyllabicPosition,
  swap,
  unlink,
} from "./glyph";
import {
  decomposition,
  decompositionFirst,
  decompositionNoRecurse,
  decompositionSecond,
  decompositionSize,
  Joining,
  mirrorOf,
  parentCodepoint,
  parentEnd,
  parentStart,
  Script,
  scriptShaper,
  scriptTag,
  Shaper,
  UFlag,
} from "./ucd";
import { Dir } from "./segment";

const enum Op {
  END = 0,
  PRE_NORMALIZE_DOTTED_CIRCLES,
  NORMALIZE,
  NORMALIZE_HANGUL,
  FLAG_JOINING_LETTERS,
  BEGIN_GSUB,
  GSUB,
  GPOS_METRICS,
  GPOS,
  POST_GPOS_FIXUP,
  BEGIN_CLUSTER,
  END_CLUSTER,
  END_SYLLABLE,
}

/** A feature tag as a number. */
const tag = (s: string): number =>
  ((s.charCodeAt(0) << 24) |
    (s.charCodeAt(1) << 16) |
    (s.charCodeAt(2) << 8) |
    s.charCodeAt(3)) >>>
  0;

// Features with glyph filters (applied only to glyphs flagged for them),
// in GFlag's order.
const FILTERED =
  "isol fina fin2 fin3 medi med2 init ljmo vjmo tjmo rphf blwf half pstf abvf pref numr frac dnom cfar"
    .split(" ")
    .map(tag);

/** A shaper's operations, and the features of each GSUB or GPOS stage. */
class OpList {
  ops: number[];
  stages: number[][];
  /** Every stage's features: what users don't get to add. */
  all: number[];
  constructor(ops: number[], stages: string[]) {
    this.ops = ops;
    this.stages = stages.map((s) => s.split(" ").map(tag));
    this.all = [];
    for (const s of this.stages) for (const t of s) this.all.push(t);
  }
}

const GPOS_STAGE = "abvm blwm curs mark mkmk dist kern";
const DEFAULT = new OpList(
  [
    Op.NORMALIZE,
    Op.BEGIN_GSUB,
    Op.GSUB,
    -Op.GSUB,
    Op.GPOS_METRICS,
    Op.GPOS,
    Op.POST_GPOS_FIXUP,
  ],
  [
    "rvrn",
    "frac numr dnom ccmp clig calt abvm blwm curs ltra ltrm locl rlig liga rclt mark mkmk dist kern",
    GPOS_STAGE,
  ],
);
const HANGUL = new OpList(
  [
    Op.NORMALIZE,
    Op.NORMALIZE_HANGUL,
    Op.BEGIN_GSUB,
    Op.GSUB,
    -Op.GSUB,
    Op.GPOS_METRICS,
    Op.GPOS,
    Op.POST_GPOS_FIXUP,
  ],
  [
    "rvrn",
    "frac numr dnom ljmo vjmo tjmo ccmp clig abvm blwm curs ltra ltrm rlig liga locl rclt mkmk mark dist kern",
    GPOS_STAGE,
  ],
);
const ARABIC_STAGES = [
  "rvrn",
  "frac numr dnom rtla rtlm",
  "stch",
  "ccmp locl",
  "isol",
  "fina",
  "fin2",
  "fin3",
  "medi",
  "med2",
  "init",
  "rlig",
];
const ARABIC_RCLT = new OpList(
  [
    Op.NORMALIZE,
    Op.FLAG_JOINING_LETTERS,
    Op.BEGIN_GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    -Op.GSUB,
    Op.GPOS_METRICS,
    Op.GPOS,
    Op.POST_GPOS_FIXUP,
  ],
  [
    ...ARABIC_STAGES,
    "calt clig abvm blwm curs liga mset rclt mark mkmk dist kern",
    GPOS_STAGE,
  ],
);
const ARABIC_NO_RCLT = new OpList(
  [
    Op.NORMALIZE,
    Op.FLAG_JOINING_LETTERS,
    Op.BEGIN_GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    -Op.GSUB,
    Op.GPOS_METRICS,
    Op.GPOS,
    Op.POST_GPOS_FIXUP,
  ],
  [
    ...ARABIC_STAGES,
    "calt",
    "clig abvm blwm curs liga mset mark mkmk dist kern",
    GPOS_STAGE,
  ],
);
const INDIC = new OpList(
  [
    Op.PRE_NORMALIZE_DOTTED_CIRCLES,
    Op.NORMALIZE,
    Op.BEGIN_GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.BEGIN_CLUSTER,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.END_CLUSTER,
    Op.GSUB,
    Op.END_SYLLABLE,
    -Op.GSUB,
    Op.GPOS_METRICS,
    Op.GPOS,
    Op.POST_GPOS_FIXUP,
  ],
  [
    "rvrn",
    "frac numr dnom ltra ltrm",
    "nukt",
    "akhn",
    "rphf",
    "rkrf",
    "pref",
    "blwf",
    "abvf",
    "half",
    "pstf",
    "vatu",
    "cjct",
    "abvs blws init haln pres psts",
    "calt clig abvm blwm curs locl rlig rclt mark mkmk dist kern",
    GPOS_STAGE,
  ],
);
// The Universal Shaping Engine's stages; its syllables are the whole run
// (the faces have no script that needs them: N'Ko and Tifinagh only join).
const USE = new OpList(
  [
    Op.PRE_NORMALIZE_DOTTED_CIRCLES,
    Op.NORMALIZE,
    Op.FLAG_JOINING_LETTERS,
    Op.BEGIN_GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.BEGIN_CLUSTER,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.GSUB,
    Op.END_CLUSTER,
    Op.END_SYLLABLE,
    Op.GSUB,
    -Op.GSUB,
    Op.GPOS_METRICS,
    Op.GPOS,
    Op.POST_GPOS_FIXUP,
  ],
  [
    "rvrn",
    "frac numr dnom ltra ltrm",
    "ccmp akhn locl nukt",
    "rphf",
    "pref",
    "abvf blwf cjct half pstf rkrf vatu",
    "fina init isol medi",
    "abvs blws calt clig abvm blwm curs haln pres psts liga rclt rlig dist kern mark mkmk",
    "abvm blwm curs dist kern mark mkmk",
  ],
);
/** The glyph filters the USE keeps: joining forms and fractions. */
const USE_FILTER_MASK =
  GFlag.ISOL |
  GFlag.FINA |
  GFlag.FIN2 |
  GFlag.FIN3 |
  GFlag.MEDI |
  GFlag.MED2 |
  GFlag.INIT |
  GFlag.NUMR |
  GFlag.DNOM |
  GFlag.FRAC;

// Skipping: ZWNJ, ZWJ, and default ignorables GSUB didn't make.
const SKIP_ZWNJ = 1;
const SKIP_ZWJ = 2;
const SKIP_IGNORABLES = 4;

const SKIP_ZWNJ_ZWJ_FEATURES =
  "nukt akhn rphf rkrf pref blwf abvf half pstf vatu cjct pres abvs blws psts haln cfar"
    .split(" ")
    .map(tag);
const COMMON_FEATURES =
  "ccmp locl isol fina fin2 fin3 medi med2 calt liga clig rlig mset"
    .split(" ")
    .map(tag);

/** Which joiners a feature's lookups skip. */
function skipFlags(gpos: boolean, feature: number, shaper: number): number {
  let r = gpos ? SKIP_IGNORABLES : 0;
  if (SKIP_ZWNJ_ZWJ_FEATURES.indexOf(feature) >= 0) {
    if (shaper === Shaper.USE) r = SKIP_ZWNJ;
    else if (shaper === Shaper.INDIC || shaper === Shaper.KHMER) r = 0;
    else r = SKIP_ZWNJ | SKIP_ZWJ;
  } else if (feature === tag("init")) {
    if (shaper === Shaper.INDIC) r = 0;
    else if (shaper === Shaper.ARABIC) r = SKIP_ZWNJ;
    else r = SKIP_ZWNJ | SKIP_ZWJ;
  } else if (COMMON_FEATURES.indexOf(feature) >= 0)
    r = shaper === Shaper.ARABIC ? SKIP_ZWNJ : SKIP_ZWNJ | SKIP_ZWJ;
  else if (feature === tag("mark") || feature === tag("mkmk")) r = 0;
  else r = SKIP_ZWNJ | SKIP_ZWJ;
  return r;
}

const enum RephPos {
  AFTER_POST = 0,
  BEFORE_POST = 1,
  BEFORE_SUBJOINED = 2,
  AFTER_SUBJOINED = 3,
  AFTER_MAIN = 4,
}
const enum RephEncoding {
  IMPLICIT = 0,
  EXPLICIT = 1,
  LOGICAL_REPHA = 2,
}

/** Syllabic classes (tools/ucd.mjs's SYL). */
const enum Syl {
  OTHER = 0,
  CONSONANT = 1,
  VOWEL = 2,
  NUKTA = 3,
  HALANT = 4,
  ZWNJ = 5,
  ZWJ = 6,
  MATRA = 7,
  SYLLABLE_MODIFIER = 8,
  VEDIC_SIGN = 9,
  PLACEHOLDER = 10,
  DOTTED_CIRCLE = 11,
  REGISTER_SHIFTER = 12,
  MATRA_POST = 13,
  REPHA = 14,
  RA = 15,
  CONSONANT_MEDIAL = 16,
  SYMBOL = 17,
  CONSONANT_WITH_STACKER = 18,
  COUNT = 20,
}

/** Positions in a syllable (tools/ucd.mjs's POS). */
const enum Pos {
  NONE = 0,
  RA_TO_BECOME_REPH = 1,
  PREBASE_MATRA = 2,
  PREBASE_CONSONANT = 3,
  SYLLABLE_BASE = 4,
  AFTER_MAIN = 5,
  BEFORE_SUBJOINED = 7,
  BELOWBASE_CONSONANT = 8,
  AFTER_SUBJOINED = 9,
  POSTBASE_CONSONANT = 11,
  AFTER_POST = 12,
  SMVD = 14,
}

// Syllables as a state machine over syllabic classes: Indic_Syllabic_Category
// in, state + 1 out (42: the syllable ended before this one).
const INDIC_STATES = 41;
const INDIC_TABLE = [
  "43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43",
  "14,43,43,43,43,43,43,14,43,43,43,43,43,43,43,14,43,14,43,43,43,43,43,43,43,14,43,43,43,43,43,43,14,43,43,14,43,43,14,43,14",
  "30,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,30,43,43,43,43,43,43,43,43,43,43,43,43,30,43,43",
  "24,43,24,20,43,43,31,43,43,43,7,43,43,24,43,33,43,43,43,43,43,43,43,12,43,24,43,43,43,7,43,24,43,43,43,33,15,43,24,24,43",
  "8,43,8,21,27,43,8,43,18,18,8,8,18,8,43,43,43,43,43,21,43,43,43,8,18,8,43,38,43,8,8,8,43,43,18,18,43,43,8,26,43",
  "25,43,13,22,28,2,13,15,19,19,13,13,19,25,29,29,2,29,19,22,22,19,2,13,19,35,15,19,43,9,13,25,29,43,22,22,29,29,25,25,43",
  "13,43,13,22,28,43,10,16,19,19,10,13,19,32,29,29,43,16,19,22,22,19,43,13,19,36,37,19,43,10,10,13,29,43,22,22,29,37,13,32,43",
  "4,43,4,4,4,43,4,43,4,4,4,4,4,4,43,43,43,43,4,4,4,4,43,4,4,4,43,4,43,4,4,4,43,43,4,4,43,43,4,4,43",
  "6,43,6,6,6,23,6,17,6,6,6,6,6,6,17,17,23,17,34,6,6,6,43,6,6,6,17,6,17,6,6,6,17,43,6,6,17,17,6,6,43",
  "2,2,2,2,2,2,2,2,43,43,2,2,43,2,2,2,2,2,43,2,2,43,2,2,43,2,2,43,43,2,2,2,2,43,2,2,2,2,2,2,43",
  "32,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,32,43,32",
  "32,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,32,43,43,43,43,43,43,43,43,43,43,43,43,32,43,43",
  "3,43,43,43,43,43,43,43,11,43,43,43,43,3,43,43,43,43,43,43,43,43,43,43,3,3,43,43,43,11,43,3,43,43,3,43,43,43,3,3,43",
  "4,43,4,4,4,4,4,43,4,4,4,4,4,4,43,43,43,43,4,4,4,4,43,4,4,4,43,4,43,4,4,4,43,4,4,4,43,43,4,4,43",
  "39,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43",
  "40,43,43,43,43,43,43,14,43,43,43,43,43,43,43,14,43,14,43,43,43,43,43,43,43,14,43,43,43,43,43,43,14,43,43,14,43,43,14,43,14",
  "5,43,5,43,43,43,5,43,43,43,5,5,43,5,43,43,43,43,43,43,43,43,43,5,43,5,43,43,43,5,5,5,43,43,43,43,43,43,5,5,43",
  "37,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43",
  "41,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43,43",
  "6,43,6,6,6,23,6,17,6,6,6,6,6,6,17,17,23,17,34,6,6,6,43,6,6,6,17,6,17,6,6,6,17,43,6,6,17,17,6,6,43",
];
const indicTable = new Uint8Array(Syl.COUNT * INDIC_STATES);
for (let c = 0; c < Syl.COUNT; c++) {
  const row = INDIC_TABLE[c].split(",");
  for (let s = 0; s < INDIC_STATES; s++)
    indicTable[c * INDIC_STATES + s] = +row[s];
}

/** How an Indic script makes its syllables. */
class IndicScript {
  virama = 0;
  rephPosition = RephPos.AFTER_POST;
  rephEncoding = RephEncoding.IMPLICIT;
  blwfPostOnly = false;
}

function indicScript(script: number): IndicScript {
  const s = new IndicScript();
  switch (script) {
    case Script.DEVANAGARI:
      s.virama = 0x94d;
      s.rephPosition = RephPos.BEFORE_POST;
      break;
    case Script.BENGALI:
      s.virama = 0x9cd;
      s.rephPosition = RephPos.AFTER_SUBJOINED;
      break;
    case Script.GUJARATI:
      s.virama = 0xacd;
      s.rephPosition = RephPos.BEFORE_POST;
      break;
    case Script.GURMUKHI:
      s.virama = 0xa4d;
      s.rephPosition = RephPos.BEFORE_SUBJOINED;
      break;
    case Script.KANNADA:
      s.virama = 0xccd;
      s.blwfPostOnly = true;
      break;
    case Script.MALAYALAM:
      s.virama = 0xd4d;
      s.rephPosition = RephPos.AFTER_MAIN;
      s.rephEncoding = RephEncoding.LOGICAL_REPHA;
      break;
    case Script.ORIYA:
      s.virama = 0xb4d;
      s.rephPosition = RephPos.AFTER_MAIN;
      break;
    case Script.TAMIL:
      s.virama = 0xbcd;
      break;
    case Script.TELUGU:
      s.virama = 0xc4d;
      s.rephEncoding = RephEncoding.EXPLICIT;
      s.blwfPostOnly = true;
      break;
  }
  return s;
}

/** How text in one script is shaped with one face: its features' lookups, baked. */
export class Config {
  face: Face;
  /** The face's number. */
  index: number;
  script: number;
  shaper: number;
  list: OpList;
  /** GSUB's and GPOS's language systems (absolute offsets; 0: none). */
  gsubLangsys = 0;
  gposLangsys = 0;
  gsubLookups = 0;
  gposLookups = 0;
  /** Each stage's lookups: [stageStart[i], stageStart[i + 1]) of the arrays after. */
  stageStart: number[] = [];
  lookupIndex: number[] = [];
  lookupFilter: number[] = [];
  lookupSkip: number[] = [];
  /** Features found in GSUB's language system (absolute offsets; 0: none). */
  rphf = 0;
  pref = 0;
  blwf = 0;
  pstf = 0;
  half = 0;
  vatu = 0;
  locl = 0;
  indic: IndicScript;
  virama = new Glyph();
  dottedCircle = new Glyph();
  whitespace = new Glyph();
  nikhahit = new Glyph();
  saraAa = new Glyph();

  constructor(face: Face, index: number, script: number) {
    this.face = face;
    this.index = index;
    this.script = script;
    this.indic = indicScript(script);
    const d = face.data;
    const want = scriptTag(script);
    let indic3 = false;
    for (let t = 0; t < 2; t++) {
      const table = t === 0 ? face.gsub : face.gpos;
      if (!table) continue;
      const list = table + u16(d, table + 4);
      const count = u16(d, list);
      let chosen = 0;
      let latin = tag("latn");
      for (let i = 0; i < count; i++) {
        const r = list + 2 + 6 * i;
        const stag = u32(d, r);
        const s = list + u16(d, r + 4);
        // Tags ending in 3 (HarfBuzz's: shaped by the USE) match on the rest.
        const i3 = (stag & 0xff) === 0x33;
        const mask = i3 ? 0xffffff00 : 0xffffffff;
        const dflt = stag === tag("DFLT") || stag === tag("dflt");
        const perfect = ((stag ^ want) & mask) === 0;
        if (i === 0 || perfect || dflt || stag === latin) {
          const dl = u16(d, s);
          chosen = dl ? s + dl : 0;
          if (dflt) latin = 0;
          if (t === 0) indic3 = i3;
          if (perfect) break;
        }
      }
      if (t === 0) this.gsubLangsys = chosen;
      else this.gposLangsys = chosen;
    }
    this.gsubLookups = face.gsub ? face.gsub + u16(d, face.gsub + 8) : 0;
    this.gposLookups = face.gpos ? face.gpos + u16(d, face.gpos + 8) : 0;
    this.shaper = indic3 ? Shaper.USE : scriptShaper(script);
    // Shapers not here shape as the default one does.
    let list = DEFAULT;
    if (this.shaper === Shaper.ARABIC) list = ARABIC_RCLT;
    else if (this.shaper === Shaper.HANGUL) list = HANGUL;
    else if (this.shaper === Shaper.INDIC) list = INDIC;
    else if (this.shaper === Shaper.USE) list = USE;
    else if (this.shaper !== Shaper.HEBREW) this.shaper = Shaper.DEFAULT;
    // The features Indic syllables are tried with.
    let rclt = 0;
    if (this.gsubLangsys) {
      const fl = face.gsub + u16(d, face.gsub + 6);
      const n = u16(d, this.gsubLangsys + 4);
      for (let i = 0; i < n; i++) {
        const fi = u16(d, this.gsubLangsys + 6 + 2 * i);
        const ftag = u32(d, fl + 2 + 6 * fi);
        const f = fl + u16(d, fl + 2 + 6 * fi + 4);
        if (ftag === tag("blwf")) this.blwf = f;
        else if (ftag === tag("pref")) this.pref = f;
        else if (ftag === tag("pstf")) this.pstf = f;
        else if (ftag === tag("locl")) this.locl = f;
        else if (ftag === tag("rphf")) this.rphf = f;
        else if (ftag === tag("half")) this.half = f;
        else if (ftag === tag("vatu")) this.vatu = f;
        else if (ftag === tag("rclt")) rclt = f;
      }
    }
    if (this.shaper === Shaper.ARABIC && !rclt) list = ARABIC_NO_RCLT;
    this.list = list;
    if (this.indic.virama) {
      glyphFor(face, this.indic.virama, 0, this.virama);
      substitute1(this, this.locl, SKIP_ZWNJ | SKIP_ZWJ, this.virama);
    }
    if (script === Script.THAI || script === Script.LAO) {
      glyphFor(face, script === Script.THAI ? 0xe4d : 0xecd, 0, this.nikhahit);
      glyphFor(face, script === Script.THAI ? 0xe32 : 0xeb2, 0, this.saraAa);
    }
    glyphFor(face, 0x25cc, 0, this.dottedCircle);
    glyphFor(face, 0x20, 0, this.whitespace);
    this.bake();
  }

  /** Each stage's lookups, in lookup order, from the features of the language systems. */
  private bake(): void {
    const d = this.face.data;
    const list = this.list;
    let stage = 0;
    this.stageStart.push(0);
    const ids: number[] = [];
    const counts: number[] = [];
    const read: number[] = [];
    const filters: number[] = [];
    const skips: number[] = [];
    const inStage: boolean[] = [];
    for (let o = 0; o < list.ops.length; o++) {
      const op = list.ops[o];
      if (op !== Op.GSUB && op !== -Op.GSUB && op !== Op.GPOS) continue;
      const gpos = op === Op.GPOS;
      const userAllowed = op !== Op.GSUB;
      const features = list.stages[stage];
      const table = gpos ? this.face.gpos : this.face.gsub;
      const langsys = gpos ? this.gposLangsys : this.gsubLangsys;
      ids.length = counts.length = read.length = 0;
      filters.length = skips.length = inStage.length = 0;
      if (table && langsys) {
        const fl = table + u16(d, table + 6);
        const n = u16(d, langsys + 4);
        for (let i = 0; i < n; i++) {
          const fi = u16(d, langsys + 6 + 2 * i);
          const ftag = u32(d, fl + 2 + 6 * fi);
          const f = fl + u16(d, fl + 2 + 6 * fi + 4);
          const lookups = u16(d, f + 2);
          const enabled = features.indexOf(ftag) >= 0;
          if (
            !lookups ||
            !(enabled || (userAllowed && list.all.indexOf(ftag) < 0))
          )
            continue;
          ids.push(f + 4);
          counts.push(lookups);
          read.push(0);
          const fx = FILTERED.indexOf(ftag);
          filters.push(fx >= 0 ? 1 << fx : 0);
          skips.push(skipFlags(gpos, ftag, this.shaper));
          inStage.push(enabled);
        }
      }
      // Merged in lookup order; a lookup in several features once.
      let last = -1;
      for (;;) {
        let lowest = 0x10000;
        for (let i = 0; i < ids.length; i++)
          if (read[i] < counts[i]) {
            const l = u16(d, ids[i] + 2 * read[i]);
            if (l < lowest) lowest = l;
          }
        if (lowest === 0x10000) break;
        let filter = 0;
        let skip = 0;
        let enabled = false;
        for (let i = 0; i < ids.length; i++)
          if (read[i] < counts[i] && u16(d, ids[i] + 2 * read[i]) === lowest) {
            filter |= filters[i];
            skip |= skips[i];
            read[i]++;
            if (inStage[i]) enabled = true;
          }
        if (lowest !== last && enabled) {
          this.lookupIndex.push(lowest);
          this.lookupFilter.push(filter);
          this.lookupSkip.push(skip);
        }
        last = lowest;
      }
      this.stageStart.push(this.lookupIndex.length);
      stage++;
    }
  }
}

const configs: (Config | null)[][] = [];

/** The configuration shaping `script` with face number `index` (`face`). */
export function configFor(face: Face, index: number, script: number): Config {
  let row = configs[index];
  if (row === undefined) {
    row = [];
    for (let i = 0; i < 256; i++) row.push(null);
    configs[index] = row;
  }
  let c = row[script];
  if (c === null) {
    c = new Config(face, index, script);
    row[script] = c;
  }
  return c;
}

// ---- The run being shaped ----

/** The run's glyphs: the list around this sentinel (while a cluster is shaped, the cluster's). */
export const run = new Glyph();
let config: Config = null as unknown as Config;
let direction = 0;
let nextUid = 0;
/** The serial number of the lookup pass glyphs wait for. */
let pass = 0;
/** What the lookup being applied reached: glyphs before this it doesn't try again. */
let lookupEnd: Glyph = run;
let lookupEndIndex = 0;
/** Where the outer list was while a cluster is the list. */
let clusterBefore: Glyph = run;
let clusterAfter: Glyph = run;
let savedNext: Glyph = run;
let savedPrev: Glyph = run;
let clusterAtStartOfWord = true;

const valid = (g: Glyph): boolean => g !== run;

/** Takes a glyph out of the run. */
function freeGlyph(g: Glyph): void {
  if (g === lookupEnd) lookupEnd = g.next;
  if (g === savedPrev) savedPrev = g.prev;
  if (g === savedNext) savedNext = g.next;
  unlink(g);
  freeGlyphNode(g);
}

function insertGlyphAfter(anchor: Glyph, template: Glyph): Glyph {
  const g = newGlyph();
  g.copy(template);
  insertAfter(anchor, g);
  return g;
}

function insertGlyphBefore(anchor: Glyph, template: Glyph): Glyph {
  const g = newGlyph();
  g.copy(template);
  insertBefore(anchor, g);
  return g;
}

/** Frees the run's glyphs. */
export function clearRun(): void {
  for (let g = run.next; g !== run;) {
    const next = g.next;
    freeGlyphNode(g);
    g = next;
  }
  run.next = run;
  run.prev = run;
}

/** Adds code point `cp` (input code point `user`) to the run, in `face`. */
export function pushGlyph(face: Face, cp: number, user: number): void {
  const g = newGlyph();
  glyphFor(face, cp, user, g);
  insertBefore(run, g);
}

const tmp = new Glyph();

/** Shapes the run's glyphs with `c`, reading in `dir`. */
export function shapeRun(c: Config, dir: number): void {
  config = c;
  direction = dir;
  nextUid = 0;
  if (run.next === run) return;
  const ops = c.list.ops;
  let stage = 0;
  let i = 0;
  for (; i < ops.length; i++) {
    const op = ops[i];
    if (op === Op.BEGIN_CLUSTER) break;
    stage = execute(op, stage);
  }
  if (i === ops.length) return;
  // Syllable by syllable: each a list of its own for the ops up to
  // END_SYLLABLE.
  const begin = i + 1;
  const beginStage = stage;
  let top = run.next;
  clusterAtStartOfWord = true;
  let k = begin;
  while (valid(top)) {
    stage = beginStage;
    const before = top.prev;
    const after = beginCluster(top);
    const wordBreak = !(after.prev.uflags & UFlag.WORD);
    pushList(before.next, after.prev);
    for (k = begin; ops[k] !== Op.END_CLUSTER; k++)
      stage = execute(ops[k], stage);
    endCluster();
    for (k++; ops[k] !== Op.END_SYLLABLE; k++) stage = execute(ops[k], stage);
    // The cluster back in the run.
    run.next.prev = clusterBefore;
    run.prev.next = clusterAfter;
    top = clusterAfter;
    popList();
    clusterAtStartOfWord = wordBreak;
  }
  for (k++; k < ops.length; k++) stage = execute(ops[k], stage);
}

/** Makes [first, last] the run's list for a while. */
function pushList(first: Glyph, last: Glyph): void {
  savedPrev = run.prev;
  savedNext = run.next;
  clusterBefore = first.prev;
  clusterAfter = last.next;
  first.prev = run;
  last.next = run;
  run.next = first;
  run.prev = last;
}

function popList(): void {
  clusterBefore.next = run.next;
  clusterAfter.prev = run.prev;
  if (run !== clusterBefore) run.next = savedNext;
  if (run !== clusterAfter) run.prev = savedPrev;
  run.prev.next = run;
  run.next.prev = run;
}

function execute(op: number, stage: number): number {
  switch (op) {
    case Op.PRE_NORMALIZE_DOTTED_CIRCLES:
      preNormalizeDottedCircles();
      break;
    case Op.NORMALIZE:
      normalize();
      break;
    case Op.NORMALIZE_HANGUL:
      normalizeHangul();
      break;
    case Op.FLAG_JOINING_LETTERS:
      flagJoiningLetters();
      break;
    case Op.BEGIN_GSUB: {
      let key = 0x10000;
      for (let g = run.next; g !== run; g = g.next) {
        g.sortKey = key;
        g.sortInterval = 0x10000;
        key += 0x10000;
      }
      break;
    }
    case Op.GSUB:
    case -Op.GSUB:
      gsubStage(stage);
      return stage + 1;
    case Op.GPOS_METRICS:
      gposMetrics();
      break;
    case Op.GPOS:
      gposStage(stage);
      return stage + 1;
    case Op.POST_GPOS_FIXUP:
      postGposFixup();
      break;
  }
  return stage;
}

// ---- Normalization ----

// Code point pairs (and one triple) before whose second a dotted circle
// goes: invalid clusters (IndicShapingInvalidClusters.txt).
const DOTTED_PAIRS = [
  0x905, 0x93a, 0x905, 0x93b, 0x905, 0x93e, 0x905, 0x945, 0x905, 0x946, 0x905,
  0x949, 0x905, 0x94a, 0x905, 0x94b, 0x905, 0x94c, 0x905, 0x94f, 0x905, 0x956,
  0x905, 0x957, 0x906, 0x93a, 0x906, 0x945, 0x906, 0x946, 0x906, 0x947, 0x906,
  0x948, 0x909, 0x941, 0x90f, 0x945, 0x90f, 0x946, 0x90f, 0x947, 0x985, 0x9be,
  0x98b, 0x9c3, 0x98c, 0x9e2, 0xa05, 0xa3e, 0xa05, 0xa48, 0xa05, 0xa4c, 0xa72,
  0xa3f, 0xa72, 0xa40, 0xa72, 0xa47, 0xa73, 0xa41, 0xa73, 0xa42, 0xa73, 0xa4b,
  0xa85, 0xabe, 0xa85, 0xac5, 0xa85, 0xac7, 0xa85, 0xac8, 0xa85, 0xac9, 0xa85,
  0xacb, 0xa85, 0xacc, 0xac5, 0xabe, 0xb05, 0xb3e, 0xb0f, 0xb57, 0xb13, 0xb57,
  0xb85, 0xbc2, 0xc12, 0xc4c, 0xc12, 0xc55, 0xc3f, 0xc55, 0xc46, 0xc55, 0xc4a,
  0xc55, 0xc89, 0xcbe, 0xc8b, 0xcbe, 0xc92, 0xccc, 0xd07, 0xd57, 0xd09, 0xd57,
  0xd0e, 0xd46, 0xd12, 0xd3e, 0xd12, 0xd57, 0xd85, 0xdcf, 0xd85, 0xdd0, 0xd85,
  0xdd1, 0xd8b, 0xddf, 0xd8d, 0xdd8, 0xd8f, 0xddf, 0xd91, 0xdca, 0xd91, 0xdd9,
  0xd91, 0xdda, 0xd91, 0xddc, 0xd91, 0xddd, 0xd91, 0xdde, 0xd94, 0xddf, 0x11005,
  0x11038, 0x1100b, 0x1103e, 0x1100f, 0x11042, 0x11200, 0x1122c, 0x11200,
  0x11231, 0x11200, 0x11233, 0x11206, 0x1122c, 0x1122c, 0x11230, 0x1122c,
  0x11231, 0x11240, 0x1122e, 0x112b0, 0x112e0, 0x112b0, 0x112e5, 0x112b0,
  0x112e6, 0x112b0, 0x112e7, 0x112b0, 0x112e8, 0x11481, 0x114b0, 0x1148b,
  0x114ba, 0x1148d, 0x114ba, 0x114aa, 0x114b5, 0x114aa, 0x114b6, 0x11600,
  0x11639, 0x11600, 0x1163a, 0x11601, 0x11639, 0x11601, 0x1163a, 0x11680,
  0x116ad, 0x11680, 0x116b4, 0x11680, 0x116b5, 0x11686, 0x116b2,
];

function preNormalizeDottedCircles(): void {
  let a = 0;
  let b = 0;
  for (let g = run.next; g !== run; g = g.next) {
    const c = g.cp;
    let hit = a === 0x930 && b === 0x94d && c === 0x907;
    for (let i = 0; !hit && i < DOTTED_PAIRS.length; i += 2)
      if (DOTTED_PAIRS[i] === b && DOTTED_PAIRS[i + 1] === c) hit = true;
    if (hit) insertGlyphBefore(g, config.dottedCircle);
    a = b;
    b = c;
  }
}

const decomposeStack: Glyph[] = [];
for (let i = 0; i < 8; i++) decomposeStack.push(new Glyph());
const decomposed0 = new Glyph();
const decomposed1 = new Glyph();
const parentCps = new Uint32Array(32);
const parentSeconds = new Uint32Array(32);
const parentIds = new Int32Array(32);

function loadParents(cp: number): number {
  const s = parentStart(cp);
  if (s < 0) return 0;
  const e = parentEnd(s);
  let n = 0;
  for (let i = s; i < e && n < 32; i++) {
    const p = parentCodepoint(i);
    parentCps[n] = p;
    const d = decomposition(p);
    parentSeconds[n] = decompositionSecond(d);
    parentIds[n] = -1;
    n++;
  }
  return n;
}

function normalize(): void {
  const face = config.face;
  // Decompose what the font has the parts of (single code points only
  // where it hasn't the whole).
  for (let g = run.next; g !== run; g = g.next) {
    if (decomposition(g.cp) < 0) continue;
    let anchor = g.prev;
    decomposeStack[0].copy(g);
    let count = 1;
    freeGlyph(g);
    while (count) {
      const item = decomposeStack[--count];
      let size = 0;
      let unsupported = false;
      let d = -1;
      if (!(item.flags & GFlag.DO_NOT_DECOMPOSE)) {
        d = decomposition(item.cp);
        size = d >= 0 ? decompositionSize(d) : 0;
        if (size === 2 || !item.id) {
          for (let k = 0; k < size; k++) {
            const part = k === 0 ? decomposed0 : decomposed1;
            glyphFor(
              face,
              k === 0 ? decompositionFirst(d) : decompositionSecond(d),
              item.user,
              part,
            );
            if (!part.id) unsupported = true;
          }
        } else unsupported = true;
      }
      if (unsupported || !size) {
        anchor = insertGlyphAfter(anchor, item);
      } else {
        if (size === 2 && decompositionNoRecurse(d))
          decomposed1.flags |= GFlag.DO_NOT_DECOMPOSE;
        // Last first: it's a stack.
        for (let k = size - 1; k >= 0; k--) {
          if (count === decomposeStack.length) decomposeStack.push(new Glyph());
          decomposeStack[count++].copy(k === 0 ? decomposed0 : decomposed1);
        }
      }
    }
    g = anchor;
  }

  // Compose back what the font has whole; fractions; mirroring.
  let lastBase: Glyph | null = null;
  let parentCount = 0;
  let fetched = false;
  let preSlashCount = 0;
  let preSlash: Glyph = run;
  let digit: Glyph = run;
  let digits = 0;
  let inFraction = false;
  let before = GFlag.NUMR | GFlag.FRAC;
  let after = GFlag.DNOM | GFlag.FRAC;
  if (config.shaper === Shaper.ARABIC || config.shaper === Shaper.HEBREW) {
    before = GFlag.DNOM | GFlag.FRAC;
    after = GFlag.NUMR | GFlag.FRAC;
  }
  const flip = direction === Dir.RTL;
  for (let g = run.next; g !== run; g = g.next) {
    g.uid = ++nextUid & 0xffff;
    if (flip && g.uflags & UFlag.MIRRORED) {
      glyphFor(face, mirrorOf(g.cp), 0, tmp);
      if (tmp.id) g.set(tmp);
    }
    if (!g.ccc) {
      lastBase = g;
      fetched = false;
    }
    let recomposed = false;
    if (lastBase !== null && g.uflags & UFlag.RHS) {
      if (!fetched) {
        parentCount = loadParents(lastBase.cp);
        fetched = true;
      }
      for (let p = 0; p < parentCount; p++) {
        if (g.cp !== parentSeconds[p]) continue;
        let id = parentIds[p];
        if (id < 0) id = parentIds[p] = face.glyphId(parentCps[p]) & 0xffff;
        if (id) {
          glyphFor(face, parentCps[p], 0, tmp);
          tmp.uid = lastBase.uid;
          tmp.user = lastBase.user;
          const next = g.next;
          freeGlyph(g);
          g = next;
          recomposed = true;
          lastBase.set(tmp);
          parentCount = loadParents(lastBase.cp);
          break;
        } else {
          // Never: forget it.
          parentCps[p] = parentCps[parentCount - 1];
          parentSeconds[p] = parentSeconds[parentCount - 1];
          parentIds[p] = parentIds[parentCount - 1];
          parentCount--;
          p--;
        }
      }
    }
    if (g.uflags & UFlag.DIGIT) {
      if (inFraction) {
        g.flags |= after;
        for (let k = 0; k < preSlashCount; k++) {
          preSlash.flags |= before;
          preSlash = preSlash.next;
        }
        preSlashCount = 0;
      }
      if (!digits) digit = g;
      digits++;
    } else if (g.cp === 0x2044 && (!inFraction || digits)) {
      g.flags |= GFlag.FRAC;
      preSlashCount = digits;
      preSlash = digit;
      inFraction = digits !== 0;
      digits = 0;
    } else inFraction = false;
    if (recomposed) g = g.prev;
  }

  // Marks in canonical order.
  for (let g = run.next; g !== run;) {
    if (g.ccc) {
      g.markOrdering = g.ccc;
      let s = g.next;
      for (; s !== run; s = s.next) {
        if (s.ccc) s.markOrdering = s.ccc;
        else break;
      }
      const afterSeq = s !== run ? s.next : s;
      sortByMarkOrdering(g, s);
      g = afterSeq;
    } else g = g.next;
  }

  if (config.script === Script.ARABIC) arabicMarks();
  else if (config.script === Script.THAI || config.script === Script.LAO) {
    // Sara am: nikhahit before the marks above it, and sara aa.
    let above: Glyph | null = null;
    for (let g = run.next; g !== run; g = g.next) {
      const c = g.cp;
      if (c === 0xe33 || c === 0xeb3) {
        if (above === null) above = g;
        const n = insertGlyphBefore(above, config.nikhahit);
        n.user = g.user;
        g.set(config.saraAa);
        above = null;
      } else if (
        (c >= 0xe34 && c <= 0xe37) ||
        c === 0xe31 ||
        c === 0xe3b ||
        (c >= 0xe47 && c <= 0xe4e) ||
        (c >= 0xeb4 && c <= 0xeb7) ||
        c === 0xeb1 ||
        c === 0xebb ||
        (c >= 0xec7 && c <= 0xece)
      ) {
        if (above === null) above = g;
      } else above = null;
    }
  }
}

/** Arabic's mark order: modifier combining marks below, above, shadda, the rest. */
function arabicMarks(): void {
  const SHADDA = 27;
  for (let g = run.next; g !== run;) {
    let next = g.next;
    if (g.ccc) {
      let mcm220 = 0;
      let mcm230 = 0;
      let s = g;
      for (; s !== run; s = s.next) {
        const ccc = s.ccc;
        let order = 3;
        if (ccc === SHADDA) order = 2;
        else if (ccc === 220) {
          if (s.uflags & UFlag.MCM) {
            if (mcm220 !== 1) mcm220 = 2;
          } else mcm220 = 1;
          if (mcm220 === 2) order = 0;
          mcm230 = 0;
        } else if (ccc === 230) {
          if (s.uflags & UFlag.MCM) {
            if (mcm230 !== 1) mcm230 = 2;
          } else mcm230 = 1;
          if (mcm230 === 2) order = 1;
        } else if (ccc) {
          mcm220 = 0;
          mcm230 = 0;
        } else break;
        s.markOrdering = order;
      }
      sortByMarkOrdering(g, s);
      next = s;
    }
    g = next;
  }
}

/** Hangul: jamo composed into syllables the font has, or syllables decomposed. */
function normalizeHangul(): void {
  const face = config.face;
  const out: Glyph[] = hangulOut;
  for (let g = run.next; g !== run;) {
    let next = g.next;
    const user = g.user;
    let l = 0;
    let v = 0;
    let t = 0;
    let n = 0;
    const lType = hangulType(g.cp);
    const lComposable = hangulComposable;
    if (lType >= HANGUL_LV) {
      const s = g.cp - 0xac00;
      l = 0x1100 + Math.floor(s / 588);
      v = 0x1161 + Math.floor((s % 588) / 28);
      if (s % 28) t = 0x11a7 + (s % 28);
    } else if (lType === HANGUL_L) l = g.cp;
    if (l) {
      let vComposable = 0;
      if (!v && next !== run) {
        if (hangulType(next.cp) === HANGUL_V) {
          v = next.cp;
          vComposable = hangulComposable;
          next = next.next;
        }
      }
      if (v) {
        let tComposable = 0;
        if (!t && next !== run) {
          if (hangulType(next.cp) === HANGUL_T) {
            t = next.cp;
            tComposable = hangulComposable;
            next = next.next;
          }
        }
        if (next !== run && (next.cp === 0x302e || next.cp === 0x302f)) {
          glyphFor(face, next.cp, user, out[n++]);
          next = next.next;
        }
        if (lComposable & vComposable & tComposable) {
          const lvt =
            0xac00 + (l - 0x1100) * 588 + (v - 0x1161) * 28 + (t - 0x11a7);
          glyphFor(face, lvt, user, tmp);
          if (tmp.id) out[n++].copy(tmp);
        }
        if (!n) {
          let lv = false;
          if (lComposable & vComposable) {
            glyphFor(
              face,
              0xac00 + (l - 0x1100) * 588 + (v - 0x1161) * 28,
              user,
              tmp,
            );
            lv = tmp.id !== 0;
          }
          if (lv) out[n++].copy(tmp);
          else {
            glyphFor(face, l, user, out[n]);
            out[n++].flags |= GFlag.LJMO;
            glyphFor(face, v, user, out[n]);
            out[n++].flags |= GFlag.VJMO;
          }
          if (t) {
            glyphFor(face, t, user, out[n]);
            out[n++].flags |= GFlag.TJMO;
          }
        }
      }
    }
    if (!n) glyphFor(face, g.cp, user, out[n++]);
    for (let x = g; x !== next;) {
      const xn = x.next;
      freeGlyph(x);
      x = xn;
    }
    for (let k = 0; k < n; k++) insertGlyphBefore(next, out[k]);
    g = next;
  }
}
const hangulOut = [new Glyph(), new Glyph(), new Glyph(), new Glyph()];
const HANGUL_L = 1;
const HANGUL_V = 2;
const HANGUL_T = 3;
const HANGUL_LV = 4;
let hangulComposable = 0;
function hangulType(c: number): number {
  hangulComposable = 0;
  if (c >= 0x1100 && c <= 0x115f) {
    hangulComposable = c < 0x1113 ? 1 : 0;
    return HANGUL_L;
  }
  if (c >= 0x1160 && c <= 0x11a7) {
    hangulComposable = c >= 0x1161 && c <= 0x1175 ? 1 : 0;
    return HANGUL_V;
  }
  if (c >= 0x11a8 && c <= 0x11ff) {
    hangulComposable = c < 0x11c3 ? 1 : 0;
    return HANGUL_T;
  }
  if (c >= 0xa960 && c <= 0xa97c) return HANGUL_L;
  // Of the precomposed syllables, U+AC00 alone is taken apart.
  if (c === 0xac00) return HANGUL_LV;
  if (c >= 0xd7b0 && c <= 0xd7c6) return HANGUL_V;
  if (c >= 0xd7cb && c <= 0xd7fb) return HANGUL_T;
  return 0;
}

/** Whether a letter of joining type `prev` joins a following one of `cur`. */
const joins = (prev: number, cur: number): boolean =>
  (prev === Joining.LEFT || prev === Joining.DUAL || prev === Joining.FORCE) &&
  (cur === Joining.RIGHT || cur === Joining.DUAL || cur === Joining.FORCE);

/** Arabic joining forms: each letter's from the letters it joins. */
function flagJoiningLetters(): void {
  let previous: Glyph = tmp;
  tmp.joiningType = 0;
  tmp.joiningFeature = 0;
  tmp.flags = 0;
  for (let g = run.next; g !== run; g = g.next) {
    if (g.joiningType === Joining.TRANSPARENT) continue;
    if (joins(previous.joiningType, g.joiningType)) {
      // isol becomes init, fina medi (and the rest stay).
      const f = previous.joiningFeature;
      previous.joiningFeature =
        f === 1 ? 7 : f === 2 ? 5 : f === 5 ? 5 : f === 6 ? 6 : 0;
      previous.flags =
        (previous.flags & ~JOINING_MASK) |
        (previous.joiningFeature ? 1 << (previous.joiningFeature - 1) : 0);
      g.joiningFeature = 2;
    } else g.joiningFeature = 1;
    g.flags = (g.flags & ~JOINING_MASK) | (1 << (g.joiningFeature - 1));
    previous = g;
  }
}

// ---- GSUB ----

/** A lookup being applied, possibly from within a contextual one. */
class Frame {
  lookup = 0;
  input: Glyph = run;
  subtable = 0;
  start = 0;
  /** The SequenceLookupRecords a contextual lookup matched (absolute offset), how many, the next. */
  records = 0;
  recordCount = 0;
  recordIndex = 0;
}
const frames: Frame[] = [];
for (let i = 0; i < 32; i++) frames.push(new Frame());
let frameCount = 0;

// A lookup's table, as read for the glyph it's applied at.
let lkType = 0;
let lkFlags = 0;
let lkSubtables = 0;
let lkCount = 0;
let lkMarkSet = 0;

function readLookup(face: Face, list: number, index: number): boolean {
  const d = face.data;
  if (!list || index >= u16(d, list)) return false;
  const l = list + u16(d, list + 2 + 2 * index);
  lkType = u16(d, l);
  lkFlags = u16(d, l + 2);
  lkCount = u16(d, l + 4);
  lkSubtables = l;
  lkMarkSet = 0;
  if (lkFlags & 0x10) lkMarkSet = face.markSet(u16(d, l + 6 + 2 * lkCount));
  return true;
}

/** Whether a lookup (its flags, mark filtering set) keeps a glyph. */
function passes(face: Face, g: Glyph, flags: number, markSet: number): boolean {
  const c = g.glyphClass;
  if (c && flags & (1 << c)) return false;
  if (c === GlyphClass.MARK) {
    if (flags & 0xff00 && g.markAttachClass !== flags >>> 8) return false;
    if (markSet && coverage(face.data, markSet, g.id) < 0) return false;
  }
  return true;
}

/** Whether matching skips a glyph. */
function skips(
  face: Face,
  g: Glyph,
  flags: number,
  markSet: number,
  skip: number,
): boolean {
  if (!passes(face, g, flags, markSet)) return true;
  if (!(g.flags & GFlag.GENERATED_BY_GSUB) && g.uflags & UFlag.IGNORABLE) {
    const c = g.cp;
    if (
      c === 0x34f ||
      (c >= 0x180b && c <= 0x180f && c !== 0x180e) ||
      (c >= 0xe0020 && c <= 0xe007f)
    )
      return (skip & SKIP_IGNORABLES) !== 0;
    if (c === 0x200c) return (skip & SKIP_ZWNJ) !== 0;
    if (c === 0x200d) return (skip & SKIP_ZWJ) !== 0;
    return true;
  }
  return false;
}

function setLookupEnd(index: number, g: Glyph): void {
  if (index > lookupEndIndex) {
    lookupEndIndex = index;
    lookupEnd = g;
  }
}

/** A glyph becomes `id`; GSUB is done with it for this lookup. */
function mutate(g: Glyph, id: number, flags: number): void {
  g.id = id;
  setClasses(config.face, g);
  g.flags = (g.flags & ~GFlag.FIRST_IN_MULTIPLE_SUBSTITUTION) | flags;
  g.pending = 0;
}

const MATCHED = 1;
const TRIED_TO_INSERT = 2;

// What a contextual lookup's matching found.
let seqMatched = false;
let seqRecords = 0;
let seqRecordCount = 0;
let seqInputCount = 0;
let seqEnd: Glyph = run;

const ids = new Int32Array(64);
const offsets = new Int32Array(64);
const inputs: Glyph[] = [];
for (let i = 0; i < 64; i++) inputs.push(run);
const backIds = new Int32Array(64);
const aheadIds = new Int32Array(64);

/** Matches coverages forward or backward from `g`: how many; seqCovered: glyphs walked; seqAfter: where it stopped. */
let covWalked = 0;
let covAfter: Glyph = run;
function matchCoverages(
  face: Face,
  flags: number,
  markSet: number,
  skip: number,
  base: number,
  offsetsAt: number,
  count: number,
  g: Glyph,
  backward: boolean,
): number {
  const d = face.data;
  let i = 0;
  let walked = 0;
  while (g !== run && i < count) {
    if (!skips(face, g, flags, markSet, skip)) {
      if (coverage(d, base + u16(d, offsetsAt + 2 * i), g.id) >= 0) i++;
      else break;
    }
    g = backward ? g.prev : g.next;
    walked++;
  }
  covWalked = walked;
  covAfter = g;
  return i;
}

/** Contextual lookups (GSUB 5 and 6, GPOS 7 and 8) at `at`, its coverage index `cover`. */
function sequenceLookup(
  face: Face,
  type: number,
  flags: number,
  markSet: number,
  t: number,
  cover: number,
  at: Glyph,
  skip: number,
): void {
  const d = face.data;
  seqMatched = false;
  seqRecords = 0;
  seqRecordCount = 0;
  seqInputCount = 0;
  seqEnd = at.next;
  let input = at.next;
  let traversed = 1;
  let back = at.prev;
  const format = u16(d, t);
  const chained = type === 6 || type === 8;
  if (!chained && format === 1) {
    const sets = u16(d, t + 4);
    if (cover >= sets) return;
    const so = u16(d, t + 6 + 2 * cover);
    if (!so) return;
    const set = t + so;
    const rules = u16(d, set);
    let count = 0;
    for (let r = 0; r < rules; r++) {
      const rule = set + u16(d, set + 2 + 2 * r);
      const glyphs = u16(d, rule);
      if (glyphs > 64) continue;
      while (input !== run && count + 1 < glyphs) {
        if (!skips(face, input, flags, markSet, skip)) {
          offsets[count] = traversed;
          inputs[count] = input;
          ids[count++] = input.id;
        }
        input = input.next;
        traversed++;
      }
      if (count + 1 < glyphs) continue;
      let same = true;
      for (let k = 0; k < glyphs - 1; k++)
        if (ids[k] !== u16(d, rule + 4 + 2 * k)) same = false;
      if (!same) continue;
      seqRecords = rule + 4 + 2 * (glyphs - 1);
      seqRecordCount = u16(d, rule + 2);
      seqInputCount = 1;
      if (glyphs > 1) {
        seqInputCount = offsets[glyphs - 2] + 1;
        seqEnd = inputs[glyphs - 2].next;
      }
      seqMatched = true;
      return;
    }
  } else if (!chained && format === 2) {
    const classDef = t + u16(d, t + 4);
    const cls = classOf(d, classDef, at.id);
    const sets = u16(d, t + 6);
    if (cls >= sets) return;
    const so = u16(d, t + 8 + 2 * cls);
    if (!so) return;
    const set = t + so;
    const rules = u16(d, set);
    let count = 0;
    for (let r = 0; r < rules; r++) {
      const rule = set + u16(d, set + 2 + 2 * r);
      const glyphs = u16(d, rule);
      if (glyphs > 64) continue;
      while (input !== run && count + 1 < glyphs) {
        if (!skips(face, input, flags, markSet, skip)) {
          offsets[count] = traversed;
          inputs[count] = input;
          ids[count++] = classOf(d, classDef, input.id);
        }
        input = input.next;
        traversed++;
      }
      if (count + 1 < glyphs) continue;
      let same = true;
      for (let k = 0; k < glyphs - 1; k++)
        if (ids[k] !== u16(d, rule + 4 + 2 * k)) same = false;
      if (!same) continue;
      seqRecords = rule + 4 + 2 * (glyphs - 1);
      seqRecordCount = u16(d, rule + 2);
      seqInputCount = 1;
      if (glyphs > 1) {
        seqInputCount = offsets[glyphs - 2] + 1;
        seqEnd = inputs[glyphs - 2].next;
      }
      seqMatched = true;
      return;
    }
  } else if (!chained && format === 3) {
    const glyphs = u16(d, t + 2);
    const n = matchCoverages(
      face,
      flags,
      markSet,
      skip,
      t,
      t + 6,
      glyphs,
      at,
      false,
    );
    if (n === glyphs) {
      seqRecords = t + 6 + 2 * glyphs;
      seqRecordCount = u16(d, t + 4);
      seqInputCount = covWalked;
      seqEnd = covAfter;
      seqMatched = true;
    }
  } else if (chained && format === 1) {
    const sets = u16(d, t + 4);
    if (cover >= sets) return;
    const so = u16(d, t + 6 + 2 * cover);
    if (!so) return;
    const set = t + so;
    const rules = u16(d, set);
    let backCount = 0;
    let count = 0;
    for (let r = 0; r < rules; r++) {
      const rule = set + u16(d, set + 2 + 2 * r);
      const backN = u16(d, rule);
      const inputAt = rule + 2 + 2 * backN;
      const inputN = u16(d, inputAt);
      const aheadAt = inputAt + 2 + 2 * (inputN - 1);
      const aheadN = u16(d, aheadAt);
      const recordsAt = aheadAt + 2 + 2 * aheadN;
      if (backN > 64 || inputN > 64 || aheadN > 64) continue;
      while (back !== run && backCount < backN) {
        if (!skips(face, back, flags, markSet, skip))
          backIds[backCount++] = back.id;
        back = back.prev;
      }
      const need = inputN - 1 + aheadN;
      while (input !== run && count < need) {
        if (!skips(face, input, flags, markSet, skip)) {
          inputs[count] = input;
          offsets[count] = traversed;
          ids[count++] = input.id;
        }
        input = input.next;
        traversed++;
      }
      if (backCount < backN || count < need) continue;
      let same = true;
      for (let k = 0; k < backN; k++)
        if (backIds[k] !== u16(d, rule + 2 + 2 * k)) same = false;
      for (let k = 0; k < inputN - 1; k++)
        if (ids[k] !== u16(d, inputAt + 2 + 2 * k)) same = false;
      for (let k = 0; k < aheadN; k++)
        if (ids[inputN - 1 + k] !== u16(d, aheadAt + 2 + 2 * k)) same = false;
      if (!same) continue;
      seqRecords = recordsAt + 2;
      seqRecordCount = u16(d, recordsAt);
      seqInputCount = 1;
      if (inputN > 1) {
        seqInputCount = offsets[inputN - 2] + 1;
        seqEnd = inputs[inputN - 2].next;
      }
      seqMatched = true;
      return;
    }
  } else if (chained && format === 2) {
    const bo = u16(d, t + 4);
    const io = u16(d, t + 6);
    const ao = u16(d, t + 8);
    const backDef = bo ? t + bo : 0;
    const inputDef = io ? t + io : 0;
    const aheadDef = ao ? t + ao : 0;
    const cls = inputDef ? classOf(d, inputDef, at.id) : 0;
    const sets = u16(d, t + 10);
    if (cls >= sets) return;
    const so = u16(d, t + 12 + 2 * cls);
    if (!so) return;
    const set = t + so;
    const rules = u16(d, set);
    let backCount = 0;
    let count = 0;
    for (let r = 0; r < rules; r++) {
      const rule = set + u16(d, set + 2 + 2 * r);
      const backN = u16(d, rule);
      const inputAt = rule + 2 + 2 * backN;
      const inputN = u16(d, inputAt);
      const aheadAt = inputAt + 2 + 2 * (inputN - 1);
      const aheadN = u16(d, aheadAt);
      const recordsAt = aheadAt + 2 + 2 * aheadN;
      if (backN > 64 || inputN > 64 || aheadN > 64) continue;
      while (back !== run && backCount < backN) {
        if (!skips(face, back, flags, markSet, skip))
          backIds[backCount++] = backDef ? classOf(d, backDef, back.id) : 0;
        back = back.prev;
      }
      const need = inputN - 1 + aheadN;
      while (input !== run && count < need) {
        if (!skips(face, input, flags, markSet, skip)) {
          const ic = inputDef ? classOf(d, inputDef, input.id) : 0;
          let ac = ic;
          if (aheadDef && aheadDef !== inputDef)
            ac = classOf(d, aheadDef, input.id);
          inputs[count] = input;
          offsets[count] = traversed;
          ids[count] = ic;
          aheadIds[count] = ac;
          count++;
        }
        input = input.next;
        traversed++;
      }
      if (backCount < backN || count < need) continue;
      let same = true;
      for (let k = 0; k < backN; k++)
        if (backIds[k] !== u16(d, rule + 2 + 2 * k)) same = false;
      for (let k = 0; k < inputN - 1; k++)
        if (ids[k] !== u16(d, inputAt + 2 + 2 * k)) same = false;
      for (let k = 0; k < aheadN; k++)
        if (aheadIds[inputN - 1 + k] !== u16(d, aheadAt + 2 + 2 * k))
          same = false;
      if (!same) continue;
      seqRecords = recordsAt + 2;
      seqRecordCount = u16(d, recordsAt);
      seqInputCount = 1;
      if (inputN > 1) {
        seqInputCount = offsets[inputN - 2] + 1;
        seqEnd = inputs[inputN - 2].next;
      }
      seqMatched = true;
      return;
    }
  } else if (chained && format === 3) {
    const backN = u16(d, t + 2);
    const inputAt = t + 4 + 2 * backN;
    const inputN = u16(d, inputAt);
    const aheadAt = inputAt + 2 + 2 * inputN;
    const aheadN = u16(d, aheadAt);
    const recordsAt = aheadAt + 2 + 2 * aheadN;
    let ok = !inputN || passes(face, at, flags, markSet);
    if (inputN) ok = coverage(d, t + u16(d, inputAt + 2), at.id) >= 0;
    if (!ok) return;
    const b = matchCoverages(
      face,
      flags,
      markSet,
      skip,
      t,
      t + 4,
      backN,
      back,
      true,
    );
    const n = matchCoverages(
      face,
      flags,
      markSet,
      skip,
      t,
      inputAt + 4,
      inputN - 1,
      input,
      false,
    );
    const walked = covWalked;
    const after = covAfter;
    const a = matchCoverages(
      face,
      flags,
      markSet,
      skip,
      t,
      aheadAt + 2,
      aheadN,
      after,
      false,
    );
    if (b === backN && 1 + n === inputN && a === aheadN) {
      seqRecords = recordsAt + 2;
      seqRecordCount = u16(d, recordsAt);
      seqInputCount = 1 + walked;
      seqEnd = after;
      seqMatched = true;
    }
  }
}

/** Applies the lookup of the top frame (frames[frameCount - 1]) at its glyph. */
function substitute(
  lookupList: number,
  checkOnly: boolean,
  requested: number,
  generated: number,
): number {
  const face = config.face;
  const d = face.data;
  let result = 0;
  const regular = requested & SKIP_ZWJ;
  const sequence = SKIP_ZWJ | (requested & SKIP_ZWNJ);
  generated |= GFlag.GENERATED_BY_GSUB;
  const frame = frames[frameCount - 1];
  if (readLookup(face, lookupList, frame.lookup)) {
    const baseType = lkType;
    const flags = lkFlags;
    const markSet = lkMarkSet;
    const lookupAt = lkSubtables;
    const count = lkCount;
    const cur = frame.input;
    while (frame.subtable < count) {
      let t = lookupAt + u16(d, lookupAt + 6 + 2 * frame.subtable);
      let type = baseType;
      while (type === 7) {
        type = u16(d, t + 2);
        t = t + u32(d, t + 4);
      }
      let valid = passes(face, cur, flags, markSet);
      let index = 0;
      if (valid && u16(d, t) !== 3) {
        index = coverage(d, t + u16(d, t + 2), cur.id);
        valid = index >= 0;
      }
      if (valid) {
        let endOffset = 1;
        let end = cur.next;
        if (type === 5 || type === 6) {
          sequenceLookup(face, type, flags, markSet, t, index, cur, sequence);
          if (seqMatched) {
            frame.records = seqRecords;
            frame.recordCount = seqRecordCount;
            frame.recordIndex = 0;
            frame.subtable = 0xfffe;
            endOffset = seqInputCount;
            end = seqEnd;
          }
        } else {
          switch (type) {
            case 1: {
              result |= MATCHED;
              if (!checkOnly) {
                const format = u16(d, t);
                let id = 0;
                if (format === 1) id = (cur.id + s16(d, t + 4)) & 0xffff;
                else if (format === 2) id = u16(d, t + 6 + 2 * index);
                mutate(cur, id, generated);
              }
              break;
            }
            case 2: {
              const seq = t + u16(d, t + 6 + 2 * index);
              const n = u16(d, seq);
              result |= MATCHED;
              if (!checkOnly) {
                const grow = n - 1;
                if (n) {
                  tmp.copy(cur);
                  let last = cur;
                  let key = cur.sortKey;
                  const interval = Math.floor(cur.sortInterval / n);
                  for (let k = 0; k < n; k++) {
                    let flagsNew = generated | GFlag.MULTIPLE_SUBSTITUTION;
                    let g = cur;
                    if (k) {
                      g = insertGlyphAfter(last, tmp);
                      g.uid = ++nextUid & 0xffff;
                    } else flagsNew |= GFlag.FIRST_IN_MULTIPLE_SUBSTITUTION;
                    g.sortKey = key;
                    g.sortInterval = interval;
                    mutate(g, u16(d, seq + 2 + 2 * k), generated | flagsNew);
                    last = g;
                    key += interval;
                  }
                  end = last.next;
                } else freeGlyph(cur);
                endOffset = 1 + grow;
                for (let k = 0; k < frameCount - 1; k++)
                  if (frames[k].start > frame.start) frames[k].start += grow;
              } else if (n > 1) result |= TRIED_TO_INSERT;
              break;
            }
            case 3: {
              result |= MATCHED;
              if (!checkOnly) {
                const set = t + u16(d, t + 6 + 2 * index);
                // The first alternate.
                mutate(cur, u16(d, set + 2), generated);
              }
              break;
            }
            case 4: {
              const set = t + u16(d, t + 6 + 2 * index);
              const ligs = u16(d, set);
              for (let li = 0; li < ligs; li++) {
                const lig = set + u16(d, set + 2 + 2 * li);
                const components = u16(d, lig + 2);
                let matching = 1;
                for (
                  let c = cur.next;
                  c !== run && matching < components;
                  c = c.next
                ) {
                  if (c.id === u16(d, lig + 4 + 2 * (matching - 1))) matching++;
                  else if (!skips(face, c, flags, markSet, regular)) break;
                }
                if (matching !== components) continue;
                result |= MATCHED;
                if (!checkOnly) {
                  const ligatureUid = ++nextUid & 0xffff;
                  let ligCount = 1;
                  let grow = 0;
                  let previousUid = cur.ligatureUid;
                  let previousCount = cur.ligatureCount || 1;
                  let running = previousCount;
                  let c = cur.next;
                  while (c !== run && ligCount < components) {
                    const next = c.next;
                    if (c.id === u16(d, lig + 4 + 2 * (ligCount - 1))) {
                      previousUid = c.ligatureUid;
                      previousCount = c.ligatureCount || 1;
                      running += previousCount;
                      ligCount++;
                      freeGlyph(c);
                      grow--;
                    } else if (skips(face, c, flags, markSet, regular)) {
                      c.ligatureIndex = ligCount;
                      c.ligatureUid = ligatureUid;
                      c.ligatureCount = components;
                    } else break;
                    c = next;
                  }
                  end = cur.next;
                  // Marks of the last component that was a ligature: the new one's.
                  if (previousUid) {
                    const delta = running - previousCount;
                    for (; c !== run; c = c.next) {
                      let idx = c.ligatureIndex;
                      if (
                        c.glyphClass === GlyphClass.MARK &&
                        c.ligatureUid === previousUid &&
                        idx
                      ) {
                        if (idx > previousCount) idx = previousCount;
                        c.ligatureUid = ligatureUid;
                        c.ligatureIndex = idx + delta;
                      } else break;
                    }
                  }
                  for (let k = 0; k < frameCount - 1; k++)
                    if (frames[k].start >= frame.start) frames[k].start += grow;
                  mutate(cur, u16(d, lig), generated | GFlag.LIGATURE);
                  cur.uid = ligatureUid;
                  cur.ligatureUid = ligatureUid;
                  cur.ligatureCount = components;
                  cur.flags &= ~GFlag.MULTIPLE_SUBSTITUTION;
                }
                break;
              }
              break;
            }
            case 8: {
              const backN = u16(d, t + 4);
              const aheadAt = t + 6 + 2 * backN;
              const aheadN = u16(d, aheadAt);
              const substAt = aheadAt + 2 + 2 * aheadN;
              if (index < u16(d, substAt)) {
                const b = matchCoverages(
                  face,
                  flags,
                  markSet,
                  regular,
                  t,
                  t + 6,
                  backN,
                  cur.prev,
                  true,
                );
                const a = matchCoverages(
                  face,
                  flags,
                  markSet,
                  regular,
                  t,
                  aheadAt + 2,
                  aheadN,
                  cur.next,
                  false,
                );
                if (b === backN && a === aheadN) {
                  result |= MATCHED;
                  mutate(cur, u16(d, substAt + 2 + 2 * index), generated);
                }
              }
              break;
            }
          }
          if (result & MATCHED) frame.subtable = 0xfffe;
        }
        setLookupEnd(frame.start + endOffset, end);
      }
      frame.subtable++;
    }
    if (frame.recordIndex < frame.recordCount) {
      const rec = frame.records + 4 * frame.recordIndex++;
      if (frameCount < frames.length) {
        const nf = frames[frameCount];
        nf.lookup = u16(d, rec + 2);
        nf.start = frame.start;
        nf.input = frame.input;
        nf.subtable = 0;
        nf.records = 0;
        nf.recordCount = 0;
        nf.recordIndex = 0;
        const seqIndex = u16(d, rec);
        if (seqIndex) {
          let k = 0;
          for (let g = frame.input.next; g !== run; g = g.next) {
            if (!skips(face, g, flags, markSet, 0)) {
              k++;
              if (k === seqIndex) {
                nf.input = g;
                break;
              }
            }
            nf.start++;
          }
        }
        frameCount++;
      }
    }
  }
  if (frame === frames[frameCount - 1]) frameCount--;
  return result;
}

/** Applies a feature's lookups to one glyph alone (the virama's locl). */
function substitute1(c: Config, feature: number, skip: number, g: Glyph): void {
  if (!feature) return;
  const saved = config;
  config = c;
  const d = c.face.data;
  const savedNext = run.next;
  const savedPrev = run.prev;
  const savedEnd = lookupEnd;
  const savedEndIndex = lookupEndIndex;
  g.prev = run;
  g.next = run;
  run.next = g;
  run.prev = g;
  const n = u16(d, feature + 2);
  for (let i = 0; i < n; i++) {
    const f = frames[0];
    f.lookup = u16(d, feature + 4 + 2 * i);
    f.input = g;
    f.subtable = 0;
    f.start = 0;
    f.records = f.recordCount = f.recordIndex = 0;
    frameCount = 1;
    let stop = false;
    while (frameCount)
      if (substitute(c.gsubLookups, false, skip, 0) & TRIED_TO_INSERT) {
        stop = true;
        break;
      }
    if (stop) break;
  }
  run.next = savedNext;
  run.prev = savedPrev;
  lookupEnd = savedEnd;
  lookupEndIndex = savedEndIndex;
  config = saved;
}

const wouldGlyphs = [new Glyph(), new Glyph(), new Glyph(), new Glyph()];

/** Whether a feature would substitute anything in the glyphs (copies, in a list of their own). */
function wouldSubstitute(
  feature: number,
  skip: number,
  glyphs: Glyph[],
  from: number,
  count: number,
): boolean {
  if (!feature) return false;
  const c = config;
  const d = c.face.data;
  const savedNext = run.next;
  const savedPrev = run.prev;
  const savedEnd = lookupEnd;
  const savedEndIndex = lookupEndIndex;
  for (let i = 0; i < count; i++) {
    const g = wouldGlyphs[i];
    g.copy(glyphs[from + i]);
    g.prev = i ? wouldGlyphs[i - 1] : run;
    g.next = run;
    if (i) wouldGlyphs[i - 1].next = g;
  }
  run.next = wouldGlyphs[0];
  run.prev = wouldGlyphs[count - 1];
  let result = false;
  const n = u16(d, feature + 2);
  // The frames in use stay as they are.
  const savedCount = frameCount;
  for (let i = 0; i < n && !result; i++) {
    const lookup = u16(d, feature + 4 + 2 * i);
    let cur = run.next;
    while (cur !== run && !result) {
      const f = frames[savedCount];
      f.lookup = lookup;
      f.input = cur;
      f.subtable = 0;
      f.start = 0;
      f.records = f.recordCount = f.recordIndex = 0;
      frameCount = savedCount + 1;
      lookupEnd = cur.next;
      lookupEndIndex = 0;
      while (frameCount > savedCount) {
        if (substitute(c.gsubLookups, true, skip, 0) & MATCHED) {
          result = true;
          break;
        }
      }
      cur = lookupEnd;
    }
  }
  frameCount = savedCount;
  run.next = savedNext;
  run.prev = savedPrev;
  lookupEnd = savedEnd;
  lookupEndIndex = savedEndIndex;
  return result;
}

/** One GSUB stage: its lookups in turn, each tried at each glyph. */
function gsubStage(stage: number): void {
  const c = config;
  for (let s = c.stageStart[stage]; s < c.stageStart[stage + 1]; s++) {
    const lookup = c.lookupIndex[s];
    if (!readLookup(c.face, c.gsubLookups, lookup)) continue;
    // In the order of the text for what matches sequences (extensions
    // included), backwards for reverse chaining.
    const type = lkType;
    const filter =
      c.lookupFilter[s] &
      (c.shaper === Shaper.USE ? USE_FILTER_MASK : FEATURE_MASK);
    const skip = c.lookupSkip[s];
    const p = ++pass;
    const n = collect(p, type >= 4, startGlyphs(c, false, lookup));
    const reverse = type === 8;
    for (let k = 0; k < n; k++) {
      const g = candidates[reverse ? n - 1 - k : k];
      if (g.pending !== p) continue;
      const prev = g.prev;
      lookupEnd = g.next;
      lookupEndIndex = 0;
      if ((g.flags & filter) === filter) {
        const f = frames[0];
        f.lookup = lookup;
        f.input = g;
        f.subtable = 0;
        f.start = 0;
        f.records = f.recordCount = f.recordIndex = 0;
        frameCount = 1;
        const generatedFlags = c.lookupFilter[s] & (GFlag.RPHF | GFlag.PREF);
        while (frameCount)
          substitute(c.gsubLookups, false, skip, generatedFlags);
      }
      const end = lookupEnd;
      for (let m = prev.next; m !== end && m !== run; m = m.next)
        if (m.pending === p) m.pending = 0;
      g.pending = 0;
    }
  }
}

// The glyphs each lookup of a face may start at (its subtables' first
// coverages), as bits, by face number, GSUB's then GPOS's, made when first
// asked for.
const starts: (Uint32Array | null)[][] = [];

function startGlyphs(c: Config, gpos: boolean, lookup: number): Uint32Array {
  const key = 2 * c.index + (gpos ? 1 : 0);
  while (starts.length <= key) starts.push([]);
  const row = starts[key];
  while (row.length <= lookup) row.push(null);
  let bits = row[lookup];
  if (bits !== null) return bits;
  const face = c.face;
  const d = face.data;
  const glyphs = face.numGlyphs;
  bits = new Uint32Array((glyphs + 31) >> 5);
  const list = gpos ? c.gposLookups : c.gsubLookups;
  const l = list + u16(d, list + 2 + 2 * lookup);
  const lookupType = u16(d, l);
  const n = u16(d, l + 4);
  for (let i = 0; i < n; i++) {
    let t = l + u16(d, l + 6 + 2 * i);
    let type = lookupType;
    while (type === (gpos ? 9 : 7)) {
      type = u16(d, t + 2);
      t = t + u32(d, t + 4);
    }
    let cov = 0;
    if (u16(d, t) !== 3) cov = t + u16(d, t + 2);
    else if (type === (gpos ? 7 : 5)) {
      if (u16(d, t + 2)) cov = t + u16(d, t + 6);
    } else if (type === (gpos ? 8 : 6)) {
      const inputAt = t + 4 + 2 * u16(d, t + 2);
      if (u16(d, inputAt)) cov = t + u16(d, inputAt + 2);
    }
    if (!cov) continue;
    const count = u16(d, cov + 2);
    if (u16(d, cov) === 1) {
      for (let k = 0; k < count; k++) {
        const g = u16(d, cov + 4 + 2 * k);
        if (g < glyphs) bits[g >> 5] |= 1 << (g & 31);
      }
    } else if (u16(d, cov) === 2) {
      for (let k = 0; k < count; k++) {
        const r = cov + 4 + 6 * k;
        const end = Math.min(u16(d, r + 2), glyphs - 1);
        for (let g = u16(d, r); g <= end; g++) bits[g >> 5] |= 1 << (g & 31);
      }
    }
  }
  row[lookup] = bits;
  return bits;
}

let candidates: Glyph[] = [];

/**
 * The list's glyphs a lookup may start at (in `starts`, or beyond the
 * font's glyphs), waiting for pass `p`, by sort key if `sorted`: how many.
 */
function collect(p: number, sorted: boolean, starts: Uint32Array): number {
  const glyphs = config.face.numGlyphs;
  let n = 0;
  for (let g = run.next; g !== run; g = g.next) {
    const id = g.id;
    if (id < glyphs && !(starts[id >> 5] & (1 << (id & 31)))) continue;
    g.pending = p;
    if (n === candidates.length) candidates.push(g);
    else candidates[n] = g;
    n++;
  }
  if (sorted)
    for (let i = 1; i < n; i++) {
      const g = candidates[i];
      const key = g.sortKey;
      let j = i - 1;
      while (j >= 0 && candidates[j].sortKey > key) {
        candidates[j + 1] = candidates[j];
        j--;
      }
      candidates[j + 1] = g;
    }
  return n;
}

// ---- GPOS ----

function gposMetrics(): void {
  const face = config.face;
  // The USE's marks have no advance from the start.
  const clearMarks = config.shaper === Shaper.USE;
  for (let g = run.next; g !== run; g = g.next) {
    g.markOrdering = 0;
    let advance: number;
    if (!(g.flags & GFlag.GENERATED_BY_GSUB) && g.uflags & UFlag.IGNORABLE)
      advance = 0;
    else advance = face.advance(g.id);
    if (!clearMarks || g.glyphClass !== GlyphClass.MARK) g.advanceX = advance;
  }
}

const CURSIVE_START = 1;
const CURSIVE_END = 2;

let anchorX = 0;
let anchorY = 0;
function anchor(d: Uint8Array, a: number): void {
  anchorX = s16(d, a + 2);
  anchorY = s16(d, a + 4);
}

/** Applies a value record (only its placements and advances count). */
function applyValue(d: Uint8Array, format: number, at: number, g: Glyph): void {
  let p = at;
  if (format & 1) {
    g.offsetX += s16(d, p);
    p += 2;
  }
  if (format & 2) {
    g.offsetY += s16(d, p);
    p += 2;
  }
  if (format & 4) {
    g.advanceX += s16(d, p);
    p += 2;
  }
  if (format & 8) {
    g.advanceY += s16(d, p);
    p += 2;
  }
}

const popcount = (v: number): number => {
  let n = 0;
  for (let x = v; x; x &= x - 1) n++;
  return n;
};

function attachGlyph(parent: Glyph, child: Glyph, x: number, y: number): void {
  const dx = x - child.offsetX;
  const dy = y - child.offsetY;
  child.offsetX = x;
  child.offsetY = y;
  child.flags |= GFlag.USED_IN_GPOS | GFlag.NO_BREAK;
  child.attach = parent;
  parent.flags |= GFlag.USED_IN_GPOS;
  for (let m = parent.next; m !== child && m !== run; m = m.next)
    m.flags |= GFlag.NO_BREAK;
  for (let g = child.next; g !== run; g = g.next)
    if (g.attach === child) {
      g.offsetX += dx;
      g.offsetY += dy;
    }
}

/** The next glyph a lookup doesn't skip, from `g` (null: none). */
function nextGlyph(
  face: Face,
  g: Glyph,
  flags: number,
  markSet: number,
  skip: number,
  backward: boolean,
): Glyph | null {
  while (g !== run) {
    if (!skips(face, g, flags, markSet, skip)) return g;
    g = backward ? g.prev : g.next;
  }
  return null;
}

/** A GPOS subtable at `cur` (the subtable at `t` of a lookup of type `type`); whether it applied. */
function position(
  lookupList: number,
  type: number,
  flags: number,
  markSet: number,
  t: number,
  cur: Glyph,
  start: number,
  requested: number,
): boolean {
  const face = config.face;
  const d = face.data;
  const regular = (requested & SKIP_ZWJ) | SKIP_ZWNJ | SKIP_IGNORABLES;
  const sequence = SKIP_ZWJ | SKIP_ZWNJ | SKIP_IGNORABLES;
  let result = false;
  let endIndex = start + 1;
  let end = cur.next;
  while (type === 9) {
    type = u16(d, t + 2);
    t = t + u32(d, t + 4);
  }
  const format = u16(d, t);
  let valid = passes(face, cur, flags, markSet);
  let index = 0;
  let cov = 0;
  if (valid && format !== 3) {
    cov = t + u16(d, t + 2);
    index = coverage(d, cov, cur.id);
    valid = index >= 0;
  }
  if (!valid) return false;
  switch (type) {
    case 1: {
      const vf = u16(d, t + 4);
      if (format === 1) applyValue(d, vf, t + 6, cur);
      else if (format === 2)
        applyValue(d, vf, t + 8 + 2 * popcount(vf) * index, cur);
      cur.flags |= GFlag.USED_IN_GPOS;
      result = true;
      break;
    }
    case 2: {
      const next = nextGlyph(face, cur.next, flags, markSet, regular, false);
      if (next === null) break;
      const vf1 = u16(d, t + 4);
      const vf2 = u16(d, t + 6);
      const size1 = popcount(vf1);
      const size2 = popcount(vf2);
      let rec1 = -1;
      if (format === 1) {
        const set = t + u16(d, t + 10 + 2 * index);
        const size = 1 + size1 + size2;
        let n = u16(d, set);
        let r = set + 2;
        while (n > 1) {
          const half = n >> 1;
          if (u16(d, r + 2 * size * (half - 1)) < next.id) r += 2 * size * half;
          n -= half;
        }
        if (n && u16(d, r) === next.id) rec1 = r + 2;
      } else if (format === 2) {
        const c1 = classOf(d, t + u16(d, t + 8), cur.id);
        const c2 = classOf(d, t + u16(d, t + 10), next.id);
        const n1 = u16(d, t + 12);
        const n2 = u16(d, t + 14);
        if (c1 < n1 && c2 < n2)
          rec1 = t + 16 + 2 * (size1 + size2) * (c1 * n2 + c2);
      }
      if (rec1 < 0) break;
      applyValue(d, vf1, rec1, cur);
      cur.flags |= GFlag.USED_IN_GPOS;
      next.flags |= GFlag.USED_IN_GPOS;
      end = cur.next;
      if (vf2) {
        applyValue(d, vf2, rec1 + 2 * size1, next);
        end = next.next;
      }
      result = true;
      break;
    }
    case 3: {
      const prev = nextGlyph(face, cur.prev, flags, markSet, regular, true);
      if (prev === null) break;
      const pi = coverage(d, cov, prev.id);
      if (pi < 0) break;
      const exitAt = u16(d, t + 6 + 4 * pi + 2);
      const entryAt = u16(d, t + 6 + 4 * index);
      if (!exitAt || !entryAt) break;
      anchor(d, t + exitAt);
      const a0x = anchorX;
      const a0y = anchorY;
      anchor(d, t + entryAt);
      const a1x = anchorX;
      const a1y = anchorY;
      let adv0 = prev.advanceX;
      let adv1 = cur.advanceX;
      let off0x = prev.offsetX;
      const off0y = prev.offsetY;
      let off1x = cur.offsetX;
      const off1y = cur.offsetY;
      if (config.shaper !== Shaper.ARABIC && config.shaper !== Shaper.HEBREW) {
        adv0 = off0x + a0x;
        const dx = -a1x - off1x;
        adv1 += dx;
        off1x += dx;
      } else {
        const dx = -a0x - off0x;
        adv0 += dx;
        off0x += dx;
        adv1 = off1x + a1x;
      }
      prev.advanceX = adv0;
      prev.offsetX = off0x;
      prev.flags |= GFlag.CURSIVE | GFlag.USED_IN_GPOS | GFlag.NO_BREAK;
      prev.markOrdering = CURSIVE_START;
      cur.advanceX = adv1;
      cur.offsetX = off1x;
      cur.flags |= GFlag.CURSIVE | GFlag.USED_IN_GPOS;
      cur.markOrdering = CURSIVE_END;
      for (let g = prev.next; g !== cur; g = g.next) {
        g.flags |= GFlag.NO_BREAK;
        g.markOrdering = 0;
      }
      let dy = 0;
      let g: Glyph = cur;
      let backward = false;
      let adjust = (cur.flags & GFlag.CURSIVE) !== 0;
      if (!(flags & 1)) dy = off0y + a0y - a1y - off1y;
      else {
        dy = off1y + a1y - a0y - off0y;
        backward = true;
        g = prev;
        adjust = true;
      }
      g.offsetY += dy;
      if (adjust) {
        g.markOrdering = 0;
        g = backward ? g.prev : g.next;
        const stop = backward ? CURSIVE_END : CURSIVE_START;
        while (g !== run) {
          if (g.markOrdering & stop) break;
          else if (g.flags & GFlag.CURSIVE) g.offsetY += dy;
          else if (!(g.glyphClass & GlyphClass.MARK)) break;
          g = backward ? g.prev : g.next;
        }
      }
      result = true;
      break;
    }
    case 4:
    case 6: {
      const countMarks = !(
        config.shaper === Shaper.ARABIC ||
        config.shaper === Shaper.DEFAULT ||
        config.shaper === Shaper.HEBREW
      );
      const baseCov = t + u16(d, t + 4);
      const classes = u16(d, t + 6);
      let ax = 0;
      let ay = 0;
      const baseClasses =
        type === 6
          ? 1 << GlyphClass.MARK
          : 1 |
            (1 << GlyphClass.BASE) |
            (1 << GlyphClass.LIGATURE) |
            (1 << GlyphClass.COMPONENT);
      let base: Glyph | null = null;
      for (let p = cur.prev; p !== run; p = p.prev) {
        if (countMarks || p.glyphClass !== GlyphClass.MARK) {
          ax += p.advanceX;
          ay += p.advanceY;
        }
        if (skips(face, p, flags, markSet, regular)) continue;
        if ((1 << p.glyphClass) & baseClasses) {
          if (
            type === 4 &&
            (p.flags &
              (GFlag.FIRST_IN_MULTIPLE_SUBSTITUTION |
                GFlag.MULTIPLE_SUBSTITUTION)) ===
              GFlag.MULTIPLE_SUBSTITUTION &&
            p.prev.glyphClass !== GlyphClass.MARK
          ) {
            if (coverage(d, baseCov, p.id) >= 0) {
              base = p;
              break;
            }
          } else {
            base = p;
            break;
          }
        } else if (type === 6) break;
      }
      if (base === null) break;
      const ok =
        type === 4 ||
        (base.ligatureUid === cur.ligatureUid &&
          base.ligatureIndex === cur.ligatureIndex) ||
        ((base.flags | cur.flags) & GFlag.LIGATURE) !== 0;
      if (!ok) break;
      const bi = coverage(d, baseCov, base.id);
      if (bi < 0) break;
      const baseArray = t + u16(d, t + 10);
      const markArray = t + u16(d, t + 8);
      const markRecord = markArray + 2 + 4 * index;
      const markClass = u16(d, markRecord);
      const baseAnchor = u16(d, baseArray + 2 + 2 * (bi * classes + markClass));
      if (!baseAnchor) break;
      anchor(d, baseArray + baseAnchor);
      const bx = anchorX;
      const by = anchorY;
      anchor(d, markArray + u16(d, markRecord + 2));
      attachGlyph(
        base,
        cur,
        base.offsetX - ax + (bx - anchorX),
        base.offsetY - ay + (by - anchorY),
      );
      result = true;
      break;
    }
    case 5: {
      let ax = 0;
      let ay = 0;
      const baseClasses =
        1 |
        (1 << GlyphClass.BASE) |
        (1 << GlyphClass.LIGATURE) |
        (1 << GlyphClass.COMPONENT);
      let lig: Glyph | null = null;
      for (let p = cur.prev; p !== run; p = p.prev) {
        ax += p.advanceX;
        ay += p.advanceY;
        if (
          !skips(face, p, flags, markSet, regular) &&
          (1 << p.glyphClass) & baseClasses
        ) {
          lig = p;
          break;
        }
      }
      if (lig === null) break;
      const li = coverage(d, t + u16(d, t + 4), lig.id);
      if (li < 0) break;
      const classes = u16(d, t + 6);
      const markArray = t + u16(d, t + 8);
      const ligArray = t + u16(d, t + 10);
      const attach = ligArray + u16(d, ligArray + 2 + 2 * li);
      const components = u16(d, attach);
      const markRecord = markArray + 2 + 4 * index;
      let component = cur.ligatureIndex;
      if (cur.ligatureUid !== lig.uid) component = components;
      if (component > components) break;
      const ai = component ? component - 1 : components - 1;
      const la = u16(d, attach + 2 + 2 * (ai * classes + u16(d, markRecord)));
      if (!la) break;
      anchor(d, attach + la);
      const lx = anchorX;
      const ly = anchorY;
      anchor(d, markArray + u16(d, markRecord + 2));
      attachGlyph(
        lig,
        cur,
        lig.offsetX - ax + (lx - anchorX),
        lig.offsetY - ay + (ly - anchorY),
      );
      cur.ligatureIndex = component;
      cur.ligatureUid = lig.uid;
      cur.advanceX = 0;
      cur.advanceY = 0;
      for (let m = lig.next; m !== cur; m = m.next) m.flags |= GFlag.NO_BREAK;
      result = true;
      break;
    }
    case 7:
    case 8: {
      sequenceLookup(
        face,
        type === 7 ? 5 : 6,
        flags,
        markSet,
        t,
        index,
        cur,
        sequence,
      );
      if (!seqRecordCount) break;
      const records = seqRecords;
      const recordCount = seqRecordCount;
      const inputCount = seqInputCount;
      const seqAfter = seqEnd;
      for (let r = 0; r < recordCount; r++) {
        const rec = records + 4 * r;
        const li = u16(d, rec + 2);
        const si = u16(d, rec);
        if (!readLookup(face, lookupList, li)) continue;
        const nType = lkType;
        const nFlags = lkFlags;
        const nMarkSet = lkMarkSet;
        const nAt = lkSubtables;
        const nCount = lkCount;
        let target = cur;
        let targetIndex = 0;
        let k = 0;
        for (let g = cur; g !== run; g = g.next) {
          if (!skips(face, g, flags, markSet, sequence)) {
            if (k === si) {
              target = g;
              break;
            }
            k++;
          }
          targetIndex++;
        }
        for (let st = 0; st < nCount; st++)
          position(
            lookupList,
            nType,
            nFlags,
            nMarkSet,
            nAt + u16(d, nAt + 6 + 2 * st),
            target,
            start + targetIndex,
            requested,
          );
      }
      endIndex = start + inputCount;
      end = seqAfter;
      break;
    }
  }
  setLookupEnd(endIndex, end);
  return result;
}

function gposStage(stage: number): void {
  const c = config;
  const d = c.face.data;
  for (let s = c.stageStart[stage]; s < c.stageStart[stage + 1]; s++) {
    const lookup = c.lookupIndex[s];
    if (!readLookup(c.face, c.gposLookups, lookup)) continue;
    const type = lkType;
    const flags = lkFlags;
    const markSet = lkMarkSet;
    const at = lkSubtables;
    const count = lkCount;
    const skip = c.lookupSkip[s];
    const p = ++pass;
    const n = collect(p, type >= 2, startGlyphs(c, true, lookup));
    for (let k = 0; k < n; k++) {
      const g = candidates[k];
      if (g.pending !== p) continue;
      lookupEnd = g.next;
      lookupEndIndex = 0;
      for (let st = 0; st < count; st++)
        if (
          position(
            c.gposLookups,
            type,
            flags,
            markSet,
            at + u16(d, at + 6 + 2 * st),
            g,
            0,
            skip,
          )
        )
          break;
      const end = lookupEnd;
      for (let m = g; m !== end && m !== run; m = m.next)
        if (m.pending === p) m.pending = 0;
    }
  }
}

function postGposFixup(): void {
  const c = config;
  if (direction === Dir.RTL) {
    // Marks keep their place against their bases as the run is turned
    // around: the base's advance goes into theirs.
    let markX = 0;
    let markY = 0;
    for (let g = run.next; g !== run; g = g.next) {
      const a = g.attach;
      if (a !== null) {
        let ax = markX;
        let ay = markY;
        if (a.glyphClass !== GlyphClass.MARK) {
          ax = a.advanceX;
          ay = a.advanceY;
        }
        g.offsetX += ax;
        g.offsetY += ay;
        markX = ax;
        markY = ay;
      }
    }
    for (let g = run.next; g !== run;) {
      const next = g.next;
      g.next = g.prev;
      g.prev = next;
      g = next;
    }
    const first = run.next;
    run.next = run.prev;
    run.prev = first;
  }
  const clearMarks =
    c.shaper === Shaper.ARABIC ||
    c.shaper === Shaper.DEFAULT ||
    c.shaper === Shaper.HEBREW;
  for (let g = run.next; g !== run;) {
    const next = g.next;
    if (!(g.flags & GFlag.GENERATED_BY_GSUB) && g.uflags & UFlag.IGNORABLE) {
      // Default ignorables become (zero width) spaces, or nothing.
      if (c.whitespace.id) g.set(c.whitespace);
      else freeGlyph(g);
    } else if (clearMarks && g.glyphClass === GlyphClass.MARK) {
      g.advanceX = 0;
      g.advanceY = 0;
    }
    g = next;
  }
}

// ---- Indic syllables ----

const firstGlyphs: Glyph[] = [run, run, run];
const scratch: Glyph[] = [new Glyph(), new Glyph(), new Glyph()];

const isConsonant = (c: number): boolean =>
  c === Syl.CONSONANT ||
  c === Syl.RA ||
  c === Syl.CONSONANT_WITH_STACKER ||
  c === Syl.CONSONANT_MEDIAL;

/** Finds the syllable starting at `g` and reorders it; returns what follows it. */
function beginCluster(start: Glyph): Glyph {
  const c = config;
  let g = start;
  if (c.shaper === Shaper.USE) return run;
  if (c.shaper !== Shaper.INDIC) return g.next;
  let nonCluster = false;
  while (
    g !== run &&
    (g.syllabicClass === Syl.OTHER || g.syllabicClass >= Syl.COUNT)
  ) {
    nonCluster = true;
    g = g.next;
  }
  if (nonCluster) return g;
  let scanned = 0;
  let state = 0;
  let broken = 1;
  let brokenState = 0;
  firstGlyphs[0] = firstGlyphs[1] = firstGlyphs[2] = run;
  while (g !== run && state < INDIC_STATES) {
    const k = g.syllabicClass;
    if (k >= Syl.COUNT) break;
    if (
      k === Syl.RA ||
      k === Syl.CONSONANT ||
      k === Syl.VOWEL ||
      k === Syl.DOTTED_CIRCLE ||
      k === Syl.PLACEHOLDER ||
      k === Syl.SYMBOL
    )
      broken = 0;
    brokenState = (brokenState << 1) | broken;
    if (scanned < 3) firstGlyphs[scanned] = g;
    state = indicTable[k * INDIC_STATES + state] - 1;
    g = g.next;
    scanned++;
  }
  if (state > INDIC_STATES) {
    scanned -= state - INDIC_STATES;
    brokenState >>>= state - INDIC_STATES;
    while (state > INDIC_STATES) {
      g = g.prev;
      state--;
    }
    if (!scanned) scanned = 1;
  }
  const onePastLast = g;
  const first = firstGlyphs[0];
  const before = first.prev;

  if (
    c.script === Script.KANNADA &&
    scanned >= 3 &&
    firstGlyphs[0].syllabicClass === Syl.RA &&
    firstGlyphs[1].syllabicClass === Syl.HALANT &&
    firstGlyphs[2].syllabicClass === Syl.ZWJ
  ) {
    swap(firstGlyphs[1], firstGlyphs[2]);
    const t = firstGlyphs[1];
    firstGlyphs[1] = firstGlyphs[2];
    firstGlyphs[2] = t;
  }

  // Reph: where it ends.
  let rephFlags: number = GFlag.RPHF;
  let onePastReph = firstGlyphs[0];
  let rephCount = 0;
  {
    const second = firstGlyphs[1];
    const third = firstGlyphs[2];
    switch (c.indic.rephEncoding) {
      case RephEncoding.LOGICAL_REPHA:
        if (first.syllabicClass === Syl.REPHA) {
          rephFlags = 0;
          rephCount = 1;
        }
        break;
      case RephEncoding.IMPLICIT:
        if (scanned >= 2 && second.syllabicClass === Syl.HALANT) {
          scratch[0].copy(firstGlyphs[0]);
          scratch[1].copy(firstGlyphs[1]);
          if (wouldSubstitute(c.rphf, 0, scratch, 0, 2)) rephCount = 2;
        }
        break;
      case RephEncoding.EXPLICIT:
        if (
          scanned >= 3 &&
          second.syllabicClass === Syl.HALANT &&
          third.syllabicClass === Syl.ZWJ
        ) {
          scratch[0].copy(firstGlyphs[0]);
          scratch[1].copy(firstGlyphs[1]);
          scratch[2].copy(firstGlyphs[2]);
          if (wouldSubstitute(c.rphf, 0, scratch, 0, 3)) rephCount = 3;
        }
        break;
    }
    if (rephCount) {
      onePastReph = firstGlyphs[rephCount - 1].next;
      while (
        onePastReph !== run &&
        (onePastReph.syllabicClass === Syl.ZWJ ||
          onePastReph.syllabicClass === Syl.ZWNJ)
      )
        onePastReph = onePastReph.next;
    }
  }

  let base: Glyph = onePastLast;
  let lastConsonant: Glyph | null = null;
  let lastConsonantPosition = Pos.SYLLABLE_BASE;
  if (c.dottedCircle.id && brokenState & 1) {
    base = insertGlyphBefore(onePastReph, c.dottedCircle);
    base.user = onePastReph.user;
  } else {
    // Backwards: post-base and below-base forms, until the base.
    scratch[0].copy(c.virama);
    scratch[2].copy(c.virama);
    let sectionFeature = c.pstf;
    let sectionPosition = Pos.POSTBASE_CONSONANT;
    let position = Pos.SYLLABLE_BASE;
    let lastClass = Syl.COUNT;
    scan: for (g = onePastLast.prev; ; g = g.prev) {
      const k = g.syllabicClass;
      switch (k) {
        case Syl.CONSONANT:
        case Syl.RA:
        case Syl.CONSONANT_WITH_STACKER:
        case Syl.CONSONANT_MEDIAL: {
          scratch[1].copy(g);
          substitute1(c, c.locl, SKIP_ZWNJ | SKIP_ZWJ, scratch[1]);
          base = g;
          if (
            wouldSubstitute(c.pref, 0, scratch, 0, 2) ||
            wouldSubstitute(c.pref, 0, scratch, 1, 2) ||
            wouldSubstitute(c.vatu, 0, scratch, 0, 2) ||
            wouldSubstitute(c.vatu, 0, scratch, 1, 2)
          ) {
            position = Pos.POSTBASE_CONSONANT;
          } else {
            for (;;) {
              if (
                wouldSubstitute(sectionFeature, 0, scratch, 0, 2) ||
                wouldSubstitute(sectionFeature, 0, scratch, 1, 2)
              ) {
                position = sectionPosition;
                break;
              } else if (sectionPosition === Pos.POSTBASE_CONSONANT) {
                sectionFeature = c.blwf;
                sectionPosition = Pos.BELOWBASE_CONSONANT;
              } else break scan;
            }
          }
          if (lastConsonant === null) {
            lastConsonant = g;
            lastConsonantPosition = position;
          }
          g.syllabicPosition = position;
          break;
        }
        case Syl.VOWEL:
        case Syl.PLACEHOLDER:
        case Syl.DOTTED_CIRCLE:
          base = g;
          break scan;
        case Syl.HALANT:
          // An explicit half form: before the base.
          if (lastClass === Syl.ZWJ) break scan;
          g.syllabicPosition = position;
          break;
        case Syl.NUKTA:
        case Syl.ZWJ:
        case Syl.ZWNJ:
          g.syllabicPosition = position;
          break;
      }
      lastClass = k;
      if (g === onePastReph) break;
    }
  }

  // The reph, now that the base is known.
  if (onePastReph !== first) {
    let rephPosition: number = Pos.RA_TO_BECOME_REPH;
    let flags = rephFlags;
    if (base === onePastLast) {
      rephPosition = Pos.SYLLABLE_BASE;
      flags = 0;
      base = onePastReph = first;
    }
    for (let i = 0; i < rephCount; i++) {
      firstGlyphs[i].syllabicPosition = rephPosition;
      firstGlyphs[i].flags |= flags;
    }
  }
  if (base !== onePastLast) {
    base.syllabicPosition = Pos.SYLLABLE_BASE;
    if (lastConsonant === null) lastConsonant = base;
  }

  // Nuktas before halants and Vedic signs.
  for (let r = onePastLast.prev; r !== before;) {
    if (r.syllabicClass === Syl.NUKTA) {
      let p = r.prev;
      while (
        p !== before &&
        (p.syllabicClass === Syl.HALANT || p.syllabicClass === Syl.VEDIC_SIGN)
      ) {
        const np = p.prev;
        swap(p, p.next);
        p = np;
      }
      r = p;
    } else r = r.prev;
  }

  // Pre-base matras sort backwards among themselves: positions times 16.
  let leftMatras = 0;
  for (g = before.next; g !== onePastLast; g = g.next) {
    let p = g.syllabicPosition << 4;
    if (p === Pos.PREBASE_MATRA << 4) p += (15 - leftMatras++) & 0xf;
    g.syllabicPosition = p & 0xff;
  }

  // What attaches to the consonants and matras before it.
  attach(
    onePastReph,
    base,
    Pos.RA_TO_BECOME_REPH << 4,
    lastConsonant !== null ? lastConsonant.next : onePastLast,
    onePastLast,
    (lastConsonantPosition << 4) & 0xff,
  );

  sortBySyllabicPosition(before.next, onePastLast);
  for (g = before.next; g !== onePastLast; g = g.next) g.syllabicPosition >>= 4;

  // Half forms before the base (but before ZWNJ), below-base ones.
  {
    const baseFlags = c.indic.blwfPostOnly ? 0 : GFlag.BLWF;
    let lastClass = 0;
    for (g = base.prev; g !== before; g = g.prev) {
      let f = baseFlags;
      if (lastClass !== Syl.ZWNJ) f |= GFlag.HALF;
      g.flags |= f;
      lastClass = g.syllabicClass;
    }
  }
  // After the base: below-base, above-base and post-base forms, and pre-base reordering ones.
  {
    let last: Glyph | null = null;
    for (g = base.next; g !== onePastLast; g = g.next) {
      scratch[1].copy(g);
      if (wouldSubstitute(c.pref, 0, scratch, 0, 2) && last !== null) {
        last.flags |= GFlag.PREF;
        g.flags |= GFlag.PREF;
      }
      g.flags |= GFlag.BLWF | GFlag.ABVF | GFlag.PSTF;
      scratch[0].copy(scratch[1]);
      last = g;
    }
  }
  if (base !== onePastLast) {
    base.syllabicPosition = Pos.SYLLABLE_BASE;
    let n = base.next;
    while (
      n !== onePastLast &&
      n.syllabicPosition < Pos.SYLLABLE_BASE &&
      (n.syllabicClass === Syl.HALANT ||
        n.syllabicClass === Syl.VEDIC_SIGN ||
        n.syllabicClass === Syl.NUKTA ||
        n.syllabicClass === Syl.ZWJ ||
        n.syllabicClass === Syl.ZWNJ)
    ) {
      n.syllabicPosition = Pos.SYLLABLE_BASE;
      n = n.next;
    }
  }
  return onePastLast;
}

// Attachment walks, two at once (positions times 16).
const atPosition = new Int32Array(2);
const atNotPreBase = new Int32Array(2);
const atClass = new Int32Array(2);
const atGlyph: Glyph[] = [run, run];
const atEnd: Glyph[] = [run, run];

function attach(
  a0: Glyph,
  e0: Glyph,
  p0: number,
  a1: Glyph,
  e1: Glyph,
  p1: number,
): void {
  atGlyph[0] = a0;
  atEnd[0] = e0;
  atPosition[0] = atNotPreBase[0] = p0;
  atGlyph[1] = a1;
  atEnd[1] = e1;
  atPosition[1] = atNotPreBase[1] = p1;
  atClass[0] = atClass[1] = Syl.COUNT;
  for (;;) {
    let done = true;
    for (let s = 0; s < 2; s++) {
      if (atGlyph[s] === atEnd[s]) continue;
      const g = atGlyph[s];
      const k = g.syllabicClass;
      switch (k) {
        case Syl.CONSONANT:
        case Syl.RA:
        case Syl.CONSONANT_WITH_STACKER:
        case Syl.CONSONANT_MEDIAL:
          g.syllabicPosition = Pos.PREBASE_CONSONANT << 4;
          atPosition[s] = Pos.PREBASE_CONSONANT << 4;
          break;
        case Syl.MATRA_POST:
        case Syl.MATRA:
          if (k === Syl.MATRA_POST && atClass[s] === Syl.SYLLABLE_MODIFIER)
            g.prev.syllabicPosition = g.syllabicPosition;
          atPosition[s] = g.syllabicPosition;
          if (atPosition[s] >> 4 !== Pos.PREBASE_MATRA)
            atNotPreBase[s] = atPosition[s];
          break;
        case Syl.HALANT:
          if (atPosition[s] >> 4 === Pos.PREBASE_MATRA) {
            g.syllabicPosition = atNotPreBase[s];
            break;
          }
          g.syllabicPosition = atPosition[s];
          break;
        case Syl.NUKTA:
        case Syl.ZWJ:
        case Syl.ZWNJ:
          g.syllabicPosition = atPosition[s];
          break;
      }
      atClass[s] = k;
      atGlyph[s] = g.next;
      done = false;
    }
    if (done) break;
  }
}

/** Final reordering of a syllable shaped so far: matras, reph, pre-base forms. */
function endCluster(): void {
  const c = config;
  if (c.shaper !== Shaper.INDIC || run.next === run) return;
  const viramaId = c.virama.id;
  for (let g = run.next; g !== run; g = g.next) {
    if (viramaId && g.id === viramaId) {
      g.syllabicClass = Syl.HALANT;
      g.flags &= ~(GFlag.LIGATURE | GFlag.MULTIPLE_SUBSTITUTION);
    } else if (g.flags & GFlag.LIGATURE) g.syllabicClass = Syl.COUNT;
  }
  // The base.
  let base: Glyph = run;
  {
    let after = run.next;
    while (after !== run && after.syllabicPosition < Pos.SYLLABLE_BASE)
      after = after.next;
    if (after !== run) {
      base = after;
      if (c.pref && after.next !== run) {
        let at = after.next;
        while (at !== run && !(at.flags & GFlag.PREF)) at = at.next;
        let prefable = at;
        if (
          prefable !== run &&
          (!(prefable.flags & GFlag.GENERATED_BY_GSUB) ||
            !(prefable.flags & GFlag.LIGATURE) ||
            prefable.flags & GFlag.MULTIPLE_SUBSTITUTION)
        ) {
          while (prefable !== run && prefable.syllabicClass === Syl.HALANT)
            prefable = prefable.next;
          if (prefable !== run) {
            prefable.syllabicPosition = Pos.SYLLABLE_BASE;
            base = prefable;
          }
        }
      }
      if (c.script === Script.MALAYALAM) {
        let at = base.next;
        while (at !== run) {
          while (
            at !== run &&
            (at.syllabicClass === Syl.ZWJ || at.syllabicClass === Syl.ZWNJ)
          )
            at = at.next;
          if (at !== run && at.syllabicClass === Syl.HALANT) at = at.next;
          else break;
          while (
            at !== run &&
            (at.syllabicClass === Syl.ZWJ || at.syllabicClass === Syl.ZWNJ)
          )
            at = at.next;
          if (
            at !== run &&
            isConsonant(at.syllabicClass) &&
            at.syllabicPosition === Pos.BELOWBASE_CONSONANT
          ) {
            at.syllabicPosition = Pos.SYLLABLE_BASE;
            base = at;
          }
        }
      }
    }
    if (
      base !== run &&
      base.prev !== run &&
      base.syllabicPosition > Pos.SYLLABLE_BASE
    )
      base = base.prev;
    if (base === run && base.prev.syllabicClass === Syl.ZWJ) base = base.prev;
    if (base !== run)
      while (
        base.prev !== run &&
        (base.syllabicClass === Syl.NUKTA || base.syllabicClass === Syl.HALANT)
      )
        base = base.prev;
  }

  // Pre-base matras to just before the base (or a halant before it).
  if (base.prev !== run && run.prev !== run.next) {
    const firstGlyph = run.next;
    let to = base.prev;
    if (base === run) to = to.prev;
    if (c.script !== Script.MALAYALAM && c.script !== Script.TAMIL) {
      let lastGlyph = to.next;
      for (;;) {
        while (
          to !== firstGlyph &&
          !(
            to.syllabicClass === Syl.MATRA ||
            to.syllabicClass === Syl.MATRA_POST ||
            to.syllabicClass === Syl.HALANT
          )
        ) {
          lastGlyph = to;
          to = to.prev;
        }
        if (
          to.syllabicClass !== Syl.HALANT ||
          to.syllabicPosition === Pos.PREBASE_MATRA
        ) {
          to = firstGlyph;
          break;
        } else if (
          to !== firstGlyph &&
          lastGlyph !== run &&
          lastGlyph.syllabicClass === Syl.ZWJ
        )
          to = to.prev;
        else break;
      }
    }
    if (to !== firstGlyph && to.syllabicPosition !== Pos.PREBASE_MATRA) {
      for (let m = to.prev; m !== run;) {
        const mp = m.prev;
        if (m.syllabicPosition === Pos.PREBASE_MATRA) {
          unlink(m);
          insertAfter(to, m);
          to = m.prev;
        }
        m = mp;
      }
    }
  }

  // The reph, when it's a glyph of its own.
  let first = run.next;
  const second = first.next;
  if (
    first.syllabicPosition === Pos.RA_TO_BECOME_REPH &&
    second !== run &&
    second.syllabicPosition !== Pos.RA_TO_BECOME_REPH
  ) {
    const rp = c.indic.rephPosition;
    let to: Glyph | null = null;
    for (let g = first; g !== base;) {
      const next = g.next;
      if (g.syllabicClass === Syl.HALANT) {
        to = g;
        if (
          next !== base &&
          (next.syllabicClass === Syl.ZWJ || next.syllabicClass === Syl.ZWNJ)
        )
          to = next;
        break;
      }
      g = next;
    }
    if (to === null) {
      if (rp === RephPos.AFTER_SUBJOINED) {
        for (let g = base; g !== run; g = g.next) {
          const p = g.syllabicPosition;
          if (
            p === Pos.POSTBASE_CONSONANT ||
            p === Pos.AFTER_POST ||
            p === Pos.SMVD
          ) {
            to = g.prev;
            break;
          }
        }
      } else if (rp === RephPos.AFTER_MAIN) {
        for (let g = base; g !== run; g = g.next)
          if (g.syllabicPosition > Pos.AFTER_MAIN) {
            to = g.prev;
            break;
          }
      }
    }
    if (to === null) {
      for (let g = run.prev; g !== run; g = g.prev)
        if (g.syllabicPosition !== Pos.SMVD) {
          to = g;
          break;
        }
      // Matras still come after it.
      if (to !== null && to.syllabicClass === Syl.HALANT) {
        for (let m = base.next; m !== to; m = m.next) {
          const k = m.syllabicClass;
          if (
            k === Syl.MATRA ||
            k === Syl.MATRA_POST ||
            k === Syl.CONSONANT_MEDIAL
          )
            to = to.prev;
        }
      }
    }
    if (to !== null && first !== to) {
      unlink(first);
      insertAfter(to, first);
    }
  }

  // Pre-base reordering consonants.
  if (c.pref) {
    first = run.next;
    let pref: Glyph | null = null;
    for (let g = base.next; g !== run; g = g.next)
      if (g.flags & GFlag.PREF) {
        pref = g;
        break;
      }
    if (pref !== null && pref.flags & GFlag.GENERATED_BY_GSUB) {
      let to = first;
      let last = base;
      for (let g = base.prev; g !== run; g = g.prev) {
        const k = g.syllabicClass;
        if (
          k === Syl.MATRA ||
          k === Syl.MATRA_POST ||
          k === Syl.CONSONANT_MEDIAL ||
          k === Syl.HALANT
        ) {
          to = last;
          break;
        }
        last = g;
      }
      if (to !== first) {
        const p = to.prev;
        if (
          p.syllabicClass === Syl.HALANT &&
          (to.syllabicClass === Syl.ZWJ || to.syllabicClass === Syl.ZWNJ)
        )
          to = to.next;
      }
      unlink(pref);
      insertBefore(to, pref);
    }
  }

  first = run.next;
  if (first.syllabicPosition === Pos.PREBASE_MATRA && clusterAtStartOfWord)
    first.flags |= GFlag.INIT;
}
