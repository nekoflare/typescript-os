// Plays videos with our decoder and says of each whether every picture is
// ffmpeg's, or where the first difference is:
//
//   node test/run.mjs [NAMES...]     of tmp/corpus/ (corpus.mjs makes it);
//                                    a name may be a beginning ("p-cavlc")
//
//   --git           those of videos/ instead
//   --file PATH     any Annex B stream: ffmpeg is asked now
//   --no-deblock    without the loop filter, against ffmpeg's
//                   -skip_loop_filter all
//   --feed HOW      "all", "avc", "avc2" (lib/play.js)
//   --hold N        keep N pictures before giving their memory back
//   --stop          at the first video that's wrong
//   --maps          a map of the macroblocks that differ
//   --seconds N     how long a video may take (20)
//
// H264_DIST says which build is played (dist.js). look.mjs shows more of
// one picture.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { check } from "./lib/check.js";
import { diff, firstWords, map } from "./lib/diff.js";
import { formatOf, judge, sums } from "./lib/judge.js";
import { expected, MADE, readManifest, VIDEOS } from "./lib/manifest.js";
import { frames } from "./lib/stream.js";

const { values: o, positionals: names } = parseArgs({
  allowPositionals: true,
  options: {
    git: { type: "boolean" },
    file: { type: "string" },
    "no-deblock": { type: "boolean" },
    feed: { type: "string" },
    hold: { type: "string" },
    stop: { type: "boolean" },
    maps: { type: "boolean" },
    seconds: { type: "string" },
  },
});
const directory = o.git ? VIDEOS : MADE;
const manifest = readManifest(directory);
const options = {
  deblock: !o["no-deblock"],
  feed: o.feed,
  hold: Number(o.hold ?? 0),
  seconds: Number(o.seconds ?? 20),
};

const live = (file) => {
  const { format, pictures } = judge(file, options);
  return sums(pictures).map((s) => ({ format, sums: s.split(" ") }));
};

let videos;
if (o.file) videos = [{ name: o.file, file: o.file, want: () => live(o.file) }];
else {
  videos = [...manifest.values()]
    .filter(
      (v) => names.length === 0 || names.some((n) => v.name.startsWith(n)),
    )
    // Streams of several formats can't be judged as they are.
    .filter((v) => !(o["no-deblock"] && (v.parts || v.twin)))
    .map((v) => {
      const file = fileURLToPath(new URL(v.file, directory));
      return {
        name: v.name,
        what: v.what,
        file,
        judged: v.twin && fileURLToPath(new URL(v.twin, directory)),
        want: () => (o["no-deblock"] ? live(file) : expected(manifest, v)),
      };
    });
}
if (videos.length === 0) {
  console.log("No such videos. (node test/corpus.mjs makes them.)");
  process.exit(2);
}

/** What went wrong, a line each. */
function tell(video, r, want) {
  const lines = [];
  if (r.error) lines.push(r.error.split("\n").slice(0, 4).join("\n    "));
  for (const m of r.damage.slice(0, 3)) lines.push(`damage: ${m}`);
  if (r.damage.length > 3) lines.push(`... and ${r.damage.length - 3} more`);
  if (r.count !== want.length)
    lines.push(`${r.count} pictures, should be ${want.length}`);
  if (r.first === null) return lines;
  const { first, wrong } = r;
  const list = frames(readFileSync(video.file));
  const kind = options.feed === "all" ? "" : (list[first.time]?.kind ?? "");
  const f = first.format;
  lines.push(
    `${wrong.length} of ${want.length} pictures are wrong: ${wrong
      .slice(0, 12)
      .map((w) => w.index)
      .join(" ")}${wrong.length > 12 ? " ..." : ""}`,
  );
  const elsewhere = wrong.filter((w) => w.is >= 0 && w.is !== w.index);
  if (elsewhere.length > 0)
    lines.push(
      `out of order: ${elsewhere
        .slice(0, 8)
        .map((w) => `${w.index} should be ${w.is}`)
        .join(", ")}`,
    );
  lines.push(
    `coded first of them: picture ${first.index}, frame ${first.time} as coded (${kind})`,
  );
  // (More pictures than ffmpeg has.)
  if (want[first.index] === undefined) return lines;
  const w = want[first.index].format;
  if (["width", "height", "chroma", "depth"].some((k) => w[k] !== f[k])) {
    lines.push(`it's ${JSON.stringify(f)}, should be ${JSON.stringify(w)}`);
    return lines;
  }
  const formats = new Set(list.map((l) => JSON.stringify(formatOf(l.sps))));
  if (formats.size > 1) return lines;
  let judged;
  try {
    judged = judge(video.judged ?? video.file, options).pictures[first.index];
  } catch (e) {
    lines.push(`(where, only ffmpeg could tell: ${e.message})`);
    return lines;
  }
  const d = diff(first, judged);
  if (d.list.length === 0) lines.push("(this ffmpeg agrees with it)");
  else {
    lines.push(firstWords(first, d));
    if (o.maps) lines.push(`\n${map(d)}`);
  }
  return lines;
}

let good = 0;
let bad = 0;
const start = Date.now();
for (const video of videos) {
  const want = video.want();
  const r = await check(video.file, want, options);
  if (r.ok) {
    good++;
    const each = (r.ms / Math.max(1, r.count)).toFixed(1);
    console.log(`ok     ${video.name}: ${r.count} pictures, ${each} ms each`);
    continue;
  }
  bad++;
  console.log(`WRONG  ${video.name}${video.what ? ` (${video.what})` : ""}`);
  for (const line of tell(video, r, want)) console.log(`    ${line}`);
  if (o.stop) break;
}
console.log(
  `${good} the same, ${bad} wrong${
    good + bad < videos.length
      ? `, ${videos.length - good - bad} not tried`
      : ""
  }, in ${((Date.now() - start) / 1000).toFixed(1)} s`,
);
process.exitCode = bad === 0 ? 0 : 1;
