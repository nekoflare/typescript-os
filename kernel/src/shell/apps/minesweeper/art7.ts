// Draws Windows 7's Minesweeper, for the aero look: the field in its blurred
// frame, and under it a clock with the time and a mine with how many are
// left. The pictures are the game's own (kernel/images/mines), which come at
// twice the size of a square of 18 pixels; the window may be any size, and
// the squares are as big as fit. Where things are in the pictures and in the
// window is as the game has it.
import { font, target, text, textWidth, lineHeight } from "@/fb";
import type { Surface } from "@/fb";
import { loadImage } from "@/image";
import { growSurface, shrinkSurface } from "@/scale";
import { FLAG, QUESTION, over } from "./game";
import type { Game } from "./game";

/** A square, and what's around the field, in the window it opens with. */
export const SQUARE_7 = 18;
const GAP = { left: 30, top: 30, right: 29, bottom: 32 };
/** The biggest field there is, whose squares go from light to dark. */
const MOST = { rows: 24, cols: 30 };
/** How many squares are beside each other in the pictures. */
const PER_ROW = 25;

/** The content under the menu bar for squares of `cell` pixels. */
export const clientSize7 = (
  rows: number,
  cols: number,
  cell: number,
): { w: number; h: number } => {
  const k = cell / SQUARE_7;
  return {
    w: cols * cell + Math.ceil((GAP.left + GAP.right) * k),
    h: rows * cell + Math.ceil((GAP.top + GAP.bottom) * k),
  };
};

/** Where the field is in a w x h window, and how big a square. */
export type Layout = {
  w: number;
  h: number;
  cell: number;
  x: number;
  y: number;
};
export function layout7(
  rows: number,
  cols: number,
  w: number,
  h: number,
): Layout {
  const k = Math.min(
    w / (cols * SQUARE_7 + GAP.left + GAP.right),
    h / (rows * SQUARE_7 + GAP.top + GAP.bottom),
  );
  const cell = Math.max(8, Math.floor(SQUARE_7 * k + 1e-6));
  const f = cell / SQUARE_7;
  const spareW = w - cols * cell - (GAP.left + GAP.right) * f;
  const spareH = h - rows * cell - (GAP.top + GAP.bottom) * f;
  return {
    w,
    h,
    cell,
    x: Math.max(0, Math.round(GAP.left * f + spareW / 2)),
    y: Math.max(0, Math.round(GAP.top * f + spareH / 2)),
  };
}

// ---- Pieces of the pictures ----

const NONE: Surface = { pixels: new Uint32Array(1), width: 1, height: 1 };
const sheet = (name: string): Surface => loadImage(`mines/${name}.png`) ?? NONE;

function crop(s: Surface, x: number, y: number, w: number, h: number): Surface {
  const pixels = new Uint32Array(w * h);
  for (let j = 0; j < h && y + j < s.height; j++) {
    const from = (y + j) * s.width + x;
    pixels.set(s.pixels.subarray(from, from + Math.min(w, s.width - x)), j * w);
  }
  return { pixels, width: w, height: h };
}
function sized(s: Surface, w: number, h: number): Surface {
  if (s.width === w && s.height === h) return s;
  const less = shrinkSurface(s, Math.min(s.width, w), Math.min(s.height, h));
  return less.width === w && less.height === h ? less : growSurface(less, w, h);
}

/** `src` over `dst` at (x, y), all of it `alpha` (0 to 255) opaque. */
function blend(
  dst: Surface,
  src: Surface,
  x: number,
  y: number,
  alpha = 255,
): void {
  for (let j = Math.max(0, -y); j < src.height && y + j < dst.height; j++)
    for (let i = Math.max(0, -x); i < src.width && x + i < dst.width; i++) {
      const c = src.pixels[j * src.width + i];
      if (c >>> 24 === 0) continue;
      const at = (y + j) * dst.width + x + i;
      const under = dst.pixels[at];
      const k = 255 - ((c >>> 24) * alpha) / 255;
      const ch = (s: number): number =>
        Math.min(
          255,
          Math.round(
            (((c >>> s) & 255) * alpha + ((under >>> s) & 255) * k) / 255,
          ),
        );
      dst.pixels[at] =
        ((255 << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)) >>> 0;
    }
}
/** `src`'s light added to what's there: the square under the pointer. */
function add(dst: Surface, src: Surface, x: number, y: number): void {
  for (let j = 0; j < src.height; j++)
    for (let i = 0; i < src.width; i++) {
      const c = src.pixels[j * src.width + i];
      const at = (y + j) * dst.width + x + i;
      const under = dst.pixels[at];
      const ch = (s: number): number =>
        Math.min(255, ((c >>> s) & 255) + ((under >>> s) & 255));
      dst.pixels[at] =
        ((255 << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)) >>> 0;
    }
}
function copy(
  dst: Surface,
  src: Surface,
  sx: number,
  sy: number,
  x: number,
  y: number,
  n: number,
): void {
  for (let j = 0; j < n; j++) {
    const from = (sy + j) * src.width + sx;
    dst.pixels.set(
      src.pixels.subarray(from, from + n),
      (y + j) * dst.width + x,
    );
  }
}

/** What's left of a mine that went off: its shape in one color. */
function ghost(s: Surface, color: number, opaque: number): Surface {
  const pixels = s.pixels.map((c) => {
    // (Its lights stay a little lighter.)
    const a = c >>> 24;
    if (a === 0) return 0;
    const light = ((c >>> 16) & 255) / a;
    const k = Math.round(a * opaque * (1 - 0.35 * light));
    const ch = (sh: number): number =>
      Math.round((((color >> sh) & 255) * k) / 255) << sh;
    return ((k << 24) | ch(16) | ch(8) | ch(0)) >>> 0;
  });
  return { pixels, width: s.width, height: s.height };
}

/** The pictures at one size, for one field. */
type Look = {
  key: string;
  /** The window without the squares, and without the numbers under them. */
  back: Surface;
  closed: Surface;
  open: Surface;
  flag: Surface;
  question: Surface;
  light: Surface;
  wrong: Surface;
  shadeTop: Surface;
  shadeLeft: Surface;
  digits: Surface[];
  mine: Surface;
  spent: Surface;
  hit: Surface;
  /** The pictures of one going off, made when they're first drawn. */
  blast: (i: number) => Surface;
};
const BLASTS = 23;
/** How long one takes, and how much later one goes off that is a square further. */
const BLAST_MS = 1000;
const SPREAD_MS = 150;

let last: Look | null = null;
function lookOf(rows: number, cols: number, l: Layout): Look {
  const key = `${rows}x${cols} ${l.w}x${l.h}`;
  if (last?.key === key) return last;
  const { cell } = l;
  const f = cell / SQUARE_7;
  const board = sheet("board");
  const px = (n: number): number => Math.max(1, Math.round(n * f));
  const square = (x: number, y: number): Surface =>
    sized(crop(board, x, y, 36, 36), cell, cell);
  // The field's squares are the middle ones of the biggest field's.
  const squares = (x0: number): Surface => {
    const whole = {
      pixels: new Uint32Array(cols * 36 * rows * 36),
      width: cols * 36,
      height: rows * 36,
    };
    const top = Math.max(0, (MOST.rows - rows) >> 1);
    const left = Math.max(0, (MOST.cols - cols) >> 1);
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const n = (top + r) * MOST.cols + left + c;
        copy(
          whole,
          board,
          x0 + (n % PER_ROW) * 36,
          Math.floor(n / PER_ROW) * 36,
          c * 36,
          r * 36,
          36,
        );
      }
    return sized(whole, cols * cell, rows * cell);
  };
  const mine = sized(crop(sheet("mine"), 54, 0, 36, 36), cell, cell);
  const trip = sheet("trip");
  const blasts: Surface[] = [];
  last = {
    key,
    back: backOf(l, board, cols, rows),
    closed: squares(0),
    open: squares(1000),
    flag: square(800, 1120),
    question: square(840, 1120),
    light: square(880, 1120),
    wrong: square(920, 1120),
    shadeTop: sized(crop(board, 960, 1120, 36, 6), cell, px(3)),
    shadeLeft: sized(crop(board, 2024, 0, 6, 36), px(3), cell),
    digits: Array.from({ length: 8 }, (_, i) =>
      sized(crop(board, 2000, 30 * i, 24, 30), px(12), px(15)),
    ),
    mine,
    spent: ghost(mine, 0x20242c, 0.75),
    hit: ghost(mine, 0xff4030, 0.75),
    blast: (i) =>
      (blasts[i] ??= sized(
        crop(trip, (i % 3) * 118, Math.floor(i / 3) * 118, 114, 114),
        px(57),
        px(57),
      )),
  };
  return last;
}

/** The frame, as big as the window, and the clock, the mine and the two wells. */
function backOf(
  l: Layout,
  board: Surface,
  cols: number,
  rows: number,
): Surface {
  const f = l.cell / SQUARE_7;
  const frame = sheet("frame");
  // The frame is as thick as goes with the squares, wherever the field is.
  const L = Math.min(l.x, Math.round(GAP.left * f));
  const T = Math.min(l.y, Math.round(GAP.top * f));
  const w = cols * l.cell + L + Math.round(GAP.right * f);
  const h = rows * l.cell + T + Math.round(GAP.bottom * f);
  const R = w - L - cols * l.cell;
  const B = h - T - rows * l.cell;
  const s: Surface = {
    pixels: new Uint32Array(w * h).fill(0xff000000),
    width: w,
    height: h,
  };
  const W = frame.width;
  const H = frame.height;
  /**
   * An edge of the frame, from `from` to `to` along it: its two ends as they
   * are, and between them the first one's last pixels, stretched.
   */
  const edge = (
    across: boolean,
    [from, to]: [number, number],
    ends: [number, number],
    /** How far the edge goes into the picture: where from, and how much. */
    [deep, thick]: [number, number],
    /** Where it goes: along it, and across it. */
    [start, end]: [number, number],
    [near, size]: [number, number],
  ): void => {
    const put = (s0: number, s1: number, d0: number, d1: number): void => {
      if (d1 <= d0 || size <= 0 || s1 <= s0) return;
      if (across)
        blend(
          s,
          sized(crop(frame, s0, deep, s1 - s0, thick), d1 - d0, size),
          d0,
          near,
        );
      else
        blend(
          s,
          sized(crop(frame, deep, s0, thick, s1 - s0), size, d1 - d0),
          near,
          d0,
        );
    };
    const last = Math.min(end - start, Math.round(ends[1] * f));
    const first = Math.min(end - start - last, Math.round(ends[0] * f));
    const shown = Math.max(1, Math.round(first / f));
    put(from, from + shown, start, start + first);
    put(from + ends[0] - 2, from + ends[0], start + first, end - last);
    put(to - Math.round(last / f), to, end - last, end);
  };
  const { left, top, right, bottom } = GAP;
  edge(true, [0, W], [98, 126], [0, top], [0, w], [0, T]);
  edge(false, [top, H], [25, 172], [0, left], [T, h], [0, L]);
  edge(false, [top, H], [73, 120], [W - right, right], [T, h], [w - R, R]);
  edge(
    true,
    [left, W - right],
    [80, 84],
    [H - bottom, bottom],
    [L, w - R],
    [h - B, B],
  );
  const px = (n: number): number => Math.max(1, Math.round(n * f));
  const well = sized(crop(board, 0, 1160, 80, 42), px(40), px(21));
  const at = (from: number, down: number): [number, number] => [
    Math.round(placeOf(from, cols) * f),
    Math.round(h - down * f),
  ];
  blend(s, sized(sheet("clock"), px(25), px(25)), ...at(-90, 30));
  blend(
    s,
    sized(crop(sheet("mine"), 0, 0, 50, 50), px(25), px(25)),
    ...at(64, 30),
  );
  blend(s, well, ...at(TIME_X, WELL_Y));
  blend(s, well, ...at(MINES_X, WELL_Y));
  if (w === l.w && h === l.h) return s;
  // A window of another shape: the frame's outermost pixels go on.
  const all = new Uint32Array(l.w * l.h);
  for (let y = 0; y < l.h; y++)
    for (let x = 0; x < l.w; x++) {
      const fx = Math.max(0, Math.min(w - 1, x - l.x + L));
      const fy = Math.max(0, Math.min(h - 1, y - l.y + T));
      all[y * l.w + x] = s.pixels[fy * w + fx];
    }
  return { pixels: all, width: l.w, height: l.h };
}
/** Where the two wells are, from the frame's middle and its bottom. */
const TIME_X = -59;
const MINES_X = 18;
const WELL_Y = 26;
/**
 * How far from the frame's left something is that's `from` pixels from its
 * middle in the narrowest window, that of 9 columns: wider ones have it
 * further from the middle, a seventh of what they're wider from the edge.
 */
function placeOf(from: number, cols: number): number {
  const least = 9 * SQUARE_7 + GAP.left + GAP.right;
  const more = (cols - 9) * SQUARE_7;
  const x = least / 2 + from;
  return from < 0 ? x + more / 7 : x + (more * 6) / 7;
}
const COUNT_COLOR = 0xd6dde8;

function count(s: Surface, g: Game, l: Layout, from: number, n: number): void {
  const f = l.cell / SQUARE_7;
  const left = l.x - GAP.left * f;
  const bottom = l.y + g.rows * l.cell + GAP.bottom * f;
  const size = Math.max(8, Math.round(16 * f));
  const face = font("segoe", false, false);
  const str = String(n);
  const x =
    left + (placeOf(from, g.cols) + 20) * f - textWidth(str, size, face) / 2;
  const y = bottom - (WELL_Y - 8.5) * f - lineHeight(size, face) / 2;
  target(s, 0, 0);
  text(Math.round(x), Math.round(y), str, COUNT_COLOR, undefined, size, face);
  target();
}

// ---- The window ----

/** How what isn't the game's looks: the squares held down, the one under the pointer, and how long ago the mine went off. */
export type Shown = {
  pressed: number[];
  hover: number;
  /** Milliseconds since the game was lost (Infinity: it's all over). */
  since: number;
};
/** How far apart two squares are, in squares. */
const apart = (g: Game, i: number, j: number): number =>
  Math.hypot(
    (i % g.cols) - (j % g.cols),
    Math.floor(i / g.cols) - Math.floor(j / g.cols),
  );
/** When mine `i` goes off, after the one that was hit. */
const goesOff = (g: Game, i: number): number => apart(g, i, g.boom) * SPREAD_MS;
/** How long it takes until the last mine has gone off. */
export function blastsTake(g: Game): number {
  let most = 0;
  for (let i = 0; i < g.mine.length; i++)
    if (g.mine[i] && g.mark[i] !== FLAG) most = Math.max(most, goesOff(g, i));
  return most + BLAST_MS;
}

function drawSquare(
  s: Surface,
  look: Look,
  g: Game,
  l: Layout,
  i: number,
  shown: Shown,
): void {
  const { cell } = l;
  const r = Math.floor(i / g.cols);
  const c = i % g.cols;
  const x = l.x + c * cell;
  const y = l.y + r * cell;
  const lost = g.status === "lost";
  const isOpen = (j: number): boolean => g.open[j] !== 0 || j === g.boom;
  const down = shown.pressed.includes(i) && g.mark[i] !== FLAG;
  if (!isOpen(i) && !down) {
    copy(s, look.closed, c * cell, r * cell, x, y, cell);
    if (shown.hover === i && !over(g)) add(s, look.light, x, y);
    if (lost && g.mine[i]) {
      const gone = g.mark[i] !== FLAG && shown.since > goesOff(g, i);
      blend(s, gone ? look.spent : look.mine, x, y);
    }
    if (g.mark[i] === FLAG) blend(s, look.flag, x, y);
    else if (g.mark[i] === QUESTION && !(lost && g.mine[i]))
      blend(s, look.question, x, y);
    if (lost && !g.mine[i] && g.mark[i] === FLAG) blend(s, look.wrong, x, y);
    return;
  }
  copy(s, look.open, c * cell, r * cell, x, y, cell);
  // What still stands above it and to its left casts a shadow, and so does the frame.
  const top = r === 0 || !isOpen(i - g.cols);
  const left = c === 0 || !isOpen(i - 1);
  if (top) blend(s, look.shadeTop, x, y);
  if (left) {
    const from = top ? look.shadeTop.height : 0;
    const shade = look.shadeLeft;
    blend(
      s,
      crop(shade, 0, from, shade.width, shade.height - from),
      x,
      y + from,
    );
  }
  if (i === g.boom) blend(s, look.hit, x, y);
  else if (down && !g.open[i]) {
    if (g.mark[i] === QUESTION) blend(s, look.question, x, y);
  } else if (g.near[i] > 0) {
    const d = look.digits[g.near[i] - 1];
    blend(s, d, x + ((cell - d.width) >> 1), y + ((cell - d.height) >> 1));
  }
}

/** All of it: `s` is as big as `l` says. */
export function drawClient7(
  s: Surface,
  g: Game,
  l: Layout,
  shown: Shown,
): void {
  const look = lookOf(g.rows, g.cols, l);
  s.pixels.set(look.back.pixels);
  count(s, g, l, TIME_X, g.time);
  count(s, g, l, MINES_X, g.mines - g.flags);
  for (let i = 0; i < g.rows * g.cols; i++) drawSquare(s, look, g, l, i, shown);
  if (g.status !== "lost" || shown.since === Infinity) return;
  // The fire is over the squares around it, too.
  const f = l.cell / SQUARE_7;
  for (let i = 0; i < g.mine.length; i++) {
    if (!g.mine[i] || g.mark[i] === FLAG) continue;
    const at = shown.since - goesOff(g, i);
    if (at < 0 || at >= BLAST_MS) continue;
    blend(
      s,
      look.blast(Math.floor((at * BLASTS) / BLAST_MS)),
      Math.round(l.x + (i % g.cols) * l.cell - 18 * f),
      Math.round(l.y + Math.floor(i / g.cols) * l.cell - 18 * f),
    );
  }
}
/** One square, when only it changed (the pointer came or went). */
export function drawSquare7(
  s: Surface,
  g: Game,
  l: Layout,
  i: number,
  shown: Shown,
): void {
  drawSquare(s, lookOf(g.rows, g.cols, l), g, l, i, shown);
}
