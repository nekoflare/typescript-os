// What ffmpeg does otherwise than it's specified (generate/stream.js,
// `beyond`), so that it can't say whether the pictures are right: here the
// reference lists and the order of output are compared with the
// generator's, which has them by a program of its own. That nothing's
// damaged in these streams says that all of their syntax was read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./dist.js";
import { Stream } from "./generate/stream.js";
import { nalUnits } from "./lib/stream.js";

const { Decoder } = await load("index.js");

/** Decode a stream, a unit at a time, of which each slice is a picture. */
function compare(options) {
  const stream = new Stream({ ...options, slices: 1, beyond: true });
  const data = stream.make();
  const damage = [];
  const decoder = new Decoder({ onDamage: (m) => damage.push(m) });
  const times = [];
  const take = () => {
    for (let f = decoder.next(); f !== null; f = decoder.next()) {
      times.push(f.time);
      decoder.release(f);
    }
  };
  let slices = 0;
  // The frame each slice is of: the second field has its first one's time.
  const units = nalUnits(data);
  units.forEach((u, i) => {
    const end = units[i + 1] ? units[i + 1].start - 3 : data.length;
    decoder.decode(data.subarray(u.start - 3, end), slices);
    take();
    if (u.type !== 1 && u.type !== 5) return;
    const want = stream.slices[slices];
    const { ctx } = decoder;
    // Of an entry: which fields it is, and the counts of those there are. The
    // frames of gaps may be anything: nothing refers to them.
    const count = (e, i) => (Number.isFinite(e.poc[i]) ? e.poc[i] : null);
    const expected = want.lists.map((list) =>
      list.map((e) =>
        e.nonExisting ? null : [e.structure, count(e, 0), count(e, 1)],
      ),
    );
    const have = want.lists.map((list, l) =>
      list.map((e, i) => {
        if (e.nonExisting) return null;
        const at = l * 32 + i;
        const { pocTop, pocBottom } = ctx.refs[at];
        return [
          ctx.refStructure[at],
          count(e, 0) === null ? null : pocTop,
          count(e, 1) === null ? null : pocBottom,
        ];
      }),
    );
    assert.deepEqual(
      have,
      expected,
      `the lists of slice ${slices}, a ${want.type} one`,
    );
    slices++;
  });
  decoder.flush();
  take();
  assert.deepEqual(damage, []);
  assert.equal(slices, stream.slices.length);
  // Of each frame the first slice's number was given as its time.
  const order = stream.shown
    .map((where, i) => ({ where, i }))
    .sort((a, b) => a.where[0] - b.where[0] || a.where[1] - b.where[1])
    .map(({ i }) => i);
  const coded = [...times].sort((a, b) => a - b);
  assert.deepEqual(
    times.map((t) => coded.indexOf(t)),
    order,
    "the order of output",
  );
}

const CASES = {
  "fields that make themselves long-term references": {
    coding: "field",
    marking: true,
    reorder: true,
    refs: 4,
    frames: 30,
  },
  "B pictures after memory_management_control_operation 5": {
    reset: true,
    marking: true,
    bframes: 3,
    refs: 4,
    frames: 30,
  },
  "frames of which one field is no reference any more": {
    coding: "mixed",
    marking: true,
    bframes: 2,
    refs: 4,
    frames: 30,
  },
  "gaps in frame_num before B pictures and fields": {
    coding: "paff",
    gaps: true,
    bframes: 2,
    refs: 5,
    frames: 30,
  },
  "gaps with picture order count type 1": {
    gaps: true,
    pocType: 1,
    bframes: 2,
    refs: 4,
    frames: 30,
  },
  "all of it": {
    coding: "mixed",
    marking: true,
    reset: true,
    reorder: true,
    gaps: true,
    bframes: 3,
    pyramid: true,
    direct: "both",
    cabac: true,
    refs: 5,
    frames: 40,
  },
};
for (const [name, options] of Object.entries(CASES))
  test(name, () => {
    for (let seed = 1; seed <= 12; seed++) {
      try {
        compare({ mbWidth: 2, mbHeight: 2, ...options, seed });
      } catch (e) {
        e.message = `seed ${seed}: ${e.message}`;
        throw e;
      }
    }
  });
