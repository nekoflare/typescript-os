// The decoded picture buffer: which pictures are kept for reference, and
// which wait to be put out (8.2.5, C.4).
//
// A frame is in `frames` once it's decoded (its first field, for field
// pictures), until it's neither used for reference nor waiting. The two
// fields of a frame are put out together, so one that has only its first
// field so far (`open`) is counted, and put out, when the second is there,
// or something else comes instead.
//
// Memory goes round: a picture is in `frames`, or in `ready` or the
// caller's (`held`), or both, or in `free`.
import { Mb } from "./mbtypes.js";
import { type SliceHeader, type Sps, Structure } from "./params.js";
import { Coding, newPicture, Picture } from "./picture.js";
import { type PocState, setFramePoc, setGapPoc } from "./poc.js";
import { fillField as fillField8 } from "./samples/conceal.js";
import { fillField as fillField16 } from "./samples16/conceal.js";
import { hasMmco5 } from "./sliceheader.js";

export class Dpb {
  /** The frames in the buffer: used for reference, or waiting to be put out. */
  readonly frames: Picture[] = [];
  /** Those that are due, in output order: `Decoder.next` takes them. */
  readonly ready: Picture[] = [];
  /** The last frame that was decoded, which concealment copies from. */
  previous: Picture | null = null;
  /** How many frames were missing before the last picture `begin` was called for, though the stream doesn't allow gaps. */
  lost = 0;
  /** How many memory management operations of the last picture `finish` was called for named pictures that aren't there. */
  wrong = 0;
  /** Memory to be used again: neither in the buffer, nor due, nor held by the caller. */
  private readonly free: Picture[] = [];
  private nextId = 1;
  /** The frame that has only its first field yet. */
  private open: Picture | null = null;
  /** A grey picture, for references where there's nothing at all. */
  private grey: Picture | null = null;
  /** PrevRefFrameNum (7.4.3); -1 before the first picture. */
  private prevRefFrameNum = -1;
  /** How many frames there's room for, and how many may wait. */
  private size = 1;
  private reorder = 0;

  /**
   * Another sequence (an IDR picture of an SPS that's activated): its
   * sizes. What's waiting is put out, whatever no_output_of_prior_pics_flag
   * says: that's about buffers, and ffmpeg shows them, too.
   */
  activate(sps: Sps): void {
    this.clear();
    this.prevRefFrameNum = -1;
    this.grey = null;
    if (this.previous !== null && !this.previous.fits(sps))
      this.previous = null;
    this.size = Math.max(1, sps.dpbFrames, sps.maxRefFrames);
    // How many may come before a picture and be shown after it. With type
    // 2, output order is decoding order (8.2.1.3).
    this.reorder =
      sps.pocType === 2
        ? 0
        : sps.reorderFrames >= 0
          ? Math.min(sps.reorderFrames, sps.dpbFrames)
          : sps.dpbFrames;
  }

  /**
   * The memory a new picture is decoded into: a new frame, or, for a
   * second field, the frame its first is in. Before a new frame, gaps in
   * frame_num are filled (8.2.5.2), for which picture order counts are
   * counted on in `poc`. A new frame's `fields` is 0. Its `id`, `coding`,
   * `frameNum`, `reference`, cropping and so on are set, its `mbType`s 0;
   * not its picture order counts.
   */
  begin(sps: Sps, sh: SliceHeader, time: number, poc: PocState): Picture {
    this.lost = 0;
    const open = this.open;
    if (open !== null) {
      // Both fields are for reference or neither is (3.36, 3.37): one for
      // reference after one that isn't is another frame's. (The other way
      // round there's no such stream; they're taken for one frame's then.)
      if (
        (open.reference || sh.refIdc === 0) &&
        sh.structure === (Structure.FRAME ^ open.fields) &&
        sh.frameNum === open.frameNum &&
        !sh.idr &&
        !hasMmco5(sh)
      )
        return open;
      this.close();
    }
    if (sh.idr) {
      this.clear();
      this.prevRefFrameNum = 0;
    } else this.fillGap(sps, sh.frameNum, poc);

    const pic = this.take(sps);
    pic.coding = sh.fieldPic
      ? Coding.FIELDS
      : sh.mbaff
        ? Coding.MBAFF
        : Coding.FRAME;
    pic.frameNum = sh.frameNum;
    pic.reference = sh.refIdc !== 0;
    pic.idr = sh.idr;
    pic.time = time;
    pic.mbType.fill(0);
    return pic;
  }

  /** The picture (a frame or a field) is decoded: mark it and the others (8.2.5), and put out what's due (C.4.5: "bumping"; at once, if nothing is reordered). */
  finish(sps: Sps, sh: SliceHeader, pic: Picture): void {
    this.wrong = 0;
    const second = this.open === pic;
    if (sh.refIdc !== 0) {
      if (hasMmco5(sh)) {
        // As if an IDR picture had come: all before it are shown before it.
        this.mark(sps, sh, pic);
        this.outputAll();
        const poc =
          sh.structure === Structure.TOP
            ? pic.pocTop
            : sh.structure === Structure.BOTTOM
              ? pic.pocBottom
              : pic.poc;
        pic.pocTop = (pic.pocTop - poc) | 0;
        pic.pocBottom = (pic.pocBottom - poc) | 0;
        pic.frameNum = 0;
        this.prevRefFrameNum = 0;
        setFramePoc(pic, pic.fields);
      } else {
        this.mark(sps, sh, pic);
        this.prevRefFrameNum = sh.frameNum;
      }
    }
    if (!second && pic.fields !== Structure.FRAME) {
      // Its other field may come; it can be referred to already.
      this.open = pic;
      this.frames.push(pic);
      return;
    }
    if (second) this.close();
    else this.store(pic, !pic.empty);
  }

  /** `pic`, which `begin` gave as a new one, comes to nothing: its memory back, instead of `finish`. Not for references, which later pictures count on. */
  drop(pic: Picture): void {
    this.free.push(pic);
  }

  /** Put out all that waits. */
  flush(): void {
    this.close();
    this.outputAll();
  }

  /** Forget everything, putting out nothing more. */
  reset(): void {
    this.open = null;
    for (const pic of this.frames) {
      pic.shortRef = 0;
      pic.longRef = 0;
      pic.waiting = false;
    }
    this.sweep();
    while (this.ready.length !== 0) this.release(this.ready.pop()!);
    this.prevRefFrameNum = -1;
    this.previous = null;
  }

  /** The caller has done with `pic`. */
  release(pic: Picture): void {
    if (!pic.held) return;
    pic.held = false;
    if (!this.frames.includes(pic)) this.free.push(pic);
  }

  /** A picture that's grey all over, to stand in where there's no reference. */
  greyPicture(sps: Sps): Picture {
    if (this.grey === null) {
      const pic = newPicture(sps);
      pic.id = this.nextId++;
      pic.nonExisting = true;
      pic.fields = Structure.FRAME;
      const luma = pic.planeAt[1];
      pic.px.fill(1 << (sps.bitDepthY - 1), 0, luma);
      pic.px.fill(1 << (sps.bitDepthC - 1), luma);
      pic.mbType.fill(Mb.I_16X16);
      pic.ref.fill(-1);
      pic.refPic.fill(-1);
      this.grey = pic;
    }
    return this.grey;
  }

  /** FrameNumWrap of all short-term references (8-27), `frameNum` being the current picture's. */
  wrapFrameNums(sps: Sps, frameNum: number): void {
    for (const pic of this.frames)
      pic.frameNumWrap =
        pic.frameNum > frameNum
          ? pic.frameNum - (1 << sps.frameNumBits)
          : pic.frameNum;
  }

  // ---- Memory

  /** A new frame's memory, none of its marks set. */
  private take(sps: Sps): Picture {
    let pic: Picture | null = null;
    const free = this.free;
    let n = 0;
    for (const p of free) {
      if (!p.fits(sps)) continue;
      // (Not the last picture's: concealment may need it.)
      if (pic === null && p !== this.previous) pic = p;
      else free[n++] = p;
    }
    free.length = n;
    if (pic === null) pic = newPicture(sps);
    pic.id = this.nextId++;
    pic.fields = 0;
    pic.pocTop = 0;
    pic.pocBottom = 0;
    pic.poc = 0;
    pic.shortRef = 0;
    pic.longRef = 0;
    pic.frameNumWrap = 0;
    pic.longTermFrameIdx = 0;
    pic.nonExisting = false;
    pic.empty = false;
    pic.waiting = false;
    pic.damaged = false;
    pic.cropLeft = sps.cropLeft;
    pic.cropRight = sps.cropRight;
    pic.cropTop = sps.cropTop;
    pic.cropBottom = sps.cropBottom;
    pic.sarWidth = sps.sarWidth;
    pic.sarHeight = sps.sarHeight;
    pic.fullRange = sps.fullRange;
    pic.colourPrimaries = sps.colourPrimaries;
    pic.transfer = sps.transfer;
    pic.matrix = sps.matrix;
    return pic;
  }

  /** Take what's neither used for reference nor waiting out of the buffer. */
  private sweep(): void {
    const frames = this.frames;
    let n = 0;
    for (const pic of frames) {
      if (
        (pic.shortRef | pic.longRef) !== 0 ||
        pic.waiting ||
        pic === this.open
      )
        frames[n++] = pic;
      // (Those of gaps have no memory to use again.)
      else if (!pic.held && !pic.nonExisting) this.free.push(pic);
    }
    frames.length = n;
  }

  // ---- Output

  /** The frame that waits for its second field is whole, or won't be. */
  private close(): void {
    const pic = this.open;
    if (pic === null) return;
    this.open = null;
    this.frames.splice(this.frames.indexOf(pic), 1);
    if (pic.fields !== Structure.FRAME) {
      // Every other line of it: seen, not referred to by frames.
      if (pic.px instanceof Uint16Array) fillField16(pic, pic.fields);
      else fillField8(pic, pic.fields);
    }
    this.store(pic, !pic.empty);
  }

  /** Put a frame into the buffer (C.4.5.1, C.4.5.2; C.4.2 if it isn't to be `shown`), putting out others until there's room, and all that needn't wait any more. */
  private store(pic: Picture, shown: boolean): void {
    if (shown) this.previous = pic;
    this.sweep();
    const reference = (pic.shortRef | pic.longRef) !== 0;
    while (this.frames.length >= this.size) {
      const first = this.firstWaiting();
      if (shown && !reference && (first === null || pic.poc < first.poc)) {
        this.output(pic);
        return;
      }
      if (first === null) break; // (Never: `limit` sees to it.)
      this.output(first);
      this.sweep();
    }
    pic.waiting = shown;
    this.frames.push(pic);
    let waiting = 0;
    for (const p of this.frames) if (p.waiting) waiting++;
    for (; waiting > this.reorder; waiting--) this.output(this.firstWaiting()!);
    this.sweep();
  }

  /** The first in output order of those that wait. */
  private firstWaiting(): Picture | null {
    let first: Picture | null = null;
    for (const pic of this.frames)
      if (pic.waiting && (first === null || pic.poc < first.poc)) first = pic;
    return first;
  }

  private output(pic: Picture): void {
    pic.waiting = false;
    pic.held = true;
    this.ready.push(pic);
  }

  private outputAll(): void {
    for (;;) {
      const pic = this.firstWaiting();
      if (pic === null) break;
      this.output(pic);
    }
    this.sweep();
  }

  /** Nothing's used for reference any more, and all is put out. */
  private clear(): void {
    this.close();
    for (const pic of this.frames) {
      pic.shortRef = 0;
      pic.longRef = 0;
    }
    this.outputAll();
  }

  // ---- Marking

  /** The frames between the last reference picture's frame_num and this one's (8.2.5.2), as far as they'd still be there. */
  private fillGap(sps: Sps, frameNum: number, poc: PocState): void {
    const prev = this.prevRefFrameNum;
    if (prev < 0 || frameNum === prev) return;
    const mask = (1 << sps.frameNumBits) - 1;
    const missing = (frameNum - prev - 1) & mask;
    if (missing === 0) return;
    if (!sps.gapsAllowed) this.lost = missing;
    for (let i = Math.min(missing, Math.max(1, sps.maxRefFrames)); i > 0; i--) {
      const num = (frameNum - i) & mask;
      this.wrapFrameNums(sps, num);
      this.slide(sps, null);
      this.sweep();
      const pic = new Picture(sps, false);
      pic.id = this.nextId++;
      setGapPoc(poc, sps, num, pic);
      pic.frameNum = num;
      pic.fields = Structure.FRAME;
      pic.coding = Coding.FRAME;
      pic.reference = true;
      pic.idr = false;
      pic.nonExisting = true;
      pic.shortRef = Structure.FRAME;
      this.store(pic, false);
      this.prevRefFrameNum = num;
    }
  }

  /** Mark `pic`, a reference picture, and the others by what its header says (8.2.5.1). */
  private mark(sps: Sps, sh: SliceHeader, pic: Picture): void {
    const structure = sh.structure;
    if (sh.idr) {
      // (The others were unmarked when it began.)
      if (sh.longTermReference) {
        pic.longRef |= structure;
        pic.longTermFrameIdx = 0;
      } else pic.shortRef |= structure;
      return;
    }
    this.wrapFrameNums(sps, sh.frameNum);
    if (sh.adaptiveMarking) this.operations(sh, pic);
    else if (pic.shortRef === 0) this.slide(sps, pic);
    if ((pic.longRef & structure) === 0) pic.shortRef |= structure;
    this.limit(sps, pic);
  }

  /** The sliding window (8.2.5.3): if there are as many references as there may be, the oldest short-term one goes. Never `pic`, the current one. */
  private slide(sps: Sps, pic: Picture | null): void {
    let count = 0;
    let oldest: Picture | null = null;
    for (const p of this.frames) {
      if ((p.shortRef | p.longRef) === 0) continue;
      count++;
      if (p.shortRef !== 0 && p !== pic)
        if (oldest === null || p.frameNumWrap < oldest.frameNumWrap) oldest = p;
    }
    if (count >= Math.max(1, sps.maxRefFrames) && oldest !== null) {
      oldest.shortRef = 0;
      oldest.longRef = 0;
    }
  }

  /** No more references than there may be, `pic` being one, whatever a damaged stream says: the oldest go, long-term ones last. */
  private limit(sps: Sps, pic: Picture): void {
    for (;;) {
      let count = 1;
      let worst: Picture | null = null;
      for (const p of this.frames) {
        if (p === pic || (p.shortRef | p.longRef) === 0) continue;
        count++;
        if (
          worst === null ||
          (p.shortRef !== 0
            ? worst.shortRef === 0 || p.frameNumWrap < worst.frameNumWrap
            : worst.shortRef === 0 &&
              p.longTermFrameIdx > worst.longTermFrameIdx)
        )
          worst = p;
      }
      if (count <= Math.max(1, sps.maxRefFrames) || worst === null) return;
      worst.shortRef = 0;
      worst.longRef = 0;
      this.wrong++;
    }
  }

  /** memory_management_control_operations (8.2.5.4). */
  private operations(sh: SliceHeader, pic: Picture): void {
    const currPicNum = sh.fieldPic ? 2 * sh.frameNum + 1 : sh.frameNum;
    for (let i = 0; i < sh.mmcoCount; i++) {
      const op = sh.mmco[3 * i];
      const value = sh.mmco[3 * i + 1];
      if (op === 1 || op === 3) {
        const num = currPicNum - (value + 1);
        const p = this.findShort(sh.structure, num);
        if (p === null || (op === 3 && p.nonExisting)) {
          this.wrong++;
          continue;
        }
        const which = whichField(sh.structure, num);
        p.shortRef &= ~which;
        if (op === 3) {
          const idx = sh.mmco[3 * i + 2];
          this.freeLongTerm(idx, p);
          p.longRef |= which;
          p.longTermFrameIdx = idx;
        }
      } else if (op === 2) {
        const p = this.findLong(sh.structure, value);
        if (p === null) this.wrong++;
        else p.longRef &= ~whichField(sh.structure, value);
      } else if (op === 4) {
        for (const p of this.frames)
          if (p.longTermFrameIdx >= value) p.longRef = 0;
      } else if (op === 5) {
        for (const p of this.frames)
          if (p !== pic) {
            p.shortRef = 0;
            p.longRef = 0;
          }
      } else if (op === 6) {
        this.freeLongTerm(value, pic);
        pic.shortRef &= ~sh.structure;
        pic.longRef |= sh.structure;
        pic.longTermFrameIdx = value;
      }
    }
  }

  /** `idx` is given to a field or frame in `to`: whatever else has it is no reference any more. */
  private freeLongTerm(idx: number, to: Picture): void {
    for (const p of this.frames)
      if (p !== to && p.longTermFrameIdx === idx) p.longRef = 0;
  }

  /**
   * The short-term reference whose PicNum is `num` (8.2.4.1), for a picture
   * of `structure`: a frame both fields of which are references, or the
   * one that has the field, which `whichField` tells. After
   * `wrapFrameNums`.
   */
  findShort(structure: number, num: number): Picture | null {
    const frame = structure === Structure.FRAME;
    const wrap = frame ? num : num >> 1;
    const which = whichField(structure, num);
    for (const p of this.frames)
      if ((p.shortRef & which) === which && p.frameNumWrap === wrap) return p;
    return null;
  }

  /** The long-term reference whose LongTermPicNum is `num`, likewise. */
  findLong(structure: number, num: number): Picture | null {
    const idx = structure === Structure.FRAME ? num : num >> 1;
    const which = whichField(structure, num);
    for (const p of this.frames)
      if ((p.longRef & which) === which && p.longTermFrameIdx === idx) return p;
    return null;
  }
}

/** Which of a frame's fields a PicNum or LongTermPicNum means, for a picture of `structure`: both in frames; else the one of the same parity if it's odd. */
export function whichField(structure: number, num: number): number {
  if (structure === Structure.FRAME) return Structure.FRAME;
  return (num & 1) !== 0 ? structure : Structure.FRAME ^ structure;
}
