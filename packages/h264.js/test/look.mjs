// Shows where a picture differs from ffmpeg's:
//
//   node test/look.mjs NAME [PICTURE]    of tmp/corpus/, or a path; the
//                                        picture's number in output order,
//                                        or the first that's coded wrong
//   --git, --no-deblock                  as run.mjs's
//   --mb COLUMN,ROW                      this macroblock rather than the
//                                        first that differs
//   --png FILE                           ours, ffmpeg's and the difference
//                                        side by side
//
// It prints a map of the macroblocks that differ, one of all types, and of
// one macroblock what the decoder keeps of it and the samples: ours, with
// ffmpeg's where they differ.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { diff, firstWords, map, typeName } from "./lib/diff.js";
import { judge, planesOf, run } from "./lib/judge.js";
import { MADE, readManifest, VIDEOS } from "./lib/manifest.js";
import { play } from "./lib/play.js";
import { frames } from "./lib/stream.js";

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    git: { type: "boolean" },
    "no-deblock": { type: "boolean" },
    mb: { type: "string" },
    png: { type: "string" },
  },
});
const [name, number] = positionals;
if (name === undefined) {
  console.log("node test/look.mjs NAME [PICTURE] (see its head)");
  process.exit(2);
}
let file = name;
let judged;
if (!existsSync(name)) {
  const directory = o.git ? VIDEOS : MADE;
  const entry = readManifest(directory).get(name);
  if (entry === undefined) {
    console.log(`There's no video ${name}.`);
    process.exit(2);
  }
  file = fileURLToPath(new URL(entry.file, directory));
  if (entry.twin) judged = fileURLToPath(new URL(entry.twin, directory));
}
const options = {
  deblock: !o["no-deblock"],
  onDamage: (m) => console.log(`damage: ${m}`),
};
const data = readFileSync(file);
const { format, pictures } = judge(judged ?? file, options);
const ours = [];
try {
  await play(data, options, (p) => ours.push(p));
} catch (e) {
  console.log(e.stack);
}
console.log(`${ours.length} pictures, ffmpeg has ${pictures.length}`);

const same = (p, i) =>
  pictures[i] !== undefined &&
  p.planes.every((plane, n) => plane.equals(pictures[i][n]));
let index = number === undefined ? -1 : Number(number);
if (index < 0)
  ours.forEach((p, i) => {
    if (!same(p, i) && (index < 0 || p.time < ours[index].time)) index = i;
  });
if (index < 0) {
  console.log("They're all the same.");
  process.exit(0);
}
const got = ours[index];
const want = pictures[index];
if (got === undefined || want === undefined) {
  console.log(`There's no picture ${index} of both.`);
  process.exit(1);
}
if (got.planes.some((p, n) => p.length !== want[n]?.length)) {
  console.log(`Ours is ${JSON.stringify(got.format)}, ffmpeg's`, format);
  process.exit(1);
}
const list = frames(data);
console.log(
  `Picture ${index}, frame ${got.time} as coded: ${list[got.time]?.kind}`,
);
const d = diff(got, want);
if (d.list.length === 0) console.log("It's the same.");
else {
  console.log(firstWords(got, d));
  console.log(`\nWhat differs (. nothing, Y luma, C chroma, # both):`);
  console.log(map(d));
}

console.log("\nMacroblocks (! differs):");
const names = [...got.mbs.type].map(
  (t, i) => (d.cells[i] ? "!" : "") + typeName(t),
);
const wide = Math.max(...names.map((n) => n.length)) + 1;
for (let y = 0; y < d.mbHeight; y++)
  console.log(
    String(y).padStart(4) +
      names
        .slice(y * d.mbWidth, (y + 1) * d.mbWidth)
        .map((n) => n.padStart(wide))
        .join(""),
  );

let mb = d.list[0]?.mb;
if (o.mb) {
  const [x, y] = o.mb.split(",").map(Number);
  mb = y * d.mbWidth + x;
}
if (mb !== undefined) {
  // Decode again up to this frame: its MbInfo is there then.
  try {
    const decoder = await play(
      data,
      { deblock: options.deblock, until: got.time + 1 },
      () => {},
    );
    tellMacroblock(decoder.ctx, mb);
  } catch (e) {
    console.log(`(What's kept of it can't be told: ${e.message})`);
  }
  tellSamples(mb);
}
if (o.png) savePng(o.png);

function tellMacroblock(ctx, mb) {
  const { mbs, pic } = ctx;
  const slice = (array, size) => [
    ...array.subarray(mb * size, (mb + 1) * size),
  ];
  const rows = (values, n) => {
    const out = [];
    for (let i = 0; i < values.length; i += n)
      out.push(values.slice(i, i + n).join(" "));
    return out.join(" | ");
  };
  const type = pic.mbType[mb];
  console.log(
    `\nMacroblock ${mb} (column ${mb % d.mbWidth}, row ${Math.floor(mb / d.mbWidth)}): ${typeName(type)}, slice ${mbs.slice[mb]}, QP ${mbs.qp[mb]}, cbp ${mbs.cbp[mb]}, filter idc ${mbs.filter[mb] & 3}`,
  );
  console.log(
    `  coded ${slice(mbs.coded, 3).map((v) => v.toString(16))}, DC ${mbs.codedDc[mb]}, chroma mode ${mbs.chromaMode[mb]}, direct ${mbs.direct[mb]}`,
  );
  if (type & 7) console.log(`  modes ${rows(slice(mbs.intraMode, 16), 4)}`);
  else {
    const ref = slice(pic.ref, 8);
    const to = slice(pic.refPic, 8);
    const mv = slice(pic.mv, 64);
    for (const l of [0, 1]) {
      const r = ref.slice(l * 4, l * 4 + 4);
      if (r.every((v) => v < 0)) continue;
      const vectors = [];
      for (let b = 0; b < 16; b++) {
        const b8 = (b >> 3) * 2 + ((b >> 1) & 1);
        const at = l * 32 + b * 2;
        vectors.push(r[b8] < 0 ? "-" : `${mv[at]},${mv[at + 1]}`);
      }
      console.log(
        `  list ${l}: ref ${r.join(" ")} (picture*4+structure ${to.slice(l * 4, l * 4 + 4).join(" ")}), mv ${rows(vectors, 4)}`,
      );
    }
  }
}

function tellSamples(mb) {
  const col = mb % d.mbWidth;
  const row = Math.floor(mb / d.mbWidth);
  const field = got.mbs.type[mb] & 0x1000;
  planesOf(format).forEach((p, n) => {
    if (d.list.length > 0 && !(d.cells[mb] & (1 << n))) return;
    const w = n > 0 && format.chroma !== 3 ? 8 : 16;
    const h = n > 0 && format.chroma === 1 ? 8 : 16;
    const left = got.mbs.cropLeft >> (w === 8 ? 1 : 0);
    const top = got.mbs.cropTop >> (h === 8 ? 1 : 0);
    console.log(`  ${p.name}: ours (ffmpeg's)`);
    for (let y = 0; y < h; y++) {
      const line = field ? (row & ~1) * h + 2 * y + (row & 1) : row * h + y;
      const cells = [];
      for (let x = 0; x < w; x++) {
        const px = col * w + x - left;
        const py = line - top;
        if (px < 0 || py < 0 || px >= p.width || py >= p.height) {
          cells.push("-");
          continue;
        }
        const i = py * p.width + px;
        const at = (b) => (format.depth > 8 ? b.readUInt16LE(2 * i) : b[i]);
        const a = at(got.planes[n]);
        const b = at(want[n]);
        cells.push(a === b ? `${a}` : `${a}(${b})`);
      }
      const each = format.depth > 8 ? 12 : 9;
      console.log(`  ${cells.map((c) => c.padStart(each)).join("")}`);
    }
  });
}

/** Luma: ours, ffmpeg's, and how far they are apart, times 8. */
function savePng(path) {
  const { width, height, depth } = format;
  const at = (plane, i) =>
    depth > 8 ? plane.readUInt16LE(2 * i) >> (depth - 8) : plane[i];
  const out = Buffer.alloc(width * 3 * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const a = at(got.planes[0], y * width + x);
      const b = at(want[0], y * width + x);
      const line = y * width * 3 + x;
      out[line] = a;
      out[line + width] = b;
      out[line + 2 * width] = Math.min(255, Math.abs(a - b) * 8);
    }
  const args = `-v error -y -f rawvideo -pix_fmt gray -s ${width * 3}x${height} -i -`;
  run("ffmpeg", [...args.split(" "), "-frames:v", "1", path], out);
  console.log(`\n${path}: ours, ffmpeg's, the difference (luma)`);
}
