// Picture order counts (8.2.1): which picture comes when.
import { Structure, type SliceHeader, type Sps } from "./params.js";
import type { Picture } from "./picture.js";
import { hasMmco5 } from "./sliceheader.js";

/** What picture order counts are counted on from (8.2.1): of the pictures before. */
export class PocState {
  /** Type 0: PicOrderCntMsb and pic_order_cnt_lsb of the last reference picture. */
  prevPocMsb = 0;
  prevPocLsb = 0;
  /** Types 1 and 2: frame_num and FrameNumOffset of the last picture. */
  prevFrameNum = 0;
  prevFrameNumOffset = 0;

  reset(): void {
    this.prevPocMsb = 0;
    this.prevPocLsb = 0;
    this.prevFrameNum = 0;
    this.prevFrameNumOffset = 0;
  }
}

/**
 * Set `pic.pocTop` and `pocBottom` (of a field picture its own only) and
 * `pic.poc`, for all three types; and go on in `state`. `pic.fields` says
 * whether the frame's other field is there already. (What
 * memory_management_control_operation 5 does to them afterwards,
 * `Dpb.finish` does.)
 */
export function setPoc(
  state: PocState,
  sps: Sps,
  sh: SliceHeader,
  pic: Picture,
): void {
  if (sh.idr) state.reset();
  const mmco5 = hasMmco5(sh);
  let top: number;
  let bottom: number;
  if (sps.pocType === 0) {
    const max = 1 << sps.pocLsbBits;
    const lsb = sh.pocLsb;
    const prev = state.prevPocLsb;
    let msb = state.prevPocMsb;
    if (lsb < prev && prev - lsb >= max / 2) msb += max;
    else if (lsb > prev && lsb - prev > max / 2) msb -= max;
    top = (msb + lsb) | 0;
    bottom = (top + sh.deltaPocBottom) | 0;
    if (sh.refIdc !== 0) {
      state.prevPocMsb = mmco5 ? 0 : msb | 0;
      // TopFieldOrderCnt as it's after the operation: less the frame's.
      state.prevPocLsb = !mmco5
        ? lsb
        : sh.fieldPic
          ? 0
          : (top - Math.min(top, bottom)) | 0;
    }
  } else {
    const base = countFrames(state, sps, sh.frameNum, sh.idr, sh.refIdc !== 0);
    if (sps.pocType === 1) {
      top = (base + sh.deltaPoc0) | 0;
      bottom = sh.fieldPic
        ? (base + sps.offsetForTopToBottom + sh.deltaPoc0) | 0
        : (top + sps.offsetForTopToBottom + sh.deltaPoc1) | 0;
    } else top = bottom = base;
    if (mmco5) {
      state.prevFrameNum = 0;
      state.prevFrameNumOffset = 0;
    }
  }
  if ((sh.structure & Structure.TOP) !== 0) pic.pocTop = top;
  if ((sh.structure & Structure.BOTTOM) !== 0) pic.pocBottom = bottom;
  setFramePoc(pic, pic.fields | sh.structure);
}

/** The same of a frame made up for a gap in frame_num (8.2.5.2): a reference frame without any deltas. Type 0 has none for them. */
export function setGapPoc(
  state: PocState,
  sps: Sps,
  frameNum: number,
  pic: Picture,
): void {
  pic.pocTop = 0;
  pic.pocBottom = 0;
  if (sps.pocType !== 0) {
    const base = countFrames(state, sps, frameNum, false, true);
    pic.pocTop = base;
    pic.pocBottom =
      sps.pocType === 1 ? (base + sps.offsetForTopToBottom) | 0 : base;
  }
  setFramePoc(pic, Structure.FRAME);
}

/** `pic.poc`, PicOrderCnt (8-1), `fields` being there. */
export function setFramePoc(pic: Picture, fields: number): void {
  pic.poc =
    fields === Structure.TOP
      ? pic.pocTop
      : fields === Structure.BOTTOM
        ? pic.pocBottom
        : Math.min(pic.pocTop, pic.pocBottom);
}

/** Types 1 and 2: expectedPicOrderCnt (8.2.1.2) or tempPicOrderCnt (8.2.1.3). */
function countFrames(
  state: PocState,
  sps: Sps,
  frameNum: number,
  idr: boolean,
  reference: boolean,
): number {
  let offset = 0;
  if (!idr) {
    offset = state.prevFrameNumOffset;
    if (state.prevFrameNum > frameNum) offset += 1 << sps.frameNumBits;
  }
  // (Only a stream without IDR pictures gets so far; as the deltas do, it wraps.)
  offset |= 0;
  state.prevFrameNum = frameNum;
  state.prevFrameNumOffset = offset;
  if (sps.pocType === 2)
    return idr ? 0 : (2 * (offset + frameNum) - (reference ? 0 : 1)) | 0;
  const cycle = sps.offsetForRefFrame;
  const length = cycle.length;
  let abs = length !== 0 ? offset + frameNum : 0;
  if (!reference && abs > 0) abs--;
  let expected = 0;
  if (abs > 0) {
    let whole = 0;
    for (let i = 0; i < length; i++) whole += cycle[i];
    expected = Math.floor((abs - 1) / length) * whole;
    const last = (abs - 1) % length;
    for (let i = 0; i <= last; i++) expected += cycle[i];
  }
  if (!reference) expected += sps.offsetForNonRef;
  return expected | 0;
}
