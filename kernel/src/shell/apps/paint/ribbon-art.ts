// The pictures of Windows 7's Paint, for the aero look: Microsoft's own, out
// of a mspaint.exe (10.0.10240.16384, x86; Windows 10's first still had
// Windows 7's) and, for the letters of B, I and U, the uiribbon.dll of the
// same release, both from Microsoft's symbol server (msdl.microsoft.com). The
// numbers are the bitmaps' (RT_BITMAP) there, or the icons' (RT_GROUP_ICON)
// where it says so. They're packed beside each other, unchanged, in
// kernel/images/paint/small.png (16 pixels) and large.png (32). button.png,
// the page on the blue button, is cut out of a picture of Windows 7 itself
// (toastytech.com/guis/win7ribbon.png), as later releases have none.
import type { Surface } from "@/fb";
import { loadImage } from "@/image";

const SMALL = [
  "undo", // 38001
  "redo", // 38005
  "save", // 60017
  "cut", // 60333
  "copy", // 60337
  "clipboard", // 60249
  "select", // 60341
  "freeselect", // 60357
  "selectAll", // 60365
  "delete", // 60373
  "resize", // 60381
  "rotate", // 60385
  "right", // 60389
  "left", // 60393
  "half", // 60397
  "flipV", // 60401
  "flipH", // 60405
  "pencil", // 60409
  "fill", // 60413
  "text", // 60417
  "eraser", // 60421
  "picker", // 60425
  "magnifier", // 60429
  "outline", // 60441
  "shapeFill", // 60445
  "noOutline", // 41001
  "solidOutline", // 41011
  "noFill", // 41021
  "solidFill", // 41031
  "line", // 40701
  "curve", // 40711
  "polygon", // 40721
  "roundrect", // 40731
  "rect", // 40741
  "ellipse", // 40751
  "brush", // 40301
  "calligraphy1", // 40311
  "calligraphy2", // 40321
  "airbrush", // 40331
  "invert", // 60561
  "shapes", // 60265
  "tools", // 60257
  "bold", // 1174
  "italic", // 1175
  "underline", // 1176
  "at", // 50134 (icon)
  "selection", // 50135
  "canvas", // 50136
  "in", // 6401 (icon)
  "inHot", // 6403
  "inDown", // 6402
  "inOff", // 6405
  "out", // 6406
  "outHot", // 6408
  "outDown", // 6407
  "outOff", // 6410
] as const;
const LARGE = [
  "paste", // 60316
  "select", // 60344
  "brush", // 40304
  "calligraphy1", // 40314
  "calligraphy2", // 40324
  "airbrush", // 40334
  "size", // 60452
  "colors", // 60460
  "shapes", // 60268
  "zoomIn", // 60468
  "zoomOut", // 60476
  "zoomFull", // 60484
  "thumbnail", // 60492
  "fullscreen", // 60500
  "opaque", // 60508
  "transparent", // 60512
  "new", // 60004
  "open", // 60012
  "save", // 60020
  "saveAs", // 60028
  "wallpaper", // 60148
  "tile", // 60172
  "center", // 60180
  "properties", // 60196
  "about", // 60204
  "exit", // 60212
] as const;
export type SmallPicture = (typeof SMALL)[number];
export type LargePicture = (typeof LARGE)[number];

const made = new Map<string, Surface>();
function cut(file: string, at: number, size: number): Surface {
  const s = loadImage(`paint/${file}.png`);
  const pixels = new Uint32Array(size * size);
  if (s !== null && at >= 0)
    for (let y = 0; y < size; y++) {
      const from = y * s.width + at * size;
      pixels.set(s.pixels.subarray(from, from + size), y * size);
    }
  return { pixels, width: size, height: size };
}
const kept = (key: string, make: () => Surface): Surface => {
  let s = made.get(key);
  if (s === undefined) made.set(key, (s = make()));
  return s;
};
export const small = (name: SmallPicture): Surface =>
  kept(`small ${name}`, () => cut("small", SMALL.indexOf(name), 16));
export const large = (name: LargePicture): Surface =>
  kept(`large ${name}`, () => cut("large", LARGE.indexOf(name), 32));
/** The page on the Paint button, 16 x 13. */
export const buttonPage = (): Surface | null => loadImage("paint/button.png");

const faded = new WeakMap<Surface, Surface>();
/** A picture of what can't be done now, as the ribbon has it: only its light and dark, in a pale blue. */
export function fade(s: Surface): Surface {
  let out = faded.get(s);
  if (out !== undefined) return out;
  const pixels = s.pixels.map((c) => {
    const a = c >>> 24;
    if (a === 0) return 0;
    // (Premultiplied: `light` is how light it is, times how opaque.)
    const light =
      (((c >>> 16) & 255) * 30 + ((c >>> 8) & 255) * 59 + (c & 255) * 11) / 100;
    const ch = (from: number): number =>
      Math.min(a, Math.round((from * a) / 255 + (light * (255 - from)) / 255));
    return ((a << 24) | (ch(142) << 16) | (ch(160) << 8) | ch(192)) >>> 0;
  });
  out = { pixels, width: s.width, height: s.height };
  faded.set(s, out);
  return out;
}
