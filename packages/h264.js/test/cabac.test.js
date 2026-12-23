// The macroblock layer in CABAC by itself: against a reader that does what
// the specification says a bit and a bin at a time, on random data. (Which
// neighbours contexts go by, the videos show: a wrong one loses the rest
// of the slice.)
import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./dist.js";

const cabac = await load("cabac.js");
const T = await load("cabac-tables.js");
const { Context } = await load("context.js");
const { MbInfo } = await load("mbinfo.js");
const { Picture } = await load("picture.js");
const { Sps, Pps } = await load("params.js");
const { FIELD_4X4, FIELD_8X8, ZIGZAG_4X4, ZIGZAG_8X8 } =
  await load("tables.js");

const TABLES = [T.CONTEXTS_I, T.CONTEXTS_0, T.CONTEXTS_1, T.CONTEXTS_2];

let seed = 1;
/** A random integer below `n`. */
function random(n) {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return Math.floor(((seed >>> 4) / 2 ** 28) * n);
}

test("the contexts of Cb's and Cr's blocks start as luma's do", () => {
  // [luma's first, a copy's first, how many], as Tables 9-34 and 9-40 have
  // them. The specification prints each copy again, so a misread number
  // would show here.
  const copies = [
    ...[460, 472].map((c) => [85, c, 12]),
    ...[1016, 1020].map((c) => [1012, c, 4]),
    ...[484, 528].map((c) => [105, c, 44]),
    ...[572, 616].map((c) => [166, c, 44]),
    ...[776, 820].map((c) => [277, c, 44]),
    ...[864, 908].map((c) => [338, c, 44]),
    ...[952, 982].map((c) => [227, c, 30]),
    ...[660, 718].map((c) => [402, c, 15]),
    ...[675, 733].map((c) => [436, c, 15]),
    ...[690, 748].map((c) => [417, c, 9]),
    ...[699, 757].map((c) => [451, c, 9]),
    ...[708, 766].map((c) => [426, c, 10]),
  ];
  for (const table of TABLES) {
    assert.equal(table.length, 2048);
    for (const [from, to, count] of copies)
      assert.deepEqual(
        table.slice(to * 2, (to + count) * 2),
        table.slice(from * 2, (from + count) * 2),
      );
  }
});

// ---- The specification's reader

/** The first of the four numbers for each pStateIdx in Table 9-44, and so on. */
const RANGE_LPS = [
  "128 128 128 123 116 111 105 100 95 90 85 81 77 73 69 66 62 59 56 53 51 48 46 43 41 39 37 35 33 32 30 29 27 26 24 23 22 21 20 19 18 17 16 15 14 14 13 12 12 11 11 10 10 9 9 8 8 7 7 7 6 6 6 2",
  "176 167 158 150 142 135 128 122 116 110 104 99 94 89 85 80 76 72 69 65 62 59 56 53 50 48 45 43 41 39 37 35 33 31 30 28 27 26 24 23 22 21 20 19 18 17 16 15 14 14 13 12 12 11 11 10 9 9 9 8 8 7 7 2",
  "208 197 187 178 169 160 152 144 137 130 123 117 111 105 100 95 90 86 81 77 73 69 66 63 59 56 54 51 48 46 43 41 39 37 35 33 32 30 29 27 26 25 23 22 21 20 19 18 17 16 15 15 14 13 12 12 11 11 10 10 9 9 8 2",
  "240 227 216 205 195 185 175 166 158 150 142 135 128 122 116 110 104 99 94 89 85 80 76 72 69 65 62 59 56 53 50 48 45 43 41 39 37 35 33 31 30 28 27 25 24 23 22 21 20 19 18 17 16 15 14 14 13 12 12 11 11 10 9 2",
].map((s) => s.split(" ").map(Number));
const NEXT_LPS =
  "0 0 1 2 2 4 4 5 6 7 8 9 9 11 11 12 13 13 15 15 16 16 18 18 19 19 21 21 22 22 23 24 24 25 26 26 27 27 28 29 29 30 30 30 31 32 32 33 33 33 34 34 35 35 35 36 36 36 37 37 37 38 38 63"
    .split(" ")
    .map(Number);

/** 9.3.1 and 9.3.3.2, word by word. */
class Reader {
  constructor(data, bit, table, qp) {
    this.data = data;
    this.contexts = Array.from({ length: 1024 }, (_, i) => {
      const pre = Math.min(
        126,
        Math.max(1, ((table[i * 2] * qp) >> 4) + table[i * 2 + 1]),
      );
      return pre <= 63
        ? { state: 63 - pre, mps: 0 }
        : { state: pre - 64, mps: 1 };
    });
    this.start(bit);
  }
  start(bit) {
    this.bit = bit;
    this.range = 510;
    this.offset = this.bits(9);
  }
  bits(n) {
    let v = 0;
    for (; n > 0; n--, this.bit++)
      v =
        v * 2 + (((this.data[this.bit >> 3] ?? 0) >> (7 - (this.bit & 7))) & 1);
    return v;
  }
  renorm() {
    while (this.range < 256) {
      this.range *= 2;
      this.offset = this.offset * 2 + this.bits(1);
    }
  }
  bin(ctxIdx) {
    const c = this.contexts[ctxIdx];
    const lps = RANGE_LPS[(this.range >> 6) & 3][c.state];
    this.range -= lps;
    let v = c.mps;
    if (this.offset >= this.range) {
      v = 1 - v;
      this.offset -= this.range;
      this.range = lps;
      if (c.state === 0) c.mps = 1 - c.mps;
      c.state = NEXT_LPS[c.state];
    } else if (c.state < 62) c.state++;
    this.renorm();
    return v;
  }
  bypass() {
    this.offset = this.offset * 2 + this.bits(1);
    if (this.offset < this.range) return 0;
    this.offset -= this.range;
    return 1;
  }
  terminate() {
    this.range -= 2;
    if (this.offset >= this.range) return 1;
    this.renorm();
    return 0;
  }
}

/** mb_type in I slices (Table 9-36), its contexts by Tables 9-39 and 9-41. */
function readIntraType(r) {
  if (r.bin(3) === 0) return 0;
  if (r.terminate()) return 25;
  const luma = r.bin(3 + 3);
  const chroma = r.bin(3 + 4) ? 1 + r.bin(3 + 5) : 0;
  const mode = r.bin(3 + 6) * 2 + r.bin(3 + 7);
  return 1 + mode + 4 * chroma + 12 * luma;
}

const OFFSETS = {
  coded: [85, 89, 93, 97, 101, 1012, 460, 464, 468, 1016, 472, 476, 480, 1020],
  significant: [
    [105, 120, 134, 149, 152, 402, 484, 499, 513, 660, 528, 543, 557, 718],
    [277, 292, 306, 321, 324, 436, 776, 791, 805, 675, 820, 835, 849, 733],
  ],
  last: [
    [166, 181, 195, 210, 213, 417, 572, 587, 601, 690, 616, 631, 645, 748],
    [338, 353, 367, 382, 385, 451, 864, 879, 893, 699, 908, 923, 937, 757],
  ],
  level: [
    227, 237, 247, 257, 266, 426, 952, 962, 972, 708, 982, 992, 1002, 766,
  ],
};
const MAP_FRAME =
  "0 1 2 3 4 5 5 4 4 3 3 4 4 4 5 5 4 4 4 4 3 3 6 7 7 7 8 9 10 9 8 7 7 6 11 12 13 11 6 7 8 9 14 10 9 8 6 11 12 13 11 6 9 14 10 9 11 12 13 11 14 10 12".split(
    " ",
  );
const MAP_FIELD =
  "0 1 1 2 2 3 3 4 5 6 7 7 7 8 4 5 6 9 10 10 8 11 12 11 9 9 10 10 8 11 12 11 9 9 10 10 8 11 12 11 9 9 10 10 8 13 13 9 9 10 10 8 13 13 9 9 10 10 14 14 14 14 14".split(
    " ",
  );
const MAP_LAST =
  "0 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 2 2 2 2 2 2 2 2 2 2 2 2 2 2 2 2 3 3 3 3 3 3 3 3 4 4 4 4 4 4 4 4 5 5 5 5 6 6 6 6 7 7 7 7 8 8 8".split(
    " ",
  );

/** residual_block_cabac( ) after coded_block_flag: the list of levels; null if one's too long. */
function readLevels(r, cat, field, count) {
  const levels = new Array(count).fill(0);
  const inc = (map, i) =>
    count === 64
      ? Number(map[i])
      : cat === 3
        ? Math.min(Math.floor(i / (count / 4)), 2)
        : i;
  const found = [];
  let i = 0;
  for (; i < count - 1; i++) {
    const map = field ? MAP_FIELD : MAP_FRAME;
    if (!r.bin(OFFSETS.significant[field][cat] + inc(map, i))) continue;
    found.push(i);
    if (r.bin(OFFSETS.last[field][cat] + inc(MAP_LAST, i))) break;
  }
  if (i === count - 1) found.push(i);
  let ones = 0;
  let greater = 0;
  for (const at of found.reverse()) {
    const base = OFFSETS.level[cat];
    let v = r.bin(base + (greater ? 0 : Math.min(4, 1 + ones)));
    const more = base + 5 + Math.min(cat === 3 ? 3 : 4, greater);
    if (v) while (v < 14 && r.bin(more)) v++;
    if (v === 14) {
      let k = 0;
      while (r.bypass()) {
        v += 2 ** k++;
        if (k > 24) return null;
      }
      while (k-- > 0) v += r.bypass() * 2 ** k;
    }
    if (v === 0) ones++;
    else greater++;
    levels[at] = r.bypass() ? -(v + 1) : v + 1;
  }
  return levels;
}

const BLK = [0, 1, 4, 5, 2, 3, 6, 7, 8, 9, 12, 13, 10, 11, 14, 15];

/**
 * An I macroblock with nothing around it, in full: what `Context` has to
 * be after it, or null if its levels are too long. `s`: { chroma, field,
 * whole (transform_8x8_mode_flag), depth, lastDelta }.
 */
function readMacroblock(r, s) {
  const o = { coeffs: new Int32Array(768), dc: new Int32Array(48) };
  Object.assign(o, { coded: [0, 0, 0], codedDc: 0, chromaMode: 0, delta: 0 });
  const mbType = readIntraType(r);
  const c420 = s.chroma === 1 || s.chroma === 2;
  if (mbType === 25) {
    r.bit = (r.bit + 7) & ~7;
    const count = [0, 64, 128, 256][s.chroma];
    for (let i = 0; i < 256; i++) o.coeffs[i] = r.bits(s.depth);
    for (let p = 1; p < 3; p++)
      for (let i = 0; i < count; i++) o.coeffs[p * 256 + i] = r.bits(s.depth);
    r.start(r.bit);
    return {
      ...o,
      type: 4,
      cbp: 0x2f,
      coded: [65535, 65535, 65535],
      codedDc: 7,
    };
  }
  o.type = mbType === 0 ? 1 : 2;
  let whole = false;
  if (mbType === 0) {
    whole = s.whole && r.bin(399) === 1;
    if (whole) o.type |= 0x800;
    o.modes = Array.from({ length: whole ? 4 : 16 }, () =>
      r.bin(68) ? -1 : r.bin(69) + 2 * r.bin(69) + 4 * r.bin(69),
    );
  }
  if (c420 && r.bin(64)) o.chromaMode = r.bin(67) ? 2 + r.bin(67) : 1;
  if (mbType === 0) {
    // Neighbours that aren't there count as coded: ctxIdxInc 0.
    const b0 = r.bin(73);
    const b1 = r.bin(73 + (1 - b0));
    const b2 = r.bin(73 + 2 * (1 - b0));
    const b3 = r.bin(73 + (1 - b2) + 2 * (1 - b1));
    o.cbp = b0 + 2 * b1 + 4 * b2 + 8 * b3;
    if (c420 && r.bin(77)) o.cbp += r.bin(81) ? 32 : 16;
  } else {
    const k = mbType - 1;
    o.i16Mode = k % 4;
    o.cbp = (Math.floor(k / 4) % 3) * 16 + (k >= 12 ? 15 : 0);
  }
  if (o.cbp === 0 && mbType === 0) return o;
  let k = r.bin(60 + (s.lastDelta !== 0 ? 1 : 0));
  if (k) while (k < 200 && r.bin(k === 1 ? 62 : 63)) k++;
  o.delta = k % 2 ? (k + 1) / 2 : 0 - k / 2;
  if (o.delta < -26 || o.delta > 25) return null;

  const scan4 = s.field ? FIELD_4X4 : ZIGZAG_4X4;
  const scan8 = s.field ? FIELD_8X8 : ZIGZAG_8X8;
  /** Read a block whose flag has ctxIdxInc `inc`; whether it has levels. */
  const block = (cat, inc, count, put) => {
    if (inc >= 0 && !r.bin(OFFSETS.coded[cat] + inc)) return false;
    const levels = readLevels(r, cat, s.field, count);
    if (levels === null) throw new RangeError("too long");
    levels.forEach(put);
    return true;
  };
  for (let p = 0; p < (s.chroma === 3 ? 3 : 1); p++) {
    const cat = [0, 6, 10][p];
    if (mbType !== 0) {
      const put = (v, i) => (o.dc[p * 16 + scan4[i]] = v);
      if (block(cat, 3, 16, put)) o.codedDc |= 1 << p;
    }
    // (Nothing around it: as if it were coded.)
    const has = (x, y) =>
      x < 0 || y < 0 ? 1 : (o.coded[p] >> (y * 4 + x)) & 1;
    for (let blk = 0; blk < 16; blk++) {
      if (!((o.cbp >> (blk >> 2)) & 1)) continue;
      const [x, y] = [BLK[blk] % 4, BLK[blk] >> 2];
      const inc = has(x - 1, y) + 2 * has(x, y - 1);
      if (whole) {
        if (blk % 4) continue;
        const put = (v, i) => (o.coeffs[p * 256 + blk * 16 + scan8[i]] = v);
        const cat8 = p === 0 ? 5 : cat + 3;
        if (block(cat8, s.chroma === 3 ? inc : -1, 64, put))
          o.coded[p] |= 0x33 << BLK[blk];
      } else {
        const ac = mbType === 0 ? 0 : 1;
        const put = (v, i) =>
          (o.coeffs[p * 256 + blk * 16 + scan4[i + ac]] = v);
        if (block(cat + 2 - ac, inc, 16 - ac, put)) o.coded[p] |= 1 << BLK[blk];
      }
    }
  }
  if (c420 && o.cbp >= 16) {
    for (let p = 1; p < 3; p++) {
      const put = (v, i) => (o.dc[p * 16 + i] = v);
      if (block(3, 3, 4 * s.chroma, put)) o.codedDc |= 1 << p;
    }
    for (let p = 1; p < 3 && o.cbp >= 32; p++)
      for (let i = 0; i < 4 * s.chroma; i++) {
        const has = (n, edge) => (edge ? 1 : (o.coded[p] >> n) & 1);
        const inc = has(i - 1, i % 2 === 0) + 2 * has(i - 2, i < 2);
        const put = (v, j) => (o.coeffs[p * 256 + i * 16 + scan4[j + 1]] = v);
        if (block(4, inc, 15, put)) o.coded[p] |= 1 << i;
      }
  }
  return o;
}

// ---- Both on the same data

/** A context for I macroblocks of a picture of one, nothing around it. */
function makeContext(s) {
  const ctx = new Context();
  const sps = (ctx.sps = new Sps());
  sps.mbWidth = sps.mbHeight = 1;
  sps.chroma = s.chroma;
  sps.bitDepthY = sps.bitDepthC = s.depth;
  ctx.chroma = s.chroma;
  ctx.pic = new Picture(sps);
  ctx.mbs = new MbInfo(1);
  const pps = (ctx.pps = new Pps());
  pps.cabac = true;
  pps.transform8x8 = s.whole;
  // Factors that leave levels as they are.
  pps.dequant4 = new Int32Array(8752).fill(16);
  pps.dequant8 = new Int32Array(35008).fill(64);
  ctx.field = s.field;
  ctx.setScans();
  ctx.leftMb.fill(-1);
  ctx.cornerMb.fill(-1);
  return ctx;
}

/** Bytes that keep an arithmetic decoder busy: `kind` says how even they are. */
function randomData(length, kind) {
  const data = new Uint8Array(length + 64);
  for (let i = 0; i < length; i++)
    data[i] =
      kind === 0
        ? random(256)
        : kind === 1
          ? random(256) & random(256)
          : random(256) | random(256);
  // (An offset of 510 or 511 isn't allowed.)
  data[0] &= 0x7f;
  return data;
}

test("I macroblocks of random data, as the specification reads them", () => {
  const seen = { nxn: 0, whole: 0, i16: 0, pcm: 0, levels: 0 };
  for (let round = 0; round < 600; round++) {
    const s = {
      chroma: random(4),
      field: random(2),
      whole: random(2) === 1,
      depth: random(3) === 0 ? 10 : 8,
      lastDelta: 0,
    };
    const ctx = makeContext(s);
    const data = randomData(6000, random(3));
    ctx.rbsp = data;
    ctx.bits[1] = 6000 * 8;
    ctx.sh.qp = random(52);
    ctx.qp = 26;
    cabac.startCabac(ctx);
    const r = new Reader(data, 0, TABLES[0], ctx.sh.qp);
    for (let mb = 0; mb < 6; mb++) {
      const mbs = ctx.mbs;
      ctx.cbp = ctx.chromaMode = 0;
      mbs.coded.fill(0);
      mbs.codedDc[0] = 0;
      ctx.coeffs.fill(0);
      ctx.dc.fill(0);
      let want;
      try {
        want = readMacroblock(r, s);
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        want = null;
      }
      const damage = cabac.readMacroblockCabac(ctx);
      if (want === null) {
        assert.notEqual(damage, 0);
        break;
      }
      assert.equal(damage, 0);
      const where = `round ${round}, macroblock ${mb}`;
      assert.equal(ctx.type, want.type, where);
      assert.equal(ctx.cbp, want.cbp, where);
      assert.equal(ctx.chromaMode, want.chromaMode, where);
      assert.equal(ctx.lastQpDelta, want.delta, where);
      if (want.modes)
        assert.deepEqual(
          [...ctx.remMode].slice(0, want.modes.length),
          want.modes,
        );
      if (want.type === 2) assert.equal(ctx.i16Mode, want.i16Mode, where);
      assert.deepEqual([...mbs.coded], want.coded, where);
      assert.equal(mbs.codedDc[0], want.codedDc, where);
      assert.deepEqual(ctx.coeffs, want.coeffs, where);
      assert.deepEqual(ctx.dc, want.dc, where);
      s.lastDelta = want.delta;
      if (want.type === 4) seen.pcm++;
      else if (want.type === 2) seen.i16++;
      else if (want.type === 1) seen.nxn++;
      else seen.whole++;
      seen.levels += want.coeffs.filter((v) => v !== 0).length;
      const end = r.terminate();
      assert.equal(cabac.readEndOfSlice(ctx) === 1 ? 1 : 0, end, where);
      if (end || cabac.cabacOverrun(ctx)) break;
    }
  }
  for (const [what, count] of Object.entries(seen))
    assert.ok(count > (what === "pcm" ? 2 : 100), `${what}: ${count}`);
});

test("flags of P and B slices, and where the engine is after them", () => {
  for (let round = 0; round < 200; round++) {
    const ctx = makeContext({ chroma: 1, field: 0, whole: false, depth: 8 });
    const data = randomData(400, random(3));
    ctx.rbsp = data;
    // The data doesn't start at a byte: the rest of that one is left out.
    ctx.bits[0] = 1 + random(8);
    ctx.bits[1] = 400 * 8;
    ctx.sliceType = random(2);
    ctx.sh.cabacInitIdc = random(3);
    ctx.sh.qp = random(64) - 12;
    cabac.startCabac(ctx);
    const table = TABLES[1 + ctx.sh.cabacInitIdc];
    const qp = Math.max(0, Math.min(51, ctx.sh.qp));
    const r = new Reader(data, 8, table, qp);
    for (let i = 0; i < 3000; i++) {
      const what = random(3);
      if (what === 0) {
        const want = r.terminate();
        assert.equal(cabac.readEndOfSlice(ctx) === 1 ? 1 : 0, want);
        if (want) break;
      } else if (what === 1)
        assert.equal(
          cabac.readSkipFlag(ctx),
          r.bin(ctx.sliceType === 1 ? 24 : 11),
        );
      else assert.equal(cabac.readFieldFlag(ctx), r.bin(70));
      for (const end of [r.bit - 2, r.bit - 1]) {
        ctx.bits[1] = end;
        assert.equal(cabac.cabacOverrun(ctx), end === r.bit - 2);
      }
    }
  }
});

test("data that ends, or has no end: an error, not a hang", () => {
  for (let round = 0; round < 300; round++) {
    const s = { chroma: random(4), field: 0, whole: true, depth: 8 };
    const ctx = makeContext(s);
    const length = 1 + random(40);
    ctx.rbsp = randomData(length, random(3));
    if (round % 3 === 0) ctx.rbsp.fill(255);
    ctx.bits[1] = length * 8;
    ctx.sliceType = random(3);
    ctx.refLimit0 = ctx.refLimit1 = 1 + random(32);
    ctx.qp = 26;
    cabac.startCabac(ctx);
    let ended = false;
    for (let mb = 0; mb < 5000 && !ended; mb++) {
      ctx.coeffs.fill(0);
      ctx.dc.fill(0);
      ctx.mbs.mvd.fill(0);
      const damage = cabac.readMacroblockCabac(ctx);
      assert.ok(damage <= 0 && damage >= -12 && Number.isInteger(damage));
      ended = damage !== 0 || cabac.cabacOverrun(ctx);
    }
    assert.ok(ended);
  }
});
