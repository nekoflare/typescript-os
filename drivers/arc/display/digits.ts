// A step's number on the screen, for a photograph, by digits of the driver's
// own: whoever draws text here is another agent, and may have stopped.
import type { Surface } from "./display";

/** 0 to 9, 5 dots wide and 7 high: a row a byte, its left dot bit 4. */
const DIGITS: readonly (readonly number[])[] = [
  [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
];
/** Pixels a dot. */
const DOT = 8;
const INK = 0x00ffff00;
const PAPER = 0x00000080;

/** `n` in the upper right corner of `s`, whose pixels are `words`: yellow on blue, 56 pixels high. */
export function drawNumber(
  words: Uint32Array,
  s: Pick<Surface, "width" | "height" | "stride">,
  n: number,
): void {
  const text = String(n);
  // A dot of blue around, and between.
  const w = (text.length * 6 + 1) * DOT;
  const h = 9 * DOT;
  if (w > s.width || h > s.height) return;
  const left = s.width - w;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const column = Math.floor(x / DOT) - 1;
      const row = Math.floor(y / DOT) - 1;
      const digit = DIGITS[Number(text[Math.floor(column / 6)] ?? NaN)];
      const bits = digit?.[row] ?? 0;
      const ink =
        column >= 0 && column % 6 < 5 && (bits >> (4 - (column % 6))) & 1;
      words[y * (s.stride / 4) + left + x] = ink ? INK : PAPER;
    }
}
