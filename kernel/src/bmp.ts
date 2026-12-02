// Windows bitmaps: what Paint saves pictures as.
import type { Surface } from "./fb";

const HEADER = 14 + 40;

/** A 24-bit bitmap of a picture. */
export function encodeBmp(s: Surface): Uint8Array {
  const row = (s.width * 3 + 3) & ~3;
  const out = new Uint8Array(HEADER + row * s.height);
  const d = new DataView(out.buffer);
  out[0] = 0x42;
  out[1] = 0x4d;
  d.setUint32(2, out.length, true);
  d.setUint32(10, HEADER, true);
  d.setUint32(14, 40, true);
  d.setInt32(18, s.width, true);
  d.setInt32(22, s.height, true);
  d.setUint16(26, 1, true);
  d.setUint16(28, 24, true);
  d.setUint32(34, row * s.height, true);
  for (let y = 0; y < s.height; y++) {
    let o = HEADER + (s.height - 1 - y) * row;
    for (let x = 0; x < s.width; x++) {
      const p = s.pixels[y * s.width + x];
      out[o++] = p;
      out[o++] = p >>> 8;
      out[o++] = p >>> 16;
    }
  }
  return out;
}

const fail = (why: string): never => {
  throw new Error(`BMP: ${why}`);
};

/** The picture in a bitmap: uncompressed, or with masks. */
export function decodeBmp(b: Uint8Array): Surface {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < HEADER || b[0] !== 0x42 || b[1] !== 0x4d) fail("it isn't one");
  const start = d.getUint32(10, true);
  const size = d.getUint32(14, true);
  if (size < 40) fail("its header isn't known");
  const width = d.getInt32(18, true);
  const tall = d.getInt32(22, true);
  const height = Math.abs(tall);
  const bits = d.getUint16(28, true);
  const how = d.getUint32(30, true);
  if (width <= 0 || height === 0 || width > 16384 || height > 16384)
    fail(`${width} x ${height} pixels`);
  if (
    ![1, 4, 8, 16, 24, 32].includes(bits) ||
    (how !== 0 && !(how === 3 && (bits === 16 || bits === 32)))
  )
    fail("it's compressed");
  const row = Math.ceil((width * bits) / 32) * 4;
  if (start + row * height > b.length) fail("it ends too soon");
  const colors: number[] = [];
  if (bits <= 8) {
    const n = Math.min(d.getUint32(46, true) || 1 << bits, 1 << bits);
    for (let i = 0; i < n; i++) {
      const at = 14 + size + 4 * i;
      if (at + 4 > b.length) break;
      colors.push((b[at + 2] << 16) | (b[at + 1] << 8) | b[at]);
    }
  }
  const masks =
    how === 3
      ? [54, 58, 62].map((at) => d.getUint32(at, true))
      : bits === 16
        ? [0x7c00, 0x3e0, 0x1f]
        : [0xff0000, 0xff00, 0xff];
  const channel = (v: number, mask: number): number => {
    if (mask === 0) return 0;
    const shift = 31 - Math.clz32(mask & -mask);
    const max = mask >>> shift;
    return Math.round((((v & mask) >>> shift) * 255) / max);
  };
  const pixels = new Uint32Array(width * height);
  for (let y = 0; y < height; y++) {
    const at = start + (tall < 0 ? y : height - 1 - y) * row;
    for (let x = 0; x < width; x++) {
      let c: number;
      if (bits === 24)
        c =
          (b[at + 3 * x + 2] << 16) | (b[at + 3 * x + 1] << 8) | b[at + 3 * x];
      else if (bits <= 8)
        c =
          colors[
            (b[at + ((x * bits) >> 3)] >> (8 - bits - ((x * bits) & 7))) &
              ((1 << bits) - 1)
          ] ?? 0;
      else {
        const v =
          bits === 16
            ? d.getUint16(at + 2 * x, true)
            : d.getUint32(at + 4 * x, true);
        c =
          (channel(v, masks[0]) << 16) |
          (channel(v, masks[1]) << 8) |
          channel(v, masks[2]);
      }
      pixels[y * width + x] = (0xff000000 | c) >>> 0;
    }
  }
  return { pixels, width, height };
}
