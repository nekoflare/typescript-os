// Text on the host (src/font): metrics, paragraph directions and shaping
// against fonttest.txt, what kb_text_shape and stb_truetype made of the
// same text, glyphs against the rasterizer's own (hashes), and coverage
// against an independent rasterizer: the outline's nonzero winding sampled
// at 64 x 64 points a pixel, overlapping contours included.
//
//   node tests/fonttest.mjs [-v]     (from kernel/)
import fs from "fs";
import { loadFontModules } from "../tools/fontmodules.mjs";

const verbose = process.argv.includes("-v");
// (What's in fonts/windows is by the machine: fonttest.txt was made without.)
const f = await loadFontModules(/^fonts\/windows\//);
let failures = 0;
let checks = 0;
function fail(msg) {
  failures++;
  if (failures <= 50) console.log(`FAIL: ${msg}`);
}

const unhex = (s) =>
  s === "-"
    ? ""
    : String.fromCharCode(...s.split(",").map((h) => parseInt(h, 16)));
const fnv = (a) => {
  let h = 0x811c9dc5;
  for (const v of a) h = Math.imul(h ^ v, 0x01000193) >>> 0;
  return h.toString(16);
};

const lines = fs
  .readFileSync("tests/fonttest.txt", "utf8")
  .split("\n")
  .filter((l) => l && !l.startsWith("#"));
const info = new Float64Array(5);
const box = new Int32Array(4);
let shaped = 0;
let glyphs = 0;
let rasters = 0;
for (let i = 0; i < lines.length;) {
  const [what, expect] = lines[i].split(" -> ");
  const w = what.split(" ");
  if (w[0] === "info") {
    f.fontInfo(+w[1], +w[2], info);
    const got = Array.from(info).join(" ");
    checks++;
    if (got !== expect)
      fail(`fontInfo(${w[1]}, ${w[2]}): ${got}, not ${expect}`);
    i++;
  } else if (w[0] === "case") {
    // As text.ts does: each part's face and size from its font number.
    const size = +w[1];
    const rtlIn = +w[2];
    const texts = [];
    const faces = [];
    const sizes = [];
    for (const p of w.slice(3)) {
      const [font, text] = p.split(":");
      f.fontInfo(+font, size, info);
      texts.push(unhex(text));
      faces.push(info[0]);
      sizes.push(info[1]);
    }
    const rtl = rtlIn < 0 ? f.firstStrongRtl(texts) : rtlIn === 1;
    const n = f.shapeParts(texts, faces, sizes, texts.length, rtl);
    const out = f.shaped();
    const [eRtl, eWidth] = expect.split(" ");
    const want = [];
    for (i++; i < lines.length && lines[i].startsWith("g "); i++)
      want.push(lines[i].split(" ").slice(1).map(Number));
    shaped++;
    glyphs += want.length;
    checks++;
    let ok =
      (rtl ? "1" : "0") === eRtl && out[0] === +eWidth && n === want.length;
    for (let k = 0; ok && k < n; k++)
      for (let j = 0; j < 8; j++)
        if (Math.fround(out[1 + 8 * k + j]) !== Math.fround(want[k][j]))
          ok = false;
    if (!ok) {
      fail(
        `shaping ${JSON.stringify(texts)} at ${size}${rtlIn < 0 ? "" : rtlIn ? ", right to left" : ", left to right"}`,
      );
      if (verbose || failures <= 5) {
        console.log(
          `  rtl ${rtl ? 1 : 0} (${eRtl}), width ${out[0]} (${eWidth}), ${n} glyphs (${want.length}):`,
        );
        for (let k = 0; k < Math.max(n, want.length); k++)
          console.log(
            `  ${k < n ? Array.from(out.subarray(1 + 8 * k, 9 + 8 * k)).join(" ") : "-"}  |  ${want[k] ? want[k].join(" ") : "-"}`,
          );
      }
    }
  } else if (w[0] === "raster") {
    const coverage = f.rasterize(+w[1], +w[2], +w[3], +w[4], box);
    const got = coverage
      ? `${box[0]} ${box[1]} ${box[2]} ${box[3]} ${fnv(coverage)}`
      : "null";
    rasters++;
    checks++;
    if (got !== expect)
      fail(
        `glyph ${w[2]} of face ${w[1]} at ${w[3]}, ${w[4]}/4: ${got}, not ${expect}`,
      );
    // The pixel strikes' glyphs are whole pixels.
    if (coverage && +w[1] >= 20 && +w[1] < 36)
      for (const v of coverage)
        if (v !== 0 && v !== 255) {
          fail(`glyph ${w[2]} of pixel face ${w[1]} has a pixel at ${v}`);
          break;
        }
    i++;
  } else {
    fail(`fonttest.txt: ${lines[i]}`);
    i++;
  }
}

// The rasterizer against point sampling: glyphs with curves, thin
// features, overlapping contours and composites.
const S = 64;
function sampled(face, glyph, size, shift) {
  const fc = f.face(face);
  const coverage = f.rasterize(face, glyph, size, Math.round(shift * 4), box);
  if (!coverage) return;
  const [bx, by, w, h] = box;
  // The outline's points, in pixels, and its edges as quadratic curves cut
  // much finer than the rasterizer does.
  const o = { x: [], y: [], on: [], ends: [] };
  const outline = new f.Outline();
  fc.outline(glyph, outline, 1, 0, 0, 1, 0, 0, 0);
  const scale = size / fc.unitsPerEm;
  const ex = [];
  let start = 0;
  for (let c = 0; c < outline.contours; c++) {
    const end = outline.ends[c];
    const pts = [];
    for (let p = start; p < end; p++)
      pts.push([
        outline.x[p] * scale + shift,
        -outline.y[p] * scale,
        outline.onCurve[p],
      ]);
    start = end;
    // On-curve points between consecutive off-curve ones.
    const full = [];
    for (let p = 0; p < pts.length; p++) {
      const a = pts[p];
      const b = pts[(p + 1) % pts.length];
      full.push(a);
      if (!a[2] && !b[2]) full.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, 1]);
    }
    let first = full.findIndex((p) => p[2]);
    const seq = full.slice(first).concat(full.slice(0, first));
    seq.push(seq[0]);
    for (let p = 0; p + 1 < seq.length;) {
      if (seq[p + 1][2]) {
        ex.push([seq[p][0], seq[p][1], seq[p + 1][0], seq[p + 1][1]]);
        p++;
      } else {
        const [a, b, cc] = [seq[p], seq[p + 1], seq[p + 2]];
        let px = a[0];
        let py = a[1];
        for (let k = 1; k <= 64; k++) {
          const t = k / 64;
          const x =
            (1 - t) * (1 - t) * a[0] + 2 * (1 - t) * t * b[0] + t * t * cc[0];
          const y =
            (1 - t) * (1 - t) * a[1] + 2 * (1 - t) * t * b[1] + t * t * cc[1];
          ex.push([px, py, x, y]);
          px = x;
          py = y;
        }
        p += 2;
      }
    }
  }
  let worst = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let inside = 0;
      for (let sy = 0; sy < S; sy++) {
        const py = by + y + (sy + 0.5) / S;
        // Crossings of the sample row, with their windings, then each
        // sample's winding from the left.
        const cross = [];
        for (const [x0, y0, x1, y1] of ex)
          if ((y0 <= py && y1 > py) || (y1 <= py && y0 > py))
            cross.push([
              x0 + ((py - y0) * (x1 - x0)) / (y1 - y0),
              y1 > y0 ? 1 : -1,
            ]);
        cross.sort((a, b) => a[0] - b[0]);
        for (let sx = 0; sx < S; sx++) {
          const px = bx + x + (sx + 0.5) / S;
          let wind = 0;
          for (const [cx, d] of cross) if (cx < px) wind += d;
          if (wind) inside++;
        }
      }
      const want = Math.round((inside * 255) / (S * S));
      const d = Math.abs(want - coverage[y * w + x]);
      if (d > worst) worst = d;
    }
  checks++;
  // Sampling's own error: an edge across a pixel moves its coverage by up
  // to a 64th.
  if (worst > 5)
    fail(
      `glyph ${glyph} of face ${face} at ${size}: ${worst}/255 off sampling`,
    );
  else if (verbose)
    console.log(
      `glyph ${glyph} of face ${face} at ${size}: within ${worst}/255`,
    );
}
for (const [face, cp, size, shift] of [
  [0, 0x40, 13, 0.25], // @: curves within curves
  [0, 0x51, 16, 0.5], // Q
  [0, 0xe5, 11, 0], // å: a composite
  [0, 0x1ec7, 20, 0.75], // ệ: two marks on it
  [8, 0x26, 12, 0.25], // & in serif
  [1, 0x2030, 9, 0.5], // ‰ bold, small
  [12, 0x0644, 18, 0], // Arabic lam
  [16, 0x0915, 14, 0.25], // Devanagari ka
  [2, 0x49, 7, 0.5], // a thin oblique I
]) {
  const fc = f.face(face);
  sampled(face, fc.glyphId(cp), size, shift);
}
// Glyphs whose contours overlap (some of DejaVu's and Noto's are drawn so):
// the union counts once.
for (const glyph of [1482, 2535, 1430]) sampled(0, glyph, 16, 0);
sampled(12, 777, 32, 0.25);
sampled(13, 1059, 24, 0);

console.log(
  `${shaped} lines shaped (${glyphs} glyphs), ${rasters} glyphs rasterized, ${checks} checks, ${failures} failed`,
);
if (failures) {
  console.log("FAIL");
  process.exit(1);
}
