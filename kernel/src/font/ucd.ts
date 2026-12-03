// The Unicode properties shaping needs (from ./ucd-data, which
// tools/ucd.mjs generates), decoded into typed arrays the first time any
// is asked for, in each agent that sets text.
import {
  DECOMPOSITIONS,
  MIRRORS,
  RANGES,
  RECORDS,
  SCRIPT_SETS,
  SCRIPT_SHAPERS,
  SCRIPT_TAGS,
} from "./ucd-data";

/** Bidi classes, as segmentation groups them. */
export const enum Bidi {
  NI = 0,
  BN = 1,
  L = 2,
  R = 3,
  NSM = 4,
  AL = 5,
  AN = 6,
  EN = 7,
  ES = 8,
  ET = 9,
  CS = 10,
}

/** Flags (tools/ucd.mjs's FLAG). */
export const enum UFlag {
  MCM = 1,
  IGNORABLE = 2,
  OPEN_BRACKET = 4,
  CLOSE_BRACKET = 8,
  MIRRORED = 12,
  WORD = 16,
  DIGIT = 32,
  NSM = 64,
  RHS = 128,
}

/** Arabic joining types. */
export const enum Joining {
  NONE = 0,
  LEFT = 1,
  DUAL = 2,
  FORCE = 3,
  RIGHT = 4,
  TRANSPARENT = 5,
}

/** Scripts that segmentation treats specially (the order of tools/ucd.mjs's SCRIPTS). */
export const enum Script {
  NONE = 0,
  ARABIC = 4,
  BENGALI = 11,
  COMMON = 29,
  INHERITED = 30,
  DEVANAGARI = 32,
  GUJARATI = 46,
  GURMUKHI = 48,
  HANGUL = 50,
  HEBREW = 54,
  KANNADA = 61,
  KHMER = 67,
  LAO = 71,
  LATIN = 72,
  MALAYALAM = 82,
  ORIYA = 118,
  TAMIL = 150,
  TELUGU = 153,
  THAI = 155,
}

/** Shapers. */
export const enum Shaper {
  DEFAULT = 0,
  ARABIC = 1,
  HANGUL = 2,
  HEBREW = 3,
  INDIC = 4,
  KHMER = 5,
  MYANMAR = 6,
  TIBETAN = 7,
  USE = 8,
}

const DIGITS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const digitValue = new Uint8Array(128);

/** Reads tools/ucd.mjs's numbers out of a string. */
class Reader {
  s: string;
  i: number;
  constructor(s: string) {
    this.s = s;
    this.i = 0;
  }
  next(): number {
    let v = 0;
    let scale = 1;
    for (;;) {
      const d = digitValue[this.s.charCodeAt(this.i++)];
      if (d < 32) return v + d * scale;
      v += (d - 32) * scale;
      scale *= 32;
    }
  }
}

let ready = false;
let rec0 = new Uint32Array(0);
let rec1 = new Uint32Array(0);
let starts = new Uint32Array(0);
let rangeRecord = new Uint16Array(0);
/** Records of the first 2048 code points, looked up directly. */
const low = new Uint16Array(0x800);
let setStart = new Uint16Array(0);
let setScripts = new Uint8Array(0);
let decompCp = new Uint32Array(0);
let decompInfo = new Uint8Array(0);
let decompA = new Uint32Array(0);
let decompB = new Uint32Array(0);
let mirrorCp = new Uint32Array(0);
let mirrorTo = new Uint32Array(0);
/** Two-code-point decompositions by their first code point: what composes with what. */
let parentBase = new Uint32Array(0);
let parentCp = new Uint32Array(0);

function init(): void {
  ready = true;
  for (let i = 0; i < 64; i++) digitValue[DIGITS.charCodeAt(i)] = i;
  let r = new Reader(RECORDS);
  const nr = r.next();
  rec0 = new Uint32Array(nr);
  rec1 = new Uint32Array(nr);
  for (let i = 0; i < nr; i++) {
    rec0[i] = r.next();
    rec1[i] = r.next();
  }
  r = new Reader(RANGES);
  const n = r.next();
  starts = new Uint32Array(n);
  rangeRecord = new Uint16Array(n);
  let c = 0;
  for (let i = 0; i < n; i++) {
    c += r.next();
    starts[i] = c;
    rangeRecord[i] = r.next();
  }
  for (let cp = 0, i = 0; cp < 0x800; cp++) {
    while (i + 1 < n && starts[i + 1] <= cp) i++;
    low[cp] = rangeRecord[i];
  }
  r = new Reader(SCRIPT_SETS);
  const ns = r.next();
  setStart = new Uint16Array(ns + 1);
  const scripts: number[] = [];
  for (let i = 0; i < ns; i++) {
    setStart[i] = scripts.length;
    const k = r.next();
    for (let j = 0; j < k; j++) scripts.push(r.next());
  }
  setStart[ns] = scripts.length;
  setScripts = new Uint8Array(scripts);
  r = new Reader(DECOMPOSITIONS);
  const nd = r.next();
  decompCp = new Uint32Array(nd);
  decompInfo = new Uint8Array(nd);
  decompA = new Uint32Array(nd);
  decompB = new Uint32Array(nd);
  c = 0;
  let pairs = 0;
  for (let i = 0; i < nd; i++) {
    c += r.next();
    decompCp[i] = c;
    decompInfo[i] = r.next();
    decompA[i] = r.next();
    decompB[i] = r.next();
    if ((decompInfo[i] & 3) === 2) pairs++;
  }
  // Parents, sorted by base then by code point.
  const order: number[] = [];
  for (let i = 0; i < nd; i++) if ((decompInfo[i] & 3) === 2) order.push(i);
  order.sort((x, y) => decompA[x] - decompA[y] || decompCp[x] - decompCp[y]);
  parentBase = new Uint32Array(pairs);
  parentCp = new Uint32Array(pairs);
  for (let i = 0; i < pairs; i++) {
    parentBase[i] = decompA[order[i]];
    parentCp[i] = decompCp[order[i]];
  }
  r = new Reader(MIRRORS);
  const nm = r.next();
  mirrorCp = new Uint32Array(nm);
  mirrorTo = new Uint32Array(nm);
  c = 0;
  for (let i = 0; i < nm; i++) {
    c += r.next();
    const z = r.next();
    mirrorCp[i] = c;
    mirrorTo[i] = c + (z & 1 ? -(z + 1) / 2 : z / 2);
  }
}

/** The number of `cp`'s properties, for the accessors below. */
export function record(cp: number): number {
  if (!ready) init();
  if (cp < 0x800) return low[cp];
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= cp) lo = mid;
    else hi = mid - 1;
  }
  return rangeRecord[lo];
}

export const bidiOf = (r: number): number => rec0[r] & 15;
export const flagsOf = (r: number): number => (rec0[r] >>> 4) & 255;
export const graphemeOf = (r: number): number => (rec0[r] >>> 12) & 31;
export const joiningOf = (r: number): number => (rec0[r] >>> 17) & 7;
export const syllabicClassOf = (r: number): number => (rec0[r] >>> 20) & 63;
export const syllabicPositionOf = (r: number): number => rec0[r] >>> 26;
export const combiningClassOf = (r: number): number => rec1[r] & 255;
/** The script (below 256) or set of scripts (256 + its number). */
export const scriptOf = (r: number): number => rec1[r] >>> 8;

export const combiningClass = (cp: number): number =>
  combiningClassOf(record(cp));

/** A set of scripts' first script and how many there are. */
export const setFirst = (set: number): number => setStart[set];
export const setCount = (set: number): number =>
  setStart[set + 1] - setStart[set];
export const setScript = (i: number): number => setScripts[i];

/** The OpenType tag of a script, as a number. */
export function scriptTag(script: number): number {
  const i = 4 * script;
  return (
    ((SCRIPT_TAGS.charCodeAt(i) << 24) |
      (SCRIPT_TAGS.charCodeAt(i + 1) << 16) |
      (SCRIPT_TAGS.charCodeAt(i + 2) << 8) |
      SCRIPT_TAGS.charCodeAt(i + 3)) >>>
    0
  );
}

export const scriptShaper = (script: number): number =>
  SCRIPT_SHAPERS.charCodeAt(script) - 48;

/** The index of `cp`'s canonical decomposition, or -1. */
export function decomposition(cp: number): number {
  if (!ready) init();
  if (cp < 0xc0) return -1;
  let lo = 0;
  let hi = decompCp.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = decompCp[mid];
    if (v === cp) return mid;
    if (v < cp) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}
/** A decomposition's size (1 or 2). */
export const decompositionSize = (d: number): number => decompInfo[d] & 3;
/** Whether its second code point isn't decomposed again. */
export const decompositionNoRecurse = (d: number): boolean =>
  (decompInfo[d] & 8) !== 0;
export const decompositionFirst = (d: number): number => decompA[d];
export const decompositionSecond = (d: number): number => decompB[d];

/** The first of the compositions `cp` is the first code point of (-1: none); parentEnd ends them. */
export function parentStart(cp: number): number {
  if (!ready) init();
  let lo = 0;
  let hi = parentBase.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (parentBase[mid] < cp) lo = mid + 1;
    else hi = mid;
  }
  return lo < parentBase.length && parentBase[lo] === cp ? lo : -1;
}
export function parentEnd(start: number): number {
  const cp = parentBase[start];
  let i = start;
  while (i < parentBase.length && parentBase[i] === cp) i++;
  return i;
}
export const parentCodepoint = (i: number): number => parentCp[i];

/** The mirror image of `cp` (Bidi_Mirroring_Glyph), or 0. */
export function mirrorOf(cp: number): number {
  if (!ready) init();
  let lo = 0;
  let hi = mirrorCp.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = mirrorCp[mid];
    if (v === cp) return mirrorTo[mid];
    if (v < cp) lo = mid + 1;
    else hi = mid - 1;
  }
  return 0;
}
