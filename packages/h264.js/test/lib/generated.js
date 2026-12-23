// The videos of the corpus that generate/ makes: noise to look at, but every
// one is as the specification has it, and has what x264 doesn't make.
//
// `twin`: ffmpeg can't decode the stream (it has no slice groups, and takes
// slices only in their order), but one that comes to the same pictures: the
// options that make that one.
import { random } from "./random.js";

const list = [];
const made = (name, what, options, more = {}) =>
  list.push({ name, what, generate: options, ...more });
const GIT = { git: true };

made(
  "g-i-cavlc",
  "I pictures, CAVLC: every kind of macroblock",
  { frames: 2, intra: 100, bframes: 0, pcm: 10, skip: 0, refs: 1, seed: 11 },
  GIT,
);
made("g-p-cavlc", "P, CAVLC", {}, GIT);
made("g-p-cabac", "P, CABAC", { cabac: true }, GIT);
made(
  "g-b-spatial",
  "B, spatial direct, all sub-macroblock types",
  { bframes: 3 },
  GIT,
);
made(
  "g-b-temporal",
  "B, temporal direct",
  { bframes: 3, direct: "temporal", cabac: true },
  GIT,
);
made("g-b-4x4", "direct_8x8_inference_flag 0", {
  bframes: 2,
  direct: "both",
  direct8x8: false,
  transform8: true,
  cabac: true,
});
made("g-b-pyramid", "B pictures as references, implicit weights", {
  bframes: 3,
  pyramid: true,
  direct: "both",
  weightedB: 2,
  refs: 4,
  frames: 16,
});
made(
  "g-weights",
  "explicit weights in P and B, any there may be",
  { bframes: 2, weightedP: true, weightedB: 1, refs: 4 },
  GIT,
);
made("g-8x8", "8x8 transforms, CAVLC", { transform8: true, bframes: 2 });
made(
  "g-scaling",
  "scaling lists in the SPS and PPSs, that end early, by default, or fall back",
  { transform8: true, scaling: true, ppss: 3, bframes: 1, seed: 5 },
  GIT,
);
made(
  "g-slices",
  "slices of all types in a picture, each with its filter, PPS and lists",
  {
    slices: 6,
    sliceTypes: true,
    bframes: 2,
    deblock: "all",
    ppss: 4,
    weightedP: true,
    weightedB: 2,
    frames: 10,
  },
  GIT,
);
made(
  "g-marking",
  "long-term references and all memory management but 5",
  { marking: true, reorder: true, refs: 5, frames: 24 },
  GIT,
);
made(
  "g-reset",
  "memory_management_control_operation 5",
  { reset: true, marking: true, refs: 4, frames: 20 },
  GIT,
);
made("g-reorder", "lists in any order, a picture in them more than once", {
  reorder: true,
  refs: 4,
  bframes: 2,
  frames: 16,
});
made("g-gaps", "gaps in frame_num", { gaps: true, refs: 4, frames: 20 }, GIT);
made(
  "g-poc-1",
  "picture order count type 1",
  { pocType: 1, bframes: 2, frames: 24 },
  GIT,
);
made("g-poc-2", "picture order count type 2", { pocType: 2, frames: 24 }, GIT);
made("g-idr", "IDR pictures often", {
  idrEvery: 4,
  bframes: 2,
  frames: 16,
  marking: true,
});
made("g-constrained", "constrained intra prediction", {
  constrainedIntra: true,
  intra: 45,
  transform8: true,
  bframes: 1,
});
made(
  "g-qp",
  "QP over its whole range, and chroma's offsets",
  { qp: [0, 51], chromaQp: [-12, 12], transform8: true, bframes: 1 },
  GIT,
);
made(
  "g-high-10",
  "10 bits: large levels",
  { depth: 10, qp: [-12, 51], transform8: true, bframes: 1, frames: 8 },
  GIT,
);
made("g-high-14", "14 bits, CABAC", {
  depth: 14,
  chroma: 3,
  qp: [-36, 51],
  cabac: true,
  transform8: true,
  bframes: 1,
  frames: 6,
});
made("g-high-10-pcm", "I_PCM in 10 bits, no loop filter", {
  depth: 10,
  pcm: 15,
  deblock: "off",
  cabac: true,
  frames: 6,
});
made("g-high-9", "9 bits", {
  depth: 9,
  chroma: 2,
  qp: [-6, 40],
  transform8: true,
  bframes: 1,
  frames: 6,
});
made(
  "g-422",
  "4:2:2, CAVLC",
  {
    chroma: 2,
    bframes: 1,
    qp: [0, 51],
    chromaQp: [5, -3],
    transform8: true,
    frames: 8,
  },
  GIT,
);
made("g-422-cabac", "4:2:2, CABAC", {
  chroma: 2,
  bframes: 1,
  cabac: true,
  transform8: true,
  frames: 8,
});
made("g-444", "4:4:4, CAVLC", {
  chroma: 3,
  bframes: 1,
  transform8: true,
  frames: 6,
});
made(
  "g-444-cabac",
  "4:4:4, CABAC",
  { chroma: 3, bframes: 1, cabac: true, transform8: true, frames: 6 },
  GIT,
);
made("g-gray", "monochrome", {
  chroma: 0,
  bframes: 1,
  transform8: true,
  frames: 6,
});
made(
  "g-noise",
  "units that say nothing, parameter sets again, zeros between them",
  { noise: true, bframes: 1, cabac: true, slices: 3, frames: 16 },
  GIT,
);
made(
  "g-redundant",
  "redundant pictures, which are left out",
  { redundant: true, pcm: 0, slices: 3, frames: 8 },
  { twin: { redundant: false }, ...GIT },
);
made("g-vectors", "vectors far out of the picture", {
  farthest: 2000,
  bframes: 2,
  skip: 5,
});

made(
  "g-field-i",
  "field pictures, one of each frame intra",
  { coding: "field", frames: 3, intra: 60 },
  GIT,
);
made("g-field-p", "field pictures, P", { coding: "field", refs: 4 }, GIT);
made(
  "g-field-spatial",
  "field pictures, B, spatial direct",
  { coding: "field", bframes: 2, cabac: true },
  GIT,
);
made(
  "g-field-temporal",
  "field pictures, B, temporal direct",
  { coding: "field", bframes: 2, direct: "temporal", weightedB: 2 },
  GIT,
);
made(
  "g-field-marking",
  "field pictures, long-term references, half frames",
  { coding: "field", marking: true, reorder: true, refs: 4, frames: 20 },
  GIT,
);
made("g-field-8x8", "field pictures, 8x8 transforms, CABAC", {
  coding: "field",
  cabac: true,
  transform8: true,
  bframes: 1,
});
made("g-field-poc-1", "field pictures, picture order count type 1", {
  coding: "field",
  pocType: 1,
  bframes: 2,
});
made("g-field-poc-2", "field pictures, picture order count type 2", {
  coding: "field",
  pocType: 2,
});
made(
  "g-paff",
  "frames and field pictures in turn, direct prediction between them",
  { coding: "paff", bframes: 2, direct: "both", refs: 4, frames: 20 },
  GIT,
);
made("g-paff-weights", "the same, implicit weights, references kept long", {
  coding: "paff",
  bframes: 3,
  pyramid: true,
  direct: "both",
  weightedB: 2,
  refs: 4,
  marking: true,
  frames: 20,
});
made(
  "g-mbaff-cavlc",
  "MBAFF, CAVLC",
  { coding: "mbaff", bframes: 2, direct: "both", transform8: true },
  GIT,
);
made(
  "g-mbaff-cabac",
  "MBAFF, CABAC",
  {
    coding: "mbaff",
    bframes: 2,
    direct: "both",
    transform8: true,
    cabac: true,
  },
  GIT,
);
made(
  "g-mbaff-weights",
  "MBAFF, implicit weights by each field's distance",
  { coding: "mbaff", bframes: 2, direct: "both", weightedB: 2, refs: 3 },
  GIT,
);
made("g-mbaff-explicit", "MBAFF, explicit weights", {
  coding: "mbaff",
  bframes: 2,
  weightedP: true,
  weightedB: 1,
  refs: 3,
  cabac: true,
});
made(
  "g-mbaff-constrained",
  "MBAFF, constrained intra prediction: half of what's on the left",
  {
    coding: "mbaff",
    constrainedIntra: true,
    intra: 45,
    bframes: 1,
    cabac: true,
  },
);
made("g-mbaff-slices", "MBAFF, slices with filters of their own", {
  coding: "mbaff",
  slices: 4,
  deblock: "all",
  bframes: 2,
  ppss: 3,
  cabac: true,
});
made(
  "g-mixed",
  "MBAFF frames and field pictures in turn, everything",
  {
    coding: "mixed",
    bframes: 3,
    pyramid: true,
    direct: "both",
    weightedB: 2,
    transform8: true,
    cabac: true,
    refs: 4,
    marking: true,
    reorder: true,
    frames: 24,
  },
  GIT,
);
made("g-mixed-cavlc", "the same in CAVLC", {
  coding: "mixed",
  bframes: 3,
  pyramid: true,
  direct: "both",
  weightedB: 1,
  weightedP: true,
  transform8: true,
  refs: 4,
  marking: true,
  slices: 3,
  frames: 20,
});
made("g-mixed-422", "the same, 4:2:2, 10 bits", {
  coding: "mixed",
  chroma: 2,
  depth: 10,
  bframes: 2,
  direct: "both",
  transform8: true,
  cabac: true,
  frames: 10,
});
made("g-mixed-444", "the same, 4:4:4", {
  coding: "mixed",
  chroma: 3,
  bframes: 2,
  direct: "both",
  transform8: true,
  cabac: true,
  frames: 10,
});
made("g-pair", "MBAFF in a picture of one pair", {
  coding: "mbaff",
  mbWidth: 1,
  mbHeight: 2,
  bframes: 2,
  cabac: true,
});

// Baseline's slice groups. Of macroblocks whose neighbours are all in other
// groups the syntax is the same as if each were a slice of its own; and that
// of I_PCM ones is always the same.
const groups = (name, what, options, git) =>
  made(
    name,
    what,
    { frames: 6, mbHeight: 5, slices: 2, qp: [30, 30], ...options },
    {
      twin: { groups: 1, slices: 1, shuffled: false, single: true },
      ...(git ? GIT : {}),
    },
  );
groups(
  "g-groups-dispersed",
  "slice groups, dispersed (type 1)",
  { groups: 4, groupType: 1, seed: 3 },
  true,
);
groups("g-groups-explicit", "slice groups, each macroblock's told (type 6)", {
  groups: 4,
  groupType: 6,
  seed: 4,
});
const PCM = { pcmOnly: true, frames: 2, mbWidth: 7 };
groups("g-groups-interleaved", "slice groups, interleaved (type 0)", {
  ...PCM,
  groups: 3,
  groupType: 0,
});
groups("g-groups-foreground", "slice groups, boxes (type 2)", {
  ...PCM,
  groups: 3,
  groupType: 2,
});
groups(
  "g-groups-box-out",
  "slice groups, box-out (type 3)",
  { ...PCM, groups: 2, groupType: 3, frames: 4 },
  true,
);
groups("g-groups-raster", "slice groups, raster scan (type 4)", {
  ...PCM,
  groups: 2,
  groupType: 4,
  frames: 4,
});
groups("g-groups-wipe", "slice groups, wipe (type 5)", {
  ...PCM,
  groups: 2,
  groupType: 5,
  frames: 4,
});
made(
  "g-shuffled",
  "slices in any order (arbitrary slice order)",
  { shuffled: true, single: true, frames: 6 },
  { twin: { shuffled: false }, ...GIT },
);

export const generated = list;

/** Options by chance, all that ffmpeg can judge. */
export function anyOptions(seed) {
  const r = random(seed ^ 0x2545f491);
  const one = (...values) => values[r(values.length)];
  const some = (of) => r(of) === 0;
  const coding = one(
    "frame",
    "frame",
    "field",
    "paff",
    "mbaff",
    "mbaff",
    "mixed",
  );
  const depth = one(8, 8, 8, 8, 9, 10, 12, 14);
  const pocType = one(0, 0, 0, 1, 2);
  const lossless = some(12);
  const low = lossless ? -6 * (depth - 8) : one(18, 10, 0, -6 * (depth - 8));
  return {
    seed,
    mbWidth: 1 + r(7),
    mbHeight: 2 + 2 * r(3),
    frames: 6 + r(10),
    chroma: one(1, 1, 1, 1, 0, 2, 3),
    depth,
    cabac: some(2),
    coding,
    transform8: some(2),
    bframes: pocType === 2 ? 0 : r(4),
    pyramid: some(2),
    refs: 1 + r(5),
    weightedP: some(3),
    weightedB: r(3),
    direct: one("spatial", "temporal", "both"),
    direct8x8: some(2),
    constrainedIntra: some(4),
    slices: one(1, 1, 2, 5),
    sliceTypes: some(2),
    marking: some(3),
    reset: pocType === 0 && some(8),
    reorder: some(3),
    gaps: some(6),
    pocType,
    idrEvery: one(0, 0, 0, 3, 6),
    scaling: some(4),
    ppss: one(1, 1, 3),
    chromaQp: [r(25) - 12, r(25) - 12],
    pcm: one(0, 1, 1, 8),
    intra: one(5, 12, 12, 50),
    skip: one(0, 20, 20, 60),
    qp: lossless ? [low, low + r(3)] : [low, one(30, 38, 51)],
    lossless,
    deblock: one("off", "on", "on", "all"),
    farthest: one(40, 200, 2000),
    noise: some(4),
  };
}
