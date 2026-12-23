// Damages videos in many ways, and sees that the decoder never hangs or
// throws anything but H264Errors:
//
//   node test/damage.mjs [NAMES...]   of tmp/corpus/
//     --from N, --count N             which numbers' damage (0, 20)
//     --seconds N                     how long all of it may take (50)
//
// With H264_DIST at what bounds.mjs made, it also sees that nothing is read
// or written outside an array.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { check } from "./lib/check.js";
import { damaged, KINDS } from "./lib/damage.js";
import { MADE, readManifest } from "./lib/manifest.js";
import { frames } from "./lib/stream.js";

const { values: o, positionals: names } = parseArgs({
  allowPositionals: true,
  options: {
    from: { type: "string", default: "0" },
    count: { type: "string", default: "20" },
    seconds: { type: "string", default: "50" },
  },
});
const until = Date.now() + Number(o.seconds) * 1000;
const videos = [...readManifest(MADE).values()].filter(
  (v) => names.length === 0 || names.some((n) => v.name.startsWith(n)),
);
let tried = 0;
const failures = new Map();
const from = Number(o.from);
let last = from;
all: for (let seed = from; seed < from + Number(o.count); seed++)
  for (const { name, file } of videos) {
    const data = readFileSync(new URL(file, MADE));
    const whole = frames(data).map((f) => data.subarray(f.start, f.end));
    for (const kind of Object.keys(KINDS)) {
      if (Date.now() > until) break all;
      const samples = damaged(whole, kind, seed);
      const r = await check(null, null, { samples, goOn: true, seconds: 10 });
      tried++;
      last = seed;
      if (r.error === "") continue;
      // The same place in the code is the same failure.
      const at = r.error.split("\n").slice(0, 2).join(" ");
      const known = failures.get(at);
      if (known) known.count++;
      else {
        failures.set(at, { count: 1 });
        console.log(`${name}, ${kind}, number ${seed}:\n    ${r.error}`);
      }
    }
  }
console.log(
  `${tried} damaged streams of numbers ${from} to ${last}, ${failures.size} kinds of failure`,
);
for (const [at, { count }] of failures) console.log(`${count} times: ${at}`);
process.exitCode = failures.size === 0 ? 0 : 1;
