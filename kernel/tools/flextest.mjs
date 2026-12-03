// Flexbox layout (src/flexbox/) on the host, against what Yoga made of the
// same trees: tools/flextest.txt has random scripts of what ../layout.ts
// does (new nodes, styles, children inserted and removed, text dirtied,
// nodes freed, layouts at a size), with what Yoga 3.2.2 printed after each
// layout, built to compute in float32 as its source says (no multiply and
// add fused into one rounding): every call of the measure callback, then
// each node's flags and layout. The engine has to print the same, to the
// bit.
//
//   node tools/flextest.mjs [CASE]     (from kernel/; CASE: just that one, all it prints shown)
//
// The fixture's lines are operations on nodes numbered by the script, with
// what Yoga printed after a C or R as "> " lines:
//   case NAME                  a script of its own (Z ends it: every node goes)
//   N node text                a node; text (1) is measured by the callback below
//   T node lineHeight mode count width...   a text node's words (mode 1: a
//                              negative width, 2: a NaN height, 3: throws when
//                              measured at most some width)
//   F node                     freed (layout.ts's freeNode)
//   I parent node index        inserted, X parent node  removed
//   D node                     its text changed (markDirty)
//   S node prop value unit     setStyle (src/flexbox/node.ts's Prop and Unit)
//   C root width height        laid out; prints "m node width mode height mode"
//                              for each measurement, "threw" if the callback
//                              did, and "n node hasNewLayout dirty left top
//                              right bottom width height" for every node
//   R node                     layout.ts's result: "r node -" or "r node x y w h"
// Numbers are the shortest that are the same float.
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";

const only = process.argv[2];

const out = path.join(os.tmpdir(), `jsos-flextest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `export * from "./src/flexbox/node"; export { calculateLayout } from "./src/flexbox/calculate";`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "error",
});
const F = await import(out);
fs.unlinkSync(out);

/** The shortest decimal that's the same float (marked if it's no float). */
function num(x) {
  if (x !== x) return "NaN";
  if (Object.is(x, -0)) return "-0";
  for (let p = 1; p <= 9; p++) {
    const s = String(Number(x.toPrecision(p)));
    if (Math.fround(Number(s)) === x) return s;
  }
  return `${x}(not a float)`;
}

let nodes = [];
let texts = [];
let printed = [];

/** Text: words of the given widths, 4 apart, wrapped at the width it may take. */
function measure(id, width, widthMode, height, heightMode) {
  printed.push(
    `m ${id} ${num(width)} ${widthMode} ${num(height)} ${heightMode}`,
  );
  const t = texts[id];
  if (t.mode === 3 && widthMode === 2) throw new Error("measured");
  const max = widthMode === 0 ? Infinity : width;
  let lines = t.words.length ? 1 : 0;
  let lineWidth = 0;
  let widest = 0;
  for (const w of t.words) {
    if (lineWidth > 0 && lineWidth + 4 + w > max) {
      lines++;
      if (lineWidth > widest) widest = lineWidth;
      lineWidth = w;
    } else lineWidth = lineWidth > 0 ? lineWidth + 4 + w : w;
  }
  if (lineWidth > widest) widest = lineWidth;
  let w = widthMode === 1 ? width : widest < max ? widest : max;
  let h = lines * t.lineHeight;
  if (heightMode === 1) h = height;
  else if (heightMode === 2) h = h < height ? h : height;
  if (t.mode === 1) w = -w - 1;
  if (t.mode === 2) h = NaN;
  return [w, h];
}

function node(i) {
  const n = nodes[i];
  if (n === undefined) throw new Error(`no node ${i}`);
  return n;
}

/** Runs an operation; returns what it printed. */
function run(line) {
  const a = line.split(" ");
  const k = a.slice(1).map(Number);
  printed = [];
  switch (a[0]) {
    case "N":
      nodes[k[0]] = new F.FlexNode(k[0], k[1] === 1);
      texts[k[0]] = { lineHeight: 10, mode: 0, words: [] };
      break;
    case "T":
      texts[k[0]] = {
        lineHeight: k[1],
        mode: k[2],
        words: k.slice(4, 4 + k[3]),
      };
      break;
    case "F":
      F.detachNode(node(k[0]));
      nodes[k[0]] = undefined;
      break;
    case "I":
      F.insertChildNode(node(k[0]), node(k[1]), k[2]);
      break;
    case "X":
      F.removeChildNode(node(k[0]), node(k[1]));
      break;
    case "D":
      F.markNodeDirty(node(k[0]));
      break;
    case "S":
      F.setNodeStyle(node(k[0]), k[1], k[2], k[3]);
      break;
    case "C":
      try {
        F.calculateLayout(node(k[0]), k[1], k[2], measure);
      } catch (e) {
        if (e.message !== "measured") throw e;
        printed.push("threw");
      }
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n === undefined) continue;
        printed.push(
          `n ${i} ${+n.hasNewLayout} ${+n.isDirty} ${num(n.left)} ${num(n.top)} ${num(n.right)} ${num(n.bottom)} ${num(n.width)} ${num(n.height)}`,
        );
      }
      break;
    case "R": {
      const n = node(k[0]);
      if (!n.hasNewLayout) printed.push(`r ${k[0]} -`);
      else {
        n.hasNewLayout = false;
        printed.push(
          `r ${k[0]} ${num(n.left)} ${num(n.top)} ${num(n.width)} ${num(n.height)}`,
        );
      }
      break;
    }
    case "Z":
      nodes = [];
      texts = [];
      break;
    default:
      throw new Error(`bad line: ${line}`);
  }
  return printed;
}

const lines = fs
  .readFileSync(new URL("flextest.txt", import.meta.url), "utf8")
  .split("\n");
let cases = 0;
let layouts = 0;
let failures = 0;
let name = "";
let skip = false;
let failed = false;
let got = [];
let at = 0;

function fail(line, why) {
  failures++;
  failed = true;
  console.log(`FAIL: case ${name}, line ${line}: ${why}`);
}

/** What the last operation printed beyond what Yoga did. */
function extra(line) {
  if (!failed && at < got.length) fail(line, `printed more: ${got[at]}`);
  got = [];
  at = 0;
}

for (let i = 0; i < lines.length; i++) {
  const l = lines[i];
  if (l === "" || l.startsWith("#")) continue;
  if (l.startsWith("case ")) {
    if (!skip) extra(i);
    name = l.slice(5);
    skip = only !== undefined && name !== only;
    failed = false;
    nodes = [];
    texts = [];
    if (!skip) cases++;
    continue;
  }
  if (skip || failed) continue;
  if (l.startsWith("> ")) {
    const want = l.slice(2);
    const have = got[at++];
    if (only !== undefined)
      console.log(have === want ? `> ${have}` : `! ${have}`);
    if (have !== want) fail(i + 1, `${have ?? "(nothing)"}, Yoga's: ${want}`);
    continue;
  }
  extra(i);
  if (failed) continue;
  if (only !== undefined) console.log(l);
  try {
    got = run(l);
  } catch (e) {
    fail(i + 1, `${l}: ${e.stack}`);
    continue;
  }
  if (l[0] === "C") layouts++;
}
if (!skip) extra(lines.length);
console.log(
  `${cases} cases, ${layouts} layouts: ${failures ? `${failures} failures` : "all as Yoga laid them out"}`,
);
process.exit(failures ? 1 : 0);
