// Draws Minesweeper's client area (all of it but the menu bar) into a
// surface, laid out as winmine does: a 3-pixel raised edge, the counters
// and face in a 2-pixel well, and the field in a 3-pixel one, 12 pixels in
// from the left and right, the field 55 down. With Color off the bitmaps
// are drawn in black and white.
import type { Surface } from "@/fb";
import { FACES, LEDS, TILES } from "./sprites";
import { FLAG, QUESTION } from "./game";
import type { Game } from "./game";

export const SQUARE = 16;
export const FIELD_X = 12;
export const FIELD_Y = 55;
const LED_W = 13;
const LED_Y = 16;
const FACE = 24;

/** The client area for a field of rows x cols. */
export const clientSize = (rows: number, cols: number) => ({
  w: cols * SQUARE + 24,
  h: rows * SQUARE + 67,
});

/** Where the face button is (its 24x24 inside the gray frame). */
export const faceAt = (w: number) => ({
  x: (w - FACE) >> 1,
  y: LED_Y,
  size: FACE,
});

const COLORS: Record<string, number> = {
  w: 0xffffff,
  g: 0xc0c0c0,
  d: 0x808080,
  k: 0x000000,
  r: 0xff0000,
  y: 0xffff00,
  m: 0x800000,
  t: 0x008080,
  G: 0x008000,
  n: 0x000080,
  b: 0x0000ff,
  o: 0x808000,
};
const opaque = (c: number) => (0xff000000 | c) >>> 0;

type Art = { w: number; h: number; px: Uint32Array };

function decode(rows: string[], swap?: Record<string, string>): Art {
  const h = rows.length;
  const w = rows[0].length;
  const px = new Uint32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const ch = rows[y][x];
      px[y * w + x] = opaque(COLORS[(swap && swap[ch]) ?? ch]);
    }
  return { w, h, px };
}

// Black and white: everything but the grays goes black, the face and the
// LEDs' lit segments white, and a mine that went off sits on white.
const MONO_TILE: Record<string, string> = {
  r: "k",
  y: "w",
  m: "k",
  t: "k",
  G: "k",
  n: "k",
  b: "k",
  o: "k",
};
const MONO_BOOM: Record<string, string> = { ...MONO_TILE, r: "w" };
const MONO_LED: Record<string, string> = { r: "w", m: "k" };
const MONO_FACE: Record<string, string> = { y: "w", o: "k", r: "k" };

export type TileName = keyof typeof TILES;
export type FaceName = keyof typeof FACES;
type ArtSet = {
  tiles: Record<string, Art>;
  leds: Art[];
  faces: Record<string, Art>;
};
const SETS: (ArtSet | undefined)[] = [undefined, undefined];

function artSet(mono: boolean): ArtSet {
  const k = mono ? 1 : 0;
  const have = SETS[k];
  if (have !== undefined) return have;
  const tiles: Record<string, Art> = {};
  for (const name of Object.keys(TILES))
    tiles[name] = decode(
      TILES[name as TileName],
      mono ? (name === "boom" ? MONO_BOOM : MONO_TILE) : undefined,
    );
  const faces: Record<string, Art> = {};
  for (const name of Object.keys(FACES))
    faces[name] = decode(FACES[name as FaceName], mono ? MONO_FACE : undefined);
  const set: ArtSet = {
    tiles,
    leds: LEDS.map((l) => decode(l, mono ? MONO_LED : undefined)),
    faces,
  };
  SETS[k] = set;
  return set;
}

function blit(s: Surface, a: Art, x: number, y: number): void {
  for (let r = 0; r < a.h; r++)
    s.pixels.set(a.px.subarray(r * a.w, (r + 1) * a.w), (y + r) * s.width + x);
}

function hline(s: Surface, x0: number, x1: number, y: number, c: number): void {
  if (x1 >= x0) s.pixels.fill(c, y * s.width + x0, y * s.width + x1 + 1);
}

function vline(s: Surface, x: number, y0: number, y1: number, c: number): void {
  for (let y = y0; y <= y1; y++) s.pixels[y * s.width + x] = c;
}

/**
 * A t-pixel 3D edge around (x1, y1)-(x2, y2), corners included: `light` on
 * the top and left, `dark` on the bottom and right; the two pixels where they
 * meet on each ring stay as they were, as winmine's bitmaps show.
 */
function edge(
  s: Surface,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  t: number,
  light: number,
  dark: number,
): void {
  const L = opaque(light);
  const D = opaque(dark);
  for (let k = 0; k < t; k++) {
    hline(s, x1 + k, x2 - k - 1, y1 + k, L);
    vline(s, x1 + k, y1 + k, y2 - k - 1, L);
    hline(s, x1 + k + 1, x2 - k, y2 - k, D);
    vline(s, x2 - k, y1 + k + 1, y2 - k, D);
  }
}
const raised = (
  s: Surface,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  t: number,
) => edge(s, x1, y1, x2, y2, t, 0xffffff, 0x808080);
const sunken = (
  s: Surface,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  t: number,
) => edge(s, x1, y1, x2, y2, t, 0x808080, 0xffffff);

/** A counter's three digits: -99 to 999, a minus first when below zero. */
function digits(v: number): number[] {
  const n = Math.max(-99, Math.min(999, Math.trunc(v)));
  if (n < 0) return [10, Math.floor(-n / 10) % 10, -n % 10];
  return [Math.floor(n / 100) % 10, Math.floor(n / 10) % 10, n % 10];
}

function counter(s: Surface, set: ArtSet, x: number, v: number): void {
  sunken(s, x - 1, LED_Y - 1, x + 3 * LED_W, LED_Y + 23, 1);
  digits(v).forEach((d, i) => blit(s, set.leds[d], x + i * LED_W, LED_Y));
}

/** The bitmap square i shows. `pressed`: held down under the pointer. */
export function tileOf(g: Game, i: number, pressed: boolean): TileName {
  if (g.open[i]) return g.near[i] ? (`n${g.near[i]}` as TileName) : "open";
  const mark = g.mark[i];
  if (g.status === "lost") {
    if (i === g.boom) return "boom";
    if (g.mine[i] && mark !== FLAG) return "mine";
    if (!g.mine[i] && mark === FLAG) return "wrong";
  }
  if (mark === FLAG) return "flag";
  if (mark === QUESTION) return pressed ? "questionDown" : "question";
  return pressed ? "open" : "blank";
}

/** Everything: frame, counters, face and field. */
export function drawClient(
  s: Surface,
  g: Game,
  face: FaceName,
  pressed: number[],
  mono: boolean,
): void {
  const set = artSet(mono);
  const W = s.width;
  const H = s.height;
  s.pixels.fill(opaque(0xc0c0c0));
  raised(s, 0, 0, W - 1, H - 1, 3);
  sunken(s, FIELD_X - 3, 9, W - 10, LED_Y + 23 + 6, 2);
  sunken(s, FIELD_X - 3, FIELD_Y - 3, W - 10, H - 10, 3);
  counter(s, set, 17, g.mines - g.flags);
  counter(s, set, W - 17 - 3 * LED_W, g.time);
  const f = faceAt(W);
  blit(s, set.faces[face], f.x - 1, f.y - 1);
  drawField(s, g, pressed, mono);
}

/** Just the field (and nothing else changed). */
export function drawField(
  s: Surface,
  g: Game,
  pressed: number[],
  mono: boolean,
): void {
  const set = artSet(mono);
  for (let i = 0; i < g.rows * g.cols; i++) {
    const x = FIELD_X + (i % g.cols) * SQUARE;
    const y = FIELD_Y + Math.floor(i / g.cols) * SQUARE;
    blit(s, set.tiles[tileOf(g, i, pressed.includes(i))], x, y);
  }
}
