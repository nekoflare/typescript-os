// Pictures: the image files the kernel carries (platform/images.c), decoded
// in JavaScript into surfaces fb.ts can draw: PNG by fast-png, JPEG by
// jpeg-js, GIF by omggif, WebP by @stacksjs/ts-webp (npm packages, compiled
// by jsosc like the rest).
import { decode, convertIndexedToRgb } from "fast-png";
import jpeg from "jpeg-js";
import { GifReader } from "omggif";
import { decode as decodeWebpRgba } from "@stacksjs/ts-webp";
import { imageFile, print } from "jsos:intrinsics";
import type { Surface } from "./fb";

/** The pictures (the desktop's and the image viewer's), in platform/images.c's IMAGE_FILES order. */
export const IMAGE_FILES = ["czapek.png", "qwinci.jpg", "catflare.gif", "mintsuki.webp"] as const;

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
  } else if (png.depth < 8) src = unpackGray(png.data as Uint8Array, width, height, png.depth);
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
  for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = (0xff000000 | (data[j] << 16) | (data[j + 1] << 8) | data[j + 2]) >>> 0;
  return { pixels: out, width, height };
}

/**
 * A still WebP (lossy, lossless, or lossy with an ALPH chunk) as a surface:
 * premultiplied 0xAARRGGBB. Throws (ts-webp's errors) on a file it can't read.
 */
export function decodeWebp(bytes: Uint8Array): Surface {
  const { width, height, data } = decodeWebpRgba(bytes, { format: "rgba" });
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

/** "RIFF", a size, then "WEBP". */
const isWebp = (b: Uint8Array) =>
  b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;

/** A GIF, whole: every frame composed onto the full canvas, and how long each is shown. */
export type Animation = { frames: Surface[]; delays: number[]; width: number; height: number };

const isGif = (b: Uint8Array) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46;

/**
 * A GIF as an animation (omggif): frames composed with their disposal
 * methods, premultiplied 0xAARRGGBB. Delays are in ms; like browsers, 0 or
 * 10 ms mean 100 ms. Throws (omggif's errors) on a file it can't read.
 * Only the first `maxFrames` frames are decoded (each is width x height x 4
 * bytes: a still needs one).
 */
export function decodeGif(bytes: Uint8Array, maxFrames = Infinity): Animation {
  const reader = new GifReader(bytes);
  const { width, height } = reader;
  const n = width * height;
  const canvas = new Uint8Array(n * 4); // straight RGBA, what omggif blits
  const frames: Surface[] = [];
  const delays: number[] = [];
  for (let f = 0; f < Math.min(reader.numFrames(), maxFrames); f++) {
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
    frames.push({ pixels: out, width, height });
    delays.push(info.delay <= 1 ? 100 : info.delay * 10);
    if (info.disposal === 2) {
      // Back to the background (transparent) inside the frame's rectangle.
      for (let y = info.y; y < Math.min(info.y + info.height, height); y++)
        canvas.fill(0, (y * width + info.x) * 4, (y * width + Math.min(info.x + info.width, width)) * 4);
    } else if (before !== null) canvas.set(before);
  }
  if (frames.length === 0) throw new Error("GIF has no frames");
  return { frames, delays, width, height };
}

/** The picture in `bytes`, whichever format (by its magic number); a GIF gives its first frame. */
export function decodeImage(bytes: Uint8Array): Surface {
  if (isGif(bytes)) return decodeGif(bytes, 1).frames[0];
  if (isWebp(bytes)) return decodeWebp(bytes);
  return bytes[0] === 0xff && bytes[1] === 0xd8 ? decodeJpeg(bytes) : decodePng(bytes);
}

/** 1, 2 or 4-bit gray (rows padded to whole bytes) as one 0-255 byte a pixel. */
function unpackGray(data: Uint8Array, width: number, height: number, depth: number): Uint8Array {
  const out = new Uint8Array(width * height);
  const stride = Math.ceil((width * depth) / 8);
  const max = (1 << depth) - 1;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const bit = x * depth;
      const v = (data[y * stride + (bit >> 3)] >> (8 - depth - (bit & 7))) & max;
      out[y * width + x] = ((v * 255) / max) | 0;
    }
  return out;
}

/**
 * `s` shrunk to fit in w x h, keeping its shape (never enlarged): each pixel
 * the average of the premultiplied pixels it covers (a box filter, with
 * fractional coverage at the edges).
 */
export function fitSurface(s: Surface, w: number, h: number): Surface {
  const k = Math.min(1, w / s.width, h / s.height);
  if (k === 1) return s;
  const dw = Math.max(1, Math.round(s.width * k));
  const dh = Math.max(1, Math.round(s.height * k));
  const sx = s.width / dw;
  const sy = s.height / dh;
  const src = s.pixels;
  const sw = s.width;
  const sh = s.height;
  const out = new Uint32Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const y0 = y * sy;
    const y1 = Math.min(y0 + sy, sh);
    for (let x = 0; x < dw; x++) {
      const x0 = x * sx;
      const x1 = Math.min(x0 + sx, sw);
      let a = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let py = Math.floor(y0); py < y1; py++) {
        const wy = Math.min(py + 1, y1) - Math.max(py, y0);
        for (let px = Math.floor(x0); px < x1; px++) {
          const wt = wy * (Math.min(px + 1, x1) - Math.max(px, x0));
          const c = src[py * sw + px];
          a += (c >>> 24) * wt;
          r += ((c >>> 16) & 255) * wt;
          g += ((c >>> 8) & 255) * wt;
          b += (c & 255) * wt;
        }
      }
      const area = (x1 - x0) * (y1 - y0);
      out[y * dw + x] = ((Math.round(a / area) << 24) | (Math.round(r / area) << 16) | (Math.round(g / area) << 8) | Math.round(b / area)) >>> 0;
    }
  }
  return { pixels: out, width: dw, height: dh };
}

const decoded = new Map<string, Surface | null>();
const animations = new Map<string, Animation | null>();

/** GIF file `name` decoded (once, shared), or null if it is not a readable GIF. */
export function loadAnimation(name: string): Animation | null {
  let a = animations.get(name);
  if (a === undefined) {
    const bytes = imageBytes(name);
    a = null;
    if (bytes !== undefined && isGif(bytes))
      try {
        a = decodeGif(bytes);
      } catch (e) {
        print(`image: ${name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    animations.set(name, a);
  }
  return a;
}

/** Image file `name` decoded (once; later calls share the surface), or null if it is missing or unreadable. */
export function loadImage(name: string): Surface | null {
  let s = decoded.get(name);
  if (s === undefined) {
    const bytes = imageBytes(name);
    s = null;
    // A GIF's first frame only (catflare.gif's 171 would be 70 MB, for a desktop icon).
    if (bytes !== undefined)
      try {
        s = decodeImage(bytes);
      } catch (e) {
        print(`image: ${name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    decoded.set(name, s);
  }
  return s;
}
