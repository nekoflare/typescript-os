// Damaged streams: the decoder never hangs, throws only H264Errors, and
// what it gives are whole pictures. damage.mjs does more of it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { load } from "./dist.js";
import { Stream } from "./generate/stream.js";
import { check } from "./lib/check.js";
import { damaged, KINDS } from "./lib/damage.js";
import { readManifest, VIDEOS } from "./lib/manifest.js";
import { frames, nalUnits } from "./lib/stream.js";

const manifest = readManifest(VIDEOS);
/** Zeros, too many for an Exp-Golomb code, and a stop bit. */
const CUT = Buffer.from([0, 0, 3, 0, 0, 3, 0, 0, 3, 0, 0x80]);

for (const name of [
  "p-cabac-all",
  "b-pyramid-strict",
  "s-rows",
  "f-mbaff-cavlc",
  "f-mbaff-deblock",
  "h-444-cavlc",
])
  test(`${name}, damaged`, async () => {
    const data = readFileSync(new URL(manifest.get(name).file, VIDEOS));
    const whole = frames(data).map((f) => data.subarray(f.start, f.end));
    for (const kind of Object.keys(KINDS))
      for (let seed = 0; seed < 3; seed++) {
        const samples = damaged(whole, kind, seed);
        const r = await check(null, null, { samples, goOn: true });
        assert.equal(r.error, "", `${kind}, ${seed}`);
        // Damaged headers can make a frame two; not many.
        assert.ok(
          r.count <= 3 * samples.length,
          `${kind}, ${seed}: ${r.count} pictures of ${samples.length} frames`,
        );
      }
  });

test("a slice that's damaged at once takes nothing of the one before", async () => {
  const { Decoder } = await load("index.js");
  let tried = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const options = { slices: 3, frames: 2, skip: 95, seed };
    const data = new Stream(options).make();
    const units = nalUnits(data);
    const bytes = (i) =>
      data.subarray(units[i].start - 3, (units[i + 1]?.start ?? Infinity) - 3);
    const slices = units.flatMap((u, i) => (u.type === 1 ? [i] : []));
    if (slices.length < 2) continue;
    /** What's told when the P picture is its first slice and `then`. */
    const told = (then) => {
      const damage = [];
      const decoder = new Decoder({ onDamage: (m) => damage.push(m) });
      decoder.decode(data.subarray(0, units[slices[0]].start - 3));
      assert.deepEqual(damage, []);
      decoder.decode(Buffer.concat([bytes(slices[0]), ...then]));
      return damage;
    };
    const [missing] = told([]);
    // The second slice, cut off in its first mb_skip_run.
    const second = bytes(slices[1]);
    for (let n = 5; n < 16; n++) {
      const damage = told([second.subarray(0, n), CUT]);
      if (!damage[0].includes("skipped macroblocks")) continue;
      tried++;
      assert.equal(damage[1], missing, `seed ${seed}, ${n} bytes`);
    }
  }
  assert.ok(tried > 0);
});
