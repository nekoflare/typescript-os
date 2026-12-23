// The videos kept in git: every picture is what ffmpeg made of it when they
// were made (corpus.mjs), to the last bit. When one isn't, run.mjs --git and
// look.mjs --git say where.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { check } from "./lib/check.js";
import { md5 } from "./lib/judge.js";
import { expected, readManifest, VIDEOS } from "./lib/manifest.js";
import { play } from "./lib/play.js";
import { frames } from "./lib/stream.js";

const manifest = readManifest(VIDEOS);
const pathOf = (entry) => fileURLToPath(new URL(entry.file, VIDEOS));

/** What's wrong in a result of `check`, in a line; "" if nothing is. */
function words(r, count) {
  if (r.ok) return "";
  if (r.error) return r.error;
  const parts = [];
  if (r.damage.length > 0) parts.push(`damage: ${r.damage[0]}`);
  if (r.count !== count) parts.push(`${r.count} pictures of ${count}`);
  if (r.first !== null) {
    const { index, planes } = r.wrong.find((w) => w.index === r.first.index);
    parts.push(
      `${r.wrong.length} pictures differ, of which ${index} was coded first (${planes.join(", ")})`,
    );
  }
  return parts.join("; ");
}

async function same(entry, options) {
  const want = expected(manifest, entry);
  const r = await check(pathOf(entry), want, options);
  assert.equal(words(r, want.length), "");
}

for (const entry of manifest.values())
  test(`${entry.name}: ${entry.what}`, () => same(entry, {}));

test("streams as MP4 files have them, at once, and pictures that are kept", async (t) => {
  for (const name of ["p-cabac-all", "b-pyramid-strict", "f-mbaff-deblock"]) {
    const entry = manifest.get(name);
    for (const options of [
      { feed: "avc" },
      { feed: "avc2" },
      { feed: "all" },
      { hold: 5 },
    ])
      await t.test(`${name} ${JSON.stringify(options)}`, () =>
        same(entry, options),
      );
  }
});

test("another size and format in the middle of a stream", async () => {
  const names = ["z-98x74", "h-gray", "b-spatial", "h-10", "z-98x74"];
  const parts = names.map((n) => manifest.get(n));
  const data = Buffer.concat(parts.map((p) => readFileSync(pathOf(p))));
  const want = parts.flatMap((p) => expected(manifest, p));
  let i = 0;
  await play(data, {}, (picture) => {
    const { format, sums } = want[i];
    assert.deepEqual(picture.format, format, `picture ${i}`);
    assert.deepEqual(picture.planes.map(md5), sums, `picture ${i}`);
    i++;
  });
  assert.equal(i, want.length);
});

test("reset, and from the start again", async () => {
  const entry = manifest.get("b-pyramid-strict");
  const data = readFileSync(pathOf(entry));
  const want = expected(manifest, entry);
  // Stops in the middle, with pictures waiting and references kept.
  const decoder = await play(data, { until: 9 }, () => {});
  decoder.reset();
  assert.equal(decoder.next(), null);
  let i = 0;
  const take = () => {
    for (let f = decoder.next(); f !== null; f = decoder.next()) {
      const y = f.planes[0];
      const rows = [];
      for (let r = 0; r < y.height; r++)
        rows.push(y.data.slice(r * y.stride, r * y.stride + y.width));
      assert.equal(md5(Buffer.concat(rows)), want[i].sums[0], `picture ${i}`);
      i++;
      decoder.release(f);
    }
  };
  frames(data).forEach((f, time) => {
    decoder.decode(data.subarray(f.start, f.end), time);
    take();
  });
  decoder.flush();
  take();
  assert.equal(i, want.length);
});
