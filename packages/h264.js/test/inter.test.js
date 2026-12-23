// predictInter against 8.4.2, taken literally: a sample at a time, from
// samples whose coordinates are clamped, by the formulas as they're written.
import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./dist.js";

const { Context } = await load("context.js");
const { Picture } = await load("picture.js");
const { Sps } = await load("params.js");
const inter = {
  8: (await load("samples/inter.js")).predictInter,
  16: (await load("samples16/inter.js")).predictInter,
};

let seed = 1;
/** 0 to n - 1. */
function random(n) {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return Math.floor(((seed >>> 4) / 2 ** 28) * n);
}

const clip3 = (a, b, x) => Math.min(b, Math.max(a, x));
const six = (a, b, c, d, e, f) => a - 5 * b + 20 * c + 20 * d - 5 * e + f;

/** 8.4.2.2.1: `z(dx, dy)` is the whole sample there. */
function lumaSample(z, xFrac, yFrac, max) {
  const clip1 = (v) => clip3(0, max, v);
  const b1 = (dy) =>
    six(z(-2, dy), z(-1, dy), z(0, dy), z(1, dy), z(2, dy), z(3, dy));
  const h1 = (dx) =>
    six(z(dx, -2), z(dx, -1), z(dx, 0), z(dx, 1), z(dx, 2), z(dx, 3));
  const G = z(0, 0);
  const H = z(1, 0);
  const M = z(0, 1);
  const b = clip1((b1(0) + 16) >> 5);
  const h = clip1((h1(0) + 16) >> 5);
  const s = clip1((b1(1) + 16) >> 5);
  const m = clip1((h1(1) + 16) >> 5);
  const j = clip1(
    (six(h1(-2), h1(-1), h1(0), h1(1), h1(2), h1(3)) + 512) >> 10,
  );
  const mean = (p, q) => (p + q + 1) >> 1;
  return [
    [G, mean(G, h), h, mean(M, h)],
    [mean(G, b), mean(b, h), mean(h, j), mean(h, s)],
    [b, mean(b, j), j, mean(j, s)],
    [mean(H, b), mean(b, m), mean(j, m), mean(m, s)],
  ][xFrac][yFrac];
}

/** 8.4.2.2.2. */
function chromaSample(z, x, y) {
  return (
    ((8 - x) * (8 - y) * z(0, 0) +
      x * (8 - y) * z(1, 0) +
      (8 - x) * y * z(0, 1) +
      x * y * z(1, 1) +
      32) >>
    6
  );
}

const W = 3;
const H = 4;

function picture(sps, noise) {
  const pic = new Picture(sps);
  const max = (1 << sps.bitDepthY) - 1;
  for (let i = 0; i < pic.px.length; i++)
    pic.px[i] = noise ? random(2) * max : random(max + 1);
  return pic;
}

function once(chroma, depth) {
  const sps = new Sps();
  sps.mbWidth = W;
  sps.mbHeight = H;
  sps.chroma = chroma;
  sps.bitDepthY = depth;
  sps.bitDepthC = depth;
  const ctx = new Context();
  ctx.sps = sps;
  ctx.chroma = chroma;
  ctx.maxY = ctx.maxC = (1 << depth) - 1;
  ctx.mbWidth = W;
  const pic = (ctx.pic = picture(sps, false));
  // A frame, a field, or a macroblock of either kind in an MBAFF frame.
  const kind = random(4);
  ctx.mbaff = kind >= 2;
  ctx.structure = kind === 1 ? 1 + random(2) : 3;
  ctx.field = kind === 1 || kind === 3 ? 1 : 0;
  ctx.mbX = random(W);
  ctx.mbRow = kind === 1 ? random(H / 2) * 2 + ctx.structure - 1 : random(H);
  ctx.mb = ctx.mbRow * W + ctx.mbX;
  ctx.bottom = ctx.field & ctx.mbRow;
  const own = 1 + ctx.bottom;
  const mbY = ctx.field ? ctx.mbRow >> 1 : ctx.mbRow;
  ctx.posY = mbY * 16;
  const subW = chroma === 3 ? 1 : 2;
  const subH = chroma === 1 ? 2 : 1;
  const strides = [pic.strideY, pic.strideC, pic.strideC];
  const first = (p, field) => pic.planeAt[p] + (field === 2 ? strides[p] : 0);
  for (let p = 0; p < 3; p++) {
    const f = ctx.field;
    ctx.at[p] =
      first(p, f ? own : 3) +
      ((ctx.posY / (p ? subH : 1)) << f) * strides[p] +
      (ctx.mbX * 16) / (p ? subW : 1);
  }
  ctx.stepY = pic.strideY << ctx.field;
  ctx.stepC = pic.strideC << ctx.field;

  const counts = [1 + random(3), 1 + random(3)];
  for (const list of [0, 1]) {
    for (let i = 0; i < counts[list]; i++) {
      ctx.refs[list * 32 + i] = picture(sps, random(2) === 0);
      ctx.refStructure[list * 32 + i] = ctx.structure === 3 ? 3 : 1 + random(2);
    }
  }
  // The second field from the first.
  if (kind === 1 && random(4) === 0) {
    ctx.refs[0] = pic;
    ctx.refStructure[0] = 3 - ctx.structure;
  }
  const indices = counts.map((c) => (kind === 3 ? c * 2 : c));

  const weighting = (ctx.motion.weighting = random(3));
  const sh = ctx.sh;
  sh.lumaLog2Denom = random(8);
  sh.chromaLog2Denom = random(8);
  for (let i = 0; i < 64; i++) {
    for (let p = 0; p < 3; p++) {
      const at = (i * 3 + p) * 2;
      const plain = random(3) === 0;
      const denom = p ? sh.chromaLog2Denom : sh.lumaLog2Denom;
      sh.weights[at] = plain ? 1 << denom : random(128) - 64;
      sh.weights[at + 1] = plain ? 0 : random(256) - 128;
    }
  }
  for (let i = 0; i < 3072; i++)
    ctx.motion.implicit[i] = random(3) ? random(193) - 64 : 32;

  // Partitions: [x, y, w, h].
  const shape = random(5);
  const parts = [];
  ctx.type = shape < 3 ? 0x10 << shape : 0x80;
  if (shape === 0) parts.push([0, 0, 16, 16]);
  else if (shape === 1) parts.push([0, 0, 16, 8], [0, 8, 16, 8]);
  else if (shape === 2) parts.push([0, 0, 8, 16], [8, 0, 8, 16]);
  else if (shape === 3)
    for (let b8 = 0; b8 < 4; b8++) {
      const s = (ctx.subShape[b8] = random(4));
      const w = s >= 2 ? 4 : 8;
      const h = s & 1 ? 4 : 8;
      for (let y = 0; y < 8; y += h)
        for (let x = 0; x < 8; x += w)
          parts.push([(b8 & 1) * 8 + x, (b8 >> 1) * 8 + y, w, h]);
    }
  else {
    ctx.motion.whole = 1;
    parts.push([0, 0, 16, 16]);
  }
  const mb = ctx.mb;
  const uses = [0, 1, 2, 3].map(() => 1 + random(3));
  const same = shape === 0 || shape === 4;
  const refs = [0, 1].map((list) =>
    [0, 1, 2, 3].map((b8) => {
      const from =
        same || (shape === 1 && b8 & 1) || (shape === 2 && b8 & 2)
          ? shape === 1
            ? b8 & 2
            : shape === 2
              ? b8 & 1
              : 0
          : b8;
      if (((uses[from] >> list) & 1) === 0) return -1;
      return (from * 7 + 3) % indices[list];
    }),
  );
  for (const list of [0, 1])
    for (let b8 = 0; b8 < 4; b8++)
      pic.ref[mb * 8 + list * 4 + b8] = refs[list][b8];
  const far = random(4) === 0 ? 4000 : 100;
  for (const part of parts) {
    const [x, y, w, h] = part;
    part.mv = [0, 1].map(() => [random(far * 2) - far, random(far * 2) - far]);
    for (const list of [0, 1])
      for (let by = y >> 2; by < (y + h) >> 2; by++)
        for (let bx = x >> 2; bx < (x + w) >> 2; bx++) {
          const at = mb * 64 + list * 32 + (by * 4 + bx) * 2;
          pic.mv[at] = part.mv[list][0];
          pic.mv[at + 1] = part.mv[list][1];
        }
  }

  // What it should be.
  const before = pic.px.slice();
  const want = pic.px.slice();
  for (const [x0, y0, w, h, ...rest] of parts.map((p) => [...p, p.mv])) {
    const vectors = rest[0];
    const b8 = (y0 >> 3) * 2 + (x0 >> 3);
    for (let p = 0; p < (chroma ? 3 : 1); p++) {
      const dw = p ? subW : 1;
      const dh = p ? subH : 1;
      const max = p ? ctx.maxC : ctx.maxY;
      const pw = (p ? pic.widthC : pic.width) - 1;
      const stride = strides[p];
      const denom = p ? sh.chromaLog2Denom : sh.lumaLog2Denom;
      for (let y = 0; y < h / dh; y++) {
        for (let x = 0; x < w / dw; x++) {
          const preds = [0, 1].map((list) => {
            const r = refs[list][b8];
            if (r < 0) return -1;
            const entry = list * 32 + (kind === 3 ? r >> 1 : r);
            const structure =
              kind === 3 ? (r & 1 ? 3 - own : own) : ctx.refStructure[entry];
            const px = ctx.refs[entry] === pic ? before : ctx.refs[entry].px;
            const field = structure !== 3 ? 1 : 0;
            const ph = ((p ? pic.heightC : pic.height) >> field) - 1;
            const [vx, vy] = vectors[list];
            const luma = p === 0 || chroma === 3;
            let cy = vy;
            if (chroma === 1 && field && p) {
              if (structure === 1 && own === 2) cy = vy + 2;
              if (structure === 2 && own === 1) cy = vy - 2;
            }
            const fine = p && chroma === 1 ? 3 : 2;
            const xInt = (ctx.mbX * 16 + x0) / dw + (vx >> (luma ? 2 : 3)) + x;
            const yInt = (ctx.posY + y0) / dh + (cy >> fine) + y;
            const z = (dx, dy) =>
              px[
                first(p, structure) +
                  clip3(0, ph, yInt + dy) * (stride << field) +
                  clip3(0, pw, xInt + dx)
              ];
            return luma
              ? lumaSample(z, vx & 3, vy & 3, max)
              : chromaSample(z, vx & 7, chroma === 1 ? cy & 7 : (cy & 3) << 1);
          });
          const wAt = (list) =>
            ((list * 32 + (refs[list][b8] >> (kind === 3 ? 1 : 0))) * 3 + p) *
            2;
          const scale = 1 << (depth - 8);
          let v;
          if (preds[0] >= 0 && preds[1] >= 0) {
            if (weighting === 0) v = (preds[0] + preds[1] + 1) >> 1;
            else {
              let [w0, w1, log, o] = [0, 0, 5, 0];
              if (weighting === 2) {
                w1 =
                  ctx.motion.implicit[
                    (kind === 3 ? own : 0) * 1024 +
                      refs[0][b8] * 32 +
                      refs[1][b8]
                  ];
                w0 = 64 - w1;
              } else {
                w0 = sh.weights[wAt(0)];
                w1 = sh.weights[wAt(1)];
                log = denom;
                o =
                  (sh.weights[wAt(0) + 1] * scale +
                    sh.weights[wAt(1) + 1] * scale +
                    1) >>
                  1;
              }
              v = clip3(
                0,
                max,
                ((preds[0] * w0 + preds[1] * w1 + 2 ** log) >> (log + 1)) + o,
              );
            }
          } else {
            const list = preds[0] >= 0 ? 0 : 1;
            v = preds[list];
            if (weighting === 1) {
              const weight = sh.weights[wAt(list)];
              const o = sh.weights[wAt(list) + 1] * scale;
              v = clip3(
                0,
                max,
                denom >= 1
                  ? ((v * weight + 2 ** (denom - 1)) >> denom) + o
                  : v * weight + o,
              );
            }
          }
          want[
            ctx.at[p] +
              (y0 / dh + y) * (p ? ctx.stepC : ctx.stepY) +
              x0 / dw +
              x
          ] = v;
        }
      }
    }
  }
  inter[depth > 8 ? 16 : 8](ctx);
  const what = `kind ${kind}, chroma ${chroma}, depth ${depth}, shape ${shape}, weighting ${weighting}, uses ${uses}`;
  for (let i = 0; i < want.length; i++)
    if (pic.px[i] !== want[i])
      assert.fail(`${what}: sample ${i} is ${pic.px[i]}, not ${want[i]}`);
}

for (const chroma of [0, 1, 2, 3])
  for (const depth of [8, 10, 14])
    test(`inter prediction, chroma ${chroma}, ${depth} bits`, () => {
      seed = chroma * 100 + depth;
      for (let i = 0; i < 250; i++) once(chroma, depth);
    });
