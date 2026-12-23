// Makes the videos of lib/corpus.js with ffmpeg (libx264), and generate/'s,
// and the manifest of what ffmpeg decodes of each:
//
//   node test/corpus.mjs [NAMES...]      into tmp/corpus/, those that aren't
//                                        there yet
//   node test/corpus.mjs --again NAMES   anew
//   node test/corpus.mjs --git           the few that are kept in videos/
//
// A name may be a beginning ("i-"). One process at a time, and none long;
// it stops after 50 seconds, says so, and goes on when it's run again.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { Stream } from "./generate/stream.js";
import { corpus, sourceOf } from "./lib/corpus.js";
import { generated } from "./lib/generated.js";
import { judge, run, sums } from "./lib/judge.js";
import { MADE, readManifest, VIDEOS, writeManifest } from "./lib/manifest.js";
import { frames } from "./lib/stream.js";

const MEDIA =
  process.env.H264_MEDIA ?? `${process.env.HOME}/Desktop/Projects/JSOS/media`;

const words = process.argv.slice(2);
const again = words.includes("--again");
const git = words.includes("--git");
const names = words.filter((w) => !w.startsWith("--"));
const until = Date.now() + 50_000;

const wanted = (name) =>
  names.length === 0 || names.some((n) => name.startsWith(n));

/** Encode `video` to `file`; what went wrong, or "". */
function encode(video, file) {
  const input = video.media
    ? ["-ss", String(video.from), "-i", `${MEDIA}/${video.media}`]
    : ["-f", "lavfi", "-i", sourceOf(video)];
  let args = video.args;
  if (args === undefined) {
    const params = { ...video.x264, threads: 1 };
    const text = Object.entries(params)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${v}`)
      .join(":");
    args = ["-c:v", video.rgb ? "libx264rgb" : "libx264"];
    args.push("-preset", video.preset, "-pix_fmt", video.pix);
    if (video.media) args.push("-vf", `scale=${video.size.replace("x", ":")}`);
    if (video.profile) args.push("-profile:v", video.profile);
    args.push("-x264-params", text);
    // x264's options, as text, would be most of a small video.
    if (!video.sei) args.push("-bsf:v", "filter_units=remove_types=6");
  }
  const done = run("ffmpeg", [
    ...["-v", "error", "-nostdin", "-y", "-threads", "1"],
    ...(video.before ?? []),
    ...input,
    ...["-frames:v", String(video.frames), "-an", ...args, "-f", "h264", file],
  ]);
  return done.ok && done.err === "" ? "" : done.err.trim() || "it failed";
}

const manifest = readManifest(MADE);

/** Put `file`, a new one, into the manifest: its pictures are those ffmpeg has of `judged`. */
function enter(name, what, file, judged = file) {
  const { format, pictures, frames: count } = judge(judged);
  if (pictures.length !== count)
    console.log(`${name}: ${count} frames, but ffmpeg has ${pictures.length}`);
  manifest.set(name, {
    name,
    what,
    file: `${name}.h264`,
    ...format,
    kinds: kindsOf(file),
    // Whose pictures they are, where ffmpeg can't decode it itself.
    ...(judged === file ? {} : { twin: `${name}.twin` }),
    pictures: sums(pictures),
  });
  writeManifest(MADE, manifest);
  const size = statSync(file).size;
  console.log(
    `${name}: ${pictures.length} pictures, ${format.width}x${format.height}, ${size} bytes: ${what}`,
  );
}

/** How many frames there are of each kind, as text. */
function kindsOf(file) {
  const kinds = new Map();
  for (const f of frames(readFileSync(file)))
    kinds.set(f.kind, (kinds.get(f.kind) ?? 0) + 1);
  return [...kinds].map(([k, n]) => `${n} ${k}`).join(", ");
}

function make() {
  mkdirSync(fileURLToPath(MADE), { recursive: true });
  for (const video of [...corpus, ...generated]) {
    const { name, what } = video;
    if (!wanted(name)) continue;
    const file = fileURLToPath(new URL(`${name}.h264`, MADE));
    if (!again && manifest.has(name) && existsSync(file)) continue;
    if (Date.now() > until) {
      console.log("Not all of them yet: run it again.");
      return false;
    }
    if (video.generate) {
      writeFileSync(file, new Stream(video.generate).make());
      let judged = file;
      if (video.twin) {
        judged = file.replace(/\.h264$/, ".twin");
        const options = { ...video.generate, ...video.twin };
        writeFileSync(judged, new Stream(options).make());
      }
      enter(name, what, file, judged);
      continue;
    }
    if (video.parts) {
      const parts = video.parts.map((p) => manifest.get(p));
      if (parts.includes(undefined)) {
        console.log(`${name}: left out, as its parts aren't there`);
        continue;
      }
      const files = parts.map((p) => readFileSync(new URL(p.file, MADE)));
      writeFileSync(file, Buffer.concat(files));
      manifest.set(name, {
        name,
        what,
        file: `${name}.h264`,
        parts: video.parts,
      });
      writeManifest(MADE, manifest);
      console.log(`${name}: ${video.parts.join(" + ")}`);
      continue;
    }
    const error = encode(video, file);
    if (error !== "") {
      rmSync(file, { force: true });
      if (video.args === undefined) throw new Error(`${name}: ${error}`);
      console.log(`${name}: left out, as there's no such encoder here`);
      continue;
    }
    enter(name, what, file);
  }
  return true;
}

/** Copy those marked `git` to videos/, with a manifest of their own. */
function keep() {
  const dir = fileURLToPath(VIDEOS);
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(dir)) rmSync(`${dir}/${f}`);
  const kept = new Map();
  let bytes = 0;
  for (const { name, git } of [...corpus, ...generated]) {
    if (!git) continue;
    const entry = manifest.get(name);
    if (entry === undefined) throw new Error(`${name} isn't made yet`);
    copyFileSync(new URL(entry.file, MADE), new URL(entry.file, VIDEOS));
    bytes += statSync(new URL(entry.file, VIDEOS)).size;
    kept.set(name, entry);
  }
  writeManifest(VIDEOS, kept);
  bytes += statSync(new URL("manifest.json", VIDEOS)).size;
  console.log(`${kept.size} videos kept in git, ${bytes} bytes`);
}

if (make() && git) keep();
