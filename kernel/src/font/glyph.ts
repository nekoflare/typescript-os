// Glyphs being shaped: a doubly linked list around a sentinel, the nodes
// pooled and reused, each with what shaping keeps of it.
import type { Face } from "./sfnt";
import { GlyphClass } from "./sfnt";
import {
  combiningClassOf,
  flagsOf,
  joiningOf,
  record,
  syllabicClassOf,
  syllabicPositionOf,
  UFlag,
} from "./ucd";

/** What shaping marks glyphs with. */
export const enum GFlag {
  // Joining forms (feature filters, as their features number them).
  ISOL = 1 << 0,
  FINA = 1 << 1,
  FIN2 = 1 << 2,
  FIN3 = 1 << 3,
  MEDI = 1 << 4,
  MED2 = 1 << 5,
  INIT = 1 << 6,
  LJMO = 1 << 7,
  VJMO = 1 << 8,
  TJMO = 1 << 9,
  RPHF = 1 << 10,
  BLWF = 1 << 11,
  HALF = 1 << 12,
  PSTF = 1 << 13,
  ABVF = 1 << 14,
  PREF = 1 << 15,
  NUMR = 1 << 16,
  FRAC = 1 << 17,
  DNOM = 1 << 18,
  CFAR = 1 << 19,
  DO_NOT_DECOMPOSE = 1 << 20,
  FIRST_IN_MULTIPLE_SUBSTITUTION = 1 << 21,
  NO_BREAK = 1 << 22,
  CURSIVE = 1 << 23,
  GENERATED_BY_GSUB = 1 << 24,
  USED_IN_GPOS = 1 << 25,
  LIGATURE = 1 << 28,
  MULTIPLE_SUBSTITUTION = 1 << 29,
}

/** The feature filters (isol to cfar). */
export const FEATURE_MASK = (1 << 20) - 1;
export const JOINING_MASK = 0x7f;

export class Glyph {
  prev: Glyph;
  next: Glyph;
  cp = 0;
  id = 0;
  uid = 0;
  /** The input code point it came from. */
  user = 0;
  flags = 0;
  uflags = 0;
  joiningType = 0;
  joiningFeature = 0;
  syllabicClass = 0;
  syllabicPosition = 0;
  ccc = 0;
  /** Sort keys, and cursive attachment flags in GPOS. */
  markOrdering = 0;
  glyphClass = 0;
  markAttachClass = 0;
  ligatureUid = 0;
  ligatureCount = 0;
  ligatureIndex = 0;
  offsetX = 0;
  offsetY = 0;
  advanceX = 0;
  advanceY = 0;
  attach: Glyph | null = null;
  sortKey = 0;
  sortInterval = 0;
  /** The lookup pass it waits for (0: none). */
  pending = 0;

  constructor() {
    this.prev = this;
    this.next = this;
  }

  /** Everything but the links. */
  copy(g: Glyph): void {
    this.cp = g.cp;
    this.id = g.id;
    this.uid = g.uid;
    this.user = g.user;
    this.flags = g.flags;
    this.uflags = g.uflags;
    this.joiningType = g.joiningType;
    this.joiningFeature = g.joiningFeature;
    this.syllabicClass = g.syllabicClass;
    this.syllabicPosition = g.syllabicPosition;
    this.ccc = g.ccc;
    this.markOrdering = g.markOrdering;
    this.glyphClass = g.glyphClass;
    this.markAttachClass = g.markAttachClass;
    this.ligatureUid = g.ligatureUid;
    this.ligatureCount = g.ligatureCount;
    this.ligatureIndex = g.ligatureIndex;
    this.offsetX = g.offsetX;
    this.offsetY = g.offsetY;
    this.advanceX = g.advanceX;
    this.advanceY = g.advanceY;
    this.attach = g.attach;
    this.sortKey = g.sortKey;
    this.sortInterval = g.sortInterval;
    this.pending = 0;
  }

  /** Everything but the links and the input code point. */
  set(g: Glyph): void {
    const user = this.user;
    this.copy(g);
    this.user = user;
  }
}

const pool: Glyph[] = [];

export function newGlyph(): Glyph {
  const g = pool.length ? (pool.pop() as Glyph) : new Glyph();
  g.prev = g;
  g.next = g;
  return g;
}

export function freeGlyphNode(g: Glyph): void {
  g.attach = null;
  g.pending = 0;
  pool.push(g);
}

/** Sets `g` to code point `cp`'s glyph in `face`, as it comes. */
export function glyphFor(face: Face, cp: number, user: number, g: Glyph): void {
  const r = record(cp);
  g.cp = cp;
  g.user = user;
  g.uid = 0;
  g.flags = 0;
  g.joiningType = joiningOf(r);
  g.joiningFeature = 0;
  g.uflags = flagsOf(r);
  g.syllabicClass = syllabicClassOf(r);
  g.syllabicPosition = syllabicPositionOf(r);
  g.ccc = combiningClassOf(r);
  g.markOrdering = 0;
  g.id = face.glyphId(cp) & 0xffff;
  if (face.gdef) setClasses(face, g);
  else {
    // Without GDEF: marks are what Unicode calls nonspacing.
    g.glyphClass =
      g.uflags & UFlag.IGNORABLE || !(g.uflags & UFlag.NSM)
        ? GlyphClass.BASE
        : GlyphClass.MARK;
    g.markAttachClass = 0;
  }
  g.ligatureUid = 0;
  g.ligatureCount = 0;
  g.ligatureIndex = 0;
  g.offsetX = 0;
  g.offsetY = 0;
  g.advanceX = 0;
  g.advanceY = 0;
  g.attach = null;
  g.sortKey = 0;
  g.sortInterval = 0;
  g.pending = 0;
}

/** A glyph's GDEF classes (none without GDEF). */
export function setClasses(face: Face, g: Glyph): void {
  g.glyphClass = face.glyphClass(g.id);
  g.markAttachClass =
    g.glyphClass === GlyphClass.MARK ? face.markAttachClass(g.id) : 0;
}

export const insertAfter = (anchor: Glyph, g: Glyph): void => {
  g.prev = anchor;
  g.next = anchor.next;
  g.prev.next = g;
  g.next.prev = g;
};

export const insertBefore = (anchor: Glyph, g: Glyph): void => {
  g.next = anchor;
  g.prev = anchor.prev;
  g.prev.next = g;
  g.next.prev = g;
};

export const unlink = (g: Glyph): void => {
  g.prev.next = g.next;
  g.next.prev = g.prev;
};

/** Swaps two glyphs' places in their list. */
export function swap(a: Glyph, b: Glyph): void {
  const aPrev = a.prev;
  const aNext = a.next;
  const bPrev = b.prev;
  const bNext = b.next;
  a.prev = bPrev === a ? b : bPrev;
  a.next = bNext === a ? b : bNext;
  b.prev = aPrev === b ? a : aPrev;
  b.next = aNext === b ? a : aNext;
  a.prev.next = a;
  a.next.prev = a;
  b.prev.next = b;
  b.next.prev = b;
}

/** Stable sort of [first, end) by markOrdering. */
export function sortByMarkOrdering(first: Glyph, end: Glyph): void {
  const before = first.prev;
  for (let f = first; f !== end;) {
    const next = f.next;
    const v = f.markOrdering;
    for (let b = f; b.prev !== before;) {
      if (b.prev.markOrdering > v) swap(b, b.prev);
      else break;
    }
    f = next;
  }
}

/** Stable sort of [first, end) by syllabicPosition. */
export function sortBySyllabicPosition(first: Glyph, end: Glyph): void {
  const before = first.prev;
  for (let f = first; f !== end;) {
    const next = f.next;
    const v = f.syllabicPosition;
    for (let b = f; b.prev !== before;) {
      if (b.prev.syllabicPosition > v) swap(b, b.prev);
      else break;
    }
    f = next;
  }
}
