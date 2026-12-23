// Sequence parameter sets.
import { moreData, readBit, readBits, readSe, readUe } from "./bits.js";
import { Bits } from "./context.js";
import { H264Error } from "./errors.js";
import { Sps } from "./params.js";
import { readScalingLists } from "./scaling.js";

/** Level 6.2's: MaxFS, and the most macroblocks a side (A.3.1: Sqrt(MaxFS * 8)). */
const MAX_MBS = 139264;
const MAX_SIDE = 1055;

/** Table E-1's sample aspect ratios, by aspect_ratio_idc. */
const SAR_WIDTH = new Int32Array([
  0, 1, 12, 10, 16, 40, 24, 20, 32, 80, 18, 15, 64, 160, 4, 3, 2,
]);
const SAR_HEIGHT = new Int32Array([
  0, 1, 11, 11, 11, 33, 11, 11, 11, 33, 11, 11, 33, 99, 3, 2, 1,
]);

function damaged(what: string): H264Error {
  return new H264Error("damaged", `sequence parameter set: ${what}`);
}

/** ue(v), which may be `max` at most. */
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

/** Whether a profile's SPSs say chroma_format_idc and what follows it. */
function isHigh(profile: number): boolean {
  switch (profile) {
    case 100:
    case 110:
    case 122:
    case 244:
    case 44:
    case 83:
    case 86:
    case 118:
    case 128:
    case 138:
    case 139:
    case 134:
    case 135:
      return true;
  }
  return false;
}

/** MaxDpbMbs (Table A-1). A level that isn't in it counts as the next one. */
function maxDpbMbs(level: number, is1b: boolean): number {
  if (level <= 10 || is1b) return 396;
  if (level <= 11) return 900;
  if (level <= 20) return 2376;
  if (level <= 21) return 4752;
  if (level <= 30) return 8100;
  if (level <= 31) return 18000;
  if (level <= 32) return 20480;
  if (level <= 41) return 32768;
  if (level <= 42) return 34816;
  if (level <= 50) return 110400;
  if (level <= 52) return 184320;
  return 696320;
}

/**
 * A sequence parameter set (7.3.2.1.1, Annex E for its VUI), `bits` after
 * the NAL unit's header byte. Throws an `H264Error` for one that can't be
 * (damaged), or has what isn't supported: separate_colour_plane_flag, more
 * than 14 bits, a size beyond level 6.2's (139264 macroblocks), and says
 * which.
 */
export function parseSps(data: Uint8Array, bits: Int32Array): Sps {
  const sps = new Sps();
  sps.profile = readBits(data, bits, 8);
  for (let i = 0; i < 6; i++) sps.constraints |= readBit(data, bits) << i;
  readBits(data, bits, 2);
  sps.level = readBits(data, bits, 8);
  sps.id = ue(data, bits, 31, "seq_parameter_set_id");
  if (isHigh(sps.profile)) {
    sps.chroma = ue(data, bits, 3, "chroma_format_idc");
    if (sps.chroma === 3 && readBit(data, bits) !== 0)
      throw new H264Error("unsupported", "separate colour planes");
    sps.bitDepthY = 8 + ue(data, bits, 6, "bit_depth_luma_minus8");
    sps.bitDepthC = 8 + ue(data, bits, 6, "bit_depth_chroma_minus8");
    // There are no chroma samples then: the planes' type is luma's to say.
    if (sps.chroma === 0) sps.bitDepthC = sps.bitDepthY;
    sps.lossless = readBit(data, bits) !== 0;
    sps.scalingPresent = readBit(data, bits) !== 0;
    if (
      sps.scalingPresent &&
      !readScalingLists(
        data,
        bits,
        sps.chroma !== 3 ? 8 : 12,
        sps.scaling4,
        sps.scaling8,
        null,
        null,
      )
    )
      throw damaged("a scaling list that can't be");
  }
  sps.frameNumBits = 4 + ue(data, bits, 12, "log2_max_frame_num_minus4");
  sps.pocType = ue(data, bits, 2, "pic_order_cnt_type");
  if (sps.pocType === 0)
    sps.pocLsbBits =
      4 + ue(data, bits, 12, "log2_max_pic_order_cnt_lsb_minus4");
  else if (sps.pocType === 1) {
    sps.deltaPocAlwaysZero = readBit(data, bits) !== 0;
    sps.offsetForNonRef = readSe(data, bits);
    sps.offsetForTopToBottom = readSe(data, bits);
    const n = ue(data, bits, 255, "num_ref_frames_in_pic_order_cnt_cycle");
    const offsets = new Int32Array(n);
    for (let i = 0; i < n && bits[Bits.POS] <= bits[Bits.END]; i++)
      offsets[i] = readSe(data, bits);
    sps.offsetForRefFrame = offsets;
  }
  sps.maxRefFrames = ue(data, bits, 16, "max_num_ref_frames");
  sps.gapsAllowed = readBit(data, bits) !== 0;
  const width = readUe(data, bits) + 1;
  const mapHeight = readUe(data, bits) + 1;
  sps.frameMbsOnly = readBit(data, bits) !== 0;
  const height = sps.frameMbsOnly ? mapHeight : mapHeight * 2;
  if (width < 1 || height < 1) throw damaged("no size");
  if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_MBS)
    throw new H264Error(
      "unsupported",
      `a size beyond every level's: ${width * 16}x${height * 16}`,
    );
  sps.mbWidth = width;
  sps.mbHeight = height;
  if (!sps.frameMbsOnly) sps.mbaff = readBit(data, bits) !== 0;
  sps.direct8x8Inference = readBit(data, bits) !== 0;
  if (!sps.frameMbsOnly && !sps.direct8x8Inference)
    throw damaged("fields without direct_8x8_inference_flag");
  if (readBit(data, bits) !== 0) {
    const x = sps.chroma === 1 || sps.chroma === 2 ? 2 : 1;
    const y = (sps.chroma === 1 ? 2 : 1) * (sps.frameMbsOnly ? 1 : 2);
    // (What readUe can't read, -1, is refused below as well.)
    const left = readUe(data, bits) * x;
    const right = readUe(data, bits) * x;
    const top = readUe(data, bits) * y;
    const bottom = readUe(data, bits) * y;
    if (
      left < 0 ||
      right < 0 ||
      top < 0 ||
      bottom < 0 ||
      left + right >= width * 16 ||
      top + bottom >= height * 16
    )
      throw damaged("it crops more than there is");
    sps.cropLeft = left;
    sps.cropRight = right;
    sps.cropTop = top;
    sps.cropBottom = bottom;
  }
  const vui = readBit(data, bits) !== 0;
  if (bits[Bits.POS] > bits[Bits.END]) throw damaged("it ends too early");

  // What's so unless the VUI says otherwise (E.2.1).
  const intraOnly =
    (sps.constraints & 8) !== 0 &&
    (sps.profile === 44 ||
      sps.profile === 86 ||
      sps.profile === 100 ||
      sps.profile === 110 ||
      sps.profile === 122 ||
      sps.profile === 244);
  const is1b =
    sps.level === 11 &&
    (sps.constraints & 8) !== 0 &&
    (sps.profile === 66 || sps.profile === 77 || sps.profile === 88);
  // (No fewer than its references: some streams say a level that's too low.)
  sps.dpbFrames = intraOnly
    ? 0
    : Math.max(
        sps.maxRefFrames,
        Math.min(16, Math.floor(maxDpbMbs(sps.level, is1b) / (width * height))),
      );
  if (intraOnly) sps.reorderFrames = 0;
  if (vui) parseVui(data, bits, sps);
  return sps;
}

/** vui_parameters( ) (E.1.1). It's only advice: where it's cut short or can't be, what it says of the buffer doesn't count. */
function parseVui(data: Uint8Array, bits: Int32Array, sps: Sps): void {
  if (readBit(data, bits) !== 0) {
    const idc = readBits(data, bits, 8);
    if (idc === 255) {
      sps.sarWidth = readBits(data, bits, 16);
      sps.sarHeight = readBits(data, bits, 16);
    } else if (idc < SAR_WIDTH.length) {
      sps.sarWidth = SAR_WIDTH[idc];
      sps.sarHeight = SAR_HEIGHT[idc];
    }
    if (sps.sarWidth === 0 || sps.sarHeight === 0)
      sps.sarWidth = sps.sarHeight = 0;
  }
  // overscan_info
  if (readBit(data, bits) !== 0) readBit(data, bits);
  if (readBit(data, bits) !== 0) {
    readBits(data, bits, 3); // video_format
    sps.fullRange = readBit(data, bits) !== 0;
    if (readBit(data, bits) !== 0) {
      sps.colourPrimaries = readBits(data, bits, 8);
      sps.transfer = readBits(data, bits, 8);
      sps.matrix = readBits(data, bits, 8);
    }
  }
  // chroma_sample_loc_type_top_field and _bottom_field
  if (readBit(data, bits) !== 0) {
    readUe(data, bits);
    readUe(data, bits);
  }
  if (readBit(data, bits) !== 0) {
    sps.unitsInTick = readBits(data, bits, 32);
    sps.timeScale = readBits(data, bits, 32);
    sps.fixedFrameRate = readBit(data, bits) !== 0;
  }
  // (Beyond the end there are only so many zeros.)
  if (bits[Bits.POS] > bits[Bits.END]) return;
  const nalHrd = readBit(data, bits) !== 0;
  if (nalHrd && !skipHrd(data, bits)) return;
  const vclHrd = readBit(data, bits) !== 0;
  if (vclHrd && !skipHrd(data, bits)) return;
  if (nalHrd || vclHrd) readBit(data, bits); // low_delay_hrd_flag
  readBit(data, bits); // pic_struct_present_flag
  if (!moreData(bits) || readBit(data, bits) === 0) return;
  readBit(data, bits); // motion_vectors_over_pic_boundaries_flag
  // max_bytes_per_pic_denom, max_bits_per_mb_denom, log2_max_mv_length_...
  for (let i = 0; i < 4; i++) readUe(data, bits);
  const reorder = readUe(data, bits);
  const buffering = readUe(data, bits);
  if (bits[Bits.POS] > bits[Bits.END]) return;
  if (reorder < 0 || buffering < reorder || buffering > 16) return;
  sps.reorderFrames = reorder;
  sps.dpbFrames = buffering;
}

/** hrd_parameters( ) (E.1.2). False if it can't be, or is cut short. */
function skipHrd(data: Uint8Array, bits: Int32Array): boolean {
  const count = readUe(data, bits) + 1;
  if (count < 1 || count > 32) return false;
  readBits(data, bits, 8);
  for (let i = 0; i < count; i++) {
    readUe(data, bits);
    readUe(data, bits);
    readBit(data, bits);
    if (bits[Bits.POS] > bits[Bits.END]) return false;
  }
  readBits(data, bits, 20);
  return true;
}
