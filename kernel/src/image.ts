// Pictures: the image files the kernel carries (platform/images.c), decoded
// in JavaScript into surfaces fb.ts can draw: PNG by fast-png, JPEG by
// jpeg-js, GIF by omggif (npm packages, compiled by jsosc like the rest), SVG
// by ./svg, WebP by ./webp, which may have to be loaded first: readImage does.
import { decode, convertIndexedToRgb } from "fast-png";
import jpeg from "jpeg-js";
import { GifReader } from "omggif";
import { imageFile, print } from "jsos:intrinsics";
import { decodeBmp } from "./bmp";
import { decodeSvg, isSvg } from "./svg";
import type { Surface } from "./fb";
import { IMAGE_FILES } from "./pictures";
import { later, now } from "./webp/later";
import type { Webp } from "./webp/later";

export { fitSurface } from "./scale";

export { IMAGE_FILES };

/** Apps' artwork, after the pictures in platform/images.c's IMAGE_FILES: not shown as pictures. */
export const ART_FILES = [
  "ie/toolbar-cold.png",
  "ie/toolbar-hot.png",
  "ie/go-cold.png",
  "ie/go-hot.png",
  "ie/brand.png",
  "ie/page.png",
  "ie/zone-internet.png",
  "ie/about-logo.png",
  "ie/flag.png",
  "ie/pagerror.png",
  "ie/refresh.png",
  "ie/search.png",
  "ie/back.png",
  "ie/picture.png",
  "ie/broken.png",
  // GPUs' badges, for GPUInfo (Wikimedia Commons: Intel_Iris_Xe_Graphics_(logo).svg,
  // Intel_Arc_Badge_logo.png, made smaller, and Intel_Arc_Series_2_Badge_logo.png)
  "gpu/intel-iris-xe.svg",
  "gpu/intel-arc.png",
  "gpu/intel-arc-2.png",
  // Windows 7's Minesweeper, in the aero look: the game's own sheets, at
  // twice the size they're for, from github.com/actuallyaridan/linux-minesweeper
  // (assets/images: blueSheet.png, minesweeperSheet.png, and of
  // otherSheet.png the clock and the explosion) and Frame.bmp from
  // github.com/Lmy0217/Minesweeper, which took them from the game. The
  // pixels are as they were; only the files are packed tighter.
  "mines/board.png",
  "mines/mine.png",
  "mines/clock.png",
  "mines/trip.png",
  "mines/frame.png",
  // Windows 7's Paint's, in the aero look: from where is in
  // shell/apps/paint/ribbon-art.ts.
  "paint/small.png",
  "paint/large.png",
  "paint/button.png",
  // Internet Explorer 8's, in the aero look: bitmaps of the ieframe.dll
  // (8.0.6001.18702) in Microsoft's IE8-WindowsXP-x86-ENU.exe
  // (download.microsoft.com), those it has for Windows Vista's and 7's
  // glass: TRAVEL_BACKGROUND, TRAVEL_ENABLED, _HOT, _PRESSED and _DISABLED,
  // ADDRESS_GLASS, ADDRESS_HOT_GLASS, ADDRESS_PRESSED_GLASS, SEARCH, 42512
  // and 3218, unchanged but for being PNGs.
  "ie8/travel-plate.png",
  "ie8/travel-enabled.png",
  "ie8/travel-hot.png",
  "ie8/travel-pressed.png",
  "ie8/travel-disabled.png",
  "ie8/address-rest.png",
  "ie8/address-hot.png",
  "ie8/address-pressed.png",
  "ie8/search.png",
  "ie8/busy.png",
  "ie8/favorites.png",
  // Its own pages' and its About box's, from the ieframe.dll.mui beside it:
  // NOCONNECT.PNG, INFO_48.PNG, BULLET.PNG, DOWN.PNG, UP.PNG, IELOGO.PNG and
  // BACKGROUND_GRADIENT.JPG.
  "ie8/noconnect.png",
  "ie8/info.png",
  "ie8/bullet.png",
  "ie8/more.png",
  "ie8/less.png",
  "ie8/logo.png",
  "ie8/gradient.jpg",
] as const;

const ALL_FILES: readonly string[] = [...IMAGE_FILES, ...ART_FILES];

/** File `name`'s bytes (a view of .rodata: never write it), or undefined. */
export function imageBytes(name: string): Uint8Array | undefined {
  const id = ALL_FILES.indexOf(name);
  return id < 0 ? undefined : imageFile(id);
}

/**
 * A PNG as a surface: premultiplied 0xAARRGGBB, 16-bit channels cut to 8.
 * Throws (fast-png's errors) on a file it can't read.
 */
export function decodePng(bytes: Uint8Array): Surface {
  const png = decode(bytes);
  const { width, height } = png;
  const n = width * height;
  const out = new Uint32Array(n);
  let src: ArrayLike<number> = png.data;
  let channels = png.channels;
  let shift = png.depth === 16 ? 8 : 0;
  if (png.palette !== undefined) {
    // Indexed: RGB, or RGBA when there is a tRNS chunk.
    src = convertIndexedToRgb(png);
    channels = src.length / n;
    shift = 0;
  } else if (png.depth < 8)
    src = unpackGray(png.data as Uint8Array, width, height, png.depth);
  for (let i = 0, j = 0; i < n; i++, j += channels) {
    let r: number, g: number, b: number;
    let a = 255;
    if (channels >= 3) {
      r = src[j] >> shift;
      g = src[j + 1] >> shift;
      b = src[j + 2] >> shift;
      if (channels === 4) a = src[j + 3] >> shift;
    } else {
      r = g = b = src[j] >> shift;
      if (channels === 2) a = src[j + 1] >> shift;
    }
    if (a !== 255) {
      r = ((r * a + 127) / 255) | 0;
      g = ((g * a + 127) / 255) | 0;
      b = ((b * a + 127) / 255) | 0;
    }
    out[i] = ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
  }
  return { pixels: out, width, height };
}

/** A JPEG as a surface (opaque, 0xFFRRGGBB). Throws (jpeg-js's errors) on a file it can't read. */
export function decodeJpeg(bytes: Uint8Array): Surface {
  const img = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true });
  const { width, height, data } = img;
  const out = new Uint32Array(width * height);
  for (let i = 0, j = 0; i < out.length; i++, j += 4)
    out[i] =
      (0xff000000 | (data[j] << 16) | (data[j + 1] << 8) | data[j + 2]) >>> 0;
  return { pixels: out, width, height };
}

/** "RIFF", a size, then "WEBP". */
const isWebp = (b: Uint8Array) =>
  b.length >= 12 &&
  b[0] === 0x52 &&
  b[1] === 0x49 &&
  b[2] === 0x46 &&
  b[3] === 0x46 &&
  b[8] === 0x57 &&
  b[9] === 0x45 &&
  b[10] === 0x42 &&
  b[11] === 0x50;

const isGif = (b: Uint8Array) =>
  b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46;

/**
 * A GIF (omggif), decoded a frame at a time as it's shown: frames composed
 * with their disposal methods, premultiplied 0xAARRGGBB. Only the canvas and
 * the frame last asked for are kept (catflare.gif's 85 frames would be
 * 35 MB); asking for an earlier one starts over. Delays are in ms; like
 * browsers, 0 or 10 ms mean 100 ms. Throws (omggif's errors) on a file it
 * can't read.
 */
export class Gif {
  readonly width: number;
  readonly height: number;
  readonly count: number;
  private readonly reader: GifReader;
  private readonly canvas: Uint8Array; // straight RGBA, what omggif blits
  private next = 0;
  private current: Surface | null = null;

  constructor(bytes: Uint8Array) {
    this.reader = new GifReader(bytes);
    this.width = this.reader.width;
    this.height = this.reader.height;
    this.count = this.reader.numFrames();
    if (this.count === 0) throw new Error("GIF has no frames");
    this.canvas = new Uint8Array(this.width * this.height * 4);
  }

  delay(f: number): number {
    const d = this.reader.frameInfo(f).delay;
    return d <= 1 ? 100 : d * 10;
  }

  frame(f: number): Surface {
    if (f < this.next - 1) {
      this.canvas.fill(0);
      this.next = 0;
    }
    while (this.next <= f) this.current = this.step(this.next++);
    return this.current!;
  }

  private step(f: number): Surface {
    const { reader, canvas, width, height } = this;
    const n = width * height;
    const info = reader.frameInfo(f);
    const before = info.disposal === 3 ? canvas.slice() : null;
    reader.decodeAndBlitFrameRGBA(f, canvas);
    const out = new Uint32Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const a = canvas[j + 3];
      let r = canvas[j];
      let g = canvas[j + 1];
      let b = canvas[j + 2];
      if (a !== 255) {
        r = ((r * a + 127) / 255) | 0;
        g = ((g * a + 127) / 255) | 0;
        b = ((b * a + 127) / 255) | 0;
      }
      out[i] = ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
    }
    if (info.disposal === 2) {
      // Back to the background (transparent) inside the frame's rectangle.
      for (let y = info.y; y < Math.min(info.y + info.height, height); y++)
        canvas.fill(
          0,
          (y * width + info.x) * 4,
          (y * width + Math.min(info.x + info.width, width)) * 4,
        );
    } else if (before !== null) canvas.set(before);
    return { pixels: out, width, height };
  }
}

/** WebP's decoder: null until it's been asked for, where it's loaded when it's needed. */
let webp: Webp | null = now;

/** Whether every kind of picture can be decoded at once, the system's own ones too (loadImage). */
export const canDecodeAll = (): boolean => webp !== null;
/** Loads what that takes. */
export async function loadDecoders(): Promise<void> {
  webp ??= await later();
}

/**
 * The picture in `bytes`, whichever format (by its magic number); a GIF gives
 * its first frame. Throws at a WebP unless canDecodeAll().
 */
export function decodeImage(bytes: Uint8Array): Surface {
  if (isGif(bytes)) return new Gif(bytes).frame(0);
  if (isWebp(bytes)) {
    if (webp === null) throw new Error("WebP's decoder isn't loaded");
    return webp.decodeWebp(bytes);
  }
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return decodeBmp(bytes);
  if (isSvg(bytes)) return decodeSvg(bytes);
  return bytes[0] === 0xff && bytes[1] === 0xd8
    ? decodeJpeg(bytes)
    : decodePng(bytes);
}

/** decodeImage(), of any kind: what it takes is loaded first. */
export async function readImage(bytes: Uint8Array): Promise<Surface> {
  if (webp === null && isWebp(bytes)) await loadDecoders();
  return decodeImage(bytes);
}

/** 1, 2 or 4-bit gray (rows padded to whole bytes) as one 0-255 byte a pixel. */
function unpackGray(
  data: Uint8Array,
  width: number,
  height: number,
  depth: number,
): Uint8Array {
  const out = new Uint8Array(width * height);
  const stride = Math.ceil((width * depth) / 8);
  const max = (1 << depth) - 1;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const bit = x * depth;
      const v =
        (data[y * stride + (bit >> 3)] >> (8 - depth - (bit & 7))) & max;
      out[y * width + x] = ((v * 255) / max) | 0;
    }
  return out;
}

/** A GIF that has more than one frame; null if it has one, or isn't a GIF. */
export function decodeAnimation(bytes: Uint8Array): Gif | null {
  if (!isGif(bytes)) return null;
  const g = new Gif(bytes);
  return g.count > 1 ? g : null;
}

const decoded = new Map<string, Surface | null>();

/** Image file `name` decoded (once; later calls share the surface), or null if it is missing or unreadable (or a WebP, before canDecodeAll()). */
export function loadImage(name: string): Surface | null {
  let s = decoded.get(name);
  if (s === undefined) {
    const bytes = imageBytes(name);
    s = null;
    if (bytes !== undefined) {
      if (webp === null && isWebp(bytes)) return null; // (not kept: it may be loaded yet)
      try {
        s = decodeImage(bytes);
      } catch (e) {
        print(`image: ${name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    decoded.set(name, s);
  }
  return s;
}
