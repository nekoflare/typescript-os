// Random streams with random options (generate/), as long as it's let:
// what our decoder makes of each has to be what ffmpeg does.
//
//   node test/soak.mjs [--from N] [--count N] [--seconds N]   (1, 1000, 50)
//   node test/soak.mjs --from N --count 1 --options '{"cabac":false}'
//                                  others than the number's: to narrow down
//
// Streams that differ stay in tmp/soak/, for run.mjs --file and look.mjs.
// ffmpeg isn't always right: generate/stream.js's `beyond` says where it is
// known not to be. The specification decides.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Stream } from "./generate/stream.js";
import { check } from "./lib/check.js";
import { anyOptions } from "./lib/generated.js";
import { judge, sums } from "./lib/judge.js";

const { values: o } = parseArgs({
  options: {
    from: { type: "string", default: "1" },
    count: { type: "string", default: "1000" },
    seconds: { type: "string", default: "50" },
    options: { type: "string", default: "{}" },
  },
});
const directory = fileURLToPath(new URL("../tmp/soak/", import.meta.url));
mkdirSync(directory, { recursive: true });
const until = Date.now() + Number(o.seconds) * 1000;
const from = Number(o.from);
const extra = JSON.parse(o.options);
let tried = 0;
let bad = 0;
for (let seed = from; seed < from + Number(o.count); seed++) {
  if (Date.now() > until) break;
  const options = { ...anyOptions(seed), ...extra };
  const file = `${directory}${seed}.h264`;
  tried++;
  let said = "";
  try {
    writeFileSync(file, new Stream(options).make());
    const judged = judge(file);
    if (judged.pictures.length !== options.frames)
      said = `ffmpeg has ${judged.pictures.length} pictures of ${options.frames}`;
    const want = sums(judged.pictures).map((s) => ({
      format: judged.format,
      sums: s.split(" "),
    }));
    const r = await check(file, want, {});
    if (r.error) said ||= r.error.split("\n").slice(0, 2).join(" ");
    if (r.damage.length > 0) said ||= `damage: ${r.damage[0]}`;
    if (r.wrong.length > 0)
      said ||= `${r.wrong.length} of ${want.length} pictures differ, picture ${r.first.index} (frame ${r.first.time} as coded) first`;
    if (!r.ok) said ||= `${r.count} pictures, should be ${want.length}`;
  } catch (e) {
    said = (e.message.startsWith(file) ? e.message : e.stack).slice(0, 600);
  }
  if (said === "") {
    rmSync(file, { force: true });
    continue;
  }
  bad++;
  console.log(`${seed}: ${said}\n    ${JSON.stringify(options)}`);
}
console.log(
  `${tried} streams from number ${from} on, ${bad} differ${tried < Number(o.count) ? ` (time's up at ${from + tried})` : ""}`,
);
process.exitCode = bad === 0 ? 0 : 1;
