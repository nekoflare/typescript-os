// WebP, still pictures: @stacksjs/ts-webp, an npm package. It's as big as all
// the other pictures' decoders together, and few files need it, so it's a DLL
// of its own where there are any, which image.ts has loaded by ./later.
import { decode } from "@stacksjs/ts-webp";
import type { Surface } from "../fb";

/**
 * A still WebP (lossy, lossless, or lossy with an ALPH chunk) as a surface:
 * premultiplied 0xAARRGGBB. Throws (ts-webp's errors) on a file it can't read.
 */
export function decodeWebp(bytes: Uint8Array): Surface {
  const { width, height, data } = decode(bytes, { format: "rgba" });
  const out = new Uint32Array(width * height);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) {
    const a = data[j + 3];
    let r = data[j];
    let g = data[j + 1];
    let b = data[j + 2];
    if (a !== 255) {
      r = ((r * a + 127) / 255) | 0;
      g = ((g * a + 127) / 255) | 0;
      b = ((b * a + 127) / 255) | 0;
    }
    out[i] = ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
  }
  return { pixels: out, width, height };
}
