// Scaling lists as parameter sets have them, against Tables 7-2 to 7-4.
import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./dist.js";

const { readScalingLists } = await load("scaling.js");

const repeat = (...runs) => runs.flatMap(([v, n]) => new Array(n).fill(v));
// Tables 7-3 and 7-4, by runs.
const INTRA4 = repeat(
  [6, 1],
  [13, 2],
  [20, 3],
  [28, 4],
  [32, 3],
  [37, 2],
  [42, 1],
);
const INTER4 = repeat(
  [10, 1],
  [14, 2],
  [20, 3],
  [24, 4],
  [27, 3],
  [30, 2],
  [34, 1],
);
const INTRA8 = repeat(
  ...[
    [6, 1],
    [10, 2],
    [13, 1],
    [11, 1],
    [13, 1],
    [16, 4],
    [18, 5],
    [23, 6],
  ],
  ...[
    [25, 7],
    [27, 8],
    [29, 7],
    [31, 6],
    [33, 5],
    [36, 4],
    [38, 3],
    [40, 2],
  ],
  [42, 1],
);
const INTER8 = repeat(
  ...[
    [9, 1],
    [13, 2],
    [15, 1],
    [13, 1],
    [15, 1],
    [17, 4],
    [19, 5],
    [21, 6],
  ],
  ...[
    [22, 7],
    [24, 8],
    [25, 7],
    [27, 6],
    [28, 5],
    [30, 4],
    [32, 3],
    [33, 2],
  ],
  [35, 1],
);
const usual = (i) =>
  i < 3 ? INTRA4 : i < 6 ? INTER4 : i % 2 === 0 ? INTRA8 : INTER8;

let seed = 7;
function random(n) {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return Math.floor(((seed >>> 4) / 2 ** 28) * n);
}

/** The bits as a NAL unit's payload has them. */
function bytes(bits) {
  const out = new Uint8Array((bits.length >> 3) + 65);
  [...bits].forEach((b, i) => (out[i >> 3] |= Number(b) << (7 - (i & 7))));
  return out;
}
function se(v) {
  const code = (v > 0 ? 2 * v - 1 : -2 * v) + 1;
  const digits = code.toString(2);
  return "0".repeat(digits.length - 1) + digits;
}

/** Bits for `count` lists of random kinds, and the twelve that should come of them; `base`: rule B's, or null. */
function make(count, base) {
  let bits = "";
  const want = [];
  for (let i = 0; i < 12; i++) {
    const size = i < 6 ? 16 : 64;
    const kind = i < count ? random(4) : 0;
    if (i < count) bits += kind === 0 ? "0" : "1";
    if (kind === 0) {
      const first = i === 0 || i === 3 || i === 6 || i === 7;
      want.push(
        first ? (base ?? { [i]: usual(i) })[i] : want[i < 6 ? i - 1 : i - 2],
      );
    } else if (kind === 1) {
      bits += se(-8); // nextScale 0 at once: the default
      want.push(usual(i));
    } else {
      // A list that's all there, or one whose last value goes on to the end.
      const stop = kind === 2 ? size : 1 + random(size - 1);
      const list = [];
      let last = 8;
      for (let j = 0; j < size; j++) {
        if (j < stop) {
          const v = 1 + random(255);
          let delta = v - last;
          if (delta > 127) delta -= 256;
          if (delta < -128) delta += 256;
          bits += se(delta);
          last = v;
        } else if (j === stop) bits += se(last > 128 ? 256 - last : -last);
        list.push(last);
      }
      want.push(list);
    }
  }
  return { bits, want };
}

test("scaling lists and their fall-back rules", () => {
  for (let again = 0; again < 3000; again++) {
    let base = null;
    let base4 = null;
    let base8 = null;
    for (const count of [random(2) ? 8 : 12, [6, 8, 12][random(3)]]) {
      const { bits, want } = make(count, base);
      const state = new Int32Array([0, bits.length]);
      const four = new Uint8Array(96);
      const eight = new Uint8Array(384);
      assert.ok(
        readScalingLists(bytes(bits), state, count, four, eight, base4, base8),
      );
      assert.equal(state[0], bits.length);
      assert.deepEqual([...four, ...eight], want.flat());
      // The next is a PPS's, of an SPS with a matrix or without.
      if (random(2)) [base, base4, base8] = [want, four, eight];
    }
  }
  const lists = [new Uint8Array(96), new Uint8Array(384)];
  const bad = "1" + se(200);
  assert.equal(
    readScalingLists(
      bytes(bad),
      new Int32Array([0, bad.length]),
      8,
      ...lists,
      null,
      null,
    ),
    false,
  );
});
