// Parameter sets and slice headers against ffmpeg's trace_headers, which
// prints every field of them: each it prints is looked up in what was
// parsed, and one that isn't known here fails.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { load } from "./dist.js";

const { nextUnit, unescape, stopBit } = await load("nal.js");
const { parseSps } = await load("sps.js");
const { parsePps } = await load("pps.js");
const { parseSliceHeader } = await load("sliceheader.js");
const { SliceHeader } = await load("params.js");

const dir = new URL("../tmp/headers-test/", import.meta.url).pathname;
const run = (args) =>
  spawnSync("ffmpeg", ["-hide_banner", "-nostdin", "-y", ...args], {
    encoding: "latin1",
    maxBuffer: 1 << 28,
  });
const have = run(["-version"]).status === 0;

const profile = (name) => ["-profile:v", name];
/** x264's options for each stream. */
const STREAMS = {
  usual: [["-frames:v", "24"], "bframes=3:ref=4:weightp=2:keyint=10"],
  weights: [
    ["-frames:v", "20", "-vf", "fade=in:0:18"],
    "bframes=2:b-adapt=0:ref=5:weightp=2:weightb=1",
  ],
  pyramid: [["-frames:v", "40"], "bframes=7:b-adapt=0:b-pyramid=strict:ref=6"],
  mbaff: [["-frames:v", "24"], "interlaced=1:bframes=2:ref=4:b-adapt=0"],
  slices: [["-frames:v", "8"], "slices=5:cabac=0:deblock=-3,4:aud=1"],
  hrd: [
    ["-frames:v", "8"],
    "nal-hrd=vbr:vbv-maxrate=500:vbv-bufsize=500:pic-struct=1:sar=40/33:overscan=show:videoformat=pal:colorprim=bt470bg:transfer=bt470bg:colormatrix=bt470bg:chromaloc=1",
  ],
  sar: [["-frames:v", "3"], "sar=300/299:fullrange=on"],
  matrices: [["-frames:v", "8"], "cqm=jvt:bframes=1"],
  baseline: [["-frames:v", "8", ...profile("baseline")], "ref=3"],
  crop: [["-frames:v", "8", "-vf", "crop=150:130"], "bframes=0"],
  cropFields: [
    ["-frames:v", "8", "-vf", "crop=150:132"],
    "bframes=0:interlaced=1",
  ],
  high10: [["-frames:v", "8", "-pix_fmt", "yuv420p10le"], "bframes=1"],
  high422: [["-frames:v", "8", "-pix_fmt", "yuv422p"], "bframes=1:cqm=jvt"],
  high444: [["-frames:v", "8", "-pix_fmt", "yuv444p"], "bframes=1:cqm=jvt"],
  lossless: [["-frames:v", "4", "-pix_fmt", "yuv444p"], "qp=0"],
  grey: [
    ["-frames:v", "8", "-pix_fmt", "gray", "-vf", "fade=in:0:8"],
    "bframes=1:weightp=2",
  ],
  intra: [["-frames:v", "6"], "keyint=1"],
};

function make(name) {
  const file = `${dir}${name}.h264`;
  const [args, options] = STREAMS[name];
  fs.mkdirSync(dir, { recursive: true });
  const { status, stderr } = run([
    ...["-f", "lavfi", "-i", "testsrc2=s=176x144:r=25", ...args],
    ...["-c:v", "libx264", "-x264-params", `${options}:threads=1`, file],
  ]);
  assert.equal(status, 0, stderr);
  return file;
}

/** What trace_headers says: for each NAL unit { name: value } and where its header ends. */
function trace(file) {
  const { stderr } = run(
    `-i ${file} -c copy -bsf:v trace_headers -f null -`.split(" "),
  );
  const units = [];
  let started = false;
  for (const line of stderr.split("\n")) {
    if (line.includes("] Packet:")) started = true;
    const m = /\] (\d+) +([\w[\]]+) +([01]+) = (-?\d+)/.exec(line);
    if (!started || m === null) continue;
    if (m[2] === "forbidden_zero_bit") units.push({ fields: [], end: 0 });
    if (/^(rbsp|cabac_alignment)/.test(m[2])) continue;
    const unit = units.at(-1);
    unit.fields.push([m[2], Number(m[4])]);
    unit.end = Number(m[1]) + m[3].length;
  }
  return units.filter(({ fields }) => [1, 5, 7, 8].includes(fields[2][1]));
}

const num = Number;
const IGNORED =
  /^(forbidden|nal_unit_type|reserved|overscan|video_format$|video_signal|colour_description|chroma_(loc|sample)|cpb_|bit_rate|cbr_|initial_cpb|dpb_output|time_offset|low_delay|pic_struct|motion_vectors|max_b|log2_max_mv|pic_init_qs|(nal|vcl)_hrd|delta_scale|aspect_ratio|(timing|bitstream|frame_cropping|vui).*(flag)$|pic_size_in|num_ref_idx_active_override|(seq|pic)_scaling_list)/;

const spsFields = {
  profile_idc: (s) => s.profile,
  constraint_set: (s, i) => (s.constraints >> i) & 1,
  level_idc: (s) => s.level,
  seq_parameter_set_id: (s) => s.id,
  chroma_format_idc: (s) => s.chroma,
  separate_colour_plane_flag: () => 0,
  bit_depth_luma_minus8: (s) => s.bitDepthY - 8,
  bit_depth_chroma_minus8: (s) => s.bitDepthC - 8,
  qpprime_y_zero_transform_bypass_flag: (s) => num(s.lossless),
  seq_scaling_matrix_present_flag: (s) => num(s.scalingPresent),
  log2_max_frame_num_minus4: (s) => s.frameNumBits - 4,
  pic_order_cnt_type: (s) => s.pocType,
  log2_max_pic_order_cnt_lsb_minus4: (s) => s.pocLsbBits - 4,
  max_num_ref_frames: (s) => s.maxRefFrames,
  gaps_in_frame_num_allowed_flag: (s) => num(s.gapsAllowed),
  pic_width_in_mbs_minus1: (s) => s.mbWidth - 1,
  pic_height_in_map_units_minus1: (s) =>
    s.mbHeight / (s.frameMbsOnly ? 1 : 2) - 1,
  frame_mbs_only_flag: (s) => num(s.frameMbsOnly),
  mb_adaptive_frame_field_flag: (s) => num(s.mbaff),
  direct_8x8_inference_flag: (s) => num(s.direct8x8Inference),
  frame_crop_left_offset: (s) => s.cropLeft / 2,
  frame_crop_right_offset: (s) => s.cropRight / 2,
  frame_crop_top_offset: (s) => s.cropTop / (s.frameMbsOnly ? 2 : 4),
  frame_crop_bottom_offset: (s) => s.cropBottom / (s.frameMbsOnly ? 2 : 4),
  sar_width: (s) => s.sarWidth,
  sar_height: (s) => s.sarHeight,
  video_full_range_flag: (s) => num(s.fullRange),
  colour_primaries: (s) => s.colourPrimaries,
  transfer_characteristics: (s) => s.transfer,
  matrix_coefficients: (s) => s.matrix,
  num_units_in_tick: (s) => s.unitsInTick,
  time_scale: (s) => s.timeScale,
  fixed_frame_rate_flag: (s) => num(s.fixedFrameRate),
  max_num_reorder_frames: (s) => s.reorderFrames,
  max_dec_frame_buffering: (s) => s.dpbFrames,
};
const ppsFields = {
  pic_parameter_set_id: (p) => p.id,
  seq_parameter_set_id: (p) => p.spsId,
  entropy_coding_mode_flag: (p) => num(p.cabac),
  bottom_field_pic_order_in_frame_present_flag: (p) => num(p.bottomPocPresent),
  num_slice_groups_minus1: (p) => p.sliceGroups - 1,
  num_ref_idx_l0_default_active_minus1: (p) => p.refCount0 - 1,
  num_ref_idx_l1_default_active_minus1: (p) => p.refCount1 - 1,
  weighted_pred_flag: (p) => num(p.weightedP),
  weighted_bipred_idc: (p) => p.weightedB,
  pic_init_qp_minus26: (p) => p.initQp - 26,
  chroma_qp_index_offset: (p) => p.chromaQpOffsetCb,
  second_chroma_qp_index_offset: (p) => p.chromaQpOffsetCr,
  deblocking_filter_control_present_flag: (p) => num(p.deblockingControl),
  constrained_intra_pred_flag: (p) => num(p.constrainedIntra),
  redundant_pic_cnt_present_flag: (p) => num(p.redundantPicCnt),
  transform_8x8_mode_flag: (p) => num(p.transform8x8),
  pic_scaling_matrix_present_flag: () => undefined,
};
const weight = (list, plane, which) => (h, i, j) =>
  h.weights[((list * 32 + i) * 3 + plane + (j ?? 0)) * 2 + which];
const flag = (list, bit) => (h, i) => (h.weightFlags[list * 32 + i] >> bit) & 1;
const headerFields = {
  first_mb_in_slice: (h) => h.firstMb,
  slice_type: (h) => h.type,
  pic_parameter_set_id: (h) => h.ppsId,
  frame_num: (h) => h.frameNum,
  field_pic_flag: (h) => num(h.fieldPic),
  bottom_field_flag: (h) => num(h.bottomField),
  idr_pic_id: (h) => h.idrPicId,
  pic_order_cnt_lsb: (h) => h.pocLsb,
  delta_pic_order_cnt_bottom: (h) => h.deltaPocBottom,
  "delta_pic_order_cnt[0]": (h) => h.deltaPoc0,
  "delta_pic_order_cnt[1]": (h) => h.deltaPoc1,
  redundant_pic_cnt: (h) => h.redundantPicCnt,
  direct_spatial_mv_pred_flag: (h) => num(h.directSpatial),
  num_ref_idx_l0_active_minus1: (h) => h.refCount0 - 1,
  num_ref_idx_l1_active_minus1: (h) => h.refCount1 - 1,
  ref_pic_list_modification_flag_l0: (h) => num(h.modificationCount0 > 0),
  ref_pic_list_modification_flag_l1: (h) => num(h.modificationCount1 > 0),
  luma_log2_weight_denom: (h) => h.lumaLog2Denom,
  chroma_log2_weight_denom: (h) => h.chromaLog2Denom,
  luma_weight_l0_flag: flag(0, 0),
  luma_weight_l1_flag: flag(1, 0),
  chroma_weight_l0_flag: flag(0, 1),
  chroma_weight_l1_flag: flag(1, 1),
  luma_weight_l0: weight(0, 0, 0),
  luma_offset_l0: weight(0, 0, 1),
  luma_weight_l1: weight(1, 0, 0),
  luma_offset_l1: weight(1, 0, 1),
  chroma_weight_l0: weight(0, 1, 0),
  chroma_offset_l0: weight(0, 1, 1),
  chroma_weight_l1: weight(1, 1, 0),
  chroma_offset_l1: weight(1, 1, 1),
  no_output_of_prior_pics_flag: (h) => num(h.noOutputOfPriorPics),
  long_term_reference_flag: (h) => num(h.longTermReference),
  adaptive_ref_pic_marking_mode_flag: (h) => num(h.adaptiveMarking),
  cabac_init_idc: (h) => h.cabacInitIdc,
  disable_deblocking_filter_idc: (h) => h.deblocking,
  slice_alpha_c0_offset_div2: (h) => h.alphaOffset / 2,
  slice_beta_offset_div2: (h) => h.betaOffset / 2,
};

/** Operations come one after the other: they're compared as lists. */
function operations(fields, pattern) {
  return fields.filter(([name]) => pattern.test(name)).map(([, v]) => v);
}

function compare(fields, parsed, known, skip = /^$/) {
  let n = 0;
  for (const [name, want] of fields) {
    if (IGNORED.test(name) || skip.test(name) || name === "nal_ref_idc")
      continue;
    const m = /^(\w+?)(?:\[(\d+)\])?(?:\[(\d+)\])?$/.exec(name);
    const set = /^constraint_set(\d)_flag$/.exec(name);
    const get = set ? known.constraint_set : (known[name] ?? known[m[1]]);
    assert.ok(get !== undefined, `${name} isn't known`);
    const got = get(parsed, num(set ? set[1] : m[2]), m[3] && num(m[3]));
    if (got === undefined) continue;
    assert.equal(got, name === "slice_type" ? want % 5 : want, name);
    n++;
  }
  return n;
}

const LISTS =
  /^(modification_of_pic|abs_diff|long_term_pic_num|memory_man|difference_of|long_term_frame|max_long)/;

for (const name of Object.keys(STREAMS))
  test(`headers: ${name}`, { skip: !have && "no ffmpeg" }, () => {
    const file = make(name);
    const data = new Uint8Array(fs.readFileSync(file));
    const wanted = trace(file);
    const spss = new Array(32).fill(null);
    const ppss = new Array(256).fill(null);
    const rbsp = new Uint8Array(data.length + 64);
    const found = new Int32Array(2);
    const bits = new Int32Array(2);
    const sh = new SliceHeader();
    let units = 0;
    let compared = 0;
    for (let at = 0; nextUnit(data, at, 0, found); at = found[1]) {
      const type = data[found[0]] & 31;
      const refIdc = data[found[0]] >> 5;
      if (![1, 5, 7, 8].includes(type)) continue;
      const { fields, end } = wanted[units++];
      assert.deepEqual([fields[1][1], fields[2][1]], [refIdc, type]);
      const length = unescape(data, found[0], found[1], rbsp);
      bits[0] = 8;
      bits[1] = stopBit(rbsp, length);
      if (type === 7) {
        const sps = parseSps(rbsp, bits);
        spss[sps.id] = sps;
        compared += compare(fields, sps, spsFields);
      } else if (type === 8) {
        const pps = parsePps(rbsp, bits, spss);
        ppss[pps.id] = pps;
        compared += compare(fields, pps, ppsFields);
      } else {
        parseSliceHeader(rbsp, bits, refIdc, type, spss, ppss, sh);
        compared += compare(
          fields.filter(([n]) => n !== "slice_qp_delta"),
          sh,
          headerFields,
          LISTS,
        );
        const delta = fields.find(([n]) => n === "slice_qp_delta")[1];
        assert.equal(sh.qp, ppss[sh.ppsId].initQp + delta);
        const mods = [];
        for (let list = 0; list < 2; list++) {
          const n = list ? sh.modificationCount1 : sh.modificationCount0;
          const from = list * 132;
          mods.push(...sh.modifications.subarray(from, from + 2 * n));
          if (n !== 0) mods.push(3);
        }
        const inList = /^(modification_of_pic|abs_diff|long_term_pic_num\[)/;
        assert.deepEqual(mods, operations(fields, inList));
        const mmco = [];
        for (let i = 0; i < sh.mmcoCount; i++) {
          const [op, a, b] = sh.mmco.subarray(3 * i, 3 * i + 3);
          mmco.push(op);
          if (op !== 5) mmco.push(a);
          if (op === 3) mmco.push(b);
        }
        if (sh.adaptiveMarking) mmco.push(0);
        assert.deepEqual(
          mmco,
          operations(fields, /^(memory|difference|long_term_frame|max_long)/),
        );
      }
      if (type === 1 || type === 5)
        assert.equal(bits[0], end, "where the header ends");
    }
    assert.equal(units, wanted.length);
    assert.ok(compared > 60, `only ${compared} fields`);
  });
