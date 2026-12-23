// Where two pictures differ, in macroblocks.
import { planesOf } from "./judge.js";

/** `Mb`'s bits (src/mbtypes.ts). */
const FIELD = 0x1000;

/** A macroblock's type (`Mb` bits) in a few letters: "I4", "P16x8", "Bskip/f": /8 for 8x8 transforms, /f for a field macroblock. "?": it was never decoded. */
export function typeName(type) {
  if (type === undefined || (type & 0xff) === 0) return "?";
  const b = type & 0x2000 ? "B" : "P";
  let s;
  if (type & 1) s = type & 0x800 ? "I8" : "I4";
  else if (type & 2) s = "I16";
  else if (type & 4) s = "PCM";
  else if (type & 0x100) s = `${b}skip`;
  else if (type & 0x200) s = `${b}dir`;
  else
    s =
      b +
      (type & 0x10
        ? "16x16"
        : type & 0x20
          ? "16x8"
          : type & 0x40
            ? "8x16"
            : "8x8");
  if (type & 0x800 && !(type & 1)) s += "/8";
  if (type & FIELD) s += "/f";
  return s;
}

const sampleAt = (plane, i, depth) =>
  depth > 8 ? plane[2 * i] | (plane[2 * i + 1] << 8) : plane[i];

/**
 * Compare `got` (play's picture, which knows its macroblocks) with
 * `want`, the judge's planes. Macroblocks are numbered as the decoder stores
 * them (src/picture.ts): in pairs of field ones the top field's is in the
 * upper row. Returns { mbWidth, mbHeight, cells, list }: `cells[mb]` has a
 * bit for each plane that differs; `list` those that differ, in the order
 * they were coded in: { mb, col, row, planes: [{ plane, x, y, px, py, got,
 * want, count, most }] }: for each plane the first sample that differs, (x,
 * y) in the macroblock (in its field's lines) and (px, py) in the picture;
 * how many do, and by how much at most.
 */
export function diff(got, want) {
  const { mbs, format } = got;
  const mbWidth = mbs.width;
  const mbHeight = mbs.height;
  const cells = new Uint8Array(mbWidth * mbHeight);
  const found = new Map();
  const planes = planesOf(format);
  planes.forEach((p, n) => {
    const sx = n > 0 && format.chroma !== 3 ? 1 : 0;
    const sy = n > 0 && format.chroma === 1 ? 1 : 0;
    const w = 16 >> sx;
    const h = 16 >> sy;
    for (let py = 0; py < p.height; py++) {
      const y = py + (mbs.cropTop >> sy);
      for (let px = 0; px < p.width; px++) {
        const i = py * p.width + px;
        const a = sampleAt(got.planes[n], i, format.depth);
        const b = sampleAt(want[n], i, format.depth);
        if (a === b) continue;
        const x = px + (mbs.cropLeft >> sx);
        const col = Math.floor(x / w);
        const pair = 2 * Math.floor(y / (2 * h));
        const field =
          pair + 1 < mbHeight && mbs.type[pair * mbWidth + col] & FIELD;
        const row = field ? pair + (y & 1) : Math.floor(y / h);
        const inside = field ? (y - pair * h) >> 1 : y - row * h;
        const mb = row * mbWidth + col;
        cells[mb] |= 1 << n;
        let entry = found.get(mb);
        if (entry === undefined) {
          entry = { mb, col, row, planes: [] };
          found.set(mb, entry);
        }
        let of = entry.planes.find((q) => q.plane === p.name);
        if (of === undefined) {
          of = { plane: p.name, x: x - col * w, y: inside, px, py };
          Object.assign(of, { got: a, want: b, count: 0, most: 0 });
          entry.planes.push(of);
        }
        of.count++;
        of.most = Math.max(of.most, Math.abs(a - b));
      }
    }
  });
  // In coded order: field pictures one field after the other, MBAFF in
  // pairs.
  const order = (e) =>
    mbs.coding === 1
      ? (e.row & 1) * 1e6 + e.mb
      : mbs.coding === 2
        ? (((e.row >> 1) * mbWidth + e.col) * 2 + (e.row & 1)) | 0
        : e.mb;
  const list = [...found.values()].sort((a, b) => order(a) - order(b));
  return { mbWidth, mbHeight, cells, list };
}

/** `diff`'s first macroblock in a line of words. */
export function firstWords(got, d) {
  const { mb, col, row, planes } = d.list[0];
  const type = typeName(got.mbs.type[mb]);
  const parts = planes.map(
    (p) =>
      `${p.plane} (${p.x}, ${p.y}): ${p.got} should be ${p.want}` +
      ` (${p.count} samples, by up to ${p.most})`,
  );
  return `${d.list.length} macroblocks differ, the first at column ${col}, row ${row} (${type}): ${parts.join("; ")}`;
}

/** A picture of `d` in letters, a macroblock each: "." is the same, "Y" luma, "C" chroma, "#" both. */
export function map(d) {
  const lines = [];
  for (let y = 0; y < d.mbHeight; y++) {
    let s = "";
    for (let x = 0; x < d.mbWidth; x++) {
      const c = d.cells[y * d.mbWidth + x];
      s += c === 0 ? "." : c === 1 ? "Y" : c & 1 ? "#" : "C";
    }
    lines.push(`${String(y).padStart(4)} ${s}`);
  }
  return lines.join("\n");
}
