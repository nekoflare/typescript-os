// The reference buffer, on streams made for it (lib/refstreams.js), which
// ffmpeg decodes, too.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { haveFfmpeg, judge, sums } from "./lib/judge.js";
import { play } from "./lib/play.js";
import { makeStream } from "./lib/refstreams.js";

const dir = new URL("../tmp/refs-test/", import.meta.url).pathname;
const SEEDS = Number(process.env.SEEDS ?? 3);
const ONLY = process.env.SEED;

/** What ffmpeg decodes. It complains, but does what's right, where the sliding window takes a frame of which only one field is still a reference. */
function pictures(file) {
  try {
    return judge(file).pictures;
  } catch (e) {
    const said = e.message.split("\n").filter((l) => !/repeated/.test(l));
    if (!said.every((l) => /unref short failure$/.test(l))) throw e;
    return judge(file, { damaged: true }).pictures;
  }
}

const KINDS = {
  "sliding window": { pocType: 0, refs: 4, reorder: 0 },
  "one reference": { pocType: 0, refs: 1, reorder: 1 },
  "sixteen references": { pocType: 0, refs: 14, reorder: 1, modify: 0.3 },
  "modified lists": { pocType: 0, refs: 5, reorder: 3, modify: 1 },
  operations: { pocType: 0, refs: 4, reorder: 2, mmco: 0.6, modify: 0.3 },
  "long-term": {
    ...{ pocType: 0, refs: 5, reorder: 2 },
    ...{ mmco: 0.7, long: 0.6, modify: 0.4 },
  },
  "operation 5": {
    ...{ pocType: 0, refs: 4, reorder: 2 },
    ...{ mmco: 0.4, long: 0.4, modify: 0.4, reset: 0.2 },
  },
  "picture order count type 1": {
    ...{ pocType: 1, refs: 4, reorder: 2 },
    ...{ mmco: 0.3, modify: 0.3 },
  },
  // (Without B pictures: ffmpeg orders the pictures after operation 5 by
  // what its picture's order count was before it.)
  "type 1, operation 5": {
    ...{ pocType: 1, refs: 4, reorder: 0 },
    ...{ mmco: 0.3, modify: 0.3, reset: 0.2 },
  },
  "picture order count type 2": {
    ...{ pocType: 2, refs: 4, reorder: 0 },
    ...{ mmco: 0.3, modify: 0.3, reset: 0.1 },
  },
  gaps: { pocType: 0, refs: 4, reorder: 2, gaps: 0.2, modify: 0.3 },
  "gaps, type 1": { pocType: 1, refs: 3, reorder: 1, gaps: 0.2 },
};

for (const [kind, options] of Object.entries(KINDS))
  for (const fields of [0, 0.6])
    test(
      `${kind}${fields ? ", fields" : ""}`,
      { skip: !haveFfmpeg() && "no ffmpeg" },
      async () => {
        fs.mkdirSync(dir, { recursive: true });
        for (let i = 1; i <= SEEDS; i++) {
          const seed = ONLY ? Number(ONLY) : i;
          const name = `${kind}, fields ${fields}, seed ${seed}`;
          const data = await makeStream(seed, {
            ...options,
            fields,
            count: 40,
          });
          const file = `${dir}${name.replace(/\W+/g, "-")}.h264`;
          fs.writeFileSync(file, data);
          const want = sums(pictures(file));
          const got = [];
          const damage = [];
          await play(data, { onDamage: (m) => damage.push(m) }, (p) =>
            got.push(p.planes),
          );
          assert.deepEqual(damage, []);
          const mine = sums(got);
          const at = mine.findIndex((s, k) => s !== want[k]);
          assert.equal(at, -1, `${name}: picture ${at} of ${want.length}`);
          assert.equal(mine.length, want.length, name);
          if (ONLY) break;
        }
      },
    );
