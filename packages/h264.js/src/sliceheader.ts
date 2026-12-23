// Slice headers.
import { readBit, readBits, readSe, readUe } from "./bits.js";
import { Bits } from "./context.js";
import { H264Error } from "./errors.js";
import { Nal } from "./nal.js";
import {
  MAX_REFS,
  type Pps,
  type SliceHeader,
  SliceType,
  type Sps,
  Structure,
} from "./params.js";

/** How many pairs or triples `SliceHeader.modifications` (of a list) and `mmco` have room for. */
const MAX_OPERATIONS = 66;

function damaged(what: string): H264Error {
  return new H264Error("damaged", `slice header: ${what}`);
}

function ue(
  data: Uint8Array,
  bits: Int32Array,
  max: number,
  name: string,
): number {
  const v = readUe(data, bits);
  if (v < 0 || v > max) throw damaged(`${name} is ${v}`);
  return v;
}

function se(
  data: Uint8Array,
  bits: Int32Array,
  min: number,
  max: number,
  name: string,
): number {
  const v = readSe(data, bits);
  if (v < min || v > max) throw damaged(`${name} is ${v}`);
  return v;
}

/**
 * A slice header (7.3.3) into `sh`, all of whose fields are set; `bits`
 * after the NAL unit's header byte, `refIdc` and `type` being that one's.
 * Afterwards `bits` is at the start of slice_data( ). Throws an
 * `H264Error`: damaged (a parameter set that isn't there, a value out of
 * range), unsupported (SP and SI slices).
 */
export function parseSliceHeader(
  data: Uint8Array,
  bits: Int32Array,
  refIdc: number,
  type: number,
  spss: (Sps | null)[],
  ppss: (Pps | null)[],
  sh: SliceHeader,
): void {
  sh.refIdc = refIdc;
  sh.nalType = type;
  sh.idr = type === Nal.IDR;
  sh.firstMb = readUe(data, bits);
  const sliceType = ue(data, bits, 9, "slice_type") % 5;
  sh.type = sliceType;
  sh.ppsId = ue(data, bits, 255, "pic_parameter_set_id");
  const pps = ppss[sh.ppsId];
  if (pps === null)
    throw damaged(`its picture parameter set, ${sh.ppsId}, isn't there`);
  const sps = spss[pps.spsId];
  if (sps === null)
    throw damaged(`its sequence parameter set, ${pps.spsId}, isn't there`);
  if (sliceType === SliceType.SP || sliceType === SliceType.SI)
    throw new H264Error("unsupported", "SP and SI slices");
  if (sh.idr && sliceType !== SliceType.I)
    throw damaged("an IDR picture's slice that isn't an I slice");
  if (sh.idr && refIdc === 0)
    throw damaged("an IDR picture with nal_ref_idc 0");
  sh.frameNum = readBits(data, bits, sps.frameNumBits);
  sh.fieldPic = !sps.frameMbsOnly && readBit(data, bits) !== 0;
  sh.bottomField = sh.fieldPic && readBit(data, bits) !== 0;
  sh.structure = !sh.fieldPic
    ? Structure.FRAME
    : sh.bottomField
      ? Structure.BOTTOM
      : Structure.TOP;
  sh.mbaff = sps.mbaff && !sh.fieldPic;
  const mbs =
    (sps.mbWidth * sps.mbHeight) >> (sps.mbaff || sh.fieldPic ? 1 : 0);
  if (sh.firstMb < 0 || sh.firstMb >= mbs)
    throw damaged(`first_mb_in_slice is ${sh.firstMb}`);
  sh.idrPicId = sh.idr ? ue(data, bits, 65535, "idr_pic_id") : 0;
  sh.pocLsb = 0;
  sh.deltaPocBottom = 0;
  sh.deltaPoc0 = 0;
  sh.deltaPoc1 = 0;
  const bottomPoc = pps.bottomPocPresent && !sh.fieldPic;
  if (sps.pocType === 0) {
    sh.pocLsb = readBits(data, bits, sps.pocLsbBits);
    if (bottomPoc) sh.deltaPocBottom = readSe(data, bits);
  } else if (sps.pocType === 1 && !sps.deltaPocAlwaysZero) {
    sh.deltaPoc0 = readSe(data, bits);
    if (bottomPoc) sh.deltaPoc1 = readSe(data, bits);
  }
  sh.redundantPicCnt = pps.redundantPicCnt
    ? ue(data, bits, 127, "redundant_pic_cnt")
    : 0;

  const inter = sliceType !== SliceType.I;
  const isB = sliceType === SliceType.B;
  sh.directSpatial = isB && readBit(data, bits) !== 0;
  sh.refCount0 = inter ? pps.refCount0 : 0;
  sh.refCount1 = isB ? pps.refCount1 : 0;
  if (inter) {
    if (readBit(data, bits) !== 0) {
      sh.refCount0 = readUe(data, bits) + 1;
      if (isB) sh.refCount1 = readUe(data, bits) + 1;
    }
    const most = sh.fieldPic ? MAX_REFS : MAX_REFS / 2;
    if (
      sh.refCount0 < 1 ||
      sh.refCount0 > most ||
      sh.refCount1 > most ||
      (isB && sh.refCount1 < 1)
    )
      throw damaged(
        `${Math.max(sh.refCount0, sh.refCount1)} entries in a reference list`,
      );
  }
  sh.modificationCount0 = inter ? modifications(data, bits, sh, 0) : 0;
  sh.modificationCount1 = isB
    ? modifications(data, bits, sh, 2 * MAX_OPERATIONS)
    : 0;

  sh.explicitWeights = isB ? pps.weightedB === 1 : inter && pps.weightedP;
  sh.lumaLog2Denom = 0;
  sh.chromaLog2Denom = 0;
  if (sh.explicitWeights) {
    sh.lumaLog2Denom = ue(data, bits, 7, "luma_log2_weight_denom");
    if (sps.chroma !== 0)
      sh.chromaLog2Denom = ue(data, bits, 7, "chroma_log2_weight_denom");
    weights(data, bits, sh, 0, sh.refCount0, sps.chroma !== 0);
    weights(data, bits, sh, MAX_REFS, sh.refCount1, sps.chroma !== 0);
  }

  marking(data, bits, sh);
  sh.cabacInitIdc =
    pps.cabac && inter ? ue(data, bits, 2, "cabac_init_idc") : 0;
  const bd = 6 * (sps.bitDepthY - 8);
  sh.qp = pps.initQp + readSe(data, bits);
  if (sh.qp < -bd || sh.qp > 51) throw damaged(`its quantiser is ${sh.qp}`);
  sh.deblocking = 0;
  sh.alphaOffset = 0;
  sh.betaOffset = 0;
  if (pps.deblockingControl) {
    sh.deblocking = ue(data, bits, 2, "disable_deblocking_filter_idc");
    if (sh.deblocking !== 1) {
      sh.alphaOffset = 2 * se(data, bits, -6, 6, "slice_alpha_c0_offset_div2");
      sh.betaOffset = 2 * se(data, bits, -6, 6, "slice_beta_offset_div2");
    }
  }
  sh.sliceGroupChangeCycle = 0;
  if (
    pps.sliceGroups > 1 &&
    pps.sliceGroupType >= 3 &&
    pps.sliceGroupType <= 5
  ) {
    const units =
      sps.mbWidth * (sps.frameMbsOnly ? sps.mbHeight : sps.mbHeight >> 1);
    // Ceil(Log2(units / rate + 1)) bits (7-35).
    let n = 0;
    while (((1 << n) - 1) * pps.sliceGroupChangeRate < units) n++;
    sh.sliceGroupChangeCycle = readBits(data, bits, n);
  }
  if (bits[Bits.POS] > bits[Bits.END]) throw damaged("it ends too early");
}

/** ref_pic_list_modification( ) of one list (7.3.3.1), to `sh.modifications` from `at` on. How many. */
function modifications(
  data: Uint8Array,
  bits: Int32Array,
  sh: SliceHeader,
  at: number,
): number {
  if (readBit(data, bits) === 0) return 0;
  for (let n = 0; ; n++) {
    const idc = ue(data, bits, 3, "modification_of_pic_nums_idc");
    if (idc === 3) return n;
    if (n === MAX_OPERATIONS)
      throw damaged("no end of reference list modifications");
    sh.modifications[at + 2 * n] = idc;
    sh.modifications[at + 2 * n + 1] = ue(
      data,
      bits,
      0x1ffff,
      "a reference list modification's picture",
    );
  }
}

/** One list's part of pred_weight_table( ) (7.3.3.2), its entries from `first` on. */
function weights(
  data: Uint8Array,
  bits: Int32Array,
  sh: SliceHeader,
  first: number,
  count: number,
  chroma: boolean,
): void {
  const table = sh.weights;
  for (let i = first; i < first + count; i++) {
    let at = i * 6;
    table[at] = 1 << sh.lumaLog2Denom;
    table[at + 1] = 0;
    table[at + 2] = table[at + 4] = 1 << sh.chromaLog2Denom;
    table[at + 3] = table[at + 5] = 0;
    let flags = 0;
    if (readBit(data, bits) !== 0) {
      flags = 1;
      table[at] = se(data, bits, -128, 127, "luma_weight");
      table[at + 1] = se(data, bits, -128, 127, "luma_offset");
    }
    if (chroma && readBit(data, bits) !== 0) {
      flags |= 2;
      for (let plane = 1; plane < 3; plane++) {
        at += 2;
        table[at] = se(data, bits, -128, 127, "chroma_weight");
        table[at + 1] = se(data, bits, -128, 127, "chroma_offset");
      }
    }
    sh.weightFlags[i] = flags;
  }
}

/** dec_ref_pic_marking( ) (7.3.3.3), if the picture's one for reference. */
function marking(data: Uint8Array, bits: Int32Array, sh: SliceHeader): void {
  sh.noOutputOfPriorPics = false;
  sh.longTermReference = false;
  sh.adaptiveMarking = false;
  sh.mmcoCount = 0;
  if (sh.refIdc === 0) return;
  if (sh.idr) {
    sh.noOutputOfPriorPics = readBit(data, bits) !== 0;
    sh.longTermReference = readBit(data, bits) !== 0;
    return;
  }
  sh.adaptiveMarking = readBit(data, bits) !== 0;
  if (!sh.adaptiveMarking) return;
  const name = "a memory management operation's picture";
  for (let n = 0; ; n++) {
    const op = ue(data, bits, 6, "memory_management_control_operation");
    if (op === 0) {
      sh.mmcoCount = n;
      return;
    }
    if (n === MAX_OPERATIONS)
      throw damaged("no end of memory management operations");
    let first = 0;
    let second = 0;
    // 1 and 3: difference_of_pic_nums_minus1; 2: long_term_pic_num; 4:
    // max_long_term_frame_idx_plus1; 6, and 3's second:
    // long_term_frame_idx.
    if (op !== 5)
      first = ue(data, bits, op === 1 || op === 3 ? 0x1ffff : 32, name);
    if (op === 3) second = ue(data, bits, 32, name);
    sh.mmco[3 * n] = op;
    sh.mmco[3 * n + 1] = first;
    sh.mmco[3 * n + 2] = second;
  }
}

/** Whether `sh` has memory_management_control_operation 5: the picture starts anew, as an IDR picture does. */
export function hasMmco5(sh: SliceHeader): boolean {
  for (let i = 0; i < sh.mmcoCount; i++) if (sh.mmco[3 * i] === 5) return true;
  return false;
}

/**
 * Whether `sh` is of another picture than `last`, the slice before it
 * (7.4.1.2.4). But another picture parameter set alone makes a new picture
 * only where a slice starts at macroblock 0, and `begun` says that the
 * picture has that one already: a picture's slices may use several, and come
 * in any order in some profiles.
 */
export function isNewPicture(
  last: SliceHeader,
  sh: SliceHeader,
  spsLast: Sps,
  sps: Sps,
  begun: boolean,
): boolean {
  // (What the syntax doesn't have is 0 in both.)
  return (
    spsLast !== sps ||
    last.frameNum !== sh.frameNum ||
    (last.ppsId !== sh.ppsId && sh.firstMb === 0 && begun) ||
    last.structure !== sh.structure ||
    (last.refIdc !== sh.refIdc && (last.refIdc === 0 || sh.refIdc === 0)) ||
    last.pocLsb !== sh.pocLsb ||
    last.deltaPocBottom !== sh.deltaPocBottom ||
    last.deltaPoc0 !== sh.deltaPoc0 ||
    last.deltaPoc1 !== sh.deltaPoc1 ||
    last.idr !== sh.idr ||
    last.idrPicId !== sh.idrPicId
  );
}
