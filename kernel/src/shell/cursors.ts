// The pointers of cursor-shape-v1 (Wayland clients' names for them, which are
// CSS's), as the system's own apps draw them.
import { bitmap } from "@/fb";
import type { Cursor } from "@/fb";
import { HAND } from "./apps/ie/art";
import { paintCursor } from "./apps/paint/art";

const art = (rows: string[], hotX: number, hotY: number): Cursor => ({
  ...bitmap(rows, { k: 0x000000, w: 0xffffff }),
  hotX,
  hotY,
});

function mirrored(c: Cursor): Cursor {
  const pixels = new Uint32Array(c.pixels.length);
  for (let y = 0; y < c.height; y++)
    for (let x = 0; x < c.width; x++)
      pixels[y * c.width + x] = c.pixels[y * c.width + c.width - 1 - x];
  return {
    pixels,
    width: c.width,
    height: c.height,
    hotX: c.width - 1 - c.hotX,
    hotY: c.hotY,
  };
}

let made: Record<number, Cursor> | null = null;

function shapes(): Record<number, Cursor> {
  const wait = art(
    [
      "kkkkkkkkkkkkk",
      "kwwwwwwwwwwwk",
      "kkkkkkkkkkkkk",
      ".kwwwwwwwwwk.",
      ".kwwwwwwwwwk.",
      ".kwwkwkwkwwk.",
      ".kkwwkwkwwkk.",
      "..kkwwkwwkk..",
      "...kkwwwkk...",
      "....kkwkk....",
      "....kkwkk....",
      "...kkwwwkk...",
      "..kkwwkwwkk..",
      ".kkwwwwwwwkk.",
      ".kwwwwkwwwwk.",
      ".kwwwkwkwwwk.",
      ".kwwkwkwkwwk.",
      "kkkkkkkkkkkkk",
      "kwwwwwwwwwwwk",
      "kkkkkkkkkkkkk",
    ],
    6,
    10,
  );
  const no = art(
    [
      "......kkkkkkk......",
      "....kkkkkkkkkkk....",
      "...kkkkwwwwwkkkk...",
      "..kkkww.....wwkkk..",
      ".kkkw..........kkk.",
      ".kkkkw........wkkk.",
      "kkwkkkw........wkkk",
      "kkw.kkkw........wkk",
      "kkw..kkkw.......wkk",
      "kkw...kkkw......wkk",
      "kkw....kkkw.....wkk",
      "kkw.....kkkw....wkk",
      "kkkw.....kkkw...wkk",
      ".kkkw.....kkkw.wkk.",
      ".kkkw......kkkwkkk.",
      "..kkkww.....kkkkk..",
      "...kkkkwwwwwkkkk...",
      "....kkkkkkkkkkk....",
      "......kkkkkkk......",
    ],
    9,
    9,
  );
  const nwse = paintCursor("sizeNWSE");
  const nesw = mirrored(nwse);
  const we = paintCursor("sizeWE");
  const ns = paintCursor("sizeNS");
  const move = paintCursor("move");
  return {
    4: HAND,
    6: wait,
    8: paintCursor("cross"),
    9: paintCursor("ibeam"),
    13: move,
    14: no,
    15: no,
    16: HAND,
    17: HAND,
    18: we,
    19: ns,
    20: nesw,
    21: nwse,
    22: ns,
    23: nwse,
    24: nesw,
    25: we,
    26: we,
    27: ns,
    28: nesw,
    29: nwse,
    30: we,
    31: ns,
    32: move,
    33: paintCursor("magnifier"),
    34: paintCursor("magnifier"),
    36: move,
  };
}

/** The pointer of a shape (the arrow: undefined). */
export function shapeCursor(shape: number): Cursor | undefined {
  made ??= shapes();
  return made[shape];
}
