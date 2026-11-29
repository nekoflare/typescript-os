// VP8 video: frames decoded by jsvpx (a JavaScript port of libvpx's
// decoder, from npm), and the decoded YUV turned into pixels.
import JsVpx from "jsvpx";
import type { VpxImage } from "jsvpx";
import type { Surface } from "../fb";

export type { VpxImage };

/** A VP8 frame's size from its header (keyframes only: 10 bytes of header), or null for an interframe. */
export function vp8KeyframeSize(data: Uint8Array): { width: number; height: number } | null {
  if (data.length < 10 || (data[0] & 1) !== 0 || data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) return null;
  return { width: (data[6] | (data[7] << 8)) & 0x3fff, height: (data[8] | (data[9] << 8)) & 0x3fff };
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

// BT.601, studio range (what VP8 is), in 8.8 fixed point, by table.
const Y = new Int32Array(256);
const RV = new Int32Array(256);
const GU = new Int32Array(256);
const GV = new Int32Array(256);
const BU = new Int32Array(256);
/** A component, clamped: CLAMP[v + 512] for v in [-512, 768). */
const CLAMP = new Uint8Array(1280);
for (let i = 0; i < 256; i++) {
  Y[i] = 298 * (i - 16) + 128;
  RV[i] = 409 * (i - 128);
  GU[i] = -100 * (i - 128);
  GV[i] = -208 * (i - 128);
  BU[i] = 516 * (i - 128);
}
for (let i = 0; i < CLAMP.length; i++) CLAMP[i] = Math.max(0, Math.min(255, i - 512));

/**
 * The picture scaled to `out`'s size (nearest pixel) and turned into
 * opaque 0xFFRRGGBB.
 */
export function yuvToSurface(img: VpxImage, out: Surface): void {
  const src = img.img_data;
  const [yOff, uOff, vOff] = img.planes_off;
  const [yStride, cStride] = img.stride;
  const dw = out.width;
  const dh = out.height;
  const px = out.pixels;
  // For each output column, its source column.
  const xs = new Int32Array(dw);
  for (let x = 0; x < dw; x++) xs[x] = Math.min(img.d_w - 1, ((x * img.d_w) / dw) | 0);
  let o = 0;
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(img.d_h - 1, ((y * img.d_h) / dh) | 0);
    const yRow = yOff + sy * yStride;
    const uRow = uOff + (sy >> 1) * cStride;
    const vRow = vOff + (sy >> 1) * cStride;
    for (let x = 0; x < dw; x++) {
      const sx = xs[x];
      const l = Y[src[yRow + sx]];
      const u = src[uRow + (sx >> 1)];
      const v = src[vRow + (sx >> 1)];
      const r = CLAMP[((l + RV[v]) >> 8) + 512];
      const g = CLAMP[((l + GU[u] + GV[v]) >> 8) + 512];
      const b = CLAMP[((l + BU[u]) >> 8) + 512];
      px[o++] = (0xff000000 | (r << 16) | (g << 8) | b) >>> 0;
    }
  }
}
