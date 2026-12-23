// A picture file's thumbnail in the aero look, as Windows 7 has them where
// an icon would be: the picture whole, in a white frame with a thin gray line
// around it, and a soft shadow down to the right.
import type { Surface } from "@/fb";
import { fitSurface } from "@/scale";

/** The shadow: how far it shows beyond the frame, and how much of each pixel of it is black there, by how far away it is. */
const SHADOW = 2;
const SHADES = [0x60, 0x28];
/** The line around the frame. */
const LINE = 0xffa0a0a0;

/** `s`, no more than `n` pixels wide and high with its frame and shadow. */
export function framedThumbnail(s: Surface, n: number): Surface {
  // (A line and two of white, three around bigger ones.)
  const edge = n >= 64 ? 4 : 3;
  const room = n - SHADOW - 2 * edge;
  const inside = fitSurface(s, room, room);
  const fw = inside.width + 2 * edge;
  const fh = inside.height + 2 * edge;
  const width = fw + SHADOW;
  const height = fh + SHADOW;
  const pixels = new Uint32Array(width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = y * width + x;
      if (x >= fw || y >= fh) {
        // (It begins below the frame's corner, and fades there.)
        const d = Math.max(x - fw, y - fh);
        if (x >= SHADOW && y >= SHADOW) pixels[at] = (SHADES[d] << 24) >>> 0;
        continue;
      }
      if (x === 0 || y === 0 || x === fw - 1 || y === fh - 1) {
        pixels[at] = LINE;
        continue;
      }
      const i = x - edge;
      const j = y - edge;
      let c = 0;
      if (i >= 0 && j >= 0 && i < inside.width && j < inside.height)
        c = inside.pixels[j * inside.width + i];
      // What isn't opaque in the picture is over white.
      const k = 255 - (c >>> 24);
      pixels[at] =
        (0xff000000 |
          ((((c >>> 16) & 255) + k) << 16) |
          ((((c >>> 8) & 255) + k) << 8) |
          ((c & 255) + k)) >>>
        0;
    }
  return { pixels, width, height };
}
