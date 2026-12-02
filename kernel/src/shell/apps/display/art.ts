// Display Properties' artwork, drawn as Windows 95's desk.cpl draws it: the
// monitor whose screen previews the desktop (184 x 166, its screen 152 x
// 112 at 16, 17), the desktop area slider's thumb (pointing down at its
// ticks), the spin buttons' arrows and the color palette's sample bar.
import { fbPalette } from "jsos:intrinsics";
import { bitmap } from "@/fb";
import type { Surface } from "@/fb";

const FACE = 0xc0c0c0;
const WHITE = 0xffffff;
const BLACK = 0x000000;
const SHADOW = 0x808080;
const LIGHT = 0xdfdfdf;

export const MONITOR_W = 184;
export const MONITOR_H = 166;
/** Where the monitor's screen is in it, and its size. */
export const SCREEN = { x: 16, y: 17, w: 152, h: 112 };

function canvas(w: number, h: number) {
  const px = new Uint32Array(w * h);
  const put = (x: number, y: number, c: number) => {
    if (x >= 0 && y >= 0 && x < w && y < h)
      px[y * w + x] = (0xff000000 | c) >>> 0;
  };
  const fill = (x: number, y: number, fw: number, fh: number, c: number) => {
    for (let j = y; j < y + fh; j++)
      for (let i = x; i < x + fw; i++) put(i, j, c);
  };
  /** A raised box: white over the top and left, black and shadow down the right and bottom. */
  const raised = (x: number, y: number, bw: number, bh: number) => {
    fill(x, y, bw, bh, FACE);
    fill(x, y, bw - 1, 1, WHITE);
    fill(x, y, 1, bh - 1, WHITE);
    fill(x + 1, y + 1, bw - 3, 1, LIGHT);
    fill(x + 1, y + 1, 1, bh - 3, LIGHT);
    fill(x, y + bh - 1, bw, 1, BLACK);
    fill(x + bw - 1, y, 1, bh, BLACK);
    fill(x + 1, y + bh - 2, bw - 2, 1, SHADOW);
    fill(x + bw - 2, y + 1, 1, bh - 2, SHADOW);
  };
  return {
    px,
    put,
    fill,
    raised,
    surface: (): Surface => ({ pixels: px, width: w, height: h }),
  };
}

/** The monitor, its screen left transparent for the preview under it. */
function monitorArt(): Surface {
  const c = canvas(MONITOR_W, MONITOR_H);
  const { fill, put, raised } = c;
  // The case, its corners cut.
  raised(0, 0, MONITOR_W, 140);
  c.px[0] = 0;
  c.px[MONITOR_W - 1] = 0;
  c.px[139 * MONITOR_W] = 0;
  c.px[139 * MONITOR_W + MONITOR_W - 1] = 0;
  // The bezel round the screen: sunken, two rings.
  const { x, y, w, h } = SCREEN;
  fill(x - 2, y - 2, w + 3, 1, SHADOW);
  fill(x - 2, y - 2, 1, h + 3, SHADOW);
  fill(x - 2, y + h + 1, w + 4, 1, WHITE);
  fill(x + w + 1, y - 2, 1, h + 4, WHITE);
  fill(x - 1, y - 1, w + 1, 1, BLACK);
  fill(x - 1, y - 1, 1, h + 1, BLACK);
  fill(x - 1, y + h, w + 2, 1, LIGHT);
  fill(x + w, y - 1, 1, h + 2, LIGHT);
  // The power light, under the screen at the right.
  fill(156, 132, 7, 3, SHADOW);
  fill(157, 133, 6, 2, WHITE);
  fill(157, 133, 5, 1, 0x00ff00);
  // The neck, then the foot.
  fill(66, 140, 52, 8, FACE);
  fill(66, 140, 1, 8, WHITE);
  fill(116, 140, 1, 8, SHADOW);
  fill(117, 140, 1, 8, BLACK);
  fill(67, 140, 49, 1, SHADOW);
  // The foot widens to the floor.
  for (let r = 0; r < 18; r++) {
    const inset = Math.max(0, 6 - r);
    const x0 = 30 + inset;
    const x1 = 153 - inset;
    fill(x0, 148 + r, x1 - x0 + 1, 1, FACE);
    put(x0, 148 + r, WHITE);
    put(x1, 148 + r, BLACK);
    put(x1 - 1, 148 + r, SHADOW);
  }
  fill(36, 148, 112, 1, WHITE);
  fill(31, 164, 122, 1, SHADOW);
  fill(30, 165, 124, 1, BLACK);
  // The screen itself is transparent: the preview shows through.
  for (let j = y; j < y + h; j++)
    for (let i = x; i < x + w; i++) c.px[j * MONITOR_W + i] = 0;
  return c.surface();
}

let monitor: Surface | null = null;
export function monitorImage(): Surface {
  if (monitor === null) monitor = monitorArt();
  return monitor;
}

/** The desktop area slider's thumb: raised, its foot a point down at the ticks (11 x 21). */
export const THUMB = bitmap(
  [
    "wwwwwwwwwwk",
    "wffffffffsk",
    "wffffffffsk",
    "wffffffffsk",
    "wffffffffsk",
    "wffffffffsk",
    "wffffffffsk",
    "wffffffffsk",
    "wffffffffsk",
    "wffffffffsk",
    "wffffffffsk",
    "wffffffffsk",
    "wffffffffsk",
    "wffffffffsk",
    "wffffffffsk",
    "wffffffffsk",
    ".wffffffsk.",
    "..wffffsk..",
    "...wffsk...",
    "....wsk....",
    ".....k.....",
  ],
  { w: WHITE, f: FACE, s: SHADOW, k: BLACK },
);

export const SPIN_UP = bitmap(["..k..", ".kkk.", "kkkkk"], { k: BLACK });
export const SPIN_DOWN = bitmap(["kkkkk", ".kkk.", "..k.."], { k: BLACK });
export const SPIN_UP_OFF = bitmap(["..s..", ".sss.", "sssss"], { s: SHADOW });
export const SPIN_DOWN_OFF = bitmap(["sssss", ".sss.", "..s.."], { s: SHADOW });
export const COMBO_ARROW = bitmap(
  ["kkkkkkk", ".kkkkk.", "..kkk..", "...k..."],
  { k: BLACK },
);
export const COMBO_ARROW_OFF = bitmap(
  ["sssssss", ".sssss.", "..sss..", "...s..."],
  { s: SHADOW },
);

/**
 * The color palette's sample: the hues across, darker to lighter down, in
 * as many colors as `bpp` bits a pixel gives (16: 5-6-5, 15: 5-5-5; 8 and
 * 4: the nearest of the screen's palette at that depth, fb.c's).
 */
export function paletteBar(w: number, h: number, bpp: number): Surface {
  const px = new Uint32Array(w * h);
  const pal = fbPalette(bpp);
  const nearest = (c: number): number => {
    if (pal === undefined) return c;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < pal.length; i++) {
      const dr = ((c >> 16) & 255) - ((pal[i] >> 16) & 255);
      const dg = ((c >> 8) & 255) - ((pal[i] >> 8) & 255);
      const db = (c & 255) - (pal[i] & 255);
      const d = 3 * dr * dr + 4 * dg * dg + 2 * db * db;
      if (d < bestD) {
        bestD = d;
        best = pal[i];
      }
    }
    return best;
  };
  for (let x = 0; x < w; x++) {
    const hue = (x / w) * 6;
    const i = Math.floor(hue);
    const f = hue - i;
    const rgb = [
      [1, f, 0],
      [1 - f, 1, 0],
      [0, 1, f],
      [0, 1 - f, 1],
      [f, 0, 1],
      [1, 0, 1 - f],
    ][i % 6];
    for (let y = 0; y < h; y++) {
      const t = y / Math.max(1, h - 1);
      const ch = (v: number, bits: number) => {
        const c = t < 0.5 ? v * (t * 2) : v + (1 - v) * ((t - 0.5) * 2);
        const levels = (1 << bits) - 1;
        return Math.round((Math.round(c * levels) / levels) * 255);
      };
      const rb = bpp === 16 || bpp === 15 ? 5 : 8;
      const gb = bpp === 16 ? 6 : rb;
      px[y * w + x] =
        (0xff000000 |
          nearest(
            (ch(rgb[0], rb) << 16) | (ch(rgb[1], gb) << 8) | ch(rgb[2], rb),
          )) >>>
        0;
    }
  }
  return { pixels: px, width: w, height: h };
}
