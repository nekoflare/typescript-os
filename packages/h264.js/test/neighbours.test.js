// findNeighboursMbaff and findNeighbours against Table 6-4 (and 6-3), read
// one sample location at a time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./dist.js";

const { Context } = await load("context.js");
const { findIntraAvail, findNeighbours, findNeighboursMbaff, findPairs } =
  await load("neighbours.js");
const { Picture } = await load("picture.js");
const { MbInfo } = await load("mbinfo.js");
const { Sps } = await load("params.js");

const FIELD = 0x1000;
const W = 3;
const H = 4;

/** Table 6-4: [mb, yM] of the luma location (xN, yN) seen from the macroblock, or null. `pair(n)`: the top macroblock of pair A to D if it's available. */
function table(xN, yN, frame, top, cur, pair, isFrame) {
  const at = (p, second, yM) =>
    p === null ? null : [p + (second ? W : 0), yM];
  const A = pair("A");
  const B = pair("B");
  const C = pair("C");
  const D = pair("D");
  if (yN > 15) return null;
  if (xN < 0 && yN < 0) {
    if (frame) {
      if (top) return at(D, true, yN);
      return A === null
        ? null
        : isFrame(A)
          ? at(A, false, yN)
          : at(A, true, (yN + 16) >> 1);
    }
    if (top)
      return D === null
        ? null
        : isFrame(D)
          ? at(D, true, 2 * yN)
          : at(D, false, yN);
    return at(D, true, yN);
  }
  if (xN < 0) {
    if (A === null) return null;
    if (frame) {
      if (isFrame(A)) return at(A, !top, yN);
      return at(A, yN % 2 !== 0, (yN + (top ? 0 : 16)) >> 1);
    }
    if (!isFrame(A)) return at(A, !top, yN);
    const y = 2 * yN + (top ? 0 : 1);
    return yN < 8 ? at(A, false, y) : at(A, true, y - 16);
  }
  if (xN < 16 && yN < 0) {
    if (frame) return top ? at(B, true, yN) : [cur - W, yN];
    if (top)
      return B === null
        ? null
        : isFrame(B)
          ? at(B, true, 2 * yN)
          : at(B, false, yN);
    return at(B, true, yN);
  }
  if (yN < 0) {
    if (frame) return top ? at(C, true, yN) : null;
    if (top)
      return C === null
        ? null
        : isFrame(C)
          ? at(C, true, 2 * yN)
          : at(C, false, yN);
    return at(C, true, yN);
  }
  return null;
}

function context(mbaff) {
  const sps = new Sps();
  sps.mbWidth = W;
  sps.mbHeight = H;
  const ctx = new Context();
  ctx.sps = sps;
  ctx.pic = new Picture(sps);
  ctx.mbs = new MbInfo(W * H);
  ctx.mbWidth = W;
  ctx.mbaff = mbaff;
  return ctx;
}

test("MBAFF neighbours are Table 6-4's", () => {
  const ctx = context(true);
  // Every mix of field and frame pairs, and of pairs in the slice.
  for (let fields = 0; fields < 64; fields++) {
    for (let avail = 0; avail < 32; avail++) {
      for (let p = 0; p < 6; p++) {
        const pairAt = (i) => (i % W) + ((i / W) | 0) * 2 * W;
        for (let i = 0; i < 6; i++) {
          const on = i === p || (i < p && (avail >> i) & 1);
          for (const mb of [pairAt(i), pairAt(i) + W]) {
            ctx.mbs.slice[mb] = on ? 1 : 0;
            ctx.pic.mbType[mb] = (fields >> i) & 1 ? FIELD : 0;
          }
        }
        ctx.slice = 1;
        const x = p % W;
        const pair = (n) => {
          const [dx, dy] = { A: [-1, 0], B: [0, -1], C: [1, -1], D: [-1, -1] }[
            n
          ];
          const px = x + dx;
          const py = ((p / W) | 0) + dy;
          if (px < 0 || px >= W || py < 0) return null;
          const mb = pairAt(px + py * W);
          return ctx.mbs.slice[mb] === 1 ? mb : null;
        };
        const isFrame = (mb) => (ctx.pic.mbType[mb] & FIELD) === 0;
        for (const bottom of [0, 1]) {
          ctx.mbX = x;
          ctx.mbRow = ((p / W) | 0) * 2 + bottom;
          ctx.mb = ctx.mbRow * W + x;
          ctx.field = (fields >> p) & 1;
          findPairs(ctx);
          findNeighboursMbaff(ctx);
          const want = (xN, yN) =>
            table(xN, yN, ctx.field === 0, bottom === 0, ctx.mb, pair, isFrame);
          const same = (mb, row, w, what) => {
            assert.equal(mb, w === null ? -1 : w[0], what);
            if (w !== null) assert.equal(row, (w[1] & 15) >> 2, what);
          };
          for (let r = 0; r < 4; r++) {
            same(ctx.leftMb[r], ctx.leftRow[r], want(-1, 4 * r), `left ${r}`);
            same(
              ctx.cornerMb[r],
              ctx.cornerRow[r],
              want(-1, 4 * r - 1),
              `corner ${r}`,
            );
          }
          same(ctx.mbB, 3, want(0, -1), "above");
          same(ctx.mbC, 3, want(16, -1), "above right");
        }
      }
    }
  }
});

test("neighbours in frames and field pictures", () => {
  for (const structure of [3, 1, 2]) {
    const ctx = context(false);
    ctx.structure = structure;
    ctx.slice = 1;
    ctx.mbs.slice.fill(1);
    const up = structure === 3 ? W : 2 * W;
    const row = structure === 3 ? 1 : structure === 1 ? 2 : 3;
    for (let x = 0; x < W; x++) {
      ctx.mbX = x;
      ctx.mbRow = row;
      ctx.mb = row * W + x;
      findNeighbours(ctx);
      assert.equal(ctx.mbB, ctx.mb - up);
      assert.equal(ctx.mbC, x === W - 1 ? -1 : ctx.mb - up + 1);
      assert.equal(ctx.cornerMb[0], x === 0 ? -1 : ctx.mb - up - 1);
      assert.deepEqual(
        [...ctx.leftMb],
        new Array(4).fill(x === 0 ? -1 : ctx.mb - 1),
      );
      assert.deepEqual([...ctx.leftRow], [0, 1, 2, 3]);
      assert.deepEqual([...ctx.cornerRow], [3, 0, 1, 2]);
      findIntraAvail(ctx);
      assert.equal(
        ctx.intraAvail,
        4 | (x > 0 ? 1 | 2 | 16 : 0) | (x < W - 1 ? 8 : 0),
      );
    }
  }
});
