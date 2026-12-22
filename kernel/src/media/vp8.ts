// VP8 video: frames decoded by jsvpx (a JavaScript port of libvpx's
// decoder, vendored in ./jsvpx/), as textures for @/gfx to draw.
import JsVpx from "./jsvpx/index.js";
import type { VpxImage } from "./jsvpx/index.js";
import type { Texture } from "@/gfx";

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
 * A decoded picture as a texture, in the decoder's own memory (so it's drawn
 * before the next is decoded): `was`, the one of the picture before, if it's
 * of that size.
 */
export function vp8Texture(img: VpxImage, was: Texture | null): Texture {
  const { d_w: Width, d_h: Height } = img;
  const now = {
    Bits: img.img_data,
    Offset: img.planes_off,
    Pitch: img.stride,
    Version: was === null ? 0 : was.Version + 1,
  };
  return was !== null && was.Width === Width && was.Height === Height
    ? Object.assign(was, now)
    : { Format: "I420", Width, Height, ...now };
}
