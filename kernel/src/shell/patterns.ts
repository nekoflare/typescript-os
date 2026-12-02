// Windows 95's desktop patterns (WIN.INI's [patterns]): 8x8, a byte a row,
// the high bit leftmost; set bits are drawn black over the desktop color.
import type { Surface } from "@/fb";

export type Pattern = { name: string; bits: number[] };

export const PATTERNS: Pattern[] = [
  { name: "50% Gray", bits: [170, 85, 170, 85, 170, 85, 170, 85] },
  { name: "Boxes", bits: [127, 65, 65, 65, 65, 65, 127, 0] },
  { name: "Critters", bits: [0, 80, 114, 32, 0, 5, 39, 2] },
  { name: "Diamonds", bits: [32, 80, 136, 80, 32, 0, 0, 0] },
  { name: "Paisley", bits: [2, 7, 7, 2, 32, 80, 80, 32] },
  { name: "Pattern", bits: [224, 128, 142, 136, 234, 10, 14, 0] },
  { name: "Quilt", bits: [130, 68, 40, 17, 40, 68, 130, 1] },
  { name: "Scottie", bits: [64, 192, 200, 120, 120, 72, 0, 0] },
  { name: "Spinner", bits: [20, 12, 200, 121, 158, 19, 48, 40] },
  { name: "Thatches", bits: [248, 116, 34, 71, 143, 23, 34, 113] },
  { name: "Tulip", bits: [0, 0, 84, 124, 124, 56, 146, 124] },
  { name: "Waffle", bits: [0, 0, 0, 0, 128, 128, 128, 240] },
  { name: "Weave", bits: [136, 84, 34, 69, 136, 21, 34, 81] },
];

/** The pattern as an 8x8 tile: black where a bit is set, `bg` elsewhere. */
export function patternSurface(
  bits: number[],
  bg: number,
  fg = 0x000000,
): Surface {
  const px = new Uint32Array(64);
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++)
      px[y * 8 + x] = (0xff000000 | ((bits[y] >> (7 - x)) & 1 ? fg : bg)) >>> 0;
  return { pixels: px, width: 8, height: 8 };
}
