// Bits, Exp-Golomb codes, NAL units, avcC, and slice groups.
import assert from "node:assert/strict";
import test from "node:test";
import { load } from "./dist.js";
import { random } from "./lib/random.js";
import { Writer } from "./lib/refstreams.js";

const { readBit, readBits, peekBits, readUe, readSe, moreData } =
  await load("bits.js");
const { nextUnit, unescape, stopBit, accessUnitEnd, parseAvcC } =
  await load("nal.js");
const { sliceGroupMap } = await load("slicegroups.js");
const { Sps, Pps, SliceHeader } = await load("params.js");
const { Decoder } = await load("index.js");

test("bits and codes, at every position", () => {
  const rnd = random(1);
  const values = [];
  const w = new Writer();
  for (let i = 0; i < 4000; i++) {
    const kind = rnd(4);
    const size = 1 + rnd(32);
    const v = Math.floor((rnd(2 ** 31) / 2 ** 31) * 2 ** size);
    if (kind === 0) w.u(v % 2, 1);
    else if (kind === 1) w.u(v, size);
    else if (kind === 2) w.ue(v % (2 ** 32 - 1));
    else w.se((v % 2 ** 31) * (rnd(2) ? 1 : -1) || 0);
    values.push([kind, size, v]);
  }
  const big = [0, 1, 65534, 65535, 2 ** 31 - 1, 2 ** 32 - 2];
  for (const v of big) w.ue(v);
  w.se(-(2 ** 31) + 1);
  w.se(2 ** 31 - 1);
  w.align();
  const data = Uint8Array.from([...w.bytes, ...new Array(64).fill(0)]);
  const bits = Int32Array.of(0, w.bytes.length * 8);
  const rnd2 = random(1);
  for (const [kind, size, v] of values) {
    (rnd2(4), rnd2(32), rnd2(2));
    if (kind === 0) assert.equal(readBit(data, bits), v % 2);
    else if (kind === 1) {
      if (size <= 25) assert.equal(peekBits(data, bits, size), v);
      assert.equal(readBits(data, bits, size), v);
    } else if (kind === 2) assert.equal(readUe(data, bits), v % (2 ** 32 - 1));
    else assert.equal(Math.abs(readSe(data, bits)), v % 2 ** 31);
  }
  for (const v of big) assert.equal(readUe(data, bits), v);
  assert.equal(readSe(data, bits), -(2 ** 31) + 1);
  assert.equal(readSe(data, bits), 2 ** 31 - 1);
  // Beyond the end: nothing but zeros, and it goes on.
  bits[0] = data.length * 8 - 8;
  for (let i = 0; i < 10; i++) {
    const before = bits[0];
    assert.equal(readUe(data, bits), -1);
    assert.ok(bits[0] > before);
  }
  assert.equal(readSe(data, bits), -(2 ** 31));
  assert.equal(readBits(data, bits, 32), 0);
  assert.equal(readBits(data, bits, 0), 0);
  assert.ok(!moreData(bits));
});

const units = (data, size = 0) => {
  const found = new Int32Array(2);
  const list = [];
  for (let at = 0; nextUnit(data, at, size, found); at = found[1])
    list.push([...data.subarray(found[0], found[1])]);
  return list;
};

test("units in Annex B", () => {
  const of = (...bytes) => units(Uint8Array.from(bytes));
  assert.deepEqual(of(), []);
  assert.deepEqual(of(0, 0, 1), []);
  assert.deepEqual(of(1, 2, 3), []);
  assert.deepEqual(of(0, 0, 1, 7), [[7]]);
  assert.deepEqual(of(0, 0, 0, 0, 1, 7, 0, 1, 0, 0, 0, 1, 8, 1), [
    [7, 0, 1],
    [8, 1],
  ]);
  assert.deepEqual(of(9, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1, 5, 0, 0), [[5]]);
  assert.deepEqual(of(0, 0, 1, 1, 0, 1, 0, 0, 2, 0, 0, 1, 2), [
    [1, 0, 1, 0, 0, 2],
    [2],
  ]);
});

test("units behind their lengths", () => {
  const data = Uint8Array.of(0, 2, 5, 6, 0, 0, 0, 1, 7, 0, 9, 8, 8);
  assert.deepEqual(units(data, 2), [[5, 6], [7], [8, 8]]);
  assert.deepEqual(units(Uint8Array.of(1, 9, 0, 2, 3, 4), 1), [[9], [3, 4]]);
  // A length that would be negative.
  assert.deepEqual(units(Uint8Array.of(255, 255, 255, 255, 1), 4), [[1]]);
  assert.deepEqual(units(Uint8Array.of(0, 0, 0), 4), []);
});

test("emulation prevention bytes, and where the data ends", () => {
  const into = new Uint8Array(100).fill(9);
  const n = unescape(
    Uint8Array.of(7, 0, 0, 3, 1, 0, 0, 3, 0, 0, 3, 3, 3, 0, 0, 3),
    0,
    16,
    into,
  );
  assert.deepEqual(
    [...into.subarray(0, n)],
    [7, 0, 0, 1, 0, 0, 0, 0, 3, 3, 0, 0],
  );
  assert.ok(into.subarray(n, n + 64).every((b) => b === 0));
  assert.equal(stopBit(into, n), 9 * 8 + 7);
  assert.equal(stopBit(Uint8Array.of(1, 0x80), 2), 8);
  assert.equal(stopBit(Uint8Array.of(1, 0x10, 0, 0), 4), 11);
  assert.equal(stopBit(Uint8Array.of(1, 0), 2), 8);
  assert.equal(stopBit(Uint8Array.of(1), 1), 8);
});

test("access units", () => {
  const unit = (...bytes) => [0, 0, 0, 1, ...bytes];
  const parts = [
    [...unit(9, 16), ...unit(0x67, 1), ...unit(0x68, 1), ...unit(0x65, 0x80)],
    // A second slice of the same picture, and its next picture.
    [...unit(0x41, 0x80), ...unit(0x41, 0x40)],
    [...unit(0x06, 5), ...unit(0x41, 0x80), ...unit(10)],
  ];
  const data = Uint8Array.from(parts.flat());
  let at = 0;
  for (const part of parts) {
    const end = accessUnitEnd(data, at);
    assert.deepEqual([...data.subarray(at, end)], part);
    at = end;
  }
  assert.equal(at, data.length);
});

test("avcC", () => {
  const box = [1, 100, 0, 30, 0xff, 0xe1, 0, 2, 0x67, 1, 2];
  box.push(0, 1, 0x68, 0, 2, 0x68, 5, 0xfd, 0xf8);
  const { lengthSize, units } = parseAvcC(Uint8Array.from(box));
  assert.equal(lengthSize, 4);
  assert.deepEqual(
    units.map((u) => [...u]),
    [[0x67, 1], [0x68], [0x68, 5]],
  );
  for (let n = 0; n < 18; n++)
    assert.throws(() => parseAvcC(Uint8Array.from(box.slice(0, n))), {
      name: "H264Error",
    });
});

/** 8.2.2.1 to 8.2.2.8, word for word. */
function mapOf(o) {
  const { type, groups, PicWidthInMbs, PicHeightInMapUnits, dir, inGroup0 } = o;
  const PicSizeInMapUnits = PicWidthInMbs * PicHeightInMapUnits;
  const num_slice_groups_minus1 = groups - 1;
  const map = [];
  const size = dir ? PicSizeInMapUnits - inGroup0 : inGroup0;
  const div = (a, b) => Math.floor(a / b);
  if (type === 0) {
    let i = 0;
    do
      for (
        let g = 0;
        g <= num_slice_groups_minus1 && i < PicSizeInMapUnits;
        i += o.runs[g++]
      )
        for (let j = 0; j < o.runs[g] && i + j < PicSizeInMapUnits; j++)
          map[i + j] = g;
    while (i < PicSizeInMapUnits);
  } else if (type === 1)
    for (let i = 0; i < PicSizeInMapUnits; i++)
      map[i] =
        ((i % PicWidthInMbs) +
          div(div(i, PicWidthInMbs) * (num_slice_groups_minus1 + 1), 2)) %
        (num_slice_groups_minus1 + 1);
  else if (type === 2) {
    for (let i = 0; i < PicSizeInMapUnits; i++)
      map[i] = num_slice_groups_minus1;
    for (let g = num_slice_groups_minus1 - 1; g >= 0; g--) {
      const [a, b] = o.corners[g];
      for (let y = div(a, PicWidthInMbs); y <= div(b, PicWidthInMbs); y++)
        for (let x = a % PicWidthInMbs; x <= b % PicWidthInMbs; x++)
          map[y * PicWidthInMbs + x] = g;
    }
  } else if (type === 3) {
    for (let i = 0; i < PicSizeInMapUnits; i++) map[i] = 1;
    let x = div(PicWidthInMbs - dir, 2);
    let y = div(PicHeightInMapUnits - dir, 2);
    let [leftBound, topBound, rightBound, bottomBound] = [x, y, x, y];
    let [xDir, yDir] = [dir - 1, dir];
    let mapUnitVacant;
    for (let k = 0; k < inGroup0; k += mapUnitVacant) {
      mapUnitVacant = map[y * PicWidthInMbs + x] === 1 ? 1 : 0;
      if (mapUnitVacant) map[y * PicWidthInMbs + x] = 0;
      if (xDir === -1 && x === leftBound) {
        leftBound = Math.max(leftBound - 1, 0);
        x = leftBound;
        [xDir, yDir] = [0, 2 * dir - 1];
      } else if (xDir === 1 && x === rightBound) {
        rightBound = Math.min(rightBound + 1, PicWidthInMbs - 1);
        x = rightBound;
        [xDir, yDir] = [0, 1 - 2 * dir];
      } else if (yDir === -1 && y === topBound) {
        topBound = Math.max(topBound - 1, 0);
        y = topBound;
        [xDir, yDir] = [1 - 2 * dir, 0];
      } else if (yDir === 1 && y === bottomBound) {
        bottomBound = Math.min(bottomBound + 1, PicHeightInMapUnits - 1);
        y = bottomBound;
        [xDir, yDir] = [2 * dir - 1, 0];
      } else [x, y] = [x + xDir, y + yDir];
    }
  } else if (type === 4)
    for (let i = 0; i < PicSizeInMapUnits; i++)
      map[i] = i < size ? dir : 1 - dir;
  else if (type === 5) {
    let k = 0;
    for (let j = 0; j < PicWidthInMbs; j++)
      for (let i = 0; i < PicHeightInMapUnits; i++)
        map[i * PicWidthInMbs + j] = k++ < size ? dir : 1 - dir;
  } else map.push(...o.ids);
  const mbs = [];
  if (o.frameMbsOnly || o.field) return map;
  for (let i = 0; i < 2 * PicSizeInMapUnits; i++)
    mbs[i] = o.mbaff
      ? map[div(i, 2)]
      : map[div(i, 2 * PicWidthInMbs) * PicWidthInMbs + (i % PicWidthInMbs)];
  return mbs;
}

test("slice groups' maps", () => {
  const rnd = random(5);
  for (let n = 0; n < 3000; n++) {
    const type = rnd(7);
    const w = 1 + rnd(9);
    const h = 1 + rnd(9);
    const size = w * h;
    const groups = type >= 3 && type <= 5 ? 2 : 2 + rnd(7);
    const frameMbsOnly = rnd(3) === 0;
    const field = !frameMbsOnly && rnd(2) === 0;
    const mbaff = !frameMbsOnly && !field && rnd(2) === 0;
    const rate = 1 + rnd(size);
    const cycle = rnd(Math.ceil(size / rate) + 1);
    const o = {
      ...{ type, groups, frameMbsOnly, field, mbaff, dir: rnd(2) },
      ...{ PicWidthInMbs: w, PicHeightInMapUnits: h },
      inGroup0: Math.min(cycle * rate, size),
      runs: Array.from({ length: groups }, () => 1 + rnd(size)),
      corners: Array.from({ length: groups }, () => {
        const x = [rnd(w), rnd(w)].sort((a, b) => a - b);
        const y = [rnd(h), rnd(h)].sort((a, b) => a - b);
        return [y[0] * w + x[0], y[1] * w + x[1]];
      }),
      ids: Array.from({ length: size }, () => rnd(groups)),
    };
    const sps = Object.assign(new Sps(), {
      ...{ mbWidth: w, mbHeight: frameMbsOnly ? h : 2 * h, frameMbsOnly },
      mbaff,
    });
    const pps = Object.assign(new Pps(), {
      ...{ sliceGroups: groups, sliceGroupType: type },
      ...{ sliceGroupChangeDirection: o.dir === 1, sliceGroupChangeRate: rate },
      sliceGroupIds: Uint8Array.from(o.ids),
    });
    for (let g = 0; g < groups; g++) {
      pps.runLength[g] = o.runs[g];
      [pps.topLeft[g], pps.bottomRight[g]] = o.corners[g];
    }
    const sh = Object.assign(new SliceHeader(), {
      ...{ fieldPic: field, mbaff, sliceGroupChangeCycle: cycle },
    });
    assert.deepEqual([...sliceGroupMap(sps, pps, sh)], mapOf(o));
  }
});

// ---- Whole streams of flat I_PCM macroblocks

/** Parameter sets for 3 x 4 macroblocks; `edit` may change what's written. */
function sets(o = {}) {
  const sps = new Writer();
  sps.u(66, 8);
  sps.u(0, 8);
  sps.u(o.level ?? 30, 8);
  sps.ue(o.id ?? 0);
  sps.ue(0);
  sps.ue(2);
  sps.ue(1);
  sps.flag(0);
  sps.ue(2);
  sps.ue(o.fields ? 1 : 3);
  sps.flag(!o.fields);
  if (o.fields) sps.flag(o.mbaff);
  sps.flag(1);
  sps.flag(0);
  sps.flag(0);
  const pps = new Writer();
  pps.ue(0);
  pps.ue(o.id ?? 0);
  pps.flag(0);
  pps.flag(0);
  if (o.groups) {
    // Dispersed, so that slices are chequered.
    pps.ue(o.groups - 1);
    pps.ue(1);
  } else pps.ue(0);
  pps.ue(0);
  pps.ue(0);
  pps.flag(0);
  pps.u(0, 2);
  for (let i = 0; i < 3; i++) pps.se(0);
  pps.flag(1);
  pps.flag(0);
  pps.flag(o.redundant);
  return { sps: sps.unit(3, 7), pps: pps.unit(3, 8) };
}

/** An IDR picture's slice of the macroblocks whose values are given. */
function slice(o, first, values) {
  const w = new Writer();
  w.ue(first);
  w.ue(o.type ?? 7);
  w.ue(0);
  w.u(0, 4);
  if (o.fields) {
    w.flag(o.structure !== undefined);
    if (o.structure !== undefined) w.flag(o.structure === 2);
  }
  w.ue(o.idrId ?? 0);
  if (o.redundant) w.ue(o.count ?? 0);
  w.flag(0);
  w.flag(0);
  w.se(0);
  w.ue(1);
  values.forEach((v, i) => {
    if (o.mbaff && o.structure === undefined && i % 2 === 0) w.flag(0);
    w.ue(25);
    w.align();
    for (let k = 0; k < 384; k++) w.bytes.push(v);
  });
  return w.unit(3, 5);
}

/** The luma value of each macroblock of the pictures that `bytes` are. */
function decode(bytes, damage = []) {
  const decoder = new Decoder({ onDamage: (m) => damage.push(m) });
  decoder.decode(Uint8Array.from(bytes.flat()));
  decoder.flush();
  const pictures = [];
  for (let f; (f = decoder.next()); decoder.release(f)) {
    const { data, stride, width, height } = f.planes[0];
    const values = [];
    for (let y = 0; y < height; y += 16)
      for (let x = 0; x < width; x += 16) values.push(data[y * stride + x]);
    pictures.push(values);
  }
  return pictures;
}

const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test("slice groups, in any order", () => {
  const values = range(12, (i) => 20 + 10 * i);
  for (const groups of [2, 3, 5]) {
    const o = { groups };
    const { sps, pps } = sets(o);
    const map = mapOf({
      ...{ type: 1, groups, frameMbsOnly: true },
      ...{ PicWidthInMbs: 3, PicHeightInMapUnits: 4, inGroup0: 0, dir: 0 },
    });
    const slices = range(groups, (g) => {
      const mbs = range(12, (i) => i).filter((i) => map[i] === g);
      return slice(
        o,
        mbs[0],
        mbs.map((i) => values[i]),
      );
    });
    const damage = [];
    assert.deepEqual(decode([sps, pps, ...slices.reverse()], damage), [values]);
    assert.deepEqual(damage, []);
  }
});

test("redundant slices are left out", () => {
  const o = { redundant: true };
  const { sps, pps } = sets(o);
  const values = range(12, (i) => 50 + i);
  const other = range(12, () => 9);
  assert.deepEqual(
    decode([
      ...[sps, pps, slice(o, 0, values)],
      slice({ ...o, count: 1 }, 0, other),
    ]),
    [values],
  );
});

test("parameter sets in another order, repeated and changed", () => {
  const small = sets();
  const fields = sets({ fields: true });
  const values = range(12, (i) => 50 + i);
  const damage = [];
  const a = slice({}, 0, values);
  const b = slice({ idrId: 1 }, 0, values);
  const c = slice({ fields: true, idrId: 2 }, 0, values);
  assert.deepEqual(
    decode(
      [
        ...[small.pps, small.sps, a, small.sps, small.pps, b],
        // The same PPS, by another SPS of the same id.
        ...[fields.sps, c],
      ],
      damage,
    ),
    [values, values, values],
  );
  assert.deepEqual(damage, []);
});

test("a damaged parameter set doesn't replace the one there was", () => {
  const { sps, pps } = sets();
  const values = range(12, (i) => 50 + i);
  const damage = [];
  assert.deepEqual(
    decode(
      [
        ...[sps, pps, slice({}, 0, values), sps.slice(0, 8), pps.slice(0, 6)],
        slice({ idrId: 1 }, 0, values),
      ],
      damage,
    ),
    [values, values],
  );
  assert.equal(damage.length, 2);
  assert.match(damage[0], /sequence parameter set/);
  assert.match(damage[1], /picture parameter set/);
});

test("a slice without its parameter sets is told, and what's not supported thrown", () => {
  const values = range(12, () => 50);
  const damage = [];
  assert.deepEqual(decode([slice({}, 0, values)], damage), []);
  assert.match(damage[0], /picture parameter set, 0, isn't there/);
  damage.length = 0;
  assert.deepEqual(decode([sets().pps, slice({}, 0, values)], damage), []);
  assert.match(damage[0], /sequence parameter set, 0, isn't there/);
  const { sps, pps } = sets();
  assert.throws(() => decode([sps, pps, slice({ type: 4 }, 0, values)]), {
    name: "H264Error",
    kind: "unsupported",
  });
});

test("macroblocks that are missing: the last picture's, or grey", () => {
  const { sps, pps } = sets();
  const values = range(12, (i) => 50 + i);
  const next = range(5, () => 200);
  const damage = [];
  assert.deepEqual(
    decode(
      [sps, pps, slice({}, 0, values), slice({ idrId: 1 }, 0, next)],
      damage,
    ),
    [values, [...next, ...values.slice(5)]],
  );
  assert.deepEqual(damage, ["7 macroblocks of 12 are missing"]);
  assert.deepEqual(decode([sps, pps, slice({}, 9, [1, 2, 3])]), [
    [...range(9, () => 128), 1, 2, 3],
  ]);
});

test("fields: missing macroblocks, and a field without its other one", () => {
  const o = { fields: true };
  const { sps, pps } = sets(o);
  const top = range(6, (i) => 50 + i);
  const decoder = new Decoder();
  decoder.decode(
    Uint8Array.from(
      [sps, pps, slice({ ...o, structure: 1 }, 2, top.slice(2))].flat(),
    ),
  );
  assert.equal(decoder.next(), null);
  decoder.flush();
  const { data, stride, height } = decoder.next().planes[0];
  assert.equal(height, 64);
  const want = [128, 128, ...top.slice(2)];
  for (let y = 0; y < 64; y++)
    for (let x = 0; x < 48; x++)
      assert.equal(data[y * stride + x], want[(y >> 5) * 3 + (x >> 4)]);
});
