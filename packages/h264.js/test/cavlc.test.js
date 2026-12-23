// The CAVLC parser: its tables, and macroblocks written by a writer that
// goes by the syntax tables (7.3.5) and 9.2 the other way round.
import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./dist.js";

const tables = await load("cavlc-tables.js");
const { readMacroblockCavlc } = await load("cavlc.js");
const { Context } = await load("context.js");
const { MbInfo } = await load("mbinfo.js");
const { findNeighbours, findNeighboursMbaff, findPairs } =
  await load("neighbours.js");
const { Picture } = await load("picture.js");
const { Sps } = await load("params.js");
const { ZIGZAG_4X4, FIELD_4X4, ZIGZAG_8X8, FIELD_8X8 } =
  await load("tables.js");

const split = (columns) => columns.map((c) => c.split(" "));
const COEFF_TOKEN = split(tables.COEFF_TOKEN);
const TOTAL_ZEROS = split(tables.TOTAL_ZEROS);
const DC420 = split(tables.TOTAL_ZEROS_DC420);
const DC422 = split(tables.TOTAL_ZEROS_DC422);
const RUN_BEFORE = split(tables.RUN_BEFORE);

/** The (TotalCoeff, TrailingOnes) of Table 9-5's rows. */
const TOKEN_ROWS = [];
for (let total = 0; total <= 16; total++)
  for (let ones = 0; ones <= Math.min(total, 3); ones++)
    TOKEN_ROWS.push([total, ones]);

/** A generator of numbers, the same each time (mulberry32). */
function random(seed) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (n) => Math.floor(next() * n);
}

// ---- The tables

test("the codes are prefix-free, and complete but for what's reserved", () => {
  /** `spare`: the prefixes the specification gives no meaning. */
  const check = (codes, count, spare, what) => {
    assert.equal(codes.length, count, what);
    const all = [...codes, ...spare];
    let sum = 0;
    for (const [i, a] of all.entries()) {
      assert.match(a, /^[01]+$/);
      sum += 2 ** -a.length;
      for (const [k, b] of all.entries())
        assert.ok(i === k || !b.startsWith(a), `${what}: ${a} and ${b}`);
    }
    // Prefix-free, and this is 1: every string of bits starts with one.
    assert.equal(sum, 1, what);
  };
  const zeros = (n) => "0".repeat(n);
  const spare = [
    [zeros(15)],
    [zeros(13)],
    [zeros(10)],
    ["000010", "000111"],
    [],
    [zeros(11), zeros(10) + "10", zeros(10) + "110"],
  ];
  const counts = [62, 62, 62, 62, 14, 30];
  for (let c = 0; c < 6; c++)
    check(COEFF_TOKEN[c], counts[c], spare[c], `coeff_token ${c}`);
  for (let i = 0; i < 15; i++)
    check(
      TOTAL_ZEROS[i],
      16 - i,
      i === 0 ? [zeros(9)] : [],
      `total_zeros ${i + 1}`,
    );
  for (let i = 0; i < 3; i++) check(DC420[i], 4 - i, [], `2x2 ${i + 1}`);
  for (let i = 0; i < 7; i++) check(DC422[i], 8 - i, [], `2x4 ${i + 1}`);
  for (let i = 0; i < 6; i++) check(RUN_BEFORE[i], i + 2, [], `run ${i + 1}`);
  check(RUN_BEFORE[6], 15, [zeros(11)], "run 7");
});

test("coded_block_pattern's mappings have every value once", () => {
  const { CBP_INTRA, CBP_INTER, CBP_INTRA_LUMA, CBP_INTER_LUMA } = tables;
  const upTo = (n) => Array.from({ length: n }, (_, i) => i);
  for (const [t, n] of [
    [CBP_INTRA, 48],
    [CBP_INTER, 48],
    [CBP_INTRA_LUMA, 16],
    [CBP_INTER_LUMA, 16],
  ])
    assert.deepEqual(
      [...t].sort((a, b) => a - b),
      upTo(n),
    );
  // Without its chroma part, (a) has (b)'s values in (b)'s order where chroma is 0.
  assert.deepEqual(
    [...CBP_INTER].filter((v) => v < 16),
    [...CBP_INTER_LUMA],
  );
});

test("the lookup tables find each code whatever follows it", () => {
  const tokens = new Uint16Array(768);
  const zeros = new Uint8Array(1792);
  tables.fillTokens(tokens);
  tables.fillZeros(zeros);
  const start = (w) => Math.min(15, Math.clz32(w << 16));
  const after = (w, n) => (((w << 16) << (start(w) + 1)) >>> 0) >>> (32 - n);
  for (let w = 0; w < 0x10000; w++) {
    const text = w.toString(2).padStart(16, "0");
    for (let c = 0; c < 6; c++) {
      const i = COEFF_TOKEN[c].findIndex((code) => text.startsWith(code));
      const want =
        i < 0
          ? 0
          : (COEFF_TOKEN[c][i].length << 8) |
            (TOKEN_ROWS[i][0] << 2) |
            TOKEN_ROWS[i][1];
      const at = c === 3 ? w >> 10 : start(w) * 8 + after(w, 3);
      if (tokens[c * 128 + at] !== want) assert.fail(`${c}: ${text}`);
    }
    if ((w & 15) !== 0) continue;
    for (const [kind, columns] of [
      [0, TOTAL_ZEROS],
      [16, DC420],
      [20, DC422],
    ])
      for (let t = 0; t < columns.length; t++) {
        const i = columns[t].findIndex((code) => text.startsWith(code));
        const want = i < 0 ? 0 : (columns[t][i].length << 4) | i;
        const at = (kind + t + 1) * 64 + start(w) * 4 + after(w, 2);
        if (zeros[at] !== want) assert.fail(`${kind} ${t + 1}: ${text}`);
      }
  }
});

// ---- Writing

class Writer {
  text = [];
  length = 0;
  put(s) {
    this.text.push(s);
    this.length += s.length;
  }
  u(v, n) {
    if (n > 0) this.put(v.toString(2).padStart(n, "0"));
  }
  ue(v) {
    const s = (v + 1).toString(2);
    this.put("0".repeat(s.length - 1) + s);
  }
  se(v) {
    this.ue(v > 0 ? 2 * v - 1 : -2 * v);
  }
  te(v, max) {
    if (max > 1) this.ue(v);
    else this.u(1 - v, 1);
  }
  /** The bytes, and 64 zeros after them. */
  bytes() {
    const s = this.text.join("");
    const out = new Uint8Array(((s.length + 7) >> 3) + 64);
    for (let i = 0; i < s.length; i++)
      if (s[i] === "1") out[i >> 3] |= 0x80 >> (i & 7);
    return out;
  }
}

/** level_prefix and level_suffix for levelCode (7.3.5.3.2, solved for them). */
function writeLevelCode(w, code, suffixLength) {
  const escape = (rest) => {
    let prefix = 15;
    while (rest + 4096 >= 2 ** (prefix - 2)) prefix++;
    w.put("0".repeat(prefix) + "1");
    w.u(rest + 4096 - 2 ** (prefix - 3), prefix - 3);
  };
  if (suffixLength === 0) {
    if (code < 14) w.put("0".repeat(code) + "1");
    else if (code < 30) {
      w.put("0".repeat(14) + "1");
      w.u(code - 14, 4);
    } else escape(code - 30);
  } else if (code < 15 << suffixLength) {
    w.put("0".repeat(code >> suffixLength) + "1");
    w.u(code & ((1 << suffixLength) - 1), suffixLength);
  } else escape(code - (15 << suffixLength));
}

/** residual_block_cavlc( ) of the list `levels`; `column` of Table 9-5. */
function writeBlock(w, levels, column) {
  const most = levels.length;
  const at = [];
  for (let i = most - 1; i >= 0; i--) if (levels[i] !== 0) at.push(i);
  const total = at.length;
  let ones = 0;
  while (ones < 3 && ones < total && Math.abs(levels[at[ones]]) === 1) ones++;
  w.put(
    COEFF_TOKEN[column][
      TOKEN_ROWS.findIndex((r) => r[0] === total && r[1] === ones)
    ],
  );
  if (total === 0) return 0;
  for (let i = 0; i < ones; i++) w.u(levels[at[i]] < 0 ? 1 : 0, 1);
  let suffixLength = total > 10 && ones < 3 ? 1 : 0;
  for (let i = ones; i < total; i++) {
    const v = levels[at[i]];
    let code = v > 0 ? 2 * v - 2 : -2 * v - 1;
    if (i === ones && ones < 3) code -= 2;
    writeLevelCode(w, code, suffixLength);
    if (suffixLength === 0) suffixLength = 1;
    if (Math.abs(v) > 3 << (suffixLength - 1) && suffixLength < 6)
      suffixLength++;
  }
  let left = at[0] + 1 - total;
  if (total < most)
    w.put(
      (most === 4 ? DC420 : most === 8 ? DC422 : TOTAL_ZEROS)[total - 1][left],
    );
  for (let i = 0; i < total - 1 && left > 0; i++) {
    const run = at[i] - at[i + 1] - 1;
    w.put(RUN_BEFORE[Math.min(left, 7) - 1][run]);
    left -= run;
  }
  return total;
}

// ---- Macroblocks

const FIELD = 0x1000;
const T8X8 = 0x800;
const I_PCM = 4;

/** Where the sample (xN, yN), just outside the macroblock, is: [mb, xW, yM] (6.4.12), or null. The blocks are w by h samples. */
function locate(ctx, xN, yN, w, h) {
  const W = ctx.mbWidth;
  const slice = (mb) => (ctx.mbs.slice[mb] === ctx.slice ? mb : null);
  const xW = (xN + w) % w;
  if (!ctx.mbaff) {
    if (xN < 0) {
      const mb = ctx.mbX > 0 ? slice(ctx.mb - 1) : null;
      return mb === null ? null : [mb, xW, yN];
    }
    const mb = ctx.mbRow > 0 ? slice(ctx.mb - W) : null;
    return mb === null ? null : [mb, xW, yN + h];
  }
  const bottom = ctx.mbRow & 1;
  const top = ctx.mb - bottom * W;
  const isField = (mb) => (ctx.pic.mbType[mb] & FIELD) !== 0;
  if (xN < 0) {
    const a = ctx.mbX > 0 ? slice(top - 1) : null;
    if (a === null) return null;
    if (isField(a) === (ctx.field === 1)) return [a + bottom * W, xW, yN];
    if (ctx.field === 0)
      return [a + (yN % 2) * W, xW, (yN + (bottom ? h : 0)) >> 1];
    const y = 2 * yN + bottom;
    return y < h ? [a, xW, y] : [a + W, xW, y - h];
  }
  if (ctx.field === 0 && bottom) return [top, xW, yN + h];
  const b = ctx.mbRow > 1 ? slice(top - 2 * W) : null;
  if (b === null) return null;
  if (ctx.field === 0 || bottom || !isField(b)) return [b + W, xW, h - 1];
  return [b, xW, h - 1];
}

const FIRST = [0, 2, 8, 10];
const B4 = [0, 1, 4, 5, 2, 3, 6, 7, 8, 9, 12, 13, 10, 11, 14, 15];
/** Table 7-14: [shape, prediction of each partition] of B types 1 to 21; shapes 0 16x16, 1 16x8, 2 8x16. */
const B_TYPES = [
  [0, 1],
  [0, 2],
  [0, 3],
  ...[
    [1, 1],
    [2, 2],
    [1, 2],
    [2, 1],
    [1, 3],
    [2, 3],
    [3, 1],
    [3, 2],
    [3, 3],
  ].flatMap(([p, q]) => [
    [1, p, q],
    [2, p, q],
  ]),
];
/** Table 7-18, from 1 on: [prediction, shape]. */
const B_SUBS = [
  [1, 0],
  [2, 0],
  [3, 0],
  [1, 1],
  [1, 2],
  [2, 1],
  [2, 2],
  [3, 1],
  [3, 2],
  [1, 3],
  [2, 3],
  [3, 3],
];
/** The places (b4) of a sub-macroblock's partitions, by shape. */
const PARTS = [[0], [0, 4], [0, 1], [0, 1, 4, 5]];

/** Writes and reads pictures of random macroblocks. */
function run(seed, { slice, chroma, mbaff, t8, refs, depth, big }) {
  const rnd = random(seed);
  const W = 3;
  const H = 4;
  const sps = new Sps();
  sps.mbWidth = W;
  sps.mbHeight = H;
  sps.chroma = chroma;
  sps.bitDepthY = sps.bitDepthC = depth;
  sps.direct8x8Inference = rnd(2) === 1;
  const ctx = new Context();
  ctx.sps = sps;
  ctx.pic = new Picture(sps);
  ctx.mbs = new MbInfo(W * H);
  ctx.mbWidth = W;
  ctx.mbCount = W * H;
  ctx.mbaff = mbaff;
  ctx.chroma = chroma;
  ctx.chromaBlocks = [0, 4, 8, 16][chroma];
  ctx.qpBdOffsetY = ctx.qpBdOffsetC = 6 * (depth - 8);
  ctx.sliceType = slice;
  ctx.pps.transform8x8 = t8;
  ctx.pps.dequant4 = new Int32Array(8752).map((_, i) => 1 + rnd(300));
  ctx.pps.dequant8 = new Int32Array(35008).map((_, i) => 1 + rnd(300));
  ctx.qp = 26;
  /** The total_coeff of each block: "mb plane x y". */
  const totals = new Map();
  const pcms = new Set();

  const macroblock = (mb) => {
    const w = new Writer();
    w.u(0, rnd(8));
    const start = w.length;
    const refLimit = refs << (mbaff ? ctx.field : 0);
    ctx.refLimit0 = slice === 2 ? 0 : refLimit;
    ctx.refLimit1 = slice === 1 ? refLimit : 0;
    const want = {
      cbp: 0,
      chromaMode: 0,
      coeffs: new Int32Array(768),
      dc: new Int32Array(48),
      coded: [0, 0, 0],
      codedDc: 0,
      ref: new Array(8).fill(-1),
      mvd: new Map(),
    };
    const base = slice === 0 ? 5 : slice === 1 ? 23 : 0;
    const finish = () => {
      const data = w.bytes();
      ctx.rbsp = data;
      ctx.bits[0] = start;
      ctx.bits[1] = w.length;
      assert.equal(readMacroblockCavlc(ctx), 0);
      assert.equal(ctx.bits[0], w.length, "all of it is read");
      assert.equal(ctx.type, want.type, "type");
      assert.equal(ctx.cbp, want.cbp, "cbp");
      assert.equal(ctx.chromaMode, want.chromaMode);
      assert.deepEqual(ctx.coeffs, want.coeffs);
      assert.deepEqual(ctx.dc, want.dc);
      const { coded, codedDc } = ctx.mbs;
      assert.deepEqual([...coded.subarray(mb * 3, mb * 3 + 3)], want.coded);
      assert.equal(codedDc[mb], want.codedDc);
      if (slice !== 2)
        assert.deepEqual(
          [...ctx.pic.ref.subarray(mb * 8, mb * 8 + 8)],
          want.ref,
        );
      for (const [at, v] of want.mvd) assert.equal(ctx.mvd[at], v, "mvd");
      ctx.pic.mbType[mb] = ctx.type;
      ctx.coeffs.fill(0);
      ctx.dc.fill(0);
    };
    const kind = slice === 2 ? rnd(8) : rnd(20);
    const intra = kind < 8;

    if (kind === 0) {
      // I_PCM
      w.ue(base + 25);
      while (w.length % 8 !== 0) w.u(0, 1);
      const count = ctx.chromaBlocks * 16;
      for (const [at, n] of [
        [0, 256],
        [256, count],
        [512, count],
      ])
        for (let i = 0; i < n; i++) {
          want.coeffs[at + i] = rnd(1 << depth);
          w.u(want.coeffs[at + i], depth);
        }
      want.type = I_PCM | ctx.fieldBit;
      want.cbp = 0x2f;
      want.coded = [0xffff, 0xffff, 0xffff];
      want.codedDc = 7;
      pcms.add(mb);
      finish();
      return;
    }

    const colour = chroma === 1 || chroma === 2;
    let i16 = false;
    let whole = true;
    let checkModes = null;
    let checkSubs = null;
    const cbpLuma = () => (rnd(3) === 0 ? 0 : rnd(16));
    want.cbp = cbpLuma() | (colour ? rnd(3) << 4 : 0);
    if (intra) {
      i16 = kind < 4;
      if (i16) {
        const mode = rnd(4);
        want.cbp = (rnd(2) * 15) | (colour ? rnd(3) << 4 : 0);
        w.ue(base + 1 + mode + 4 * (want.cbp >> 4) + (want.cbp & 15 ? 12 : 0));
        want.type = 2;
        checkModes = () => assert.equal(ctx.i16Mode, mode);
      } else {
        w.ue(base);
        want.type = 1;
        if (t8) {
          const flag = rnd(2);
          w.u(flag, 1);
          if (flag) want.type |= T8X8;
        }
        const modes = [];
        for (let i = 0; i < (want.type & T8X8 ? 4 : 16); i++) {
          const rem = rnd(9) - 1;
          modes.push(rem);
          if (rem < 0) w.u(1, 1);
          else w.u(rem, 4);
        }
        checkModes = () =>
          assert.deepEqual([...ctx.remMode.subarray(0, modes.length)], modes);
      }
      if (colour) {
        want.chromaMode = rnd(4);
        w.ue(want.chromaMode);
      }
    } else {
      /** [the first b8, those it covers, prediction, shape] of each partition. */
      let parts = [];
      let ref0 = false;
      const pred = [4, 4, 4, 4];
      const shape = [0, 0, 0, 0];
      const covers = [
        [[0, 1, 2, 3]],
        [
          [0, 1],
          [2, 3],
        ],
        [
          [0, 2],
          [1, 3],
        ],
      ];
      if (kind === 8 && slice === 1) {
        w.ue(0);
        want.type = 0x80 | 0x200;
        whole = sps.direct8x8Inference;
      } else if (kind < 14) {
        want.type = 0x80;
        if (slice === 1) w.ue(22);
        else {
          ref0 = rnd(3) === 0;
          w.ue(ref0 ? 4 : 3);
          if (ref0) want.type |= 0x400;
        }
        for (let b8 = 0; b8 < 4; b8++) {
          const t = rnd(rnd(2) === 0 ? 1 + slice * 3 : slice === 1 ? 13 : 4);
          w.ue(t);
          if (slice === 1 && t === 0) {
            if (!sps.direct8x8Inference) whole = false;
            continue;
          }
          [pred[b8], shape[b8]] = slice === 1 ? B_SUBS[t - 1] : [1, t];
          if (shape[b8] !== 0) whole = false;
          parts.push([b8, [b8], pred[b8], shape[b8]]);
        }
      } else {
        const t = rnd(slice === 1 ? 21 : 3);
        w.ue(slice === 1 ? t + 1 : t);
        const [s, ...p] = slice === 1 ? B_TYPES[t] : [t, 1, 1];
        want.type = 0x10 << s;
        parts = covers[s].map((c, i) => [c[0], c, p[i], 0]);
        for (const [, c, q] of parts) for (const b8 of c) pred[b8] = q;
      }
      if (slice === 1) want.type |= 0x2000;
      for (const list of [0, 1])
        for (const [, cover, p] of parts) {
          if ((p & (1 << list)) === 0) continue;
          let r = 0;
          if (refLimit > 1 && !ref0) {
            r = rnd(refLimit);
            w.te(r, refLimit - 1);
          }
          for (const b8 of cover) want.ref[list * 4 + b8] = r;
        }
      for (const list of [0, 1])
        for (const [b8, , p, s] of parts) {
          if ((p & (1 << list)) === 0) continue;
          for (const at of PARTS[s])
            for (const c of [0, 1]) {
              const range = [1, 4, 100, 32768][rnd(4)];
              const v = rnd(2 * range) - range;
              w.se(v);
              want.mvd.set(list * 32 + (FIRST[b8] + at) * 2 + c, v);
            }
        }
      checkSubs = () => {
        assert.deepEqual([...ctx.subPred], pred);
        // (Direct ones' shapes are for deriveMotion to say.)
        for (let b8 = 0; b8 < 4; b8++)
          if (pred[b8] !== 4) assert.equal(ctx.subShape[b8], shape[b8]);
      };
    }
    want.type |= ctx.fieldBit;
    if (!i16) {
      const map = colour
        ? intra
          ? tables.CBP_INTRA
          : tables.CBP_INTER
        : intra
          ? tables.CBP_INTRA_LUMA
          : tables.CBP_INTER_LUMA;
      w.ue(map.indexOf(want.cbp));
      if (!intra && want.cbp & 15 && whole && t8) {
        const flag = rnd(2);
        w.u(flag, 1);
        if (flag) want.type |= T8X8;
      }
    }

    if (want.cbp !== 0 || i16) {
      const delta = rnd(52) - 26;
      const from = ctx.qp;
      w.se(delta);
      const bd = ctx.qpBdOffsetY;
      const qp = ((from + delta + 52 + 2 * bd) % (52 + bd)) - bd;
      /** The coefficients' scaling can be looked up only once it's read. */
      const later = [];
      const block = (most, plane, x, y, w4, h4, place) => {
        let column;
        if (x < 0) column = most === 4 ? 4 : 5;
        else {
          const near = (dx, dy) => {
            const xN = x * 4 + dx;
            const yN = y * 4 + dy;
            const at =
              xN >= 0 && yN >= 0
                ? [mb, xN, yN]
                : locate(ctx, xN, yN, w4 * 4, h4 * 4);
            if (at === null) return null;
            if (pcms.has(at[0])) return 16;
            return (
              totals.get(`${at[0]} ${plane} ${at[1] >> 2} ${at[2] >> 2}`) ?? 0
            );
          };
          const a = near(-1, 0);
          const b = near(0, -1);
          const n = a === null ? (b ?? 0) : b === null ? a : (a + b + 1) >> 1;
          column = n < 2 ? 0 : n < 4 ? 1 : n < 8 ? 2 : 3;
        }
        const levels = new Array(most).fill(0);
        const density = [0, 1, 3, 8, 10][rnd(5)];
        const size = [1, 3, 40, big][rnd(4)];
        for (let i = 0; i < most; i++)
          if (rnd(10) < density)
            levels[i] = (1 + rnd(rnd(2) ? 1 : size)) * (rnd(2) ? 1 : -1);
        const total = writeBlock(w, levels, column);
        for (const [k, v] of levels.entries()) if (v !== 0) place(k, v);
        return total;
      };
      const scan4 = ctx.field ? FIELD_4X4 : ZIGZAG_4X4;
      const scan8 = ctx.field ? FIELD_8X8 : ZIGZAG_8X8;
      const scaled = (plane, at, p, v) =>
        later.push(() => {
          want.coeffs[at + p] =
            (Math.imul(v, ctx.pps.dequant4[ctx.dq4At[plane] + p]) + 8) >> 4;
        });
      const luma = (plane) => {
        if (i16) {
          const total = block(16, plane, 0, 0, 4, 4, (k, v) => {
            want.dc[plane * 16 + scan4[k]] = v;
          });
          if (total > 0) want.codedDc |= 1 << plane;
        }
        for (let blk = 0; blk < 16; blk++) {
          const b8 = blk >> 2;
          if (((want.cbp >> b8) & 1) === 0) continue;
          const b4 = B4[blk];
          const at = plane * 256 + blk * 16;
          const total = block(
            i16 ? 15 : 16,
            plane,
            b4 & 3,
            b4 >> 2,
            4,
            4,
            (k, v) => {
              if (want.type & T8X8) {
                const p = scan8[4 * k + (blk & 3)];
                later.push(() => {
                  const scale = ctx.pps.dequant8[ctx.dq8At[plane] + p];
                  want.coeffs[plane * 256 + b8 * 64 + p] =
                    (Math.imul(v, scale) + 32) >> 6;
                });
              } else scaled(plane, at, scan4[i16 ? k + 1 : k], v);
            },
          );
          totals.set(`${mb} ${plane} ${b4 & 3} ${b4 >> 2}`, total);
          if (total > 0)
            want.coded[plane] |= want.type & T8X8 ? 0x33 << FIRST[b8] : 1 << b4;
        }
      };
      luma(0);
      if (chroma === 3) {
        luma(1);
        luma(2);
      } else if (colour) {
        const n = ctx.chromaBlocks;
        if (want.cbp >> 4)
          for (const plane of [1, 2]) {
            const total = block(n, plane, -1, 0, 0, 0, (k, v) => {
              want.dc[plane * 16 + k] = v;
            });
            if (total > 0) want.codedDc |= 1 << plane;
          }
        if (want.cbp >> 4 === 2)
          for (const plane of [1, 2])
            for (let i = 0; i < n; i++) {
              const at = plane * 256 + i * 16;
              const total = block(15, plane, i & 1, i >> 1, 2, n >> 1, (k, v) =>
                scaled(plane, at, scan4[k + 1], v),
              );
              totals.set(`${mb} ${plane} ${i & 1} ${i >> 1}`, total);
              if (total > 0) want.coded[plane] |= 1 << i;
            }
      }
      // What the coefficients are scaled by depends on QP: work it out as the parser will.
      const { quant } = run;
      const type = ctx.type;
      ctx.type = want.type;
      quant(ctx, delta);
      for (const f of later) f();
      assert.equal(ctx.qp, qp);
      ctx.type = type;
      ctx.qp = from;
      finish();
      assert.equal(ctx.qp, qp);
    } else finish();
    checkModes?.();
    checkSubs?.();
  };

  const rows = mbaff ? H / 2 : H;
  for (let row = 0; row < rows; row++)
    for (let x = 0; x < W; x++) {
      if (rnd(8) === 0) ctx.slice++;
      const field = mbaff ? rnd(2) : 0;
      for (let second = 0; second < (mbaff ? 2 : 1); second++) {
        ctx.mbX = x;
        ctx.mbRow = mbaff ? row * 2 + second : row;
        const mb = (ctx.mb = ctx.mbRow * W + x);
        ctx.field = field;
        ctx.fieldBit = field ? FIELD : 0;
        ctx.setScans();
        ctx.mbs.slice[mb] = ctx.slice;
        ctx.pic.mbType[mb] = ctx.fieldBit;
        if (mbaff) {
          findPairs(ctx);
          findNeighboursMbaff(ctx);
        } else findNeighbours(ctx);
        // As the loop (macroblock.ts) does.
        ctx.cbp = ctx.chromaMode = 0;
        ctx.mbs.codedDc[mb] = 0;
        ctx.mbs.coded.fill(0, mb * 3, mb * 3 + 3);
        ctx.mbs.totalCoeff.fill(0, mb * 48, mb * 48 + 48);
        ctx.pic.ref.fill(-1, mb * 8, mb * 8 + 8);
        macroblock(mb);
      }
    }
}
run.quant = (await load("quant.js")).addQpDelta;

test("random macroblocks are read as they were written", () => {
  let seed = 1;
  for (let round = 0; round < 12; round++)
    for (const slice of [0, 1, 2])
      for (const chroma of [0, 1, 2, 3])
        for (const mbaff of [false, true])
          for (const t8 of [false, true])
            run(seed++, {
              slice,
              chroma,
              mbaff,
              t8,
              refs: 1 + (seed % 5),
              depth: [8, 8, 10, 14][round % 4],
              big: [2000, 70000, 70000, 1000000][round % 4],
            });
});

// ---- Damage

test("damaged data ends in an error or a macroblock, within the data and its zeros", () => {
  const rnd = random(99);
  const sps = new Sps();
  sps.mbWidth = sps.mbHeight = 2;
  const seen = new Set();
  for (let i = 0; i < 60000; i++) {
    const ctx = new Context();
    ctx.sps = sps;
    ctx.pic = pic(sps);
    ctx.mbs = info;
    ctx.mbs.slice.fill(-1);
    ctx.mbWidth = 2;
    ctx.sliceType = i % 3;
    ctx.pps.transform8x8 = true;
    ctx.pps.dequant4 = D4;
    ctx.pps.dequant8 = D8;
    ctx.refLimit0 = ctx.refLimit1 = 1 + rnd(4);
    findNeighbours(ctx);
    const n = 1 + rnd(200);
    const data = new Uint8Array(n + 64);
    // Few ones make long codes.
    const ones = rnd(3);
    for (let k = 0; k < n; k++)
      data[k] =
        ones === 0 ? rnd(256) : ones === 1 ? rnd(256) & rnd(256) : 1 << rnd(12);
    ctx.rbsp = data;
    ctx.bits[0] = rnd(8);
    ctx.bits[1] = n * 8;
    const damage = readMacroblockCavlc(ctx);
    assert.ok(damage <= 0 && damage >= -12);
    seen.add(damage);
    // One block, or the syntax before the residual, may go past the end.
    assert.ok(
      ctx.bits[0] <= ctx.bits[1] + 64 * 8,
      `${ctx.bits[0]} of ${n * 8}`,
    );
    assert.ok(ctx.cbp < 48);
    for (const r of ctx.pic.ref) assert.ok(r >= -1 && r < 4);
  }
  // Each kind of damage there is here was met.
  for (const code of [0, -1, -2, -3, -4, -5, -6, -7, -8])
    assert.ok(seen.has(code), `${code}`);
});

const info = new MbInfo(4);
const D4 = new Int32Array(8752).fill(16);
const D8 = new Int32Array(35008).fill(64);
let shared = null;
/** One picture for all: they're big. */
function pic(sps) {
  shared ??= new Picture(sps);
  shared.ref.fill(-1);
  return shared;
}
