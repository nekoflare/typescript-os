// What parameter sets and slice headers say. Classes, all of whose fields
// are there from the start, so that code that reads them sees one shape.
// Filled by sps.ts, pps.ts and sliceheader.ts; read by everybody.

/** `slice_type % 5`. SP and SI slices are refused (`H264Error`, unsupported). */
export const enum SliceType {
  P = 0,
  B = 1,
  I = 2,
  SP = 3,
  SI = 4,
}

/** What a picture, or a reference to one, is: a field, or a frame (both). Bits: 1 the top field, 2 the bottom one. */
export const enum Structure {
  TOP = 1,
  BOTTOM = 2,
  FRAME = 3,
}

/** A sequence parameter set (7.3.2.1.1). */
export class Sps {
  id = 0;
  profile = 0;
  /** constraint_set0_flag is bit 0, constraint_set5_flag bit 5. */
  constraints = 0;
  level = 0;
  /** ChromaArrayType: 0 monochrome, 1 4:2:0, 2 4:2:2, 3 4:4:4. (separate_colour_plane_flag is refused: unsupported.) */
  chroma = 1;
  bitDepthY = 8;
  bitDepthC = 8;
  /** qpprime_y_zero_transform_bypass_flag: QP'Y 0 is lossless. */
  lossless = false;
  /**
   * The scaling lists in effect (the fall-back rules of Table 7-2 applied,
   * flat ones 16), as transmitted: in zigzag order. Six 4x4 ones, 16
   * entries each (Y, Cb, Cr intra; Y, Cb, Cr inter), and six 8x8 ones, 64
   * each (intra Y, inter Y, intra Cb, inter Cb, intra Cr, inter Cr).
   */
  readonly scaling4 = new Uint8Array(6 * 16).fill(16);
  readonly scaling8 = new Uint8Array(6 * 64).fill(16);
  /** seq_scaling_matrix_present_flag: which fall-back rule a PPS's lists have. */
  scalingPresent = false;
  /** log2(MaxFrameNum). */
  frameNumBits = 4;
  /** pic_order_cnt_type. */
  pocType = 0;
  pocLsbBits = 4;
  deltaPocAlwaysZero = false;
  offsetForNonRef = 0;
  offsetForTopToBottom = 0;
  /** offset_for_ref_frame, as many as the cycle has. */
  offsetForRefFrame = new Int32Array(0);
  maxRefFrames = 0;
  gapsAllowed = false;
  mbWidth = 0;
  /** The frame's height in macroblocks (FrameHeightInMbs): whether fields or not. Even unless `frameMbsOnly`. */
  mbHeight = 0;
  frameMbsOnly = true;
  /** mb_adaptive_frame_field_flag. */
  mbaff = false;
  direct8x8Inference = false;
  /** What's cropped of a decoded frame, in luma samples (CropUnitX and Y applied). */
  cropLeft = 0;
  cropRight = 0;
  cropTop = 0;
  cropBottom = 0;
  /** The VUI's: 0 or 2 (unspecified) where it doesn't say. */
  sarWidth = 0;
  sarHeight = 0;
  fullRange = false;
  colourPrimaries = 2;
  transfer = 2;
  matrix = 2;
  /** num_units_in_tick and time_scale, 0 if it has no timing. */
  unitsInTick = 0;
  timeScale = 0;
  fixedFrameRate = false;
  /** max_num_reorder_frames, or -1 if it isn't said. */
  reorderFrames = -1;
  /** max_dec_frame_buffering, or what the level allows (MaxDpbFrames, A.3.1) if it isn't said. In frames. */
  dpbFrames = 1;
}

/** A picture parameter set (7.3.2.2). */
export class Pps {
  id = 0;
  spsId = 0;
  /** entropy_coding_mode_flag. */
  cabac = false;
  /** bottom_field_pic_order_in_frame_present_flag. */
  bottomPocPresent = false;
  /** num_slice_groups_minus1 + 1. */
  sliceGroups = 1;
  sliceGroupType = 0;
  /** Type 0: run_length_minus1 + 1. */
  readonly runLength = new Int32Array(8);
  /** Type 2: top_left and bottom_right. */
  readonly topLeft = new Int32Array(8);
  readonly bottomRight = new Int32Array(8);
  /** Types 3 to 5. */
  sliceGroupChangeDirection = false;
  sliceGroupChangeRate = 0;
  /** Type 6: slice_group_id, one a map unit. */
  sliceGroupIds = new Uint8Array(0);
  /** num_ref_idx_l0/l1_default_active_minus1 + 1. */
  refCount0 = 1;
  refCount1 = 1;
  /** weighted_pred_flag. */
  weightedP = false;
  /** weighted_bipred_idc: 0 default, 1 explicit, 2 implicit. */
  weightedB = 0;
  /** 26 + pic_init_qp_minus26. */
  initQp = 26;
  /** chroma_qp_index_offset and second_chroma_qp_index_offset. */
  chromaQpOffsetCb = 0;
  chromaQpOffsetCr = 0;
  deblockingControl = false;
  constrainedIntra = false;
  redundantPicCnt = false;
  /** transform_8x8_mode_flag. */
  transform8x8 = false;
  /** The scaling lists in effect, the SPS's or its own; laid out as `Sps.scaling4` and `scaling8`. */
  readonly scaling4 = new Uint8Array(6 * 16).fill(16);
  readonly scaling8 = new Uint8Array(6 * 64).fill(16);
  /** The dequantisation tables of `scaling4` and `scaling8` (quant.ts says how they're laid out); empty until `buildDequant`. */
  dequant4 = new Int32Array(0);
  dequant8 = new Int32Array(0);
}

/** The most entries a reference list has (a field's). */
export const MAX_REFS = 32;

/** A slice header (7.3.3), and what follows from it directly. Objects are used again: `parseSliceHeader` sets every field. */
export class SliceHeader {
  /** nal_ref_idc and nal_unit_type of its NAL unit. */
  refIdc = 0;
  nalType = 0;
  idr = false;
  firstMb = 0;
  /** A `SliceType`. */
  type: number = SliceType.I;
  ppsId = 0;
  frameNum = 0;
  fieldPic = false;
  bottomField = false;
  /** The `Structure` that `fieldPic` and `bottomField` make. */
  structure: number = Structure.FRAME;
  /** MbaffFrameFlag. */
  mbaff = false;
  idrPicId = 0;
  pocLsb = 0;
  deltaPocBottom = 0;
  deltaPoc0 = 0;
  deltaPoc1 = 0;
  redundantPicCnt = 0;
  /** direct_spatial_mv_pred_flag. */
  directSpatial = false;
  /** num_ref_idx_active_minus1 + 1 of each list: 0 for lists the slice type doesn't have. */
  refCount0 = 0;
  refCount1 = 0;
  /** ref_pic_list_modification: pairs (modification_of_pic_nums_idc, its value: abs_diff_pic_num_minus1 or long_term_pic_num), list 1's from 2 * 66 on. */
  readonly modifications = new Int32Array(2 * 2 * 66);
  /** How many pairs each list has. */
  modificationCount0 = 0;
  modificationCount1 = 0;
  /** pred_weight_table is there. */
  explicitWeights = false;
  lumaLog2Denom = 0;
  chromaLog2Denom = 0;
  /**
   * Explicit weights, all of them, defaults (1 << denominator, 0) where a
   * flag was 0: [((list * 32 + refIdx) * 3 + plane) * 2] is the weight,
   * and the next the offset, as it's in the stream (not yet scaled to the
   * bit depth).
   */
  readonly weights = new Int32Array(2 * MAX_REFS * 3 * 2);
  /** Whether the entry's luma (bit 0) or chroma (bit 1) flag was set: [list * 32 + refIdx]. */
  readonly weightFlags = new Uint8Array(2 * MAX_REFS);
  /** dec_ref_pic_marking. */
  noOutputOfPriorPics = false;
  longTermReference = false;
  adaptiveMarking = false;
  /** Triples: memory_management_control_operation and its one or two values, in the stream's order. */
  readonly mmco = new Int32Array(3 * 66);
  mmcoCount = 0;
  cabacInitIdc = 0;
  /** SliceQPY. */
  qp = 26;
  /** disable_deblocking_filter_idc: 0 filter, 1 don't, 2 not across slices. */
  deblocking = 0;
  /** FilterOffsetA and FilterOffsetB: already doubled, -12 to 12. */
  alphaOffset = 0;
  betaOffset = 0;
  sliceGroupChangeCycle = 0;
}
