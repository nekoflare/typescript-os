import type { Picture, Samples } from "./picture.js";

/** A plane of a decoded picture. */
export interface Plane {
  /** Its samples, from the first visible one on: a byte each, or 16 bits if the stream has more than 8 (`Frame.bitDepth`). */
  data: Samples;
  /** From a line to the next, in samples. */
  stride: number;
  /** What's visible: the cropping's done. */
  width: number;
  height: number;
}

/**
 * A decoded picture, from `Decoder.next()`: the caller's until it gives it
 * back with `Decoder.release()`; then its memory is used again.
 */
export class Frame {
  /** The luma plane's visible size. */
  width = 0;
  height = 0;
  /** Y, Cb and Cr; Y alone if `chroma` is 0. */
  planes: Plane[] = [];
  /** 0 monochrome, 1 4:2:0, 2 4:2:2, 3 4:4:4. */
  chroma = 1;
  bitDepthY = 8;
  bitDepthC = 8;
  /** What `Decoder.decode` was given with it. */
  time = 0;
  /** Decoding can start at it (an IDR picture). */
  key = false;
  /** Something in it was missing or damaged, and is made up. */
  damaged = false;
  /** The shape of a sample (0, 0: not said), and how the colours are meant (VUI; 2: not said). */
  sarWidth = 0;
  sarHeight = 0;
  fullRange = false;
  colourPrimaries = 2;
  transfer = 2;
  matrix = 2;

  /** @internal `picture.id`: that memory is used again, and has another one then. */
  readonly id: number;

  /** @internal */
  constructor(readonly picture: Picture) {
    const pic = picture;
    this.id = pic.id;
    this.width = pic.width - pic.cropLeft - pic.cropRight;
    this.height = pic.height - pic.cropTop - pic.cropBottom;
    this.chroma = pic.chroma;
    this.bitDepthY = pic.bitDepthY;
    this.bitDepthC = pic.bitDepthC;
    this.time = pic.time;
    this.key = pic.idr;
    this.damaged = pic.damaged;
    this.sarWidth = pic.sarWidth;
    this.sarHeight = pic.sarHeight;
    this.fullRange = pic.fullRange;
    this.colourPrimaries = pic.colourPrimaries;
    this.transfer = pic.transfer;
    this.matrix = pic.matrix;
    const count = pic.chroma === 0 ? 1 : 3;
    for (let plane = 0; plane < count; plane++) {
      const x = plane !== 0 && pic.chroma !== 3 ? 1 : 0;
      const y = plane !== 0 && pic.chroma === 1 ? 1 : 0;
      const stride = plane === 0 ? pic.strideY : pic.strideC;
      const width = this.width >> x;
      const height = this.height >> y;
      const start =
        pic.planeAt[plane] + (pic.cropTop >> y) * stride + (pic.cropLeft >> x);
      this.planes.push({
        data: pic.px.subarray(start, start + (height - 1) * stride + width),
        stride,
        width,
        height,
      });
    }
  }
}
