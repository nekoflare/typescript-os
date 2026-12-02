// VP8 video: frames decoded by jsvpx (a JavaScript port of libvpx's
// decoder, vendored in ./jsvpx/), and the decoded YUV turned into pixels.
import JsVpx from "./jsvpx/index.js";
import type { VpxImage } from "./jsvpx/index.js";
import type { Surface } from "@/fb";

export type { VpxImage };

/** A VP8 frame's size from its header (keyframes only: 10 bytes of header), or null for an interframe. */
export function vp8KeyframeSize(
  data: Uint8Array,
): { width: number; height: number } | null {
  if (
    data.length < 10 ||
    (data[0] & 1) !== 0 ||
    data[3] !== 0x9d ||
    data[4] !== 0x01 ||
    data[5] !== 0x2a
  )
    return null;
  return {
    width: (data[6] | (data[7] << 8)) & 0x3fff,
    height: (data[8] | (data[9] << 8)) & 0x3fff,
  };
}

export class Vp8Decoder {
  private dec = new JsVpx();
  /** Frames given to it so far (shown or not). */
  frames = 0;

  /**
   * Decodes the next frame of the stream (the first must be a keyframe).
   * The picture to show, valid until the next call, or null if this frame
   * isn't shown (an alt-ref frame). Throws on data it can't decode.
   */
  decode(data: Uint8Array): VpxImage | null {
    this.frames++;
    return this.dec.decode(data) ?? null;
  }
}

/**
 * The picture scaled to `out`'s size (nearest pixel) and turned into
 * opaque 0xFFRRGGBB: BT.601, studio range (what VP8 is), in 8.8 fixed point.
 */
export function yuvToSurface(img: VpxImage, out: Surface): void {
  const dw = out.width;
  const dh = out.height;
  // For each output column, its source column.
  const xs = new Int32Array(dw);
  for (let x = 0; x < dw; x++)
    xs[x] = Math.min(img.d_w - 1, ((x * img.d_w) / dw) | 0);
  const yOff = img.planes_off[0],
    uOff = img.planes_off[1],
    vOff = img.planes_off[2];
  const yStride = img.stride[0],
    cStride = img.stride[1];
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(img.d_h - 1, ((y * img.d_h) / dh) | 0);
    yuvRow(
      img.img_data,
      yOff + sy * yStride,
      uOff + (sy >> 1) * cStride,
      vOff + (sy >> 1) * cStride,
      xs,
      out.pixels,
      y * dw,
      dw,
    );
  }
}

/** One row: the arrays as parameters, so jsosc indexes them directly. */
function yuvRow(
  src: Uint8Array,
  yRow: number,
  uRow: number,
  vRow: number,
  xs: Int32Array,
  px: Uint32Array,
  o: number,
  dw: number,
): void {
  for (let x = 0; x < dw; x++) {
    const sx = xs[x];
    const l = 298 * (src[yRow + sx] - 16) + 128;
    const u = src[uRow + (sx >> 1)] - 128;
    const v = src[vRow + (sx >> 1)] - 128;
    let r = (l + 409 * v) >> 8;
    let g = (l - 100 * u - 208 * v) >> 8;
    let b = (l + 516 * u) >> 8;
    r = r < 0 ? 0 : r > 255 ? 255 : r;
    g = g < 0 ? 0 : g > 255 ? 255 : g;
    b = b < 0 ? 0 : b > 255 ? 255 : b;
    px[o + x] = (0xff000000 | (r << 16) | (g << 8) | b) >>> 0;
  }
}
