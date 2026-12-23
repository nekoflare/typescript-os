// Intra prediction, the transforms and what ties them together, against
// lib/intra-spec.js: first block by block, then whole macroblocks among
// neighbours of all kinds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./dist.js";
import * as spec from "./lib/intra-spec.js";

const { Context } = await load("context.js");
const { findIntraAvail, findNeighbours, findNeighboursMbaff, findPairs } =
  await load("neighbours.js");
const { Picture } = await load("picture.js");
const { MbInfo } = await load("mbinfo.js");
const { Pps, Sps } = await load("params.js");
const { addQpDelta, buildDequant } = await load("quant.js");
const { deriveIntraModes } = await load("intramode.js");
const tables = await load("tables.js");
const code = {};
for (const dir of ["samples", "samples16"])
  code[dir] = {
    ...(await load(`${dir}/intra.js`)),
    ...(await load(`${dir}/residual.js`)),
    ...(await load(`${dir}/reconstruct.js`)),
  };
const of = (depth) => code[depth > 8 ? "samples16" : "samples"];
const samples = (depth, n) =>
  depth > 8 ? new Uint16Array(n) : new Uint8Array(n);

let seed = 1;
/** 0 to n - 1, the same each time. */
function random(n) {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return Math.floor(((seed >>> 4) / 2 ** 28) * n);
}
const pick = (...list) => list[random(list.length)];
/** Noise, a slope or extremes, so that clipping and rounding both happen. */
function fill(px, max) {
  const kind = random(3);
  for (let i = 0; i < px.length; i++)
    px[i] =
      kind === 0
        ? random(max + 1)
        : kind === 1
          ? pick(0, max, max - 1, 1)
          : (max >> 1) + random(9);
}

const LEFT = 1;
const TOP = 2;
const TOP_RIGHT = 4;
const TOP_LEFT = 8;
const LEFT_LOWER = 16;

test("prediction of each block size, mode and availability", () => {
  const STEP = 40;
  const AT = 5 * STEP + 9;
  const sizes = [
    ["predict4x4", 4, 4, 9],
    ["predict8x8", 8, 8, 9],
    ["predict16x16", 16, 16, 4],
    ["predictChroma", 8, 8, 4],
    ["predictChroma", 8, 16, 4],
  ];
  for (const depth of [8, 9, 10, 14])
    for (const [name, w, h, modes] of sizes)
      for (let mode = 0; mode < modes; mode++)
        for (let avail = 0; avail < 32; avail++)
          for (let again = 0; again < 6; again++) {
            const max = (1 << depth) - 1;
            const px = samples(depth, STEP * 24);
            fill(px, max);
            const p = (x, y) => {
              const lower = name.length > 10 && y >= h / 2 ? LEFT_LOWER : LEFT;
              const bit =
                y < 0 ? (x < 0 ? TOP_LEFT : x < w ? TOP : TOP_RIGHT) : lower;
              return (avail & bit) !== 0 ? px[AT + y * STEP + x] : null;
            };
            const want =
              w === 4 || name === "predict8x8"
                ? spec.predictNxN(w, mode, p, depth)
                : w === 16
                  ? spec.predict16x16(mode, p, depth)
                  : spec.predictChroma(h === 8 ? 1 : 2, mode, p, depth);
            const whole = px.slice();
            if (want !== null)
              for (let y = 0; y < h; y++)
                for (let x = 0; x < w; x++)
                  whole[AT + y * STEP + x] = want[y][x];
            const args = name === "predictChroma" ? [h, mode] : [mode];
            const bad = of(depth)[name](px, AT, STEP, ...args, avail, max);
            const what = `${name} ${w}x${h} mode ${mode} avail ${avail} depth ${depth}`;
            assert.equal(bad, want === null ? 1 : 0, what);
            assert.deepEqual(px, whole, what);
          }
});

test("transforms, from full blocks to a single coefficient", () => {
  for (const depth of [8, 10, 14])
    for (const n of [4, 8])
      for (let again = 0; again < 1500; again++) {
        const max = (1 << depth) - 1;
        const px = samples(depth, 20 * 12);
        fill(px, max);
        const coeffs = new Int32Array(3 * n * n);
        const count = pick(0, 1, 2, 3, n, n * n);
        const size = pick(3, 40, 1 << (depth + 2), 1 << (depth + 6));
        for (let i = 0; i < count; i++)
          coeffs[n * n + (count === n * n ? i : pick(0, random(n * n)))] =
            random(2 * size) - size;
        const d = spec.array(n, n, (x, y) => coeffs[n * n + y * n + x]);
        const r = spec.transform(d);
        const want = px.slice();
        for (let y = 0; y < n; y++)
          for (let x = 0; x < n; x++)
            want[43 + y * 20 + x] = spec.clip(
              want[43 + y * 20 + x] + r[y][x],
              max,
            );
        const add = n === 4 ? "addBlock4x4" : "addBlock8x8";
        of(depth)[add](px, 43, 20, coeffs, n * n, max);
        assert.deepEqual(px, want);
        assert.ok(coeffs.every((c) => c === 0));
      }
});

/** weightScale of a list in zigzag order (8.5.6, 8.5.7). */
function matrix(list, n) {
  const scan = n === 4 ? tables.ZIGZAG_4X4 : tables.ZIGZAG_8X8;
  const out = spec.array(n, n, () => 0);
  list.forEach((w, k) => (out[(scan[k] / n) | 0][scan[k] % n] = w));
  return out;
}

test("dequantisation tables", () => {
  const pps = new Pps();
  for (let i = 0; i < 96; i++) pps.scaling4[i] = 1 + random(255);
  for (let i = 0; i < 384; i++) pps.scaling8[i] = 1 + random(255);
  buildDequant(pps);
  for (let list = 0; list < 6; list++) {
    const w4 = matrix([...pps.scaling4.subarray(list * 16, list * 16 + 16)], 4);
    const w8 = matrix([...pps.scaling8.subarray(list * 64, list * 64 + 64)], 8);
    for (let qP = 0; qP < 91; qP++) {
      const q = (qP / 6) | 0;
      for (let p = 0; p < 16; p++)
        assert.equal(
          pps.dequant4[(list * 91 + qP) * 16 + p],
          spec.levelScale4(w4, qP % 6, p >> 2, p & 3) * 2 ** q,
        );
      for (let p = 0; p < 64; p++)
        assert.equal(
          pps.dequant8[(list * 91 + qP) * 64 + p],
          spec.levelScale8(w8, qP % 6, p >> 3, p & 7) * 2 ** q,
        );
    }
  }
  assert.equal(pps.dequant4.length, 6 * 91 * 16 + 16);
  assert.equal(pps.dequant8.length, 6 * 91 * 64 + 64);
});

// ---- Whole macroblocks

const I_NXN = 1;
const I_16X16 = 2;
const I_PCM = 4;
const T8X8 = 0x800;
const FIELD = 0x1000;
const W = 3;
const H = 4;
const QPC = (qPI) => (qPI < 30 ? qPI : tables.CHROMA_QP[qPI - 30]);
/** Where blk is, in samples (6.4.3). */
const blkX = (blk) => ((blk >> 2) & 1) * 8 + (blk & 1) * 4;
const blkY = (blk) => (blk >> 3) * 8 + ((blk >> 1) & 1) * 4;

/** A macroblock somewhere in a 3x4 picture, of a random kind, its neighbours random too. */
function scene() {
  const sps = new Sps();
  sps.mbWidth = W;
  sps.mbHeight = H;
  sps.chroma = random(4);
  sps.bitDepthY = pick(8, 8, 9, 10, 14);
  sps.bitDepthC = pick(8, sps.bitDepthY, 10);
  sps.lossless = random(4) === 0;
  const pps = new Pps();
  pps.constrainedIntra = random(2) === 0;
  pps.chromaQpOffsetCb = random(25) - 12;
  pps.chromaQpOffsetCr = random(25) - 12;
  if (random(2) === 0) {
    for (let i = 0; i < 96; i++) pps.scaling4[i] = 4 + random(40);
    for (let i = 0; i < 384; i++) pps.scaling8[i] = 4 + random(40);
  }
  buildDequant(pps);
  const ctx = new Context();
  ctx.sps = sps;
  ctx.pps = pps;
  const pic = new Picture(sps);
  ctx.pic = pic;
  ctx.mbs = new MbInfo(W * H);
  ctx.maxY = (1 << sps.bitDepthY) - 1;
  ctx.maxC = (1 << sps.bitDepthC) - 1;
  ctx.chroma = sps.chroma;
  ctx.mbWidth = W;
  const luma = pic.px.subarray(0, pic.planeAt[1]);
  fill(luma, ctx.maxY);
  if (ctx.chroma !== 0) fill(pic.px.subarray(pic.planeAt[1]), ctx.maxC);

  // 0 a frame, 1 a field picture, 2 an MBAFF frame.
  const kind = random(3);
  ctx.structure = kind === 1 ? pick(1, 2) : 3;
  ctx.mbaff = kind === 2;
  ctx.slice = 1;
  const x = random(W);
  const row =
    kind === 1 ? random(2) * 2 + (ctx.structure === 2 ? 1 : 0) : random(H);
  const mb = row * W + x;
  const order = (n) => {
    const r = (n / W) | 0;
    if (kind === 2) return ((r >> 1) * W + (n % W)) * 2 + (r & 1);
    return n;
  };
  const pairField = Array.from({ length: 6 }, () =>
    kind === 1 ? 1 : kind === 2 ? random(2) : 0,
  );
  for (let n = 0; n < W * H; n++) {
    const r = (n / W) | 0;
    const field = pairField[(r >> 1) * W + (n % W)];
    const type = pick(I_NXN, I_NXN | T8X8, I_16X16, I_PCM, 0x10, 0x10);
    pic.mbType[n] = type | (field ? FIELD : 0);
    ctx.mbs.slice[n] = order(n) >= order(mb) ? -1 : random(8) === 0 ? 0 : 1;
    // Both of an MBAFF pair are in one slice.
    if (kind === 2 && (r & 1) === 1 && order(n) < order(mb))
      ctx.mbs.slice[n] = ctx.mbs.slice[n - W];
    if (kind === 1 && (r & 1) !== (row & 1)) ctx.mbs.slice[n] = 0;
    for (let b = 0; b < 4; b++) {
      const at = n * 16 + (b >> 1) * 8 + (b & 1) * 2;
      const m = random(9);
      for (const o of [0, 1, 4, 5])
        ctx.mbs.intraMode[at + o] =
          (type & I_NXN) === 0 ? 2 : (type & T8X8) !== 0 ? m : random(9);
    }
  }
  if (kind === 2 && (row & 1) === 1) ctx.mbs.slice[mb - W] = 1;
  ctx.mbs.slice[mb] = 1;
  const field = pairField[(row >> 1) * W + x];
  ctx.mb = mb;
  ctx.mbX = x;
  ctx.mbRow = row;
  ctx.field = field;
  ctx.fieldBit = field ? FIELD : 0;
  ctx.setScans();
  const line = (h) => (field ? (row >> 1) * 2 * h + (row & 1) : row * h);
  const cw = ctx.chroma === 3 ? 16 : 8;
  const ch = ctx.chroma === 1 ? 8 : 16;
  ctx.stepY = pic.strideY << field;
  ctx.at[0] = line(16) * pic.strideY + x * 16;
  if (ctx.chroma !== 0) {
    ctx.stepC = pic.strideC << field;
    for (const plane of [1, 2])
      ctx.at[plane] = pic.planeAt[plane] + line(ch) * pic.strideC + x * cw;
  }
  if (ctx.mbaff) {
    findPairs(ctx);
    findNeighboursMbaff(ctx);
  } else findNeighbours(ctx);

  /**
   * The macroblock that has the sample (or luma location) at (dx, dy) of
   * the current one, whose macroblocks are w x h, and the place in it; or
   * null. Which line of the picture that is follows from the current
   * macroblock's kind, and whose line it is from the pair's there.
   */
  const locate = (dx, dy, w, h) => {
    if (dx >= w && dy >= 0) return null;
    const px = x * w + dx;
    const py = line(h) + dy * (field ? 2 : 1);
    if (px < 0 || px >= W * w || py < 0) return null;
    const mx = (px / w) | 0;
    const pair = (py / (2 * h)) | 0;
    const inPair = py % (2 * h);
    const f = pairField[pair * W + mx];
    const n = (pair * 2 + (f ? inPair & 1 : (inPair / h) | 0)) * W + mx;
    if (ctx.mbs.slice[n] !== 1) return null;
    return { n, x: px % w, y: f ? inPair >> 1 : inPair % h };
  };
  return { ctx, locate, cw, ch };
}
const intra = (ctx, n) => (ctx.pic.mbType[n] & 7) !== 0;

test("prediction modes from their neighbours'", () => {
  for (let again = 0; again < 6000; again++) {
    const { ctx, locate } = scene();
    const modes = ctx.mbs.intraMode;
    const before = modes.slice();
    const big = random(2);
    ctx.type = I_NXN | (big ? T8X8 : 0) | ctx.fieldBit;
    ctx.pic.mbType[ctx.mb] = ctx.type;
    for (let i = 0; i < 16; i++) ctx.remMode[i] = random(9) - 1;
    const mine = [];
    const constrained = ctx.pps.constrainedIntra;
    for (let i = 0; i < (big ? 4 : 16); i++) {
      const x = big ? (i & 1) * 8 : blkX(i);
      const y = big ? (i >> 1) * 8 : blkY(i);
      const near = [locate(x - 1, y, 16, 16), locate(x, y - 1, 16, 16)];
      const dc = near.some(
        (l) => l === null || (constrained && !intra(ctx, l.n)),
      );
      const [a, b] = near.map((l, isB) => {
        if (dc) return 2;
        const type = ctx.pic.mbType[l.n];
        if ((type & I_NXN) === 0) return 2;
        const b8 = (l.y >> 3) * 2 + (l.x >> 3);
        const at = (blk) => (blkY(blk) >> 2) * 4 + (blkX(blk) >> 2);
        if ((type & T8X8) !== 0)
          return l.n === ctx.mb ? mine[b8] : before[l.n * 16 + at(b8 * 4)];
        if (big) {
          // 8-72
          const n = isB
            ? 2
            : ctx.mbaff && !ctx.field && (type & FIELD) !== 0 && i === 2
              ? 3
              : 1;
          return before[l.n * 16 + at(b8 * 4 + n)];
        }
        if (l.n !== ctx.mb)
          return before[l.n * 16 + (l.y >> 2) * 4 + (l.x >> 2)];
        for (let k = 0; ; k++)
          if (blkX(k) >> 2 === l.x >> 2 && blkY(k) >> 2 === l.y >> 2)
            return mine[k];
      });
      const pred = Math.min(a, b);
      const rem = ctx.remMode[i];
      mine.push(rem < 0 ? pred : rem < pred ? rem : rem + 1);
    }
    deriveIntraModes(ctx);
    const want = before.slice();
    mine.forEach((m, i) => {
      const x = big ? (i & 1) * 2 : blkX(i) >> 2;
      const y = big ? (i >> 1) * 2 : blkY(i) >> 2;
      for (let dy = 0; dy < (big ? 2 : 1); dy++)
        for (let dx = 0; dx < (big ? 2 : 1); dx++)
          want[ctx.mb * 16 + (y + dy) * 4 + x + dx] = m;
    });
    assert.deepEqual(modes, want);
  }
});

test("whole intra macroblocks", () => {
  const seen = { good: 0, bad: 0, lossless: 0, pcm: 0 };
  for (let again = 0; again < 10000; again++) {
    const { ctx, locate, cw, ch } = scene();
    const { pic, sps, pps, mb } = ctx;
    const kind = pick(
      I_NXN,
      I_NXN | T8X8,
      I_16X16,
      I_16X16,
      random(4) ? I_NXN : I_PCM,
    );
    ctx.type = kind | ctx.fieldBit;
    pic.mbType[mb] = ctx.type;
    findIntraAvail(ctx);
    const planes = ctx.chroma === 3 ? 3 : 1;
    const out = pic.px.slice();
    const max = (plane) => (plane === 0 ? ctx.maxY : ctx.maxC);
    const depth = (plane) => (plane === 0 ? sps.bitDepthY : sps.bitDepthC);
    const step = (plane) => (plane === 0 ? ctx.stepY : ctx.stepC);
    /** The samples around the place (xO, yO) of a plane whose macroblocks are w x h. */
    const around = (plane, xO, yO, w, h) => (x, y) => {
      const l = locate(xO + x, yO + y, w, h);
      if (l === null || (pps.constrainedIntra && !intra(ctx, l.n))) return null;
      return out[ctx.at[plane] + (yO + y) * step(plane) + xO + x];
    };
    const add = (plane, xO, yO, pred, r) =>
      r.forEach((line, y) =>
        line.forEach((v, x) => {
          out[ctx.at[plane] + (yO + y) * step(plane) + xO + x] = spec.clip(
            pred[y][x] + v,
            max(plane),
          );
        }),
      );
    if (kind === I_PCM) {
      seen.pcm++;
      for (let plane = 0; plane < (ctx.chroma === 0 ? 1 : 3); plane++) {
        const w = plane === 0 ? 16 : cw;
        const h = plane === 0 ? 16 : ch;
        for (let i = 0; i < w * h; i++) {
          const v = random(max(plane) + 1);
          ctx.coeffs[plane * 256 + i] = v;
          out[ctx.at[plane] + ((i / w) | 0) * step(plane) + (i % w)] = v;
        }
      }
      assert.equal(of(pic.px.BYTES_PER_ELEMENT * 8).reconstruct(ctx), 0);
      assert.deepEqual(pic.px, out);
      assert.ok(ctx.coeffs.every((c) => c === 0));
      continue;
    }

    // Its QP, by a delta from another.
    const bd = 6 * (sps.bitDepthY - 8);
    const bdC = 6 * (sps.bitDepthC - 8);
    const qp = sps.lossless && random(2) ? 0 - bd : random(52 + bd) - bd;
    ctx.qp = random(52 + bd) - bd;
    let delta = qp - ctx.qp;
    if (delta > 25 + bd / 2) delta -= 52 + bd;
    if (delta < -26 - bd / 2) delta += 52 + bd;
    assert.ok(addQpDelta(ctx, delta));
    assert.equal(ctx.qp, qp);
    const bypass = sps.lossless && qp + bd === 0;
    assert.equal(ctx.bypass, bypass);
    if (bypass) seen.lossless++;
    const qPc = (plane) =>
      QPC(
        spec.clip(
          qp +
            (plane === 1 ? pps.chromaQpOffsetCb : pps.chromaQpOffsetCr) +
            bdC,
          51 + bdC,
        ) - bdC,
      ) + bdC;
    const qP = (plane) => (plane === 0 ? qp + bd : qPc(plane));
    const weight4 = (plane) =>
      matrix([...pps.scaling4.subarray(plane * 16, plane * 16 + 16)], 4);
    const weight8 = (plane) =>
      matrix([...pps.scaling8.subarray(plane * 128, plane * 128 + 64)], 8);

    /** Levels of an n x n block, few and small enough for the bit depth. */
    const levels = (plane, n, none) => {
      const amp = bypass
        ? pick(2, max(plane))
        : Math.max(1, (2 ** (depth(plane) + 3 - qP(plane) / 6)) | 0);
      const c = spec.array(n, n, () => 0);
      if (!none)
        for (let i = pick(1, 1, 3, n * n); i > 0; i--)
          c[pick(0, random(n))][pick(0, random(n))] = random(2 * amp + 1) - amp;
      return c;
    };
    const any = (c) => c.some((r) => r.some((v) => v !== 0));
    /** As a parser leaves them. */
    const put4 = (plane, blk, c, dcToo) =>
      c.forEach((r, i) =>
        r.forEach((v, j) => {
          const p = i * 4 + j;
          if (p === 0 && !dcToo) return;
          ctx.coeffs[plane * 256 + blk * 16 + p] =
            (Math.imul(v, pps.dequant4[ctx.dq4At[plane] + p]) + 8) >> 4;
        }),
      );
    ctx.mbs.coded.fill(0);
    ctx.mbs.codedDc.fill(0);

    let bad = false;
    if ((kind & I_NXN) !== 0) {
      const n = (kind & T8X8) !== 0 ? 8 : 4;
      const count = 256 / (n * n);
      // Modes that can be used, but for a few macroblocks.
      const any9 = random(20) === 0;
      const modes = [];
      for (let i = 0; i < count; i++) {
        const x = n === 8 ? (i & 1) * 8 : blkX(i);
        const y = n === 8 ? (i >> 1) * 8 : blkY(i);
        const p = around(0, x, y, 16, 16);
        const T = p(0, -1) !== null;
        const L = Array.from({ length: n }, (_, k) => p(-1, k)).every(
          (v) => v !== null,
        );
        const M = p(-1, -1) !== null;
        const can = [2];
        if (T) can.push(0, 3, 7);
        if (L) can.push(1, 8);
        if (T && L && M) can.push(4, 5, 6);
        const m = any9 ? random(9) : pick(...can);
        modes.push(m);
        for (let dy = 0; dy < n / 4; dy++)
          for (let dx = 0; dx < n / 4; dx++)
            ctx.mbs.intraMode[mb * 16 + ((y >> 2) + dy) * 4 + (x >> 2) + dx] =
              m;
      }
      for (let plane = 0; plane < planes; plane++)
        for (let i = 0; i < count; i++) {
          const x = n === 8 ? (i & 1) * 8 : blkX(i);
          const y = n === 8 ? (i >> 1) * 8 : blkY(i);
          const here = around(plane, x, y, 16, 16);
          const pred = spec.predictNxN(
            n,
            modes[i],
            (dx, dy) =>
              n === 4 && dx > 3 && (i === 3 || i === 11)
                ? null
                : ownOrder(n, i, x + dx, y + dy)
                  ? here(dx, dy)
                  : null,
            depth(plane),
          );
          if (pred === null) {
            bad = true;
            continue;
          }
          const c = levels(plane, n, random(3) === 0);
          let r = c;
          if (n === 4) put4(plane, i, c, true);
          else
            c.forEach((line, k) =>
              line.forEach((v, j) => {
                ctx.coeffs[plane * 256 + i * 64 + k * 8 + j] =
                  (Math.imul(v, pps.dequant8[ctx.dq8At[plane] + k * 8 + j]) +
                    32) >>
                  6;
              }),
            );
          if (any(c))
            for (let dy = 0; dy < n / 4; dy++)
              for (let dx = 0; dx < n / 4; dx++)
                ctx.mbs.coded[mb * 3 + plane] |=
                  1 << (((y >> 2) + dy) * 4 + (x >> 2) + dx);
          if (bypass) {
            if (modes[i] < 2) r = spec.bypassSums(c, modes[i] === 1);
          } else
            r = spec.transform(
              n === 4
                ? spec.scale4(c, weight4(plane), qP(plane), null)
                : spec.scale8(c, weight8(plane), qP(plane)),
            );
          add(plane, x, y, pred, r);
        }
    } else {
      ctx.i16Mode = random(4);
      const noAc = random(2);
      for (let plane = 0; plane < planes; plane++) {
        const pred = spec.predict16x16(
          ctx.i16Mode,
          around(plane, 0, 0, 16, 16),
          depth(plane),
        );
        if (pred === null) {
          bad = true;
          continue;
        }
        const c = levels(plane, 4, random(4) === 0);
        c.forEach((r, i) =>
          r.forEach((v, j) => (ctx.dc[plane * 16 + i * 4 + j] = v)),
        );
        if (any(c)) ctx.mbs.codedDc[mb] |= 1 << plane;
        const dc = bypass ? c : spec.dc16(c, weight4(plane), qP(plane));
        let r = spec.array(16, 16, () => 0);
        for (let blk = 0; blk < 16; blk++) {
          const x = blkX(blk);
          const y = blkY(blk);
          const ac = levels(plane, 4, noAc || random(2));
          ac[0][0] = 0;
          put4(plane, blk, ac, false);
          if (any(ac)) ctx.mbs.coded[mb * 3 + plane] |= 1 << (y + (x >> 2));
          ac[0][0] = dc[y >> 2][x >> 2];
          const b = bypass
            ? ac
            : spec.transform(
                spec.scale4(ac, weight4(plane), qP(plane), ac[0][0]),
              );
          b.forEach((line, i) => line.forEach((v, j) => (r[y + i][x + j] = v)));
        }
        if (bypass && ctx.i16Mode < 2)
          r = spec.bypassSums(r, ctx.i16Mode === 1);
        add(plane, 0, 0, pred, r);
      }
    }
    if (ctx.chroma === 1 || ctx.chroma === 2) {
      ctx.chromaMode = random(4);
      const noAc = random(2);
      for (const plane of [1, 2]) {
        const pred = spec.predictChroma(
          ctx.chroma,
          ctx.chromaMode,
          around(plane, 0, 0, 8, ch),
          depth(plane),
        );
        if (pred === null) {
          bad = true;
          continue;
        }
        const list = levels(plane, 4, random(4) === 0)
          .flat()
          .slice(0, ch / 2);
        list.forEach((v, k) => (ctx.dc[plane * 16 + k] = v));
        if (any([list])) ctx.mbs.codedDc[mb] |= 1 << plane;
        const dc = bypass
          ? spec.placeChroma(ctx.chroma, list)
          : spec.dcChroma(ctx.chroma, list, weight4(plane), qP(plane));
        let r = spec.array(ch, 8, () => 0);
        for (let blk = 0; blk < ch / 2; blk++) {
          const ac = levels(plane, 4, noAc || random(2));
          ac[0][0] = 0;
          put4(plane, blk, ac, false);
          if (any(ac)) ctx.mbs.coded[mb * 3 + plane] |= 1 << blk;
          ac[0][0] = dc[blk >> 1][blk & 1];
          const b = bypass
            ? ac
            : spec.transform(
                spec.scale4(ac, weight4(plane), qP(plane), ac[0][0]),
              );
          b.forEach((line, i) =>
            line.forEach(
              (v, j) => (r[(blk >> 1) * 4 + i][(blk & 1) * 4 + j] = v),
            ),
          );
        }
        if (bypass && (ctx.chromaMode === 1 || ctx.chromaMode === 2))
          r = spec.bypassSums(r, ctx.chromaMode === 1);
        add(plane, 0, 0, pred, r);
      }
    }
    const damage = of(pic.px.BYTES_PER_ELEMENT * 8).reconstruct(ctx);
    assert.equal(damage, bad ? -5 : 0);
    if (bad) {
      seen.bad++;
      continue;
    }
    seen.good++;
    assert.deepEqual(
      pic.px,
      out,
      `${kind} chroma ${ctx.chroma} lossless ${bypass}`,
    );
    assert.ok(ctx.coeffs.every((c) => c === 0));
    assert.ok(ctx.dc.every((c) => c === 0));
  }
  for (const n of Object.values(seen)) assert.ok(n > 150, JSON.stringify(seen));
});

/** Whether the place (x, y) of the macroblock may be looked at from its block `i`: outside of it, or in a block before. (6.4.12 knows only macroblocks; the blocks this leaves out are those that "x is greater than 3 and luma4x4BlkIdx is equal to 3 or 11" does, too, and none of 8x8 ones.) */
function ownOrder(n, i, x, y) {
  if (x < 0 || y < 0 || x > 15) return true;
  const b8 = (y >> 3) * 2 + (x >> 3);
  const block = n === 8 ? b8 : b8 * 4 + ((y >> 2) & 1) * 2 + ((x >> 2) & 1);
  if (block >= i)
    assert.ok(
      n === 4 && (i === 3 || i === 11 || i === 7 || i === 13 || i === 5),
    );
  return block < i;
}
