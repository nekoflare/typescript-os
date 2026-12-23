// Made from ../samples/intra.ts by scripts/samples16.mjs: change that instead.
// Intra prediction (8.3).
//
// All these write a block at `at` in `px`, whose lines are `step` apart,
// from the samples around it there. `avail` says which of those may be
// used (`Edge`). They return 0, or 1 if the mode needs samples that aren't
// available (a damaged stream): then they've written nothing. `max`:
// (1 << bit depth) - 1; the middle grey is (max + 1) >> 1.
//
// The diagonal modes of 4x4 and 8x8 blocks are done alike: the few values
// they have are made first, into `SEQ`, and each line of the block is a
// piece of that, a little further on (or back) than the line before.
//
// (Parameters are made integers first, conditions are statements and small
// things are written out where they're needed: jsosc keeps numbers in
// registers so.)

/** What's available around a block. */
export const enum Edge {
  LEFT = 1,
  TOP = 2,
  /** The samples above, right of the block (as many as it's wide). If only these are missing, the last one above stands for them (8.3.1.2, 8.3.2.2). */
  TOP_RIGHT = 4,
  TOP_LEFT = 8,
  /** `predict16x16` and `predictChroma`: LEFT is the upper half's, this the lower half's. */
  LEFT_LOWER = 16,
}

/** Which edges each of the nine modes of 4x4 and 8x8 blocks can't do without. */
const NEEDS = new Int8Array([2, 1, 0, 2, 11, 11, 11, 2, 1]);

/**
 * The values of a diagonal mode. Modes whose odd lines are of another
 * filter than the even ones have theirs from `Seq.ODD` on.
 */
const SEQ = new Int32Array(64);
const enum Seq {
  ODD = 32,
}

/**
 * Lines of `n` samples out of `SEQ`: the even ones from `even` on, the odd
 * ones from `odd`, both `by` further for each two lines.
 */
function putSeq(
  px: Uint16Array,
  at: number,
  step: number,
  n: number,
  even: number,
  odd: number,
  by: number,
): void {
  const size = n | 0;
  const s = step | 0;
  const d = by | 0;
  let line = at | 0;
  let a = even | 0;
  let b = odd | 0;
  for (let y = 0; y < size; y += 2) {
    const to = line;
    const next = (to + s) | 0;
    const from = a;
    const from2 = b;
    for (let x = 0; x < size; x++) px[to + x] = SEQ[from + x];
    for (let x = 0; x < size; x++) px[next + x] = SEQ[from2 + x];
    line = (next + s) | 0;
    a = (from + d) | 0;
    b = (from2 + d) | 0;
  }
}

/** One value in a block, `width` * `height`. */
function putFlat(
  px: Uint16Array,
  at: number,
  step: number,
  width: number,
  height: number,
  value: number,
): void {
  const w = width | 0;
  const h = height | 0;
  const s = step | 0;
  const v = value | 0;
  let line = at | 0;
  for (let y = 0; y < h; y++) {
    const to = line;
    for (let x = 0; x < w; x++) px[to + x] = v;
    line = (to + s) | 0;
  }
}

/** Intra_4x4 prediction (8.3.1.2), `mode` 0 to 8. */
export function predict4x4(
  px: Uint16Array,
  at: number,
  step: number,
  mode: number,
  avail: number,
  max: number,
): number {
  const which = mode | 0;
  const has = avail | 0;
  const needs = NEEDS[which] | 0;
  if ((has & needs) !== needs) return 1;
  const s = step | 0;
  const at0 = at | 0;
  const above = (at0 - s) | 0;
  const at1 = (at0 + s) | 0;
  const at2 = (at1 + s) | 0;
  const at3 = (at2 + s) | 0;
  // m the corner, a to h above, i to l to the left.
  let a = 0;
  let b = 0;
  let c = 0;
  let d = 0;
  let i = 0;
  let j = 0;
  let k = 0;
  let l = 0;
  if ((has & Edge.TOP) !== 0) {
    a = px[above] | 0;
    b = px[above + 1] | 0;
    c = px[above + 2] | 0;
    d = px[above + 3] | 0;
  }
  if ((has & Edge.LEFT) !== 0) {
    i = px[at0 - 1] | 0;
    j = px[at1 - 1] | 0;
    k = px[at2 - 1] | 0;
    l = px[at3 - 1] | 0;
  }
  // Where the lines are in `SEQ` (putSeq).
  let even = 0;
  let odd = 0;
  let by = 0;
  if (which === 0) {
    SEQ[0] = a;
    SEQ[1] = b;
    SEQ[2] = c;
    SEQ[3] = d;
  } else if (which === 1) {
    for (let x = 0; x < 4; x++) px[at0 + x] = i;
    for (let x = 0; x < 4; x++) px[at1 + x] = j;
    for (let x = 0; x < 4; x++) px[at2 + x] = k;
    for (let x = 0; x < 4; x++) px[at3 + x] = l;
    return 0;
  } else if (which === 2) {
    const edges = has & (Edge.TOP | Edge.LEFT);
    let dc = ((max | 0) + 1) >> 1;
    if (edges === (Edge.TOP | Edge.LEFT))
      dc = (a + b + c + d + i + j + k + l + 4) >> 3;
    else if (edges !== 0) dc = (a + b + c + d + i + j + k + l + 2) >> 2;
    SEQ[0] = dc;
    SEQ[1] = dc;
    SEQ[2] = dc;
    SEQ[3] = dc;
  } else if (which === 8) {
    SEQ[0] = (i + j + 1) >> 1;
    SEQ[1] = (i + 2 * j + k + 2) >> 2;
    SEQ[2] = (j + k + 1) >> 1;
    SEQ[3] = (j + 2 * k + l + 2) >> 2;
    SEQ[4] = (k + l + 1) >> 1;
    SEQ[5] = (k + 3 * l + 2) >> 2;
    SEQ[6] = l;
    SEQ[7] = l;
    SEQ[8] = l;
    SEQ[9] = l;
    odd = 2;
    by = 4;
  } else if (which === 3 || which === 7) {
    let e = d;
    let f = d;
    let g = d;
    let h = d;
    if ((has & Edge.TOP_RIGHT) !== 0) {
      e = px[above + 4] | 0;
      f = px[above + 5] | 0;
      g = px[above + 6] | 0;
      h = px[above + 7] | 0;
    }
    const abc = (a + 2 * b + c + 2) >> 2;
    const bcd = (b + 2 * c + d + 2) >> 2;
    const cde = (c + 2 * d + e + 2) >> 2;
    const def = (d + 2 * e + f + 2) >> 2;
    const efg = (e + 2 * f + g + 2) >> 2;
    if (which === 3) {
      SEQ[0] = abc;
      SEQ[1] = bcd;
      SEQ[2] = cde;
      SEQ[3] = def;
      SEQ[4] = efg;
      SEQ[5] = (f + 2 * g + h + 2) >> 2;
      SEQ[6] = (g + 3 * h + 2) >> 2;
      odd = 1;
      by = 2;
    } else {
      SEQ[0] = (a + b + 1) >> 1;
      SEQ[1] = (b + c + 1) >> 1;
      SEQ[2] = (c + d + 1) >> 1;
      SEQ[3] = (d + e + 1) >> 1;
      SEQ[4] = (e + f + 1) >> 1;
      SEQ[Seq.ODD] = abc;
      SEQ[Seq.ODD + 1] = bcd;
      SEQ[Seq.ODD + 2] = cde;
      SEQ[Seq.ODD + 3] = def;
      SEQ[Seq.ODD + 4] = efg;
      odd = Seq.ODD;
      by = 1;
    }
  } else {
    const m = px[above - 1] | 0;
    const kji = (k + 2 * j + i + 2) >> 2;
    const jim = (j + 2 * i + m + 2) >> 2;
    const ima = (i + 2 * m + a + 2) >> 2;
    const mab = (m + 2 * a + b + 2) >> 2;
    const abc = (a + 2 * b + c + 2) >> 2;
    if (which === 4) {
      SEQ[0] = (l + 2 * k + j + 2) >> 2;
      SEQ[1] = kji;
      SEQ[2] = jim;
      SEQ[3] = ima;
      SEQ[4] = mab;
      SEQ[5] = abc;
      SEQ[6] = (b + 2 * c + d + 2) >> 2;
      even = 3;
      odd = 2;
      by = -2;
    } else if (which === 5) {
      SEQ[0] = jim;
      SEQ[1] = (m + a + 1) >> 1;
      SEQ[2] = (a + b + 1) >> 1;
      SEQ[3] = (b + c + 1) >> 1;
      SEQ[4] = (c + d + 1) >> 1;
      SEQ[Seq.ODD] = kji;
      SEQ[Seq.ODD + 1] = ima;
      SEQ[Seq.ODD + 2] = mab;
      SEQ[Seq.ODD + 3] = abc;
      SEQ[Seq.ODD + 4] = (b + 2 * c + d + 2) >> 2;
      even = 1;
      odd = Seq.ODD + 1;
      by = -1;
    } else {
      SEQ[0] = (l + k + 1) >> 1;
      SEQ[1] = (l + 2 * k + j + 2) >> 2;
      SEQ[2] = (k + j + 1) >> 1;
      SEQ[3] = kji;
      SEQ[4] = (j + i + 1) >> 1;
      SEQ[5] = jim;
      SEQ[6] = (i + m + 1) >> 1;
      SEQ[7] = ima;
      SEQ[8] = mab;
      SEQ[9] = abc;
      even = 6;
      odd = 4;
      by = -4;
    }
  }
  for (let x = 0; x < 4; x++) px[at0 + x] = SEQ[even + x];
  for (let x = 0; x < 4; x++) px[at1 + x] = SEQ[odd + x];
  const even2 = (even + by) | 0;
  const odd2 = (odd + by) | 0;
  for (let x = 0; x < 4; x++) px[at2 + x] = SEQ[even2 + x];
  for (let x = 0; x < 4; x++) px[at3 + x] = SEQ[odd2 + x];
  return 0;
}

/**
 * predict8x8's samples around the block, filtered (8.3.2.2.1), as one
 * line: from the lowest to the left (1) up (8), the corner (9), and on to
 * the right above (10 to 25). One more at each end, the same as the last,
 * so that the last taps of the filters ("p[14] + 3 * p[15]") are like all
 * the others.
 */
const LINE = new Int32Array(27);
const enum Line {
  LEFT = 8,
  CORNER = 9,
  TOP = 10,
}

/** Fill `LINE`'s part above. */
function lineAbove(px: Uint16Array, above: number, avail: number): void {
  const from = above | 0;
  const has = avail | 0;
  let b = px[from] | 0;
  let a = b;
  if ((has & Edge.TOP_LEFT) !== 0) a = px[from - 1] | 0;
  const known = (has & Edge.TOP_RIGHT) !== 0 ? 15 : 7;
  for (let x = 0; x < known; x++) {
    const c = px[from + x + 1] | 0;
    LINE[Line.TOP + x] = (a + 2 * b + c + 2) >> 2;
    a = b;
    b = c;
  }
  LINE[Line.TOP + known] = (a + 3 * b + 2) >> 2;
  // Beyond what there is, its last one, filtered with itself.
  for (let x = known + 1; x < 17; x++) LINE[Line.TOP + x] = b;
  if (known === 15) LINE[26] = LINE[25];
}

/** Fill `LINE`'s part to the left. */
function lineLeft(
  px: Uint16Array,
  at: number,
  step: number,
  avail: number,
): void {
  const s = step | 0;
  let from = ((at | 0) - 1) | 0;
  let b = px[from] | 0;
  let a = b;
  if ((avail & Edge.TOP_LEFT) !== 0) a = px[from - s] | 0;
  for (let y = 0; y < 7; y++) {
    from = (from + s) | 0;
    const c = px[from] | 0;
    LINE[Line.LEFT - y] = (a + 2 * b + c + 2) >> 2;
    a = b;
    b = c;
  }
  const last = (a + 3 * b + 2) >> 2;
  LINE[1] = last;
  LINE[0] = last;
}

/** `n` values of `SEQ`, `toBy` apart: `LINE`'s filtered again with three taps, their middles `fromBy` apart from `from` on. */
function mids(
  to: number,
  toBy: number,
  from: number,
  fromBy: number,
  n: number,
): void {
  const count = n | 0;
  const t = toBy | 0;
  const f = fromBy | 0;
  let k = from | 0;
  let i = to | 0;
  for (let c = 0; c < count; c++) {
    SEQ[i] = (LINE[k - 1] + 2 * LINE[k] + LINE[k + 1] + 2) >> 2;
    i = (i + t) | 0;
    k = (k + f) | 0;
  }
}

/** `n` values of `SEQ`, `toBy` apart: the means of two next to each other in `LINE`, from `from` on. */
function halves(to: number, toBy: number, from: number, n: number): void {
  const count = n | 0;
  const t = toBy | 0;
  const k = from | 0;
  let i = to | 0;
  for (let c = 0; c < count; c++) {
    SEQ[i] = (LINE[k + c] + LINE[k + c + 1] + 1) >> 1;
    i = (i + t) | 0;
  }
}

/** Intra_8x8 prediction (8.3.2.2), with its filtering of the samples around, `mode` 0 to 8. */
export function predict8x8(
  px: Uint16Array,
  at: number,
  step: number,
  mode: number,
  avail: number,
  max: number,
): number {
  const which = mode | 0;
  const has = avail | 0;
  const needs = NEEDS[which] | 0;
  if ((has & needs) !== needs) return 1;
  const s = step | 0;
  const at0 = at | 0;
  const above = (at0 - s) | 0;
  // DC takes what there is, the others what they need.
  const edges = which === 2 ? has : needs;
  if ((edges & Edge.TOP) !== 0) lineAbove(px, above, has);
  if ((edges & Edge.LEFT) !== 0) lineLeft(px, at0, s, has);
  if ((edges & Edge.TOP_LEFT) !== 0)
    LINE[Line.CORNER] = (px[above] + 2 * px[above - 1] + px[at0 - 1] + 2) >> 2;
  switch (which) {
    case 0:
      for (let x = 0; x < 8; x++) SEQ[x] = LINE[Line.TOP + x];
      putSeq(px, at0, s, 8, 0, 0, 0);
      break;
    case 1: {
      let line = at0;
      for (let y = 0; y < 8; y++) {
        const to = line;
        const v = LINE[Line.LEFT - y] | 0;
        for (let x = 0; x < 8; x++) px[to + x] = v;
        line = (to + s) | 0;
      }
      break;
    }
    case 2: {
      let top = 0;
      let left = 0;
      for (let x = 0; x < 8; x++) top = (top + LINE[Line.TOP + x]) | 0;
      for (let y = 0; y < 8; y++) left = (left + LINE[Line.LEFT - y]) | 0;
      let dc = ((max | 0) + 1) >> 1;
      if ((has & Edge.TOP) !== 0) {
        if ((has & Edge.LEFT) !== 0) dc = (top + left + 8) >> 4;
        else dc = (top + 4) >> 3;
      } else if ((has & Edge.LEFT) !== 0) dc = (left + 4) >> 3;
      putFlat(px, at0, s, 8, 8, dc);
      break;
    }
    case 3:
      mids(0, 1, 11, 1, 15);
      putSeq(px, at0, s, 8, 0, 1, 2);
      break;
    case 4:
      mids(0, 1, 2, 1, 15);
      putSeq(px, at0, s, 8, 7, 6, -2);
      break;
    case 5:
      // Every other one of the left's, then all of those above.
      mids(0, 1, 4, 2, 3);
      halves(3, 1, 9, 8);
      mids(Seq.ODD, 1, 3, 2, 3);
      mids(Seq.ODD + 3, 1, 9, 1, 8);
      putSeq(px, at0, s, 8, 3, Seq.ODD + 3, -1);
      break;
    case 6:
      // The two filters by turns up the left, then on above.
      halves(0, 2, 1, 8);
      mids(1, 2, 2, 1, 8);
      mids(16, 1, 10, 1, 6);
      putSeq(px, at0, s, 8, 14, 12, -4);
      break;
    case 7:
      halves(0, 1, 10, 11);
      mids(Seq.ODD, 1, 11, 1, 11);
      putSeq(px, at0, s, 8, 0, Seq.ODD, 1);
      break;
    default: {
      // By turns down the left, and its last one over and over.
      let k = 7;
      for (let i = 0; i < 14; i += 2) {
        SEQ[i] = (LINE[k] + LINE[k + 1] + 1) >> 1;
        SEQ[i + 1] = (LINE[k - 1] + 2 * LINE[k] + LINE[k + 1] + 2) >> 2;
        k = (k - 1) | 0;
      }
      for (let i = 14; i < 22; i++) SEQ[i] = LINE[1];
      putSeq(px, at0, s, 8, 0, 2, 4);
    }
  }
  return 0;
}

/** The sum of `n` samples `step` apart. */
function sumOf(px: Uint16Array, at: number, step: number, n: number): number {
  const count = n | 0;
  const s = step | 0;
  let from = at | 0;
  let sum = 0;
  for (let i = 0; i < count; i++) {
    sum = (sum + px[from]) | 0;
    from = (from + s) | 0;
  }
  return sum;
}

/** The line above into each of `height`. */
function copyAbove(
  px: Uint16Array,
  at: number,
  step: number,
  width: number,
  height: number,
): void {
  const w = width | 0;
  const h = height | 0;
  const s = step | 0;
  const above = ((at | 0) - s) | 0;
  let line = at | 0;
  for (let y = 0; y < h; y++) {
    const to = line;
    for (let x = 0; x < w; x++) px[to + x] = px[above + x];
    line = (to + s) | 0;
  }
}

/** The sample to the left into all of each line. */
function copyLeft(
  px: Uint16Array,
  at: number,
  step: number,
  width: number,
  height: number,
): void {
  const w = width | 0;
  const h = height | 0;
  const s = step | 0;
  let line = at | 0;
  for (let y = 0; y < h; y++) {
    const to = line;
    const v = px[to - 1] | 0;
    for (let x = 0; x < w; x++) px[to + x] = v;
    line = (to + s) | 0;
  }
}

/** Plane prediction (8.3.3.4, 8.3.4.4), of 16 or 8 samples each way: the factors of H and V are 5 and 34. */
function putPlane(
  px: Uint16Array,
  at: number,
  step: number,
  width: number,
  height: number,
  max: number,
): void {
  const m = max | 0;
  const s = step | 0;
  const w = width | 0;
  const h = height | 0;
  const at0 = at | 0;
  // Sums over the differences around the middle, outwards; the last
  // sample on the one side is the corner.
  const top = (at0 - s + (w >> 1) - 1) | 0;
  let hSum = 0;
  for (let i = 1; i <= w >> 1; i++)
    hSum = (hSum + Math.imul(i, px[top + i] - px[top - i])) | 0;
  let down = (at0 - 1 + Math.imul(h >> 1, s)) | 0;
  let up = (down - 2 * s) | 0;
  let vSum = 0;
  for (let i = 1; i <= h >> 1; i++) {
    vSum = (vSum + Math.imul(i, px[down] - px[up])) | 0;
    down = (down + s) | 0;
    up = (up - s) | 0;
  }
  let b = Math.imul(34, hSum);
  if (w === 16) b = Math.imul(5, hSum);
  b = (b + 32) >> 6;
  let c = Math.imul(34, vSum);
  if (h === 16) c = Math.imul(5, vSum);
  c = (c + 32) >> 6;
  // `down` is a line too far.
  const a = (16 * (px[down - s] + px[at0 - s + w - 1])) | 0;
  let start =
    (a + 16 - Math.imul(b, (w >> 1) - 1) - Math.imul(c, (h >> 1) - 1)) | 0;
  let line = at0;
  for (let y = 0; y < h; y++) {
    const to = line;
    let sum = start;
    for (let x = 0; x < w; x++) {
      let v = sum >> 5;
      if ((v & ~m) !== 0) v = v < 0 ? 0 : m;
      px[to + x] = v;
      sum = (sum + b) | 0;
    }
    start = (start + c) | 0;
    line = (to + s) | 0;
  }
}

/** Intra_16x16 prediction (8.3.3), `mode` 0 to 3. Its left samples are there if both halves are. */
export function predict16x16(
  px: Uint16Array,
  at: number,
  step: number,
  mode: number,
  avail: number,
  max: number,
): number {
  const both = Edge.LEFT | Edge.LEFT_LOWER;
  const left = (avail & both) === both;
  const top = (avail & Edge.TOP) !== 0;
  if (mode === 0) {
    if (!top) return 1;
    copyAbove(px, at, step, 16, 16);
  } else if (mode === 1) {
    if (!left) return 1;
    copyLeft(px, at, step, 16, 16);
  } else if (mode === 2) {
    let sum = 0;
    if (top) sum = sumOf(px, at - step, 1, 16) | 0;
    if (left) sum = (sum + sumOf(px, at - 1, step, 16)) | 0;
    let dc = (max + 1) >> 1;
    if (top && left) dc = (sum + 16) >> 5;
    else if (top || left) dc = (sum + 8) >> 4;
    putFlat(px, at, step, 16, 16, dc);
  } else {
    if (!top || !left || (avail & Edge.TOP_LEFT) === 0) return 1;
    putPlane(px, at, step, 16, 16, max);
  }
  return 0;
}

/** Chroma's prediction (8.3.4), of one plane, 8 wide and `height` (8 or 16) high; `mode` is intra_chroma_pred_mode (0 DC, 1 horizontal, 2 vertical, 3 plane). DC looks at the halves of the left on their own. */
export function predictChroma(
  px: Uint16Array,
  at: number,
  step: number,
  height: number,
  mode: number,
  avail: number,
  max: number,
): number {
  const both = Edge.LEFT | Edge.LEFT_LOWER;
  if (mode === 0) {
    chromaDc(px, at, step, height, avail, max);
  } else if (mode === 1) {
    if ((avail & both) !== both) return 1;
    copyLeft(px, at, step, 8, height);
  } else if (mode === 2) {
    if ((avail & Edge.TOP) === 0) return 1;
    copyAbove(px, at, step, 8, height);
  } else {
    const all = both | Edge.TOP | Edge.TOP_LEFT;
    if ((avail & all) !== all) return 1;
    putPlane(px, at, step, 8, height, max);
  }
  return 0;
}

/** Intra_Chroma_DC (8.3.4.1): each 4x4 block on its own. */
function chromaDc(
  px: Uint16Array,
  at: number,
  step: number,
  height: number,
  avail: number,
  max: number,
): void {
  const s = step | 0;
  const h = height | 0;
  const has = avail | 0;
  const above = ((at | 0) - s) | 0;
  const top = has & Edge.TOP;
  let top0 = 0;
  let top1 = 0;
  if (top !== 0) {
    for (let x = 0; x < 4; x++) top0 = (top0 + px[above + x]) | 0;
    for (let x = 4; x < 8; x++) top1 = (top1 + px[above + x]) | 0;
  }
  let line = at | 0;
  for (let y = 0; y < h; y += 4) {
    let left = has & Edge.LEFT;
    if (2 * y >= h) left = has & Edge.LEFT_LOWER;
    let side = 0;
    if (left !== 0) {
      let from = (line - 1) | 0;
      for (let i = 0; i < 4; i++) {
        side = (side + px[from]) | 0;
        from = (from + s) | 0;
      }
    }
    // The first block, and the right ones further down, take both edges;
    // the others the one they're at, if it's there.
    let dc0 = ((max | 0) + 1) >> 1;
    let dc1 = dc0;
    if (left !== 0 && top !== 0) {
      if (y === 0) {
        dc0 = (side + top0 + 4) >> 3;
        dc1 = (top1 + 2) >> 2;
      } else {
        dc0 = (side + 2) >> 2;
        dc1 = (side + top1 + 4) >> 3;
      }
    } else if (left !== 0) {
      dc0 = (side + 2) >> 2;
      dc1 = dc0;
    } else if (top !== 0) {
      dc0 = (top0 + 2) >> 2;
      dc1 = (top1 + 2) >> 2;
    }
    for (let i = 0; i < 4; i++) {
      const to = line;
      for (let x = 0; x < 4; x++) px[to + x] = dc0;
      for (let x = 4; x < 8; x++) px[to + x] = dc1;
      line = (to + s) | 0;
    }
  }
}
