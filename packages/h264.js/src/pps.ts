// Picture parameter sets.
import { moreData, readBit, readBits, readSe, readUe } from "./bits.js";
import { Bits } from "./context.js";
import { H264Error } from "./errors.js";
import { Pps, type Sps } from "./params.js";
import { readScalingLists } from "./scaling.js";

function damaged(what: string): H264Error {
  return new H264Error("damaged", `picture parameter set: ${what}`);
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

/** A picture parameter set (7.3.2.2), `spss` being those there are, by their ids: its own SPS says how many scaling lists it may have, and what they fall back to. */
export function parsePps(
  data: Uint8Array,
  bits: Int32Array,
  spss: (Sps | null)[],
): Pps {
  const pps = new Pps();
  pps.id = ue(data, bits, 255, "pic_parameter_set_id");
  pps.spsId = ue(data, bits, 31, "seq_parameter_set_id");
  const sps = spss[pps.spsId];
  if (sps === null)
    throw damaged(`its sequence parameter set, ${pps.spsId}, isn't there`);
  pps.cabac = readBit(data, bits) !== 0;
  pps.bottomPocPresent = readBit(data, bits) !== 0;
  pps.sliceGroups = ue(data, bits, 7, "num_slice_groups_minus1") + 1;
  if (pps.sliceGroups > 1) parseSliceGroups(data, bits, sps, pps);
  pps.refCount0 =
    ue(data, bits, 31, "num_ref_idx_l0_default_active_minus1") + 1;
  pps.refCount1 =
    ue(data, bits, 31, "num_ref_idx_l1_default_active_minus1") + 1;
  pps.weightedP = readBit(data, bits) !== 0;
  pps.weightedB = readBits(data, bits, 2);
  if (pps.weightedB > 2) throw damaged("weighted_bipred_idc is 3");
  const bd = 6 * (sps.bitDepthY - 8);
  pps.initQp = 26 + se(data, bits, -26 - bd, 25, "pic_init_qp_minus26");
  se(data, bits, -26, 25, "pic_init_qs_minus26");
  pps.chromaQpOffsetCb = se(data, bits, -12, 12, "chroma_qp_index_offset");
  pps.chromaQpOffsetCr = pps.chromaQpOffsetCb;
  pps.deblockingControl = readBit(data, bits) !== 0;
  pps.constrainedIntra = readBit(data, bits) !== 0;
  pps.redundantPicCnt = readBit(data, bits) !== 0;
  pps.scaling4.set(sps.scaling4);
  pps.scaling8.set(sps.scaling8);
  if (moreData(bits)) {
    pps.transform8x8 = readBit(data, bits) !== 0;
    if (readBit(data, bits) !== 0) {
      const big = !pps.transform8x8 ? 0 : sps.chroma !== 3 ? 2 : 6;
      if (
        !readScalingLists(
          data,
          bits,
          6 + big,
          pps.scaling4,
          pps.scaling8,
          sps.scalingPresent ? sps.scaling4 : null,
          sps.scalingPresent ? sps.scaling8 : null,
        )
      )
        throw damaged("a scaling list that can't be");
    }
    pps.chromaQpOffsetCr = se(
      data,
      bits,
      -12,
      12,
      "second_chroma_qp_index_offset",
    );
  }
  if (bits[Bits.POS] > bits[Bits.END]) throw damaged("it ends too early");
  return pps;
}

/** What's said of slice groups, if there's more than one. Everything's within the picture afterwards. */
function parseSliceGroups(
  data: Uint8Array,
  bits: Int32Array,
  sps: Sps,
  pps: Pps,
): void {
  const width = sps.mbWidth;
  /** PicSizeInMapUnits. */
  const units = width * (sps.frameMbsOnly ? sps.mbHeight : sps.mbHeight >> 1);
  const groups = pps.sliceGroups;
  const type = ue(data, bits, 6, "slice_group_map_type");
  pps.sliceGroupType = type;
  if (type === 0) {
    for (let i = 0; i < groups; i++)
      pps.runLength[i] = ue(data, bits, units - 1, "run_length_minus1") + 1;
  } else if (type === 2) {
    for (let i = 0; i < groups - 1; i++) {
      const from = ue(data, bits, units - 1, "top_left");
      const to = ue(data, bits, units - 1, "bottom_right");
      if (from > to || from % width > to % width)
        throw damaged("a slice group's corners are the wrong way round");
      pps.topLeft[i] = from;
      pps.bottomRight[i] = to;
    }
  } else if (type >= 3 && type <= 5) {
    if (groups !== 2)
      throw damaged(`${groups} slice groups of type ${type}, which has two`);
    pps.sliceGroupChangeDirection = readBit(data, bits) !== 0;
    pps.sliceGroupChangeRate =
      ue(data, bits, units - 1, "slice_group_change_rate_minus1") + 1;
  } else if (type === 6) {
    if (readUe(data, bits) !== units - 1)
      throw damaged("pic_size_in_map_units_minus1 isn't the picture's size");
    const n = 32 - Math.clz32(groups - 1);
    const ids = new Uint8Array(units);
    for (let i = 0; i < units; i++) {
      if (bits[Bits.POS] > bits[Bits.END]) throw damaged("it ends too early");
      const id = readBits(data, bits, n);
      if (id >= groups) throw damaged(`slice_group_id is ${id}`);
      ids[i] = id;
    }
    pps.sliceGroupIds = ids;
  }
}
