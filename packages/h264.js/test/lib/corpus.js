// The videos the decoder is tested with that an encoder makes: one feature
// at a time, in the order a decoder is brought up in, then together.
// (generate/ makes what no encoder here does.)

// Pictures, all of ffmpeg's own making. `s` is the size.
const SOURCES = {
  /** Shapes, colours, a clock: moving, with hard edges. */
  test: (s) => `testsrc2=s=${s}:r=25`,
  /** Zooming into a fractal: fine structure, little that repeats. */
  zoom: (s) =>
    `mandelbrot=s=${s}:r=25:start_scale=0.6:end_scale=0.05:end_pts=60`,
  /** The test picture scrolling by fractions of its size: long vectors, out of the picture too. */
  scroll: (s) => `testsrc2=s=${s}:r=25,scroll=h=0.043:v=0.027`,
  /** With noise, so that there's always something to code. */
  noise: (s) =>
    `testsrc2=s=${s}:r=25,noise=all_seed=7:alls=24:allf=t,scroll=h=0.01`,
  /** Nothing but noise. */
  snow: (s) => `color=c=gray:s=${s}:r=25,noise=all_seed=3:alls=100:allf=t+u`,
  /** Fading in and out: what weighted prediction is for. */
  fade: (s) =>
    `testsrc2=s=${s}:r=25,fade=in:0:7,fade=out:9:8:color=white,scroll=h=0.01`,
  /** Hard cuts, scenes coming back. */
  cuts: (s) =>
    `testsrc2=s=${s}:r=25,hflip=enable='lt(mod(n,8),4)',negate=enable='lt(mod(n,6),2)'`,
  /** Two moments in each picture's lines: 50 fields a second. */
  fields: (s) =>
    `testsrc2=s=${s}:r=50,scroll=h=0.021:v=0.013,tinterlace=interleave_top`,
  fieldsBottom: (s) =>
    `testsrc2=s=${s}:r=50,scroll=h=0.021:v=0.013,tinterlace=interleave_bottom`,
  /** Half of it moves as fields, half stands still: MBAFF mixes pairs. */
  mixed: (s) =>
    `testsrc2=s=${s}:r=50,split[a][b];[a]crop=iw/2:ih:0:0,scroll=h=0.05[c];[b][c]overlay=0:0,noise=all_seed=5:alls=6:allf=t,tinterlace=interleave_top`,
};

/** Everything off: each video turns on what it's about. */
const BARE = {
  cabac: 0,
  bframes: 0,
  ref: 1,
  weightp: 0,
  "8x8dct": 0,
  "no-deblock": 1,
  partitions: "none",
  scenecut: 0,
  "aq-mode": 0,
  mbtree: 0,
  qp: 26,
  keyint: 250,
};

const list = [];

/**
 * A video: `what` it's for; `x264` options over BARE's (or, with `full`,
 * over the preset's); `src`, `size`, `frames`, `pix` (the pixel format),
 * `profile`, `preset`; `git`: it's kept in videos/, for `npm test`; `sei`:
 * its SEI is left in; `rgb`; `args`: ffmpeg's instead of libx264's.
 */
function video(name, what, x264, more = {}) {
  list.push({
    name,
    what,
    src: "test",
    size: "128x96",
    frames: 12,
    pix: "yuv420p",
    preset: "medium",
    ...more,
    x264: more.full ? x264 : { ...BARE, ...x264 },
  });
}

const GIT = { git: true };

// ---- Intra
const INTRA = { keyint: 1 };
/** Another QP for each macroblock (never with a constant one). */
const AQ = { qp: undefined, crf: 26, "aq-mode": 1, "aq-strength": 1.5 };
video("i-cavlc-16x16", "Intra_16x16 (and I_NxN where x264 insists)", INTRA, {
  frames: 3,
  preset: "ultrafast",
  ...GIT,
});
video(
  "i-cavlc-4x4",
  "Intra_4x4, CAVLC, no loop filter",
  { ...INTRA, partitions: "i4x4" },
  { frames: 3, src: "zoom", ...GIT },
);
video(
  "i-cavlc-8x8",
  "Intra_8x8, CAVLC",
  { ...INTRA, partitions: "all", "8x8dct": 1 },
  { frames: 3, src: "zoom", ...GIT },
);
video(
  "i-cavlc-noise",
  "many coefficients: long codes, high levels",
  { ...INTRA, partitions: "all", qp: 8 },
  { frames: 3, src: "snow" },
);
video(
  "i-cavlc-qp1",
  "QP 1: escapes, maybe I_PCM",
  { ...INTRA, partitions: "all", qp: 1 },
  { frames: 2, src: "snow", size: "64x48", ...GIT },
);
video(
  "i-cavlc-qp51",
  "QP 51",
  { ...INTRA, partitions: "all", "8x8dct": 1, qp: 51 },
  { frames: 3, src: "zoom" },
);
video(
  "i-cabac-4x4",
  "Intra_4x4, CABAC",
  { ...INTRA, cabac: 1, partitions: "i4x4" },
  { frames: 3, src: "zoom", ...GIT },
);
video(
  "i-cabac-8x8",
  "Intra_8x8, CABAC",
  { ...INTRA, cabac: 1, partitions: "all", "8x8dct": 1 },
  { frames: 3, src: "zoom", ...GIT },
);
video(
  "i-cabac-qp1",
  "QP 1, CABAC: long suffixes, maybe I_PCM",
  { ...INTRA, cabac: 1, partitions: "all", "8x8dct": 1, qp: 1 },
  { frames: 2, src: "snow", size: "64x48", ...GIT },
);
video(
  "i-cabac-qp51",
  "QP 51, CABAC",
  { ...INTRA, cabac: 1, partitions: "all", "8x8dct": 1, qp: 51 },
  { frames: 3, src: "zoom" },
);
video(
  "i-deblock",
  "the loop filter of intra pictures",
  { ...INTRA, partitions: "all", "no-deblock": 0, qp: 32 },
  { frames: 3, src: "zoom", ...GIT },
);
video(
  "i-deblock-8x8",
  "the loop filter with 8x8 transforms",
  { ...INTRA, partitions: "all", "8x8dct": 1, "no-deblock": 0, qp: 32 },
  { frames: 3, src: "zoom" },
);
video(
  "i-aq",
  "mb_qp_delta: adaptive quantisation, CABAC",
  { ...INTRA, ...AQ, cabac: 1, partitions: "all", "no-deblock": 0 },
  { frames: 3, src: "zoom", ...GIT },
);
video(
  "i-aq-cavlc",
  "mb_qp_delta, CAVLC",
  { ...INTRA, ...AQ, partitions: "all", "8x8dct": 1, "no-deblock": 0 },
  { frames: 3, src: "zoom" },
);
video(
  "i-chroma-qp",
  "chroma_qp_index_offset",
  { ...INTRA, "chroma-qp-offset": -7, "no-deblock": 0, qp: 38 },
  { frames: 3, src: "test" },
);

// ---- P
video("p-cavlc-16x16", "P_L0_16x16 and P_Skip, CAVLC", {}, GIT);
video("p-fullpel", "whole samples only", { subme: 0 });
video("p-scroll", "long vectors, beyond the edges", {}, { src: "scroll" });
video(
  "p-partitions",
  "16x8, 8x16, 8x8",
  { partitions: "p8x8", subme: 7 },
  { src: "zoom" },
);
video(
  "p-sub-partitions",
  "down to 4x4",
  { partitions: "p8x8,p4x4", subme: 7, qp: 18 },
  { src: "zoom", ...GIT },
);
video(
  "p-intra",
  "intra macroblocks in P slices",
  { partitions: "all" },
  { src: "cuts" },
);
video("p-ref4", "four reference frames", { ref: 4 }, { src: "cuts" });
video(
  "p-ref16",
  "sixteen reference frames",
  { ref: 16, partitions: "all" },
  { src: "cuts", frames: 24, size: "96x80", ...GIT },
);
video("p-8x8dct", "8x8 transforms, inter", { "8x8dct": 1 }, { src: "zoom" });
video("p-cabac", "P, CABAC", { cabac: 1 });
video(
  "p-cabac-all",
  "P, CABAC, all partitions and transforms, several references",
  { cabac: 1, partitions: "all", "8x8dct": 1, ref: 3, subme: 7 },
  { src: "zoom", ...GIT },
);
video("p-deblock", "the loop filter of P pictures", { "no-deblock": 0 }, GIT);
video(
  "p-deblock-refs",
  "the loop filter where references differ",
  { "no-deblock": 0, ref: 4, partitions: "all", qp: 34 },
  { src: "cuts" },
);
video(
  "p-deblock-offsets",
  "FilterOffsetA and FilterOffsetB",
  { deblock: "-3,4", "no-deblock": 0, partitions: "all", qp: 34 },
  { src: "zoom" },
);
video(
  "p-weighted",
  "explicit weights (weightp 1)",
  { weightp: 1, "no-deblock": 0 },
  { src: "fade", frames: 18 },
);
video(
  "p-weighted-dup",
  "a reference twice, with other weights (weightp 2)",
  { weightp: 2, ref: 3, cabac: 1, "no-deblock": 0 },
  { src: "fade", frames: 18, profile: "main", ...GIT },
);
video(
  "p-constrained-intra",
  "constrained_intra_pred",
  { "constrained-intra": 1, partitions: "all", "8x8dct": 1 },
  { src: "cuts", ...GIT },
);

// ---- B
const B = { bframes: 3, "b-adapt": 0, "b-pyramid": "none" };
video(
  "b-cavlc",
  "B slices, CAVLC, temporal direct off",
  { ...B, direct: "none", weightb: 0 },
  { ...GIT },
);
video(
  "b-spatial",
  "spatial direct",
  { ...B, direct: "spatial", weightb: 0, partitions: "all" },
  { src: "zoom", ...GIT },
);
video(
  "b-temporal",
  "temporal direct",
  { ...B, direct: "temporal", weightb: 0, partitions: "all" },
  { src: "zoom", ...GIT },
);
video(
  "b-cabac",
  "B, CABAC, everything",
  { ...B, cabac: 1, direct: "auto", partitions: "all", "8x8dct": 1, ref: 4 },
  { src: "zoom", frames: 20 },
);
video(
  "b-weighted",
  "implicit weights",
  { ...B, bframes: 2, direct: "temporal", weightb: 1, ref: 4 },
  { src: "fade", frames: 18, ...GIT },
);
video(
  "b-pyramid",
  "B pictures that are references",
  { ...B, bframes: 7, "b-pyramid": "normal", ref: 4, cabac: 1 },
  { frames: 26, src: "zoom" },
);
video(
  "b-pyramid-strict",
  "the strict pyramid, with its reordering commands",
  { ...B, bframes: 4, "b-pyramid": "strict", ref: 5 },
  { frames: 26, src: "cuts", ...GIT },
);
video(
  "b-deblock",
  "the loop filter of B pictures",
  { ...B, "no-deblock": 0, partitions: "all", ref: 3, qp: 33 },
  { src: "zoom" },
);
video(
  "b-deblock-8x8",
  "the same with 8x8 transforms, CABAC",
  {
    ...B,
    "no-deblock": 0,
    partitions: "all",
    ref: 3,
    qp: 33,
    cabac: 1,
    "8x8dct": 1,
  },
  { src: "zoom", ...GIT },
);
video(
  "b-open-gop",
  "open GOPs: I pictures that aren't IDR",
  { ...B, keyint: 8, "open-gop": 1, ref: 3 },
  { frames: 30, src: "scroll" },
);
video(
  "b-16",
  "sixteen B pictures in a row",
  { ...B, bframes: 16, "b-pyramid": "normal", ref: 16, "no-deblock": 0 },
  { frames: 36, size: "80x64" },
);

video(
  "b-aq",
  "mb_qp_delta in P and B pictures, the loop filter between QPs",
  { ...B, ...AQ, "no-deblock": 0, partitions: "all", "8x8dct": 1, cabac: 1 },
  { src: "zoom", ...GIT },
);

// ---- Slices
video(
  "s-four",
  "four slices",
  { slices: 4, partitions: "all", "no-deblock": 0 },
  { src: "zoom", ...GIT },
);
video(
  "s-rows",
  "slices of 5 macroblocks, that end in the middle of rows, CABAC, B",
  {
    ...B,
    "slice-max-mbs": 5,
    cabac: 1,
    partitions: "all",
    "8x8dct": 1,
    "no-deblock": 0,
  },
  { src: "zoom", ...GIT },
);
video(
  "s-bytes",
  "slices of at most 150 bytes",
  { ...B, "slice-max-size": 150, partitions: "all", "no-deblock": 0 },
  { src: "zoom" },
);
video(
  "s-intra-refresh",
  "a column of intra macroblocks passing through, no IDR",
  { "intra-refresh": 1, keyint: 10, partitions: "all", ref: 2 },
  { frames: 26, sei: true },
);

// ---- Scaling matrices, high profiles
video(
  "h-cqm-jvt",
  "the default scaling lists",
  { cqm: "jvt", "8x8dct": 1, partitions: "all", ...B, "no-deblock": 0 },
  { src: "zoom", ...GIT },
);
video(
  "h-cqm-own",
  "scaling lists of its own, CABAC",
  {
    cqm4iy: "6,13,20,28,13,20,28,32,20,28,32,37,28,32,37,42",
    cqm4ic: "9,9,9,20,9,9,30,30,9,30,60,60,20,30,60,99",
    cqm4py: "10,14,20,24,14,20,24,27,20,24,27,30,24,27,30,34",
    cqm8p: Array.from({ length: 64 }, (_, i) => 9 + ((i * 7) % 40)).join(","),
    cabac: 1,
    "8x8dct": 1,
    partitions: "all",
    ...B,
  },
  { src: "zoom" },
);
const ALL = {
  ...B,
  cabac: 1,
  "8x8dct": 1,
  partitions: "all",
  ref: 3,
  direct: "auto",
  "no-deblock": 0,
};
const CAVLC = { ...ALL, cabac: 0 };
const small = { size: "96x80", frames: 8, src: "zoom" };
video("h-gray", "monochrome", ALL, { ...small, pix: "gray", ...GIT });
video("h-gray-cavlc", "monochrome, CAVLC", CAVLC, { ...small, pix: "gray" });
video("h-10", "High 10", ALL, { ...small, pix: "yuv420p10le", ...GIT });
video("h-10-cavlc", "High 10, CAVLC", CAVLC, { ...small, pix: "yuv420p10le" });
video(
  "h-10-qp1",
  "High 10, the finest steps: QP'Y near 0",
  { ...CAVLC, qp: 1 },
  { size: "64x48", frames: 3, src: "snow", pix: "yuv420p10le" },
);
video("h-10-gray", "monochrome, 10 bits", ALL, { ...small, pix: "gray10le" });
video("h-422", "High 4:2:2, 8 bits", ALL, {
  ...small,
  pix: "yuv422p",
  ...GIT,
});
video("h-422-cavlc", "4:2:2, CAVLC", CAVLC, { ...small, pix: "yuv422p" });
video("h-422-10", "4:2:2, 10 bits", ALL, { ...small, pix: "yuv422p10le" });
video(
  "h-422-qp",
  "4:2:2, chroma's DC at the ends of QP",
  { ...ALL, qp: 48, "chroma-qp-offset": 9 },
  { ...small, pix: "yuv422p" },
);
video("h-444", "High 4:4:4 Predictive, CABAC", ALL, {
  ...small,
  pix: "yuv444p",
  ...GIT,
});
video("h-444-cavlc", "4:4:4, CAVLC", CAVLC, {
  ...small,
  pix: "yuv444p",
  ...GIT,
});
video("h-444-10", "4:4:4, 10 bits", ALL, { ...small, pix: "yuv444p10le" });
video("h-444-rgb", "RGB, as G, B and R", ALL, {
  ...small,
  pix: "gbrp",
  rgb: true,
});
const LOSSLESS = { qp: 0 };
video(
  "h-lossless",
  "lossless, 4:2:0, CABAC",
  { ...ALL, ...LOSSLESS },
  {
    ...small,
    size: "64x48",
    frames: 5,
    ...GIT,
  },
);
video(
  "h-lossless-cavlc",
  "lossless, CAVLC",
  { ...CAVLC, ...LOSSLESS },
  {
    ...small,
    size: "64x48",
    frames: 5,
  },
);
video(
  "h-lossless-444",
  "lossless, 4:4:4",
  { ...ALL, ...LOSSLESS },
  {
    ...small,
    size: "64x48",
    frames: 5,
    pix: "yuv444p",
  },
);
video(
  "h-lossless-422-10",
  "lossless, 4:2:2, 10 bits",
  { ...ALL, qp: 0 },
  {
    ...small,
    size: "64x48",
    frames: 5,
    pix: "yuv422p10le",
  },
);

// ---- Interlaced
const TFF = { tff: 1 };
const field = { src: "fields" };
video(
  "f-mbaff-i-cavlc",
  "MBAFF, intra, CAVLC, no loop filter",
  { ...TFF, ...INTRA, partitions: "all" },
  { src: "mixed", frames: 3, ...GIT },
);
video(
  "f-mbaff-i-cabac",
  "MBAFF, intra, CABAC, 8x8",
  { ...TFF, ...INTRA, cabac: 1, partitions: "all", "8x8dct": 1 },
  { src: "mixed", frames: 3 },
);
video(
  "f-mbaff-i-deblock",
  "MBAFF, the loop filter of intra pictures",
  { ...TFF, ...INTRA, partitions: "all", "no-deblock": 0, qp: 32 },
  { src: "mixed", frames: 3, ...GIT },
);
video("f-mbaff-p-cavlc", "MBAFF, P, CAVLC", TFF, { src: "mixed" });
video(
  "f-mbaff-p-cabac",
  "MBAFF, P, CABAC, all partitions, three references",
  { ...TFF, cabac: 1, ref: 3, partitions: "all", "8x8dct": 1 },
  { src: "mixed", ...GIT },
);
video(
  "f-mbaff-b-spatial",
  "MBAFF, B, spatial direct",
  { ...TFF, ...B, direct: "spatial", partitions: "all", weightb: 0 },
  { src: "mixed", ...GIT },
);
video(
  "f-mbaff-b-temporal",
  "MBAFF, B, temporal direct",
  { ...TFF, ...B, direct: "temporal", partitions: "all", weightb: 0 },
  { src: "mixed", ...GIT },
);
video(
  "f-mbaff-b-weighted",
  "MBAFF, implicit weights by the fields' distances",
  { ...TFF, ...B, direct: "temporal", weightb: 1, ref: 4, cabac: 1 },
  { src: "mixed", frames: 18 },
);
video(
  "f-mbaff-deblock",
  "MBAFF, the loop filter, P and B, mixed edges",
  { ...TFF, ...ALL, qp: 33 },
  { src: "mixed", ...GIT },
);
video(
  "f-mbaff-slices",
  "MBAFF, slices, CABAC",
  { ...TFF, ...ALL, "slice-max-mbs": 6 },
  { src: "mixed" },
);
video(
  "f-mbaff-bff",
  "bottom field first",
  { ...ALL, bff: 1 },
  {
    src: "fieldsBottom",
  },
);
video("f-mbaff-tff", "top field first", { ...ALL, ...TFF }, field);
video(
  "f-mbaff-cavlc",
  "MBAFF, everything, CAVLC",
  { ...CAVLC, ...TFF },
  {
    src: "mixed",
    ...GIT,
  },
);
video(
  "f-mbaff-10",
  "MBAFF, 10 bits",
  { ...ALL, ...TFF },
  {
    ...small,
    src: "mixed",
    pix: "yuv420p10le",
  },
);
video(
  "f-mbaff-422",
  "MBAFF, 4:2:2",
  { ...ALL, ...TFF },
  {
    ...small,
    src: "mixed",
    pix: "yuv422p",
  },
);
video(
  "f-mbaff-444",
  "MBAFF, 4:4:4",
  { ...ALL, ...TFF },
  {
    ...small,
    src: "mixed",
    pix: "yuv444p",
  },
);
video(
  "f-mbaff-constrained-intra",
  "MBAFF, constrained_intra_pred",
  { ...ALL, ...TFF, "constrained-intra": 1 },
  { src: "mixed" },
);
video(
  "f-fake",
  "field_mbs allowed, but all pictures are frames",
  { ...ALL, "fake-interlaced": 1 },
  {},
);

// ---- Sizes
const size = (s) => ({ size: s, frames: 6 });
video("z-16x16", "one macroblock", ALL, { ...size("16x16"), ...GIT });
video("z-2x2", "one macroblock, of which 2x2 are seen", ALL, size("2x2"));
video("z-16x96", "a column", ALL, size("16x96"));
video("z-128x16", "a row", ALL, size("128x16"));
video("z-98x74", "cropped at the right and below", ALL, {
  ...size("98x74"),
  ...GIT,
});
video("z-34x18", "just beyond whole macroblocks", CAVLC, size("34x18"));
video("z-444-37x29", "odd sizes, 4:4:4", ALL, {
  ...size("37x29"),
  src: "zoom",
  pix: "yuv444p",
});
video(
  "z-crop",
  "cropped on all sides",
  { ...ALL, "crop-rect": "6,4,2,8" },
  size("96x80"),
);
video("z-mbaff-16x32", "one pair", { ...ALL, ...TFF }, size("16x32"));
video("z-mbaff-36x50", "MBAFF, cropped", { ...ALL, ...TFF }, size("36x52"));

// ---- Together, as x264 is used
const real = { full: true, size: "176x144", frames: 30 };
video(
  "t-baseline",
  "Constrained Baseline",
  { crf: 26 },
  {
    ...real,
    profile: "baseline",
    src: "noise",
  },
);
video("t-main", "Main", { crf: 26 }, { ...real, profile: "main", src: "cuts" });
video(
  "t-high",
  "High, by the preset medium",
  { crf: 26 },
  {
    ...real,
    src: "scroll",
  },
);
video(
  "t-high-slow",
  "High, veryslow",
  { crf: 24 },
  {
    ...real,
    preset: "veryslow",
    src: "zoom",
  },
);
video("t-ultrafast", "ultrafast", {}, { ...real, preset: "ultrafast" });
video(
  "t-interlaced",
  "High, interlaced, veryslow",
  { ...TFF, crf: 26 },
  {
    ...real,
    preset: "veryslow",
    src: "mixed",
  },
);
video("t-fade", "High, fades", { crf: 24 }, { ...real, src: "fade" });
video(
  "t-cif",
  "a second of 352x288",
  { crf: 26 },
  {
    full: true,
    size: "352x288",
    frames: 60,
    src: "scroll",
  },
);
video(
  "t-bad-apple",
  "Bad Apple!!, 480 pictures in",
  { crf: 26 },
  {
    full: true,
    size: "176x144",
    frames: 60,
    media: "bad-apple.webm",
    from: 20,
  },
);
video("t-two-sizes", "another size from an IDR picture on", null, {
  parts: ["z-98x74", "b-cabac", "h-gray", "h-10", "b-cabac"],
});

// ---- Other encoders, where they're there
video("e-vaapi", "the graphics card's encoder, by VA-API", null, {
  args: [..."-vf format=nv12,hwupload -c:v h264_vaapi -qp 28 -bf 2".split(" ")],
  before: ["-vaapi_device", "/dev/dri/renderD128"],
  size: "176x144",
  frames: 20,
});
video("e-vaapi-cavlc", "the same, Constrained Baseline", null, {
  args: "-vf format=nv12,hwupload -c:v h264_vaapi -qp 28 -profile:v constrained_baseline".split(
    " ",
  ),
  before: ["-vaapi_device", "/dev/dri/renderD128"],
  size: "176x144",
  frames: 20,
});
video("e-qsv", "Intel's encoder", null, {
  args: "-pix_fmt nv12 -c:v h264_qsv -global_quality 28".split(" "),
  size: "176x144",
  frames: 20,
});

/** The videos, in the order to look at them. */
export const corpus = list;

/** The graph lavfi makes `video`'s pictures with. */
export const sourceOf = (video) => SOURCES[video.src](video.size);
