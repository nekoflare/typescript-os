// What the compositor (gpu.ts) has to draw: where layers are on the screen,
// what of it changes from one scene to the next, and what has to be drawn
// for a part of it to come out right. It's all numbers, and no GPU's.
//
// Layers are in the scene's logical pixels, what's drawn in the screen's.
//
// Glass shows what's behind it, blurred: so a pixel of it depends on what's
// below for some way around it. That works both ways. What changes below
// glass changes the glass around it as well (changes); and to draw a part of
// the screen, more of what's below glass is drawn than that part, which
// isn't shown, as it lacks what's above (plan). A blur is made of cells that
// lie on the screen's own grid, so a part is drawn exactly as the whole is.
import type { Rect } from "@/gfx/context";
import type { SceneLayer } from "@/scene";

export type View = {
  /** The screen's size, in its pixels. */
  width: number;
  height: number;
  /** How many of them a logical pixel has. */
  kx: number;
  ky: number;
};

/** How glass's blur is made: what's behind is averaged into cells, those are blurred along the rows and then the columns, and read between them. */
export type Blur = {
  /** A cell is as many pixels wide and high: 1, 2, 4, 8 or 16. */
  cell: number;
  /** How many cells on each side count. */
  reach: number;
  /** Between which two cells to read, from the middle, and how much of that counts: with the middle's, twice. */
  taps: [number, number][];
};

/** A layer that's somewhere on the screen. */
export type Placed = {
  layer: SceneLayer;
  /** What of the screen it may draw on. */
  bounds: Rect;
  /** And its glass; null: it has none. */
  glass: Rect | null;
  blur: Blur | null;
  /** From its pixels (x, y, 1) to clip space's x, y and w: three rows. */
  matrix: number[];
  /** How many of the screen's pixels one of its is wide. */
  scale: number;
  /** It isn't on its way anywhere. */
  still: boolean;
  /** Nothing below it shows. */
  covers: boolean;
  /** All that says how it looks but its pixels. */
  look: number[];
};

const EMPTY: Rect = { x0: 0, y0: 0, x1: 0, y1: 0 };
export const isEmpty = (r: Rect): boolean => r.x0 >= r.x1 || r.y0 >= r.y1;
export function meet(a: Rect, b: Rect): Rect {
  const r = {
    x0: Math.max(a.x0, b.x0),
    y0: Math.max(a.y0, b.y0),
    x1: Math.min(a.x1, b.x1),
    y1: Math.min(a.y1, b.y1),
  };
  return isEmpty(r) ? EMPTY : r;
}
export function join(a: Rect, b: Rect): Rect {
  if (isEmpty(a)) return b;
  if (isEmpty(b)) return a;
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}
export const grow = (r: Rect, x: number, y = x): Rect => ({
  x0: r.x0 - x,
  y0: r.y0 - y,
  x1: r.x1 + x,
  y1: r.y1 + y,
});
const area = (r: Rect): number => (r.x1 - r.x0) * (r.y1 - r.y0);
const contains = (a: Rect, b: Rect): boolean =>
  a.x0 <= b.x0 && a.y0 <= b.y0 && a.x1 >= b.x1 && a.y1 >= b.y1;

/** A few rectangles: two that together are hardly bigger than each are one, and so are the nearest when there get to be many. */
export class Region {
  private static readonly MOST = 4;
  rects: Rect[] = [];

  add(r: Rect): void {
    if (isEmpty(r)) return;
    let one = r;
    for (let i = 0; i < this.rects.length; i++) {
      const both = join(one, this.rects[i]);
      if (area(both) > 1.2 * (area(one) + area(this.rects[i]))) continue;
      this.rects.splice(i, 1);
      one = both;
      // (It's bigger now: those before may be near enough.)
      i = -1;
    }
    this.rects.push(one);
    if (this.rects.length <= Region.MOST) return;
    let least = Infinity;
    let pair = [0, 1];
    this.rects.forEach((a, i) => {
      for (let j = i + 1; j < this.rects.length; j++) {
        const b = this.rects[j];
        const more = area(join(a, b)) - area(a) - area(b);
        if (more < least) {
          least = more;
          pair = [i, j];
        }
      }
    });
    const [b] = this.rects.splice(pair[1], 1);
    const [a] = this.rects.splice(pair[0], 1);
    this.add(join(a, b));
  }
  /** One rectangle around all of it. */
  get all(): Rect {
    return this.rects.reduce(join, EMPTY);
  }
}

// ---------------------------------------------------------------- the blur

const CELLS_MAX = 16;
/** Cells there are at least for a standard deviation: with fewer they'd be seen. */
const CELLS = 1.5;
/** As many taps as the shader has room for, two cells each. */
export const TAPS_MAX = 10;
/** Cells beyond a pixel's own that are read between. */
const BETWEEN = 2;

const blurs = new Map<number, Blur>();

/** The blur whose standard deviation is so many pixels. */
export function blurOf(sigma: number): Blur {
  const known = blurs.get(sigma);
  if (known !== undefined) return known;
  let cell = 1;
  while (cell < CELLS_MAX && sigma / (cell * 2) >= CELLS) cell *= 2;
  // Averaging and reading between cells (by cubic B-splines) blur, too.
  const made = cell === 1 ? 0 : (cell * cell - 1) / 12 + (cell * cell) / 3;
  const variance = Math.max(0, sigma * sigma - made) / (cell * cell);
  const reach = Math.min(TAPS_MAX * 2 - 2, Math.ceil(3 * Math.sqrt(variance)));
  const weights = [1];
  for (let i = 1; i <= reach; i++)
    weights.push(Math.exp((-i * i) / (2 * variance)));
  const sum = weights.reduce((a, w, i) => a + (i === 0 ? w : 2 * w), 0);
  const taps: [number, number][] = [[0, weights[0] / sum]];
  for (let i = 1; i <= reach; i += 2) {
    const [a, b] = [weights[i], weights[i + 1] ?? 0];
    taps.push([i + b / (a + b), (a + b) / sum]);
  }
  const blur = { cell, reach, taps };
  if (blurs.size > 64) blurs.clear();
  blurs.set(sigma, blur);
  return blur;
}

/** Which cells each step of a blur is for, for a part of the glass; and what of the screen they're made of. */
export type Cells = {
  /** Averaged; blurred along the rows; and along the columns, too. */
  wide: Rect;
  rows: Rect;
  done: Rect;
  from: Rect;
};
export function cellsOf(blur: Blur, part: Rect, view: View): Cells {
  const { cell, reach } = blur;
  const all = {
    x0: 0,
    y0: 0,
    x1: Math.ceil(view.width / cell),
    y1: Math.ceil(view.height / cell),
  };
  const near = cell === 1 ? 0 : BETWEEN;
  const own = {
    x0: Math.floor(part.x0 / cell),
    y0: Math.floor(part.y0 / cell),
    x1: Math.ceil(part.x1 / cell),
    y1: Math.ceil(part.y1 / cell),
  };
  const done = meet(all, grow(own, near));
  const rows = meet(all, grow(done, 0, reach));
  const wide = meet(all, grow(rows, reach, 0));
  const screen = { x0: 0, y0: 0, x1: view.width, y1: view.height };
  const from = meet(screen, {
    x0: wide.x0 * cell,
    y0: wide.y0 * cell,
    x1: wide.x1 * cell,
    y1: wide.y1 * cell,
  });
  return { wide, rows, done, from };
}
/** How far from a pixel what's behind changes it, at most. */
const reachOf = ({ cell, reach }: Blur): number =>
  cell === 1 ? reach : (reach + BETWEEN + 1) * cell;

// ---------------------------------------------------------------- where layers are

/** How far the eye is from the screen, for what's tilted: as many of its heights. */
const EYE = 1.5;

/** The box around a layer's part, in the screen's pixels, `more` of them bigger on each side; and all of those it touches. */
function around(
  m: number[],
  view: View,
  [x0, y0, x1, y1]: number[],
  more: number,
): Rect {
  const r = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const x of [x0, x1])
    for (const y of [y0, y1]) {
      const w = m[6] * x + m[7] * y + m[8];
      const px = (((m[0] * x + m[1] * y + m[2]) / w + 1) / 2) * view.width;
      const py = ((1 - (m[3] * x + m[4] * y + m[5]) / w) / 2) * view.height;
      r.x0 = Math.min(r.x0, px);
      r.y0 = Math.min(r.y0, py);
      r.x1 = Math.max(r.x1, px);
      r.y1 = Math.max(r.y1, py);
    }
  // (What's on a pixel's edge but for how numbers are rounded is on it.)
  const near = 1 / 64;
  return meet(
    {
      x0: Math.floor(r.x0 - more + near),
      y0: Math.floor(r.y0 - more + near),
      x1: Math.ceil(r.x1 + more - near),
      y1: Math.ceil(r.y1 + more - near),
    },
    { x0: 0, y0: 0, x1: view.width, y1: view.height },
  );
}

export function place(layer: SceneLayer, view: View): Placed {
  const { rect, box, opacity } = layer;
  const glass = layer.opaque ? null : layer.glass;
  const motion = layer.motion ?? {};
  const { scale = 1, x = 0, y = 0, tilt = 0 } = motion;
  const moves = scale !== 1 || x !== 0 || y !== 0 || tilt !== 0;
  const [W, H] = [view.width / view.kx, view.height / view.ky];
  // Around the box's middle, seen from in front of it.
  const [cx, cy] = [box.x + box.w / 2, box.y + box.h / 2];
  const turn = (tilt * Math.PI) / 180;
  const away = Math.sin(turn) / (EYE * H + box.h);
  const flat = Math.cos(turn);
  const [left, top] = [(rect.x - cx) * scale, (rect.y - cy) * scale];
  // w = 1 - away * (top + scale * py)
  const [wy, w1] = [-away * scale, 1 - away * top];
  const across = [scale, (cx + x) * wy, (cx + x) * w1 + left];
  const down = [0, (cy + y) * wy + scale * flat, (cy + y) * w1 + top * flat];
  const matrix = [
    ...[(2 / W) * across[0], (2 / W) * across[1] - wy],
    (2 / W) * across[2] - w1,
    ...[0, wy - (2 / H) * down[1], w1 - (2 / H) * down[2]],
    ...[0, wy, w1],
  ];
  const inside = [box.x - rect.x, box.y - rect.y];
  const k = Math.min(view.kx, view.ky);
  const more = moves ? 0.5 : 0;
  const bounds = around(matrix, view, [0, 0, rect.w, rect.h], more);
  const look = [rect.x, rect.y, rect.w, rect.h, ...inside, box.w, box.h];
  look.push(opacity, scale, x, y, tilt, layer.opaque ? 1 : 0);
  let blur: Blur | null = null;
  if (glass !== null) {
    look.push(glass.color, glass.alpha, glass.afterglow ?? 0, glass.blur);
    look.push(glass.saturation, glass.streaks, glass.radius);
    blur = blurOf(Math.max(0, glass.blur) * k);
  }
  const [bx, by] = inside;
  return {
    layer,
    bounds,
    glass:
      glass === null
        ? null
        : meet(
            bounds,
            around(matrix, view, [bx, by, bx + box.w, by + box.h], more),
          ),
    blur,
    matrix,
    scale: k * scale,
    still: !moves,
    covers: layer.opaque && opacity >= 1 && !moves,
    look,
  };
}

/** Where a part of a layer's pixels shows. */
function shownAt(p: Placed, r: number[], view: View): Rect {
  const { kx, ky } = view;
  // (Between two pixels there's some of both.)
  const exact = p.still && Number.isInteger(kx) && Number.isInteger(ky);
  const more = exact ? 0 : 1 + p.scale;
  return meet(p.bounds, around(p.matrix, view, r, more));
}

// ---------------------------------------------------------------- what changes

/** What of the screen is another with the layers `after`, the pixels in `damage` of each being new, than with those `before`. */
export function changes(
  before: readonly Placed[],
  after: readonly Placed[],
  damage: (p: Placed) => readonly number[][],
  view: View,
): Region {
  const all = new Region();
  const was = new Map(before.map((p, i) => [p.layer.key, { p, i }]));
  const is = new Set(after.map((p) => p.layer.key));
  // Where something was that isn't there any more, or is another: as if it
  // were below everything.
  for (const p of before) if (!is.has(p.layer.key)) all.add(p.bounds);
  const own = new Map<Placed, Rect[]>();
  let last = -1;
  for (const p of after) {
    const old = was.get(p.layer.key);
    if (old === undefined) {
      own.set(p, [p.bounds]);
      continue;
    }
    // (Of those that changed places, the ones that went down.)
    const sunk = old.i < last;
    last = Math.max(last, old.i);
    const same =
      p.look.length === old.p.look.length &&
      p.look.every((v, i) => v === old.p.look[i]);
    if (same && !sunk) {
      own.set(
        p,
        damage(p).map((r) => shownAt(p, r, view)),
      );
      continue;
    }
    all.add(old.p.bounds);
    own.set(p, [p.bounds]);
  }
  for (const p of after) {
    if (p.blur !== null && p.glass !== null) {
      const reach = reachOf(p.blur);
      for (const r of all.rects.slice()) all.add(meet(p.glass, grow(r, reach)));
    }
    for (const r of own.get(p)!) all.add(r);
  }
  return all;
}

// ---------------------------------------------------------------- what to draw

export type Step = {
  placed: Placed;
  /** What of the screen it's drawn on. */
  clip: Rect;
  /** What's behind its glass, blurred before it's drawn; null if there's none here. */
  behind: Cells | null;
};

/** What to draw, the lowest first, for a part of the screen to be right; and whether something covers all that's behind it. */
export function plan(
  layers: readonly Placed[],
  part: Rect,
  view: View,
): { steps: Step[]; covered: boolean } {
  const steps: Step[] = [];
  let need = part;
  for (let i = layers.length - 1; i >= 0; i--) {
    const p = layers[i];
    const clip = meet(p.bounds, need);
    if (isEmpty(clip) || p.layer.opacity <= 0) continue;
    let behind: Cells | null = null;
    if (p.blur !== null && p.glass !== null) {
      const glass = meet(p.glass, need);
      if (!isEmpty(glass)) behind = cellsOf(p.blur, glass, view);
    }
    steps.push({ placed: p, clip, behind });
    if (p.covers && contains(p.bounds, need))
      return { steps: steps.reverse(), covered: true };
    if (behind !== null) need = join(need, behind.from);
  }
  return { steps: steps.reverse(), covered: false };
}
