// The reference pictures a generated stream has at each picture: which
// there are, the lists slices begin with, and their marking (8.2.4, 8.2.5).
// What's written has to be possible, so this has to be known here too.

export const FRAME = 3;

/** A frame that's kept for reference: `short` and `long` are the fields so marked (1 top, 2 bottom). */
export class Reference {
  constructor(id, frameNum, poc) {
    this.id = id;
    this.frameNum = frameNum;
    /** Of its top and bottom field; Infinity: not decoded (yet). */
    this.poc = poc;
    this.short = 0;
    this.long = 0;
    this.longIdx = -1;
    this.nonExisting = false;
    /** The ids of all frames its macroblocks may refer to. */
    this.used = new Set();
  }
}

const wrap = (f, pic) =>
  f.frameNum > pic.frameNum ? f.frameNum - pic.maxFrameNum : f.frameNum;
const pocOf = (f) => Math.min(f.poc[0], f.poc[1]);

/** PicNum or LongTermPicNum of a list's entry, for `pic`. */
export function picNum(entry, pic) {
  const { frame, structure, long } = entry;
  const n = long ? frame.longIdx : wrap(frame, pic);
  if (pic.structure === FRAME) return n;
  return 2 * n + (structure === pic.structure ? 1 : 0);
}

/** 8.2.4.2.5: from frames to fields, by turns. */
function fields(frames, pic, mark) {
  const out = [];
  let want = pic.structure;
  const at = { 1: 0, 2: 0 };
  const next = (parity) => {
    while (at[parity] < frames.length && !(frames[at[parity]][mark] & parity))
      at[parity]++;
    if (at[parity] >= frames.length) return null;
    const frame = frames[at[parity]++];
    return { frame, structure: parity, long: mark === "long" };
  };
  for (;;) {
    const e = next(want);
    if (e === null) break;
    out.push(e);
    want = 3 - want;
  }
  want = 3 - want;
  for (let e = next(want); e !== null; e = next(want)) out.push(e);
  return out;
}

/** The lists as they begin (8.2.4.2): of a P slice one, of a B slice two; entries are { frame, structure, long }. */
export function firstLists(refs, pic, type) {
  const inFrame = pic.structure === FRAME;
  const has = (f, mark) => (inFrame ? f[mark] === 3 : f[mark] !== 0);
  let shorts = refs.filter((f) => has(f, "short"));
  const longs = refs
    .filter((f) => has(f, "long"))
    .sort((a, b) => a.longIdx - b.longIdx);
  const entries = (s) =>
    inFrame
      ? [
          ...s.map((frame) => ({ frame, structure: FRAME, long: false })),
          ...longs.map((frame) => ({ frame, structure: FRAME, long: true })),
        ]
      : [...fields(s, pic, "short"), ...fields(longs, pic, "long")];
  if (type === "P")
    return [entries(shorts.sort((a, b) => wrap(b, pic) - wrap(a, pic)))];
  if (pic.pocType === 0) shorts = shorts.filter((f) => !f.nonExisting);
  const now = pic.poc;
  const before = shorts
    .filter((f) => (inFrame ? pocOf(f) < now : pocOf(f) <= now))
    .sort((a, b) => pocOf(b) - pocOf(a));
  const after = shorts
    .filter((f) => !before.includes(f))
    .sort((a, b) => pocOf(a) - pocOf(b));
  const zero = entries([...before, ...after]);
  const one = entries([...after, ...before]);
  if (one.length > 1 && one.every((e, i) => sameEntry(e, zero[i])))
    [one[0], one[1]] = [one[1], one[0]];
  return [zero, one];
}

export const sameEntry = (a, b) =>
  a.frame === b.frame && a.structure === b.structure;

/** Put `entry` at `at` of `list` as 8.2.4.3.1 and .2 do; `size` is num_ref_idx_active. */
export function modify(list, at, entry, size) {
  const out = list.slice(0, at);
  out.push(entry);
  for (const e of list.slice(at)) if (!sameEntry(e, entry)) out.push(e);
  return out.slice(0, size);
}

/** The frame with the lowest FrameNumWrap goes, when there are as many as may be (8.2.5.3). */
export function slide(refs, pic, most) {
  const kept = refs.filter((f) => (f.short | f.long) !== 0);
  if (kept.length < most) return;
  const shorts = kept.filter((f) => f.short !== 0);
  if (shorts.length === 0) throw new Error("nothing to slide out");
  shorts.sort((a, b) => wrap(a, pic) - wrap(b, pic));
  shorts[0].short = 0;
}

/**
 * Carry out memory_management_control_operations (8.2.5.4) but 5: `ops` are
 * [number, values...], of `pic`, whose own frame is `own`.
 */
export function manage(refs, pic, own, ops) {
  const find = (long, number) => {
    for (const frame of refs)
      for (const structure of pic.structure === FRAME ? [FRAME] : [1, 2]) {
        const marks = long ? frame.long : frame.short;
        if ((marks & structure) !== structure) continue;
        if (picNum({ frame, structure, long }, pic) === number)
          return { frame, structure };
      }
    throw new Error("a picture number that isn't there");
  };
  const now = pic.structure === FRAME ? pic.frameNum : 2 * pic.frameNum + 1;
  for (const [op, a, b] of ops) {
    if (op === 1) {
      const { frame, structure } = find(false, now - a - 1);
      frame.short &= ~structure;
    } else if (op === 2) {
      const { frame, structure } = find(true, a);
      frame.long &= ~structure;
    } else if (op === 3) {
      const { frame, structure } = find(false, now - a - 1);
      for (const f of refs)
        if (f !== frame && f.long !== 0 && f.longIdx === b) f.long = 0;
      frame.short &= ~structure;
      frame.long |= structure;
      frame.longIdx = b;
    } else if (op === 4) {
      for (const f of refs) if (f.long !== 0 && f.longIdx >= a) f.long = 0;
      pic.sequence.maxLong = a;
    } else if (op === 6) {
      for (const f of refs)
        if (f !== own && f.long !== 0 && f.longIdx === a) f.long = 0;
      own.long |= pic.structure;
      own.longIdx = a;
    }
  }
}
