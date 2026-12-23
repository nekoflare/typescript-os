// One macroblock of a generated stream: what it is, by chance, but always
// something that may be; and its syntax (7.3.5), written with cavlc.js or
// cabac.js.
import { B_TYPES, BLOCK_AT, blockAt, P_TYPES, subInter } from "./types.js";

const range = (n) => Array.from({ length: n }, (_, i) => i);

/** A macroblock with nothing in it. */
export function emptyMacroblock(s, addr, field) {
  return {
    addr,
    slice: s,
    field,
    skip: false,
    intra: false,
    /** "I4", "I8", "I16", "PCM"; "inter", "direct" (all of it, skipped ones apart), "8x8". */
    kind: "inter",
    /** mb_type; of intra ones in I slices' numbering. */
    number: 0,
    t8: false,
    cbpLuma: 0,
    cbpChroma: 0,
    chromaMode: 0,
    /** Intra4x4PredMode, raster; -1 for all that's not I_NxN. */
    modes: new Array(16).fill(-1),
    /** ref_idx, where it's of the syntax, and mvd: what CABAC's contexts ask for. */
    refCoded: [new Array(4).fill(-1), new Array(4).fill(-1)],
    mvd: range(2).map(() => range(16).map(() => [0, 0])),
    /** CAVLC's TotalCoeff, CABAC's coded_block_flags: of each plane, blocks raster. */
    total: range(3).map(() => new Array(16).fill(0)),
    coded: range(3).map(() => new Array(16).fill(0)),
    codedDc: [0, 0, 0],
    qpDelta: 0,
  };
}

/** Whether intra prediction may use the samples at a place (null: there's none). */
const usable = (s, n) => n !== null && (n.mb.intra || !s.constrainedIntra);

/** The Intra_4x4 or 8x8 modes that the block of `size` at (x, y) may have. */
function modesFor(s, mb, x, y, size) {
  const before = (n) =>
    n !== null &&
    (n.mb !== mb || blockAt(n.x, n.y) < blockAt(x, y)) &&
    usable(s, n);
  const at = (dx, dy) => before(s.neighbour(mb, x + dx, y + dy, 16, 16));
  const left = range(size).every((i) => at(-1, i));
  const top = at(0, -1);
  const corner = at(-1, -1);
  const modes = [2];
  if (top) modes.push(0, 3, 7);
  if (left) modes.push(1, 8);
  if (left && top && corner) modes.push(4, 5, 6);
  return modes;
}

/** predIntra4x4PredMode, or predIntra8x8PredMode. */
function predictedMode(s, mb, x, y, eight) {
  const a = s.neighbour(mb, x - 1, y, 16, 16);
  const b = s.neighbour(mb, x, y - 1, 16, 16);
  if (!usable(s, a) || !usable(s, b)) return 2;
  const of = (n, isA) => {
    if (n.mb.kind !== "I4" && n.mb.kind !== "I8") return 2;
    let px = n.x;
    let py = n.y;
    if (eight && n.mb.kind === "I4") {
      // Of its 8x8 block's four: 1 for A (3 beside a field macroblock), 2
      // for B.
      const low =
        !isA || (s.mbaff && !mb.field && n.mb.field && x === 0 && y === 8);
      px = (px & 8) + (isA ? 4 : 0);
      py = (py & 8) + (low ? 4 : 0);
    }
    return n.mb.modes[(py >> 2) * 4 + (px >> 2)];
  };
  return Math.min(of(a, true), of(b, false));
}

/** Levels for a block of `size` coefficients (its scan's first `from` left out), whose absolute values add up to at most `budget`. */
function levels(r, size, budget, least = 0) {
  const out = new Array(size).fill(0);
  let count;
  const how = r(10);
  if (how < 2) count = 0;
  else if (how < 7) count = 1 + r(4);
  else if (how < 9) count = r(size + 1);
  else count = size;
  count = Math.max(least, Math.min(count, size, budget));
  let left = budget;
  // Mostly the first ones.
  const near = r(3) !== 0;
  for (let n = 0; n < count; n++) {
    let at = near ? Math.min(r(size), r(size)) : r(size);
    while (out[at] !== 0) at = (at + 1) % size;
    const most = left - (count - n - 1);
    let v = 1;
    const large = r(12);
    if (large >= 7) v = 1 + r(3);
    if (large >= 10) v = 1 + r(20);
    if (large === 11 && r(3) === 0) v = 1 + r(most);
    v = Math.min(v, most);
    left -= v;
    out[at] = r(2) ? v : -v;
  }
  return out;
}

const CHROMA_QP = [
  29, 30, 31, 32, 32, 33, 34, 34, 35, 35, 36, 36, 37, 37, 37, 38, 38, 38, 39,
  39, 39, 39,
];

/** How much a block's levels may add up to without its samples leaving their range: of 4x4 and of 8x8 transforms. */
function budgets(s, qp, plane) {
  // QP'Y or QP'C.
  const offset = 6 * (s.depth - 8);
  let q = qp + offset;
  if (plane > 0) {
    const i = Math.max(-offset, Math.min(51, qp + s.pps.chromaQp[plane - 1]));
    q = (i < 30 ? i : CHROMA_QP[i - 30]) + offset;
    if (s.chroma === 2) q += 3;
  }
  const limit = 2 ** (7 + s.depth) / 3;
  const scale = s.maxWeight * 2 ** Math.floor(q / 6);
  const most = [
    Math.floor(limit / ((scale * 29) / 16)),
    Math.floor(limit / ((scale * 58) / 64)),
  ];
  // Lossless macroblocks may not leave the range at all, so nothing around
  // them goes to its ends.
  return s.lossless ? most.map((v) => Math.min(2, v)) : most;
}

/** Decide what `mb` is, all of it but for skipping. */
export function decide(s, mb) {
  const { r, options: o } = s;
  const roll = r(100);
  if (o.pcmOnly || roll < s.pcm) decidePcm(s, mb);
  else if (s.type === "I" || roll < s.pcm + o.intra) decideIntra(s, mb);
  else decideInter(s, mb);
  if (mb.kind !== "PCM") decideResidual(s, mb);
}

function decidePcm(s, mb) {
  const { r } = s;
  mb.intra = true;
  mb.kind = "PCM";
  mb.number = 25;
  const chroma = [0, 128, 256, 512][s.chroma];
  // Smooth, with some noise, and seldom the extremes.
  const most = 2 ** s.depth - 1;
  const base = range(3).map(() => (most >> 2) + r(most >> 1));
  // (Lossless residuals next to those would leave the range.)
  const wild = r(8) === 0 && !s.lossless;
  mb.pcm = range(256 + chroma).map((i) => {
    if (wild) return r(4) === 0 ? [0, most][r(2)] : r(most + 1);
    const plane = i < 256 ? 0 : i < 256 + chroma / 2 ? 1 : 2;
    return base[plane] + (i & 15) + r(6);
  });
  mb.total = range(3).map(() => new Array(16).fill(16));
}

function decideIntra(s, mb) {
  const { r } = s;
  mb.intra = true;
  const row = (dx, dy) => usable(s, s.neighbour(mb, dx, dy, 16, 16));
  const beside = range(16).map((y) => row(-1, y));
  const left = beside.every((v) => v);
  // Half of what's on the left may be used: not all ffmpeg does then is
  // right (stream.js, `beyond`).
  const half = !left && beside.some((v) => v) && !s.options.beyond;
  const top = row(0, -1);
  const corner = row(-1, -1);
  const which = r(3);
  if (which === 0) {
    mb.kind = "I16";
    const modes = [2];
    if (top) modes.push(0);
    if (left) modes.push(1);
    if (left && top && corner) modes.push(3);
    mb.i16Mode = modes[r(modes.length)];
  } else {
    mb.t8 = s.pps.transform8 && which === 1 && !half;
    mb.kind = mb.t8 ? "I8" : "I4";
    const size = mb.t8 ? 8 : 4;
    mb.rem = [];
    for (let i = 0; i < 16; i += mb.t8 ? 4 : 1) {
      const [x, y] = BLOCK_AT[i];
      const modes = modesFor(s, mb, x, y, size);
      const mode = modes[r(modes.length)];
      const guess = predictedMode(s, mb, x, y, mb.t8);
      mb.rem.push(mode === guess ? -1 : mode < guess ? mode : mode - 1);
      for (let dy = 0; dy < size; dy += 4)
        for (let dx = 0; dx < size; dx += 4)
          mb.modes[((y + dy) >> 2) * 4 + ((x + dx) >> 2)] = mode;
    }
  }
  if (s.chroma === 1 || s.chroma === 2) {
    const modes = [0];
    if (left) modes.push(1);
    // The vertical mode only asks for what's above (8.3.4.3); ffmpeg takes
    // it for DC.
    if (top && !half) modes.push(2);
    if (left && top && corner) modes.push(3);
    mb.chromaMode = modes[r(modes.length)];
  }
}

function decideInter(s, mb) {
  const { r, options: o } = s;
  const twice = s.mbaff && mb.field;
  // A reference index of a list that there's a picture for.
  const ref = (list) => {
    const valid = s.valid[list];
    // Mostly the first ones.
    const i = valid[Math.min(r(valid.length), r(valid.length))];
    return twice ? 2 * i + r(2) : i;
  };
  const difference = () => {
    const how = r(40);
    const most = how < 12 ? 1 : how < 34 ? 6 : how < 39 ? 40 : o.farthest;
    const one = (m) => r(2 * m + 1) - m;
    return [one(most), one(Math.min(most, o.farthest >> 2))];
  };
  /** Partitions that carry something: { x, y, w, h, lists, mvd: [of list 0, of 1] }. */
  mb.parts = [];
  const add = (x, y, w, h, lists) =>
    mb.parts.push({ x, y, w, h, lists, mvd: [difference(), difference()] });
  const roll = r(10);
  if (roll < 3) {
    mb.kind = "8x8";
    mb.number = s.type === "P" ? 3 : 22;
    mb.sub = range(4).map(() => r(s.type === "P" ? 4 : 13));
    if (r(3) === 0) mb.sub.fill(mb.sub[0]);
    mb.refs = range(4).map((i) => {
      const sub = subInter(s.type, mb.sub[i]);
      if (sub === null) return [-1, -1];
      const [w, h, lists] = sub;
      for (let y = 0; y < 8; y += h)
        for (let x = 0; x < 8; x += w)
          add((i & 1) * 8 + x, (i >> 1) * 8 + y, w, h, lists);
      return [lists & 1 ? ref(0) : -1, lists & 2 ? ref(1) : -1];
    });
    // P_8x8ref0, which CABAC doesn't have.
    if (s.type === "P" && !s.cabac && mb.refs.every((f) => f[0] === 0))
      mb.number = r(2) ? 4 : 3;
  } else if (s.type === "B" && roll < 5) {
    mb.kind = "direct";
  } else {
    mb.number = s.type === "P" ? r(3) : 1 + r(21);
    const [w, h, lists] = (s.type === "P" ? P_TYPES : B_TYPES)[mb.number];
    mb.refs = [];
    lists.forEach((l, i) => {
      add(w === 8 ? i * 8 : 0, h === 8 ? i * 8 : 0, w, h, l);
      mb.refs.push([l & 1 ? ref(0) : -1, l & 2 ? ref(1) : -1]);
    });
  }
}

function decideResidual(s, mb) {
  const { r, options: o } = s;
  const chroma = s.chroma === 1 || s.chroma === 2;
  if (mb.kind === "I16") mb.cbpLuma = r(2) * 15;
  else mb.cbpLuma = r(4) === 0 ? 0 : r(16);
  if (chroma) mb.cbpChroma = r(3);
  // QP: often as before.
  let qp = s.qpNow;
  const [low, high] = o.qp;
  if (r(3) === 0) qp = low + r(high - low + 1);
  const planes = s.chroma === 3 ? [0, 1, 2] : [0];
  const smallest = (q, i) =>
    Math.min(...planes.map((p) => budgets(s, q, p)[i]));
  if (mb.kind !== "I16" && mb.kind !== "I4" && mb.kind !== "I8") {
    const small =
      mb.kind === "8x8"
        ? mb.sub.some((n) => {
            const sub = subInter(s.type, n);
            return sub === null ? !s.direct8x8 : sub[0] * sub[1] < 64;
          })
        : mb.kind === "direct" && !s.direct8x8;
    mb.t8 = s.pps.transform8 && !small && r(2) === 1;
    if (mb.cbpLuma === 0) mb.t8 = false;
  }
  // An 8x8 block without coefficients isn't to be (below).
  if (mb.t8 && smallest(qp, 1) < 1) mb.cbpLuma = 0;
  if (mb.cbpLuma === 0 && !mb.intra) mb.t8 = false;
  const some = mb.cbpLuma > 0 || mb.cbpChroma > 0 || mb.kind === "I16";
  if (some) {
    // Round by either way where both are in range.
    const offset = 6 * (s.depth - 8);
    const all = 52 + offset;
    let delta = qp - s.qpNow;
    const other = delta > 0 ? delta - all : delta + all;
    const fits = (d) => d >= -26 - offset / 2 && d <= 25 + offset / 2;
    if (!fits(delta) || (fits(other) && r(4) === 0)) delta = other;
    mb.qpDelta = delta;
    s.qpNow = qp;
  } else qp = s.qpNow;
  if (mb.kind === "I16") {
    mb.number = 1 + mb.i16Mode + 4 * mb.cbpChroma + (mb.cbpLuma ? 12 : 0);
  }
  mb.levels = [];
  for (const p of planes) {
    const [four, eight] = budgets(s, qp, p);
    const blocks = [];
    const half = mb.kind === "I16" ? four >> 1 : four;
    for (let b8 = 0; b8 < 4; b8++) {
      if (!((mb.cbpLuma >> b8) & 1)) blocks.push(null);
      else if (mb.t8) {
        // One without coefficients ffmpeg's loop filter takes for one that
        // has some (in CAVLC; by the coded block pattern). 8.7.2.1 doesn't.
        const least = s.cabac && s.chroma === 3 ? 0 : 1;
        blocks.push(levels(r, 64, eight, least));
      } else
        blocks.push(
          range(4).map(() => levels(r, mb.kind === "I16" ? 15 : 16, half)),
        );
    }
    mb.levels.push({
      dc: mb.kind === "I16" ? levels(r, 16, four - half) : null,
      blocks,
    });
  }
  if (!chroma) return;
  mb.chroma = [1, 2].map((p) => {
    const four = budgets(s, qp, p)[0];
    return {
      dc: levels(r, 4 * s.chroma, four >> 1),
      ac: range(4 * s.chroma).map(() => levels(r, 15, four >> 1)),
    };
  });
}

/** macroblock_layer( ) of a macroblock `decide` has been at. Neighbours ask what's written of it (`refCoded`, `mvd`, `total`, `coded`), which is filled in as it goes. */
export function write(s, mb) {
  const w = s.writer;
  w.mbType(s, mb);
  if (mb.kind === "PCM") {
    w.pcm(s, mb);
    return;
  }
  if (mb.kind === "8x8") for (let i = 0; i < 4; i++) w.subType(s, mb, i);
  if (mb.intra) {
    if (mb.kind !== "I16") {
      if (s.pps.transform8) w.transform8(s, mb);
      for (const rem of mb.rem) w.mode(rem);
    }
    if (s.chroma === 1 || s.chroma === 2) w.chromaMode(s, mb);
  } else if (mb.kind !== "direct") writeMotion(s, mb);
  const luma = mb.cbpLuma > 0;
  if (mb.kind !== "I16") {
    w.cbp(s, mb);
    if (luma && !mb.intra && s.pps.transform8 && mayBe8(s, mb))
      w.transform8(s, mb);
  }
  if (!luma && mb.cbpChroma === 0 && mb.kind !== "I16") return;
  w.qpDelta(s, mb);
  mb.levels.forEach((of, plane) => {
    if (of.dc) w.lumaDc(s, mb, plane, of.dc);
    of.blocks.forEach((block, b8) => {
      if (block === null) return;
      const [x, y] = BLOCK_AT[b8 * 4];
      if (mb.t8) w.luma8(s, mb, plane, x, y, block);
      else
        block.forEach((b, i) => {
          const [bx, by] = BLOCK_AT[b8 * 4 + i];
          w.luma4(s, mb, plane, bx, by, b);
        });
    });
  });
  if (mb.cbpChroma > 0)
    mb.chroma.forEach((c, i) => w.chromaDc(s, mb, i + 1, c.dc));
  if (mb.cbpChroma === 2)
    mb.chroma.forEach((c, i) =>
      c.ac.forEach((b, k) =>
        w.chromaAc(s, mb, i + 1, (k & 1) * 4, (k >> 1) * 4, b),
      ),
    );
}

/** Whether transform_size_8x8_flag is there (noSubMbPartSizeLessThan8x8Flag and what goes with it). */
function mayBe8(s, mb) {
  if (mb.kind === "direct") return s.direct8x8;
  if (mb.kind !== "8x8") return true;
  return mb.sub.every((n) => {
    const sub = subInter(s.type, n);
    return sub === null ? s.direct8x8 : sub[0] * sub[1] === 64;
  });
}

function writeMotion(s, mb) {
  const w = s.writer;
  const twice = s.mbaff && mb.field;
  for (let list = 0; list < 2; list++) {
    const most = (twice ? 2 : 1) * s.active[list] - 1;
    if (mb.number === 4 && s.type === "P" && mb.kind === "8x8") {
      if (list === 0) mb.refCoded[0].fill(0);
      continue;
    }
    mb.refs.forEach((refs, i) => {
      if (refs[list] < 0) return;
      // Which 8x8 blocks it covers.
      const covers =
        mb.kind === "8x8"
          ? [i]
          : range(4).filter((b) => {
              const p = mb.parts[i];
              const x = (b & 1) * 8;
              const y = (b >> 1) * 8;
              return x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h;
            });
      if (most > 0) w.ref(s, mb, list, covers[0], refs[list], most);
      for (const b of covers) mb.refCoded[list][b] = refs[list];
    });
  }
  for (let list = 0; list < 2; list++)
    for (const p of mb.parts) {
      if (!((p.lists >> list) & 1)) continue;
      const v = p.mvd[list];
      w.mvd(s, mb, list, p.x, p.y, v);
      for (let y = p.y; y < p.y + p.h; y += 4)
        for (let x = p.x; x < p.x + p.w; x += 4)
          mb.mvd[list][(y >> 2) * 4 + (x >> 2)] = v;
    }
}
