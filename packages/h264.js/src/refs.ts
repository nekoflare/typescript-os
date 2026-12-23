// Reference picture lists (8.2.4).
import type { Context } from "./context.js";
import { type Dpb, whichField } from "./dpb.js";
import { SliceType, Structure } from "./params.js";
import type { Picture } from "./picture.js";

/** A list while it's made: pictures, and what of each (`Structure`). */
class RefList {
  readonly pics: (Picture | null)[] = [];
  readonly structures: number[] = [];

  add(pic: Picture, structure: number): void {
    this.pics.push(pic);
    this.structures.push(structure);
  }

  /** Exactly `count` entries: null, "no reference picture", for what isn't there. */
  resize(count: number): void {
    this.pics.length = Math.min(this.pics.length, count);
    this.structures.length = this.pics.length;
    while (this.pics.length < count) {
      this.pics.push(null);
      this.structures.push(0);
    }
  }
}

/**
 * The reference lists of a P or B slice (8.2.4): `ctx.refs`,
 * `refStructure` and `refId`, for `ctx.sh`. Every entry below refCount0
 * and refCount1 is a picture afterwards: for what isn't there, the one
 * nearest in output order stands in, or a grey one if there's none at all.
 * How many were missing: those that modifications ask for, and all if
 * there's no reference at all. (Lists that are only longer than there are
 * references aren't damage: some encoders leave them so.)
 */
export function buildRefLists(ctx: Context, dpb: Dpb): number {
  const sh = ctx.sh;
  const structure = sh.structure;
  dpb.wrapFrameNums(ctx.sps, sh.frameNum);
  const isB = sh.type === SliceType.B;
  const list0 = new RefList();
  const list1 = new RefList();
  if (isB) initialB(ctx, dpb, list0, list1);
  else initialP(dpb, structure, list0);

  ctx.refs.fill(null);
  let missing = list0.pics.length === 0 ? sh.refCount0 + sh.refCount1 : 0;
  missing += modify(ctx, dpb, list0, 0, sh.modificationCount0, sh.refCount0);
  if (isB)
    missing += modify(ctx, dpb, list1, 1, sh.modificationCount1, sh.refCount1);
  put(ctx, dpb, list0, 0);
  put(ctx, dpb, list1, 32);
  return missing;
}

/** 8.2.4.2.1 and 8.2.4.2.2: the last decoded first. */
function initialP(dpb: Dpb, structure: number, list: RefList): void {
  const short = dpb.frames.filter((p) => usable(p.shortRef, structure));
  short.sort((a, b) => b.frameNumWrap - a.frameNumWrap);
  append(list, short, structure, false);
  append(list, longTerm(dpb, structure), structure, true);
}

/** 8.2.4.2.3 and 8.2.4.2.4: the nearest in output order first, list 0's from before, list 1's from after the picture. */
function initialB(
  ctx: Context,
  dpb: Dpb,
  list0: RefList,
  list1: RefList,
): void {
  const pic = ctx.pic;
  const structure = ctx.sh.structure;
  const field = structure !== Structure.FRAME;
  const current = !field
    ? pic.poc
    : structure === Structure.TOP
      ? pic.pocTop
      : pic.pocBottom;
  // The first field of this very frame counts with its own.
  const poc = (p: Picture): number =>
    p !== pic
      ? p.poc
      : structure === Structure.TOP
        ? pic.pocBottom
        : pic.pocTop;
  const short = dpb.frames.filter(
    (p) =>
      usable(p.shortRef, structure) &&
      !(p.nonExisting && ctx.sps.pocType === 0),
  );
  const isBefore = (p: Picture): boolean =>
    field ? poc(p) <= current : poc(p) < current;
  const before = short.filter(isBefore);
  const after = short.filter((p) => !isBefore(p));
  before.sort((a, b) => poc(b) - poc(a));
  after.sort((a, b) => poc(a) - poc(b));
  const long = longTerm(dpb, structure);
  append(list0, before.concat(after), structure, false);
  append(list0, long, structure, true);
  append(list1, after.concat(before), structure, false);
  append(list1, long, structure, true);
  const n = list1.pics.length;
  if (n < 2) return;
  for (let i = 0; i < n; i++)
    if (
      list0.pics[i] !== list1.pics[i] ||
      list0.structures[i] !== list1.structures[i]
    )
      return;
  const first = list1.pics[0];
  const its = list1.structures[0];
  list1.pics[0] = list1.pics[1];
  list1.structures[0] = list1.structures[1];
  list1.pics[1] = first;
  list1.structures[1] = its;
}

/** Whether a frame with these marks is one of those a list for `structure` is made of: a frame needs both its fields, for fields either will do. */
function usable(marks: number, structure: number): boolean {
  return structure === Structure.FRAME
    ? marks === Structure.FRAME
    : marks !== 0;
}

/** The long-term references, by LongTermFrameIdx. */
function longTerm(dpb: Dpb, structure: number): Picture[] {
  const long = dpb.frames.filter((p) => usable(p.longRef, structure));
  long.sort((a, b) => a.longTermFrameIdx - b.longTermFrameIdx);
  return long;
}

/** `frames` as they are, or for a field their fields that are references: of both parities in turn, its own first, and what's left of one when the other's are used up (8.2.4.2.5). */
function append(
  list: RefList,
  frames: Picture[],
  structure: number,
  long: boolean,
): void {
  if (structure === Structure.FRAME) {
    for (const pic of frames) list.add(pic, Structure.FRAME);
    return;
  }
  const n = frames.length;
  const at = [0, 0];
  const parity = [structure, Structure.FRAME ^ structure];
  while (at[0] < n || at[1] < n)
    for (let i = 0; i < 2; i++) {
      while (at[i] < n) {
        const pic = frames[at[i]++];
        if (((long ? pic.longRef : pic.shortRef) & parity[i]) !== 0) {
          list.add(pic, parity[i]);
          break;
        }
      }
    }
}

/** ref_pic_list_modification (8.2.4.3) of list `which`, which has `count` entries afterwards. How many it asks for aren't there. */
function modify(
  ctx: Context,
  dpb: Dpb,
  list: RefList,
  which: number,
  operations: number,
  count: number,
): number {
  list.resize(count);
  const sh = ctx.sh;
  const structure = sh.structure;
  const { pics, structures } = list;
  const max = (1 << ctx.sps.frameNumBits) * (sh.fieldPic ? 2 : 1);
  const currPicNum = sh.fieldPic ? 2 * sh.frameNum + 1 : sh.frameNum;
  let pred = currPicNum;
  let missing = 0;
  // (More operations than entries: damaged.)
  for (let i = 0; i < operations && i < count; i++) {
    const at = 2 * (which * 66 + i);
    const idc = sh.modifications[at];
    const value = sh.modifications[at + 1];
    let pic: Picture | null;
    let num = value;
    if (idc === 2) pic = dpb.findLong(structure, num);
    else {
      // picNumLXNoWrap, then picNumLX (8-34 to 8-36).
      pred += idc === 0 ? -(value + 1) : value + 1;
      if (pred < 0) pred += max;
      else if (pred >= max) pred -= max;
      num = pred > currPicNum ? pred - max : pred;
      pic = dpb.findShort(structure, num);
    }
    if (pic === null || pic.nonExisting) missing++;
    // To place i, the others move on; where it was, further down, goes.
    const its = whichField(structure, num);
    let last = i;
    if (pic === null) last = count - 1;
    else
      while (
        last < count - 1 &&
        !(pics[last] === pic && structures[last] === its)
      )
        last++;
    for (let j = last; j > i; j--) {
      pics[j] = pics[j - 1];
      structures[j] = structures[j - 1];
    }
    pics[i] = pic;
    structures[i] = its;
  }
  return missing;
}

/**
 * The finished list into `ctx`, from entry `at` on, with something to stand
 * in for what's missing. `refId` stays what was missing's own (0 for what
 * isn't known at all), not the stand-in's: temporal direct prediction looks
 * a picture up by it, and has to find the entry that really is that picture.
 */
function put(ctx: Context, dpb: Dpb, list: RefList, at: number): void {
  for (let i = 0; i < list.pics.length; i++) {
    let pic = list.pics[i];
    let structure = list.structures[i];
    ctx.refId[at + i] = pic === null ? 0 : pic.id * 4 + structure;
    if (pic === null || pic.nonExisting) {
      pic = standIn(ctx, dpb);
      structure = ctx.sh.structure;
      if (
        (pic.fields & structure) !== structure &&
        structure !== Structure.FRAME
      )
        structure = pic.fields;
    }
    ctx.refs[at + i] = pic;
    ctx.refStructure[at + i] = structure;
  }
}

/** The picture nearest in output order to the one being decoded, or a grey one. */
function standIn(ctx: Context, dpb: Dpb): Picture {
  const pic = ctx.pic;
  let best: Picture | null = null;
  for (const p of dpb.frames) {
    if (p === pic || p.nonExisting) continue;
    if (
      best === null ||
      Math.abs(p.poc - pic.poc) < Math.abs(best.poc - pic.poc)
    )
      best = p;
  }
  return best ?? dpb.previous ?? dpb.greyPicture(ctx.sps);
}

/** The picture concealment copies from: the last one decoded before `ctx.pic`, whole; null if there's none. */
export function concealmentSource(ctx: Context, dpb: Dpb): Picture | null {
  const from = dpb.previous;
  return from === ctx.pic ? null : from;
}
