// Internet Explorer 5.5's own bitmaps (kernel/images/ie/, taken from IE 5.5
// SP2's browseui.dll, shdocvw.dll, shdoclc.dll, iexplore.exe and
// inetcpl.cpl), cut into the pieces the browser draws, and the disabled
// buttons comctl32 would make of them.
import { loadImage } from "@/image";
import { bitmap } from "@/fb";
import type { Cursor, Surface } from "@/fb";

const FACE = 0xc0c0c0;
const WHITE = 0xffffff;
const SHADOW = 0x808080;

const blank = (width: number, height: number): Surface => ({
  pixels: new Uint32Array(width * height),
  width,
  height,
});

/** A width x height piece of image `name` from (x, y) (transparent where the file is missing). */
export function crop(
  name: string,
  x: number,
  y: number,
  width: number,
  height: number,
): Surface {
  const src = loadImage(name);
  const out = blank(width, height);
  if (src === null) return out;
  for (let row = 0; row < height && y + row < src.height; row++) {
    const from = (y + row) * src.width + x;
    out.pixels.set(
      src.pixels.subarray(from, from + Math.min(width, src.width - x)),
      row * width,
    );
  }
  return out;
}

/** A whole image (an empty 1x1 if it's missing). */
export function whole(name: string): Surface {
  return loadImage(name) ?? blank(1, 1);
}

/**
 * A disabled button's picture, as comctl32 draws one: every pixel darker
 * than the button face becomes a gray silhouette, with a white copy a pixel
 * down and to the right under it.
 */
export function embossed(s: Surface): Surface {
  const { width: w, height: h, pixels: p } = s;
  const on = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const c = p[i];
    if (c >>> 24 < 0x80) continue;
    const r = (c >>> 16) & 255;
    const g = (c >>> 8) & 255;
    const b = c & 255;
    if ((r * 30 + g * 59 + b * 11) / 100 < 0xb0) on[i] = 1;
  }
  const out = new Uint32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (on[y * w + x] && x + 1 < w && y + 1 < h)
        out[(y + 1) * w + x + 1] = (0xff000000 | WHITE) >>> 0;
  for (let i = 0; i < w * h; i++)
    if (on[i]) out[i] = (0xff000000 | SHADOW) >>> 0;
  return { pixels: out, width: w, height: h };
}

// ---- The Standard Buttons (browseui.dll's 16x16 strips: 267 cold, 268 hot) ----

/** The strips' cells. */
export const TB = {
  back: 0,
  forward: 1,
  stop: 2,
  refresh: 3,
  home: 4,
  search: 5,
  favorites: 6,
  print: 7,
  fontSize: 8,
  edit: 9,
  history: 12,
  mail: 13,
  fullScreen: 14,
  discuss: 15,
} as const;

export type ButtonArt = { cold: Surface; hot: Surface; disabled: Surface };

const buttonArt = new Map<number, ButtonArt>();

/** Button `cell`'s pictures: gray until the pointer is on it (hot), and disabled. */
export function button(cell: number): ButtonArt {
  let a = buttonArt.get(cell);
  if (a === undefined) {
    const cold = crop("ie/toolbar-cold.png", cell * 16, 0, 16, 16);
    a = {
      cold,
      hot: crop("ie/toolbar-hot.png", cell * 16, 0, 16, 16),
      disabled: embossed(cold),
    };
    buttonArt.set(cell, a);
  }
  return a;
}

let goArt: ButtonArt | null = null;
/** The Go button's arrow (browseui.dll's 290 and 291). */
export function goButton(): ButtonArt {
  if (goArt === null) {
    const cold = whole("ie/go-cold.png");
    goArt = { cold, hot: whole("ie/go-hot.png"), disabled: embossed(cold) };
  }
  return goArt;
}

// ---- The throbber (browseui.dll's 306: 41 frames of 22x22, the first the still one) ----

export const BRAND_SIZE = 22;
export const BRAND_FRAMES = 41;
const brandFrames: Surface[] = [];
/** Frame `i` of the Windows logo in the corner: 0 is the still one, 1-40 the animation. */
export function brand(i: number): Surface {
  if (brandFrames.length === 0)
    for (let f = 0; f < BRAND_FRAMES; f++)
      brandFrames.push(
        crop("ie/brand.png", 0, f * BRAND_SIZE, BRAND_SIZE, BRAND_SIZE),
      );
  return brandFrames[i % BRAND_FRAMES];
}

// ---- Small glyphs drawn as comctl32 and user32 draw them ----

const glyph = (rows: string[], color: number): Surface => {
  const width = rows[0].length;
  const out = blank(width, rows.length);
  rows.forEach((r, y) => {
    for (let x = 0; x < width; x++)
      if (r[x] === "k") out.pixels[y * width + x] = (0xff000000 | color) >>> 0;
  });
  return out;
};

/** The arrow of a button's drop-down part, and a disabled one. */
export const DROP = glyph(["kkkkk", ".kkk.", "..k.."], 0x000000);
export const DROP_DISABLED = embossed(DROP);
/** A combo box's arrow. */
export const COMBO_DROP = glyph(
  ["kkkkkkk", ".kkkkk.", "..kkk..", "...k..."],
  0x000000,
);

/** A status bar's size grip: three diagonal ridges. */
export const GRIP: Surface = (() => {
  const n = 12;
  const out = blank(n, n);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const d = (x + y - (n - 1)) % 4;
      if (x + y < n - 1 || x + y > 2 * n - 3) continue;
      const c = d === 0 ? WHITE : d === 1 || d === 2 ? SHADOW : -1;
      if (c >= 0) out.pixels[y * n + x] = (0xff000000 | c) >>> 0;
    }
  return out;
})();

/** A close box's X, for the Explorer Bar's caption. */
export const SMALL_CLOSE = glyph(
  ["k.....k", ".k...k.", "..k.k..", "...k...", "..k.k..", ".k...k.", "k.....k"],
  0x000000,
);

export { FACE, SHADOW, WHITE };

/** IE's hand over a link (mshtml.dll's cursor 9801). */
export const HAND: Cursor = {
  ...bitmap(
    [
      ".....kk..........",
      "....kwwk.........",
      "....kwwk.........",
      "....kwwk.........",
      "....kwwk.........",
      "....kwwkkk.......",
      "....kwwkwwkkk....",
      "....kwwkwwkwwkk..",
      "....kwwkwwkwwkwk.",
      "kkk.kwwkwwkwwkwwk",
      "kwwkkwwwwwwwwkwwk",
      "kwwwkwwwwwwwwwwwk",
      ".kwwkwwwwwwwwwwwk",
      "..kwkwwwwwwwwwwwk",
      "..kwwwwwwwwwwwwwk",
      "...kwwwwwwwwwwwwk",
      "...kwwwwwwwwwwwk.",
      "....kwwwwwwwwwwk.",
      "....kwwwwwwwwwwk.",
      ".....kwwwwwwwwk..",
      ".....kwwwwwwwwk..",
      ".....kkkkkkkkkk..",
    ],
    { k: 0x000000, w: 0xffffff },
  ),
  hotX: 6,
  hotY: 2,
};
