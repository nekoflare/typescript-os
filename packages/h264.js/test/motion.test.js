// deriveMotion and startSliceMotion against 8.4.1 and 8.4.3, taken
// literally: partitions by their indices, macroblocks by their addresses,
// Tables 8-6 and 8-8 row by row. What's around the macroblock comes from
// neighbours.ts, which has a test of its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./dist.js";

const { Context } = await load("context.js");
const { deriveMotion, startSliceMotion } = await load("motion.js");
const { MbInfo } = await load("mbinfo.js");
const { setSubTypeB, setSubTypeP, setTypeB, setTypeP } =
  await load("mbtypes.js");
const { findNeighbours, findNeighboursMbaff, findPairs } =
  await load("neighbours.js");
const { Picture } = await load("picture.js");
const { Sps } = await load("params.js");

const FIELD = 0x1000;
const SKIP = 0x100;
const B = 0x2000;
const W = 3;
const H = 4;
const [FRM, FLD, AFRM] = [0, 1, 2];

let seed = 1;
/** 0 to n - 1. */
function random(n) {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return Math.floor(((seed >>> 4) / 2 ** 28) * n);
}
const component = () =>
  random(4)
    ? random(4) - 2
    : random(8)
      ? random(400) - 200
      : random(8000) - 4000;

const idiv = (a, b) => Math.trunc(a / b);
const clip3 = (a, b, x) => Math.min(b, Math.max(a, x));
const wrap = (v) => (v << 16) >> 16;
const poc = (pic, s) =>
  s === 1
    ? pic.pocTop
    : s === 2
      ? pic.pocBottom
      : Math.min(pic.pocTop, pic.pocBottom);

/** Where the macroblock with address `addr` is stored, in a picture of coding `coding`, of which field `parity` (0, 1) is meant. */
function stored(coding, addr, parity) {
  if (coding === FRM) return addr;
  if (coding === FLD) return (idiv(addr, W) * 2 + parity) * W + (addr % W);
  return (idiv(addr >> 1, W) * 2 + (addr & 1)) * W + ((addr >> 1) % W);
}

/** Fill a picture's motion with what may be there: `ids` are what its references are, frames' `Picture.id`s. */
function fill(pic, coding, ids, inference) {
  pic.coding = coding;
  for (let pair = 0; pair < (W * H) / 2; pair++) {
    const top = (pair % W) + idiv(pair, W) * 2 * W;
    const field = coding === FLD || (coding === AFRM && random(2) === 1);
    for (const mb of [top, top + W]) {
      const intra = random(6) === 0;
      pic.mbType[mb] =
        (intra ? 1 : 0x80) | (field ? FIELD : 0) | (random(2) ? B : 0);
      if (intra && random(2)) continue; // (An I slice's, whose refs are stale.)
      for (let b8 = 0; b8 < 4; b8++) {
        const uses = intra ? 0 : 1 + random(3);
        for (const list of [0, 1]) {
          const at = mb * 8 + list * 4 + b8;
          const on = (uses >> list) & 1;
          const structure = field ? 1 + random(2) : 3;
          pic.ref[at] = on ? random(field ? 4 : 2) : -1;
          pic.refPic[at] = on ? ids[random(ids.length)] * 4 + structure : -1;
        }
      }
      const whole = random(2) === 0;
      for (let i = 0; i < 64; i += 2) {
        const from = whole && i & 31 ? mb * 64 + (i & 32) : -1;
        pic.mv[mb * 64 + i] = from >= 0 ? pic.mv[from] : component();
        pic.mv[mb * 64 + i + 1] = from >= 0 ? pic.mv[from + 1] : component();
      }
    }
  }
}

function setup(kind) {
  const sps = new Sps();
  sps.mbWidth = W;
  sps.mbHeight = H;
  const ctx = new Context();
  ctx.sps = sps;
  ctx.mbWidth = W;
  ctx.mbs = new MbInfo(W * H);
  ctx.mbs.slice.fill(1);
  ctx.slice = 1;
  // Some around it aren't there.
  if (random(3) === 0)
    for (let i = 0; i < W * H; i += 1)
      if (random(3) === 0) ctx.mbs.slice[i] = 0;
  if (kind.mbaff)
    for (let mb = 0; mb < W * H; mb++)
      if (idiv(mb, W) & 1) ctx.mbs.slice[mb] = ctx.mbs.slice[mb - W];
  ctx.structure = kind.structure;
  ctx.mbaff = kind.mbaff;
  sps.frameMbsOnly = !kind.interlaced;
  sps.direct8x8Inference = kind.interlaced || random(2) === 1;
  const b = (ctx.sliceType = random(4) === 0 ? 0 : 1);

  const coding = kind.structure !== 3 ? FLD : kind.mbaff ? AFRM : FRM;
  const frames = [1, 2, 3, 4].map((id) => {
    const pic = new Picture(sps);
    pic.id = id + 10;
    pic.pocTop = random(random(4) ? 40 : 600) - 20;
    pic.pocBottom = pic.pocTop + random(4) - 1;
    pic.longRef = random(5) === 0 ? 3 : 0;
    pic.shortRef = 3 - pic.longRef;
    return pic;
  });
  const pic = (ctx.pic = new Picture(sps));
  pic.id = 99;
  pic.pocTop = random(40) - 20;
  pic.pocBottom = pic.pocTop + random(4) - 1;
  const ids = frames.map((p) => p.id);
  // List 0 has them all, in any order, some twice; fields' lists both fields.
  const entries = [];
  const structures = kind.structure === 3 ? [3] : [1, 2];
  for (const p of frames) for (const s of structures) entries.push([p, s]);
  for (let i = entries.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [entries[i], entries[j]] = [entries[j], entries[i]];
  }
  entries.push(entries[random(entries.length)]);
  const lists = [
    entries,
    [0, 1, 2, 3].map(() => entries[random(entries.length)]),
  ];
  const colCodings =
    kind.structure !== 3
      ? [FRM, FLD, AFRM]
      : kind.mbaff
        ? [AFRM, FLD]
        : kind.interlaced
          ? [FRM, FLD]
          : [FRM];
  lists.forEach((list, l) =>
    list.forEach(([p, s], i) => {
      ctx.refs[l * 32 + i] = p;
      ctx.refStructure[l * 32 + i] = s;
      ctx.refId[l * 32 + i] = p.id * 4 + s;
    }),
  );
  fill(
    ctx.refs[32],
    colCodings[random(colCodings.length)],
    ids,
    sps.direct8x8Inference,
  );
  fill(pic, coding, ids, false);
  // (Its neighbours are in P or B slices: -1 for intra ones.)
  for (let mb = 0; mb < W * H; mb++)
    for (let i = 0; i < 8; i++)
      if (pic.mbType[mb] & 7 || (!b && i >= 4)) pic.ref[mb * 8 + i] = -1;

  ctx.sh.refCount0 = lists[0].length;
  ctx.sh.refCount1 = b ? lists[1].length : 0;
  ctx.sh.directSpatial = random(2) === 0;
  ctx.pps.weightedB = random(3);
  ctx.sh.explicitWeights = b ? ctx.pps.weightedB === 1 : false;

  // The macroblock.
  ctx.mbX = random(W);
  ctx.mbRow =
    kind.structure === 3 ? random(H) : random(H / 2) * 2 + kind.structure - 1;
  ctx.mb = ctx.mbRow * W + ctx.mbX;
  ctx.mbs.slice[ctx.mb] = 1;
  if (kind.mbaff) ctx.mbs.slice[ctx.mbRow & 1 ? ctx.mb - W : ctx.mb + W] = 1;
  ctx.mbAddr = kind.mbaff
    ? ((ctx.mbRow >> 1) * W + ctx.mbX) * 2 + (ctx.mbRow & 1)
    : kind.structure === 3
      ? ctx.mb
      : (ctx.mbRow >> 1) * W + ctx.mbX;
  ctx.field =
    kind.structure !== 3 || (kind.mbaff && pic.mbType[ctx.mb] & FIELD) ? 1 : 0;
  ctx.fieldBit = ctx.field ? FIELD : 0;
  ctx.bottom = ctx.field & ctx.mbRow;
  if (kind.mbaff) {
    findPairs(ctx);
    findNeighboursMbaff(ctx);
  } else findNeighbours(ctx);
  const twice = kind.mbaff && ctx.field ? 2 : 1;
  const limits = [ctx.sh.refCount0 * twice, ctx.sh.refCount1 * twice];

  const own = ctx.mb * 8;
  pic.ref.fill(-1, own, own + 8);
  for (let i = 0; i < 64; i++) ctx.mvd[i] = component();
  const skip = random(4) === 0;
  if (skip) {
    ctx.subShape.fill(0);
    ctx.subPred.fill(b ? 4 : 1);
    ctx.type = (b ? 0x80 | 0x200 | B : 0x10) | SKIP | ctx.fieldBit;
  } else {
    if (b) {
      const t = random(2) ? 22 : random(22);
      setTypeB(ctx, t);
      if (t === 22)
        for (let i = 0; i < 4; i++)
          setSubTypeB(ctx, i, random(3) ? random(13) : 0);
    } else {
      const t = random(4);
      setTypeP(ctx, t);
      if (t === 3) for (let i = 0; i < 4; i++) setSubTypeP(ctx, i, random(4));
    }
    for (const list of [0, 1])
      for (let b8 = 0; b8 < 4; b8++) {
        const pred = ctx.subPred[b8];
        if (pred === 4 || !((pred >> list) & 1)) continue;
        // The first of the partition says.
        const first =
          ctx.type & 0x10
            ? 0
            : ctx.type & 0x20
              ? b8 & 2
              : ctx.type & 0x40
                ? b8 & 1
                : b8;
        pic.ref[own + list * 4 + b8] =
          first === b8
            ? random(Math.min(limits[list], 3))
            : pic.ref[own + list * 4 + first];
      }
  }
  return ctx;
}

// ---- The specification's way

/** The partitions: [[x, y, w, h, sub-partitions of it...]]; sub-partitions relative to the macroblock. */
function partitions(ctx) {
  const type = ctx.type;
  const one = (x, y, w, h) => ({ x, y, w, h, subs: [{ x, y, w, h }] });
  if (type & 0x10) return [one(0, 0, 16, 16)];
  if (type & 0x20) return [one(0, 0, 16, 8), one(0, 8, 16, 8)];
  if (type & 0x40) return [one(0, 0, 8, 16), one(8, 0, 8, 16)];
  return [0, 1, 2, 3].map((i) => {
    const x = (i % 2) * 8;
    const y = idiv(i, 2) * 8;
    const direct = ctx.subPred[i] === 4;
    const [w, h] = direct
      ? [4, 4]
      : [
          [8, 8],
          [8, 4],
          [4, 8],
          [4, 4],
        ][ctx.shapes[i]];
    const subs = [];
    for (let k = 0; k < 64 / (w * h); k++)
      subs.push({
        x: x + ((k * w) % 8),
        y: y + idiv(k * w, 8) * h,
        w,
        h,
      });
    return { x, y, w: 8, h: 8, subs, direct };
  });
}

/** 6.4.11.7 and 8.4.1.3.2 for one neighbour: null (not available) or { ref, mv }. */
function neighbour(ctx, m, parts, p, s, xN, yN, list) {
  let mb = ctx.mb;
  let row = yN >> 2;
  let col = (xN & 15) >> 2;
  if (yN < 0 && xN < 0) {
    mb = ctx.cornerMb[0];
    row = ctx.cornerRow[0];
  } else if (yN < 0) {
    mb = xN > 15 ? ctx.mbC : ctx.mbB;
    row = 3;
  } else if (xN < 0) {
    // A location to the left at the partition's first row, or a line above it.
    if (yN % 4 === 0) {
      mb = ctx.leftMb[row];
      row = ctx.leftRow[row];
    } else {
      mb = ctx.cornerMb[(yN + 1) >> 2];
      row = ctx.cornerRow[(yN + 1) >> 2];
    }
  } else if (xN > 15) return null;
  if (mb < 0) return null;
  if (mb === ctx.mb) {
    const inside = (q) =>
      xN >= q.x && xN < q.x + q.w && yN >= q.y && yN < q.y + q.h;
    const pN = parts.findIndex(inside);
    const sN = parts[pN].subs.findIndex(inside);
    if (pN > p || (pN === p && sN > s)) return null;
    const b4 = row * 4 + col;
    return { ref: m.ref[list][b4], mv: m.mv[list][b4] };
  }
  const pic = ctx.pic;
  let ref = pic.ref[mb * 8 + list * 4 + idiv(row, 2) * 2 + idiv(col, 2)];
  if (pic.mbType[mb] & 7 || ref < 0) return { ref: -1, mv: [0, 0] };
  const at = mb * 64 + list * 32 + (row * 4 + col) * 2;
  const mv = [pic.mv[at], pic.mv[at + 1]];
  if (ctx.mbaff) {
    const field = (pic.mbType[mb] & FIELD) !== 0;
    if (ctx.field && !field) {
      mv[1] = idiv(mv[1], 2);
      ref *= 2;
    } else if (!ctx.field && field) {
      mv[1] *= 2;
      ref = idiv(ref, 2);
    }
  }
  return { ref, mv };
}

const none = { ref: -1, mv: [0, 0] };

function neighbours(ctx, m, parts, p, s, x, y, width, list) {
  const at = (xN, yN) => neighbour(ctx, m, parts, p, s, xN, yN, list);
  const A = at(x - 1, y);
  const Bn = at(x, y - 1);
  const C = at(x + width, y - 1) ?? at(x - 1, y - 1);
  return [A, Bn, C];
}

const median = (a, b, c) => [a, b, c].sort((p, q) => p - q)[1];

/** 8.4.1.3; `shape`: "16x8", "8x16" or "". */
function predictor([A, Bn, C], ref, shape, p) {
  if (shape === "16x8") {
    if (p === 0 && Bn?.ref === ref) return Bn.mv;
    if (p === 1 && A?.ref === ref) return A.mv;
  }
  if (shape === "8x16") {
    if (p === 0 && A?.ref === ref) return A.mv;
    if (p === 1 && C?.ref === ref) return C.mv;
  }
  if (!Bn && !C && A) Bn = C = A;
  const all = [A ?? none, Bn ?? none, C ?? none];
  const equal = all.filter((n) => n.ref === ref);
  if (equal.length === 1) return equal[0].mv;
  return [0, 1].map((i) => median(all[0].mv[i], all[1].mv[i], all[2].mv[i]));
}

/** 8.4.1.2.1: { ref, mv, refPic, how, fieldMb } of the co-located block. */
function colocated(ctx, mbPartIdx, subMbPartIdx) {
  const first = ctx.refs[32];
  const cur = poc(ctx.pic, 3);
  const topAbs = Math.abs(first.pocTop - cur);
  const bottomAbs = Math.abs(first.pocBottom - cur);
  const addr = ctx.mbAddr;
  const fieldPic = ctx.structure !== 3;
  const curCoding = fieldPic ? FLD : ctx.mbaff ? AFRM : FRM;
  // Table 8-6: which field of a pair (0, 1); a frame has none.
  let parity = 0;
  if (first.coding === FLD) {
    if (fieldPic) parity = ctx.refStructure[32] - 1;
    else if (!ctx.field) parity = topAbs < bottomAbs ? 0 : 1;
    else parity = addr & 1;
  }
  const blk = ctx.sps.direct8x8Inference
    ? 5 * mbPartIdx
    : 4 * mbPartIdx + subMbPartIdx;
  const xCol = (idiv(blk, 4) % 2) * 8 + ((blk % 4) % 2) * 4;
  const yCol = idiv(blk, 8) * 8 + idiv(blk % 4, 2) * 4;
  const isField = (a) =>
    (first.mbType[stored(first.coding, a, 0)] & FIELD) !== 0;
  const ONE = "one";
  const F2F = "frame to field";
  const F2R = "field to frame";
  let row;
  if (curCoding === FLD) {
    if (first.coding === FLD) row = [addr, yCol, ONE];
    else if (first.coding === FRM)
      row = [
        2 * W * idiv(addr, W) + (addr % W) + W * idiv(yCol, 8),
        (2 * yCol) % 16,
        F2F,
      ];
    else if (!isField(2 * addr))
      row = [2 * addr + idiv(yCol, 8), (2 * yCol) % 16, F2F];
    else row = [2 * addr + (ctx.structure - 1), yCol, ONE];
  } else if (curCoding === FRM) {
    if (first.coding === FLD)
      row = [
        W * idiv(addr, 2 * W) + (addr % W),
        8 * (idiv(addr, W) % 2) + 4 * idiv(yCol, 8),
        F2R,
      ];
    else row = [addr, yCol, ONE];
  } else if (first.coding === FLD) {
    if (!ctx.field)
      row = [idiv(addr, 2), 8 * (addr % 2) + 4 * idiv(yCol, 8), F2R];
    else row = [idiv(addr, 2), yCol, ONE];
  } else if (!ctx.field) {
    if (!isField(addr)) row = [addr, yCol, ONE];
    else
      row = [
        2 * idiv(addr, 2) + (topAbs < bottomAbs ? 0 : 1),
        8 * (addr % 2) + 4 * idiv(yCol, 8),
        F2R,
      ];
  } else if (!isField(addr))
    row = [2 * idiv(addr, 2) + idiv(yCol, 8), (2 * yCol) % 16, F2F];
  else row = [addr, yCol, ONE];
  const [mbAddrCol, yM, how] = row;
  const mb = stored(first.coding, mbAddrCol, parity);
  if (first.mbType[mb] & 7) return { ref: -1, mv: [0, 0], how };
  const b8 = idiv(yM, 8) * 2 + idiv(xCol, 8);
  const list = first.ref[mb * 8 + b8] >= 0 ? 0 : 1;
  const at = mb * 64 + list * 32 + (idiv(yM, 4) * 4 + idiv(xCol, 4)) * 2;
  return {
    ref: first.ref[mb * 8 + list * 4 + b8],
    refPic: first.refPic[mb * 8 + list * 4 + b8],
    mv: [first.mv[at], first.mv[at + 1]],
    how,
  };
}

/** The picture and its structure that index `i` of `list` is for the macroblock (8.4.2.1). */
function reference(ctx, list, i) {
  if (!(ctx.mbaff && ctx.field))
    return [ctx.refs[list * 32 + i], ctx.refStructure[list * 32 + i]];
  const own = 1 + ctx.bottom;
  return [ctx.refs[list * 32 + (i >> 1)], i % 2 ? 3 - own : own];
}

function scaleFactor(ctx, p0, s0, p1, s1) {
  const cur = poc(
    ctx.pic,
    ctx.mbaff && ctx.field ? 1 + ctx.bottom : ctx.structure,
  );
  const tb = clip3(-128, 127, cur - poc(p0, s0));
  const td = clip3(-128, 127, poc(p1, s1) - poc(p0, s0));
  const tx = idiv(16384 + Math.abs(idiv(td, 2)), td);
  return clip3(-1024, 1023, (tb * tx + 32) >> 6);
}

function temporal(ctx, p, s) {
  const c = colocated(ctx, p, s);
  const count = ctx.sh.refCount0;
  const entry = (test) => {
    for (let i = 0; i < count; i++)
      if (test(ctx.refs[i].id, ctx.refStructure[i])) return i;
    throw new Error("not in list 0");
  };
  let ref0 = 0;
  if (c.ref >= 0) {
    const id = c.refPic >> 2;
    const structure = c.refPic & 3;
    const fieldMb = ctx.structure === 3 && ctx.field;
    if (c.how === "one") {
      if (fieldMb) {
        const frame = entry((i) => i === id);
        ref0 = structure === 1 + ctx.bottom ? frame << 1 : (frame << 1) + 1;
      } else ref0 = entry((i, t) => i === id && t === structure);
    } else if (c.how === "frame to field") {
      if (ctx.structure === 3) ref0 = entry((i) => i === id) << 1;
      else ref0 = entry((i, t) => i === id && t === ctx.structure);
    } else ref0 = entry((i) => i === id);
  }
  const mvCol = [...c.mv];
  if (c.how === "frame to field") mvCol[1] = idiv(mvCol[1], 2);
  if (c.how === "field to frame") mvCol[1] *= 2;
  const [p0, s0] = reference(ctx, 0, ref0);
  const [p1, s1] = reference(ctx, 1, 0);
  let mv0 = mvCol;
  let mv1 = [0, 0];
  if (!(p0.longRef & s0) && poc(p0, s0) !== poc(p1, s1)) {
    const f = scaleFactor(ctx, p0, s0, p1, s1);
    mv0 = mvCol.map((v) => (f * v + 128) >> 8);
    mv1 = mv0.map((v, i) => v - mvCol[i]);
  }
  return { ref: [ref0, 0], mv: [mv0, mv1] };
}

function spatial(ctx, m, parts, p, s) {
  const minPositive = (x, y) =>
    x >= 0 && y >= 0 ? Math.min(x, y) : Math.max(x, y);
  const near = [0, 1].map((list) =>
    neighbours(ctx, m, parts, 0, 0, 0, 0, 16, list),
  );
  let ref = near.map(([A, Bn, C]) =>
    minPositive(
      (A ?? none).ref,
      minPositive((Bn ?? none).ref, (C ?? none).ref),
    ),
  );
  let zero = false;
  if (ref[0] < 0 && ref[1] < 0) {
    ref = [0, 0];
    zero = true;
  }
  const c = colocated(ctx, p, s);
  const colZero =
    !(ctx.refs[32].longRef & ctx.refStructure[32]) &&
    c.ref === 0 &&
    Math.abs(c.mv[0]) <= 1 &&
    Math.abs(c.mv[1]) <= 1;
  const mv = ref.map((r, list) =>
    zero || r < 0 || (r === 0 && colZero)
      ? [0, 0]
      : predictor(near[list], r, "", 0),
  );
  return { ref, mv };
}

function model(ctx) {
  const m = {
    ref: [0, 1].map(() => new Array(16).fill(-1)),
    mv: [0, 1].map(() => new Array(16).fill([0, 0])),
  };
  const parts = partitions(ctx);
  const put = (q, list, ref, mv) => {
    for (let y = q.y; y < q.y + q.h; y += 4)
      for (let x = q.x; x < q.x + q.w; x += 4) {
        m.ref[list][y + x / 4] = ref;
        m.mv[list][y + x / 4] = mv.map(wrap);
      }
  };
  const shape = ctx.type & 0x20 ? "16x8" : ctx.type & 0x40 ? "8x16" : "";
  parts.forEach((part, p) => {
    part.subs.forEach((sub, s) => {
      if (part.direct) {
        const d = ctx.sh.directSpatial
          ? spatial(ctx, m, parts, p, s)
          : temporal(ctx, p, s);
        for (const list of [0, 1]) put(sub, list, d.ref[list], d.mv[list]);
        return;
      }
      for (const list of [0, 1]) {
        const near = neighbours(ctx, m, parts, p, s, sub.x, sub.y, sub.w, list);
        if ((ctx.type & SKIP) !== 0) {
          if (list === 1) continue;
          const [A, Bn] = near;
          const still = (n) =>
            !n || (n.ref === 0 && n.mv[0] === 0 && n.mv[1] === 0);
          put(
            sub,
            0,
            0,
            still(A) || still(Bn) ? [0, 0] : predictor(near, 0, "", 0),
          );
          continue;
        }
        const b8 = idiv(sub.y, 8) * 2 + idiv(sub.x, 8);
        const ref = ctx.coded[list * 4 + b8];
        if (ref < 0) continue;
        const mvp = predictor(near, ref, shape, p);
        const at = list * 32 + (sub.y + sub.x / 4) * 2;
        put(sub, list, ref, [mvp[0] + ctx.mvd[at], mvp[1] + ctx.mvd[at + 1]]);
      }
    });
  });
  return m;
}

function implicit(ctx, i, j) {
  const [p0, s0] = reference(ctx, 0, i);
  const [p1, s1] = reference(ctx, 1, j);
  if (poc(p0, s0) === poc(p1, s1) || p0.longRef & s0 || p1.longRef & s1)
    return 32;
  const w = scaleFactor(ctx, p0, s0, p1, s1) >> 2;
  return w < -64 || w > 128 ? 32 : w;
}

const KINDS = {
  "progressive frames": { structure: 3, mbaff: false, interlaced: false },
  "frames among fields": { structure: 3, mbaff: false, interlaced: true },
  "top fields": { structure: 1, mbaff: false, interlaced: true },
  "bottom fields": { structure: 2, mbaff: false, interlaced: true },
  "MBAFF frames": { structure: 3, mbaff: true, interlaced: true },
};

Object.entries(KINDS).forEach(([name, kind], k) => {
  test(`motion in ${name}`, () => {
    let wholes = 0;
    for (let round = 0; round < 8000; round++) {
      seed = k * 100000 + round + 1;
      const ctx = setup(kind);
      ctx.shapes = [...ctx.subShape];
      const own = ctx.mb * 8;
      ctx.coded = [...ctx.pic.ref.subarray(own, own + 8)];
      const want = model(ctx);
      const before = ctx.pic.mv.slice();
      startSliceMotion(ctx);
      assert.equal(deriveMotion(ctx), 0);
      const what = `round ${round}, type ${ctx.type.toString(16)}, spatial ${ctx.sh.directSpatial}, field ${ctx.field}, co-located ${ctx.refs[32].coding}`;
      const pic = ctx.pic;
      for (const list of [0, 1])
        for (let b4 = 0; b4 < 16; b4++) {
          const at8 = own + list * 4 + (b4 >> 3) * 2 + ((b4 >> 1) & 1);
          const ref = want.ref[list][b4];
          const where = `${what}, list ${list}, block ${b4}`;
          assert.equal(pic.ref[at8], ref, where);
          let id = -1;
          if (ref >= 0) {
            const [p, s] = reference(ctx, list, ref);
            id = p.id * 4 + s;
            const at = ctx.mb * 64 + list * 32 + b4 * 2;
            assert.deepEqual(
              [pic.mv[at], pic.mv[at + 1]],
              want.mv[list][b4],
              where,
            );
          }
          assert.equal(pic.refPic[at8], id, where);
        }
      // Nobody else's was touched.
      for (let i = 0; i < before.length; i++)
        if (i >> 6 !== ctx.mb && before[i] !== pic.mv[i]) assert.fail(what);
      const key = (b4) =>
        [0, 1]
          .map((l) => [want.ref[l][b4], want.ref[l][b4] < 0 || want.mv[l][b4]])
          .join();
      const uniform = (blocks) =>
        blocks.every((i) => key(i) === key(blocks[0]));
      if (ctx.motion.whole) {
        wholes++;
        assert.ok(
          ctx.subPred.every((p) => p === 4),
          what,
        );
        assert.ok(uniform([...Array(16).keys()]), what);
      }
      for (let b8 = 0; b8 < 4; b8++)
        if (ctx.subPred[b8] === 4) {
          const b4 = (b8 & 1) * 2 + (b8 & 2) * 4;
          const blocks = [b4, b4 + 1, b4 + 4, b4 + 5];
          assert.equal(ctx.subShape[b8], uniform(blocks) ? 0 : 3, what);
        }
      if (ctx.sliceType === 1 && ctx.motion.weighting === 2) {
        const twice = ctx.mbaff && ctx.field ? 2 : 1;
        const variant = twice === 2 ? 1 + ctx.bottom : 0;
        for (let i = 0; i < ctx.sh.refCount0 * twice; i++)
          for (let j = 0; j < ctx.sh.refCount1 * twice; j++)
            assert.equal(
              ctx.motion.implicit[variant * 1024 + i * 32 + j],
              implicit(ctx, i, j),
              what,
            );
      }
    }
    assert.ok(wholes > 100);
  });
});
