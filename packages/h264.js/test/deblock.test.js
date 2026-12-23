// The loop filter against a model of it that's written as the specification
// has it (8.7): a sample at a time, everything asked anew of the two
// samples beside the edge. Random pictures, of every structure and format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./dist.js";

const deblock8 = (await load("samples/deblock.js")).deblockPicture;
const deblock16 = (await load("samples16/deblock.js")).deblockPicture;
const { Picture } = await load("picture.js");
const { MbInfo } = await load("mbinfo.js");
const { Sps } = await load("params.js");

const INTRA = 7;
const P16X16 = 0x10;
const P16X8 = 0x20;
const P8X16 = 0x40;
const P8X8 = 0x80;
const T8X8 = 0x800;
const FIELD = 0x1000;
const TOP = 1;
const BOTTOM = 2;
const FRAME = 3;

/** Numbers that are the same every time. */
function random(seed) {
  let s = seed;
  return (n) => {
    s = (Math.imul(s, 1664525) + 1013904223) | 0;
    return Math.floor(((s >>> 8) / 0x1000000) * n);
  };
}

// ---- The model

const ALPHA =
  "0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 4 4 5 6 7 8 9 10 12 13 15 17 20 22 25 28 32 36 40 45 50 56 63 71 80 90 101 113 127 144 162 182 203 226 255 255"
    .split(" ")
    .map(Number);
const BETA =
  "0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 2 2 2 3 3 3 3 4 4 4 6 6 7 7 8 8 9 9 10 10 11 11 12 12 13 13 14 14 15 15 16 16 17 17 18 18"
    .split(" ")
    .map(Number);
/** Table 8-17's rows, as the specification prints them. */
const TC0 = [
  "",
  "0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 1 1 1 1 1 1 1 1 1 2 2 2 2 3 3 3 4 4 4 5 6 6 7 8 9 10 11 13",
  "0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 1 1 1 1 1 1 1 1 1 2 2 2 2 3 3 3 4 4 5 5 6 7 8 8 10 11 12 13 15 17",
  "0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 1 1 1 1 1 1 1 1 1 2 2 2 2 3 3 3 4 4 4 5 6 6 7 8 9 10 11 13 14 16 18 20 23 25",
].map((row) => row.split(" ").map(Number));
const QPC = [
  29, 30, 31, 32, 32, 33, 34, 34, 35, 35, 36, 36, 37, 37, 37, 38, 38, 38, 39,
  39, 39, 39,
];
const clip3 = (lo, hi, v) => (v < lo ? lo : v > hi ? hi : v);

function model(pic, mbs, structure, mbaff) {
  const W = pic.mbWidth;
  const H = pic.mbHeight;
  const { px, mbType, mv, refPic, chroma } = pic;
  const isField = structure !== FRAME;
  const offsets = (mb) => ({
    idc: mbs.filter[mb] & 3,
    a: ((mbs.filter[mb] >> 2) & 31) - 12,
    b: ((mbs.filter[mb] >> 7) & 31) - 12,
    c: [
      0,
      ((mbs.filter[mb] >> 12) & 31) - 12,
      ((mbs.filter[mb] >> 17) & 31) - 12,
    ],
  });
  /** The macroblock with the luma sample at x and the frame's line y, and the sample's 4x4 block in it. */
  const find = (x, y) => {
    const mx = x >> 4;
    const pair = (y >> 5) * 2;
    let row;
    let yM;
    if (isField || (mbaff && mbType[pair * W + mx] & FIELD)) {
      row = pair + (y & 1);
      yM = (y >> 1) & 15;
    } else {
      row = y >> 4;
      yM = y & 15;
    }
    return { mb: row * W + mx, b4: (yM >> 2) * 4 + ((x & 15) >> 2) };
  };
  const pairOf = (mb) => (mb % W) + W * (Math.floor(mb / W) >> 1);
  const intra = (mb) => (mbType[mb] & INTRA) !== 0;
  const fieldMb = (mb) => isField || (mbType[mb] & FIELD) !== 0;
  const strength = (P, Q, vertical) => {
    const p = P.mb;
    const q = Q.mb;
    const mixed = mbaff && pairOf(p) !== pairOf(q) && fieldMb(p) !== fieldMb(q);
    if (p !== q) {
      if (!fieldMb(p) && !fieldMb(q) && (intra(p) || intra(q))) return 4;
      if ((mbaff || isField) && vertical && (intra(p) || intra(q))) return 4;
    }
    if (intra(p) || intra(q)) return 3;
    if ((mbs.coded[p * 3] >> P.b4) & 1) return 2;
    if ((mbs.coded[q * 3] >> Q.b4) & 1) return 2;
    if (mixed) return 1;
    const vectors = ({ mb, b4 }) => {
      const b8 = (b4 >> 3) * 2 + ((b4 & 3) >> 1);
      const list = [];
      for (let l = 0; l < 2; l++) {
        const ref = refPic[mb * 8 + l * 4 + b8];
        const at = mb * 64 + l * 32 + b4 * 2;
        if (ref >= 0) list.push({ ref, x: mv[at], y: mv[at + 1] });
      }
      return list;
    };
    const a = vectors(P);
    const b = vectors(Q);
    if (a.length !== b.length) return 1;
    const sorted = (l) =>
      l
        .map((v) => v.ref)
        .sort((m, n) => m - n)
        .join();
    if (sorted(a) !== sorted(b)) return 1;
    // In quarters of a luma sample of the frame.
    const scale = fieldMb(q) ? 2 : 1;
    const apart = (m, n) =>
      Math.abs(m.x - n.x) >= 4 || Math.abs(m.y - n.y) * scale >= 4;
    if (a.length === 1) return apart(a[0], b[0]) ? 1 : 0;
    if (a[0].ref !== a[1].ref) {
      const same = (v) => b.find((n) => n.ref === v.ref);
      return apart(a[0], same(a[0])) || apart(a[1], same(a[1])) ? 1 : 0;
    }
    return (apart(a[0], b[0]) || apart(a[1], b[1])) &&
      (apart(a[0], b[1]) || apart(a[1], b[0]))
      ? 1
      : 0;
  };
  const quantiser = (mb, plane) => {
    const qpY = mbs.qp[mb];
    if (plane === 0) return qpY;
    const i = clip3(-6 * (pic.bitDepthC - 8), 51, qpY + offsets(mb).c[plane]);
    return i < 30 ? i : QPC[i - 30];
  };
  const seen = [0, 0, 0, 0, 0];
  /** 8.7.1 and 8.7.2 for one sample: q0 at (x, y), the frame's line, of `plane`. `dy`: lines from a sample to the next across a horizontal edge. */
  const sample = (plane, x, y, vertical, dy) => {
    const subW = plane === 0 || chroma === 3 ? 1 : 2;
    const subH = plane === 0 || chroma !== 1 ? 1 : 2;
    const stride = plane === 0 ? pic.strideY : pic.strideC;
    const at = pic.planeAt[plane] + y * stride + x;
    const d = vertical ? 1 : dy * stride;
    // The luma sample in the same field; in progressive frames that's the same strength.
    const lx = x * subW;
    const ly = (y >> 1) * subH * 2 + (y & 1);
    const Q = find(lx, ly);
    const P = vertical ? find(lx - 1, ly) : find(lx, ly - dy);
    const bS = strength(P, Q, vertical);
    seen[bS]++;
    if (bS === 0) return;
    const { a: offA, b: offB } = offsets(Q.mb);
    const depth = plane === 0 ? pic.bitDepthY : pic.bitDepthC;
    const av = (quantiser(P.mb, plane) + quantiser(Q.mb, plane) + 1) >> 1;
    const indexA = clip3(0, 51, av + offA);
    const alpha = ALPHA[indexA] * (1 << (depth - 8));
    const beta = BETA[clip3(0, 51, av + offB)] * (1 << (depth - 8));
    const p = [1, 2, 3, 4].map((i) => px[at - i * d]);
    const q = [0, 1, 2, 3].map((i) => px[at + i * d]);
    if (!(
      Math.abs(p[0] - q[0]) < alpha &&
      Math.abs(p[1] - p[0]) < beta &&
      Math.abs(q[1] - q[0]) < beta
    ))
      return;
    const chromaStyle = plane !== 0 && chroma !== 3;
    const ap = Math.abs(p[2] - p[0]);
    const aq = Math.abs(q[2] - q[0]);
    const max = (1 << depth) - 1;
    if (bS < 4) {
      const tc0 = TC0[bS][indexA] * (1 << (depth - 8));
      const tc = chromaStyle
        ? tc0 + 1
        : tc0 + (ap < beta ? 1 : 0) + (aq < beta ? 1 : 0);
      const delta = clip3(
        -tc,
        tc,
        (((q[0] - p[0]) << 2) + (p[1] - q[1]) + 4) >> 3,
      );
      px[at - d] = clip3(0, max, p[0] + delta);
      px[at] = clip3(0, max, q[0] - delta);
      const m = (p[0] + q[0] + 1) >> 1;
      if (!chromaStyle && ap < beta)
        px[at - 2 * d] = p[1] + clip3(-tc0, tc0, (p[2] + m - (p[1] << 1)) >> 1);
      if (!chromaStyle && aq < beta)
        px[at + d] = q[1] + clip3(-tc0, tc0, (q[2] + m - (q[1] << 1)) >> 1);
      return;
    }
    const near = Math.abs(p[0] - q[0]) < (alpha >> 2) + 2;
    const side = (a, b, far, e) => {
      if (!chromaStyle && far < beta && near) {
        px[at + e] = (a[2] + 2 * a[1] + 2 * a[0] + 2 * b[0] + b[1] + 4) >> 3;
        const s = e < 0 ? -d : d;
        px[at + e + s] = (a[2] + a[1] + a[0] + b[0] + 2) >> 2;
        px[at + e + 2 * s] =
          (2 * a[3] + 3 * a[2] + a[1] + a[0] + b[0] + 4) >> 3;
      } else px[at + e] = (2 * a[1] + a[0] + b[1] + 2) >> 2;
    };
    side(p, q, ap, -d);
    side(q, p, aq, 0);
  };
  const count = isField ? (W * H) / 2 : W * H;
  for (let addr = 0; addr < count; addr++) {
    // 6.4.1: the row it's stored in, its first luma line.
    let mx = addr % W;
    let row = Math.floor(addr / W);
    if (mbaff) {
      mx = (addr >> 1) % W;
      row = Math.floor((addr >> 1) / W) * 2 + (addr & 1);
    } else if (isField) row = row * 2 + (structure === BOTTOM ? 1 : 0);
    const mb = row * W + mx;
    const field = fieldMb(mb);
    const dy = field ? 2 : 1;
    const yI = field ? (row >> 1) * 32 + (row & 1) : row * 16;
    const { idc } = offsets(mb);
    if (idc === 1) continue;
    const first = Math.floor(addr / (mbaff ? 2 : 1)) < W;
    const slice = mbs.slice[mb];
    const topPair = (row >> 1) * 2;
    let left = mx > 0;
    if (left && idc === 2)
      left = mbs.slice[mbaff ? topPair * W + mx - 1 : mb - 1] === slice;
    let top = mbaff ? !(first && (field || !(addr & 1))) : !first;
    if (top && idc === 2) {
      let above = mb - W;
      if (isField || (mbaff && field)) above = mb - 2 * W;
      top = mbs.slice[above] === slice;
    }
    const twice =
      mbaff &&
      !(addr & 1) &&
      !first &&
      !field &&
      (mbType[mb - 2 * W + W] & FIELD) !== 0;
    for (let plane = 0; plane < (chroma === 0 ? 1 : 3); plane++) {
      const subW = plane === 0 || chroma === 3 ? 1 : 2;
      const subH = plane === 0 || chroma !== 1 ? 1 : 2;
      const w = 16 / subW;
      const h = 16 / subH;
      const xP = (mx * 16) / subW;
      const yP = (yI + subH - 1) >> (subH - 1);
      const small = (mbType[mb] & T8X8) === 0;
      const whole = plane === 0 || chroma === 3;
      for (let x = 0; x < w; x += 4) {
        if (x === 0 ? !left : whole && !small && x % 8 !== 0) continue;
        for (let k = 0; k < h; k++) sample(plane, xP + x, yP + dy * k, true);
      }
      for (let y = 0; y < h; y += 4) {
        if (y === 0 ? !top : whole && !small && y % 8 !== 0) continue;
        for (let k = 0; k < w; k++) {
          if (y === 0 && twice) sample(plane, xP + k, yP, false, 2);
          else sample(plane, xP + k, yP + dy * y, false, dy);
        }
        if (y === 0 && twice)
          for (let k = 0; k < w; k++) sample(plane, xP + k, yP + 1, false, 2);
      }
    }
  }
  return seen;
}

// ---- Random pictures

function make(rnd, w, h, chroma, depthY, depthC, coding, intraOnly) {
  const sps = new Sps();
  sps.mbWidth = w;
  sps.mbHeight = h;
  sps.chroma = chroma;
  sps.bitDepthY = depthY;
  sps.bitDepthC = depthC;
  const pic = new Picture(sps);
  pic.coding = coding;
  const mbs = new MbInfo(w * h);
  const { px, mv, refPic, ref, mbType } = pic;
  // Samples: flat blocks with some noise, so that the thresholds are met and missed.
  for (let plane = 0; plane < (chroma === 0 ? 1 : 3); plane++) {
    const stride = plane === 0 ? pic.strideY : pic.strideC;
    const lines = plane === 0 ? pic.height : pic.heightC;
    const depth = plane === 0 ? depthY : depthC;
    const unit = 1 << (depth - 8);
    const max = (1 << depth) - 1;
    const step = 1 + rnd(40);
    const noise = 1 + rnd(8);
    const middle = [20, 128, 240][rnd(3)];
    const level = Array.from({ length: (stride >> 2) + 1 }, () => 0);
    for (let y = 0; y < lines; y++) {
      if ((y & 7) === 0)
        for (let i = 0; i < level.length; i++) level[i] = rnd(step);
      for (let x = 0; x < stride; x++)
        px[pic.planeAt[plane] + y * stride + x] = clip3(
          0,
          max,
          (middle + level[x >> 2]) * unit + rnd(noise * unit),
        );
    }
  }
  mv.fill(-12345);
  ref.fill(-1);
  refPic.fill(-1);
  const mbaff = coding === 2;
  const baseQp = 18 + rnd(30);
  let slice = 0;
  let filter = 0;
  const start = () => {
    slice++;
    const idc = [0, 0, 0, 2, 2, 1][rnd(6)];
    filter =
      idc |
      ((12 + 2 * (rnd(7) - 3)) << 2) |
      ((12 + 2 * (rnd(7) - 3)) << 7) |
      (rnd(25) << 12) |
      (rnd(25) << 17);
  };
  /** Motion of blocks x to x + bw, y to y + bh (4x4), by at most two references, of three pictures. */
  const motion = (mb, x, y, bw, bh, refs, structure) => {
    const v = [0, 1, 2, 3].map(() => rnd(3) * 2 - 2 + rnd(2));
    for (let l = 0; l < 2; l++)
      for (let j = y; j < y + bh; j++)
        for (let i = x; i < x + bw; i++) {
          const b4 = j * 4 + i;
          const b8 = (j >> 1) * 2 + (i >> 1);
          const id = refs[l];
          refPic[mb * 8 + l * 4 + b8] =
            id < 0 ? -1 : id * 4 + (structure[l] ?? 3);
          ref[mb * 8 + l * 4 + b8] = id < 0 ? -1 : id;
          if (id >= 0) {
            mv[mb * 64 + l * 32 + b4 * 2] = v[l * 2];
            mv[mb * 64 + l * 32 + b4 * 2 + 1] = v[l * 2 + 1];
          }
        }
  };
  const fill = (mb, field) => {
    let t = field ? FIELD : 0;
    mbs.slice[mb] = slice;
    mbs.filter[mb] = filter;
    mbs.qp[mb] = clip3(-6 * (depthY - 8), 51, baseQp + rnd(9) - 4);
    if (intraOnly || rnd(8) === 0) {
      t |= [1, 1 | T8X8, 2, 4][rnd(4)];
      if (t & 4) mbs.qp[mb] = 0;
      mbs.coded[mb * 3] = rnd(65536);
      mbType[mb] = t;
      return;
    }
    const someRefs = () =>
      [
        [1, -1],
        [-1, 1],
        [1, 1],
        [1, 2],
        [2, 1],
        [2, -1],
      ][rnd(20) < 12 ? rnd(2) * 2 : rnd(6)];
    const parity = () =>
      field ? [1 + (rnd(4) === 0 ? 1 : 0), 1 + rnd(2)] : [3, 3];
    const shape = [P16X16, P16X8, P8X16, P8X8][rnd(4)];
    const eight = rnd(3) === 0;
    t |= shape;
    if (eight) t |= T8X8;
    let coded = 0;
    if (rnd(2)) {
      if (eight)
        for (let b = 0; b < 4; b++)
          coded |= rnd(3) === 0 ? 0x33 << ((b >> 1) * 8 + (b & 1) * 2) : 0;
      else for (let b = 0; b < 16; b++) coded |= rnd(4) === 0 ? 1 << b : 0;
    }
    mbs.coded[mb * 3] = coded;
    if (shape === P16X16) motion(mb, 0, 0, 4, 4, someRefs(), parity());
    else if (shape === P16X8) {
      motion(mb, 0, 0, 4, 2, someRefs(), parity());
      motion(mb, 0, 2, 4, 2, someRefs(), parity());
    } else if (shape === P8X16) {
      motion(mb, 0, 0, 2, 4, someRefs(), parity());
      motion(mb, 2, 0, 2, 4, someRefs(), parity());
    } else
      for (let b = 0; b < 4; b++) {
        const x = (b & 1) * 2;
        const y = (b >> 1) * 2;
        const refs = someRefs();
        const p = parity();
        const sub = eight ? 0 : rnd(4);
        const bw = sub & 1 ? 1 : 2;
        const bh = sub & 2 ? 1 : 2;
        for (let j = 0; j < 2; j += bh)
          for (let i = 0; i < 2; i += bw)
            motion(mb, x + i, y + j, bw, bh, refs, p);
      }
    mbType[mb] = t;
  };
  const next = () => {
    if (slice === 0 || rnd(9) === 0) start();
  };
  if (mbaff) {
    for (let row = 0; row < h; row += 2)
      for (let x = 0; x < w; x++) {
        next();
        const field = rnd(2) === 1;
        fill(row * w + x, field);
        fill((row + 1) * w + x, field);
      }
  } else if (coding === 1) {
    for (let f = 0; f < 2; f++) {
      start();
      for (let row = f; row < h; row += 2)
        for (let x = 0; x < w; x++) {
          next();
          fill(row * w + x, true);
        }
    }
  } else
    for (let mb = 0; mb < w * h; mb++) {
      next();
      fill(mb, false);
    }
  return { pic, mbs };
}

function compare(name, coding) {
  test(name, () => {
    const total = [0, 0, 0, 0, 0];
    let changed = 0;
    for (let seed = 1; seed <= 160; seed++) {
      const rnd = random(seed * 7919 + coding);
      const chroma = seed & 3;
      const [depthY, depthC] = [
        [8, 8],
        [8, 8],
        [10, 10],
        [8, 10],
        [14, 9],
      ][seed % 5];
      const { pic, mbs } = make(
        rnd,
        1 + rnd(5),
        2 + 2 * rnd(3),
        chroma,
        depthY,
        depthC,
        coding,
        seed % 11 === 0,
      );
      const before = pic.px.slice();
      const run = pic.px instanceof Uint16Array ? deblock16 : deblock8;
      const structures = coding === 1 ? [TOP, BOTTOM] : [FRAME];
      for (const s of structures) run(pic, mbs, s);
      const mine = pic.px.slice();
      pic.px.set(before);
      for (const s of structures)
        model(pic, mbs, s, coding === 2).forEach((n, i) => (total[i] += n));
      for (let i = 0; i < mine.length; i++) {
        if (mine[i] !== before[i]) changed++;
        if (mine[i] !== pic.px[i])
          assert.fail(
            `seed ${seed}, chroma format ${chroma}, ${pic.mbWidth}x${pic.mbHeight}: sample ${i} of planes at ${pic.planeAt} is ${mine[i]}, was ${before[i]}, should be ${pic.px[i]}`,
          );
      }
    }
    assert.ok(changed > 100000, `${changed} samples changed`);
    for (const n of total) assert.ok(n > 1000, `strengths: ${total}`);
  });
}

compare("frames", 0);
compare("field pictures", 1);
compare("MBAFF frames", 2);
