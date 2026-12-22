// Paints the part of a laid-out page (./layout's display list) that shows
// through the window, into a surface, each item cut to its clip: text,
// backgrounds (colors, linear gradients a row or column at a time, and
// pictures, repeated as they say), CSS borders, IE's
// 3D table edges, the pictures (scaled to the size the page gives, nearest
// pixel, as IE 5.5 did) or IE's placeholder for one still coming or broken,
// and form controls as Windows 2000 draws them.
import { clip, fill, font, image, target, text, textWidth } from "@/fb";
import type { Surface } from "@/fb";
import { metrics } from "@/text";
import { FONT } from "@/shell/apps/paint/widgets";
import { whole } from "@/shell/apps/ie/art";
import type { FormState } from "./form";
import type { Clip, Item, Laid } from "./layout";
import { lenPx } from "./style";
import { shrinkSurface } from "@/scale";
import { discard, now, report, span } from "./perf";
import type { Element } from "./style";

const WHITE = 0xffffff;
const BLACK = 0x000000;
const FACE = 0xc0c0c0;
const SHADOW = 0x808080;
const DARK = 0x404040;
const PIXEL = font("pixel", false, false);
/** A check box's mark. */
const CHECK = [
  "......k",
  ".....kk",
  "k...kkk",
  "kk.kkk.",
  "kkkkk..",
  ".kkk...",
  "..k....",
];

/** The pictures, scaled: `src` at w x h (w < 0: as it is; null while it's coming, "error" if it can't). */
export type Pictures = (
  src: string,
  w: number,
  h: number,
) => Surface | "error" | null;

/** A select's list, dropped down: where (on the page), its rows, the first one shown and the one under the pointer. */
export type Dropped = {
  el: Element;
  x: number;
  y: number;
  w: number;
  rowH: number;
  rows: string[];
  first: number;
  shown: number;
  hot: number;
};

/** The fields as they are now (typed in, ticked, the caret's place), and whether the caret shows this moment. */
export type Live = {
  form: FormState;
  /** What's on a canvas (null: nothing yet). */
  canvas?: (el: Element) => Surface | null;
  caretOn: boolean;
  dropped: Dropped | null;
};

const NAVY = 0x000080;

function frame(
  x: number,
  y: number,
  w: number,
  h: number,
  tl: number,
  br: number,
): void {
  fill(x, y, w, 1, tl);
  fill(x, y, 1, h, tl);
  fill(x, y + h - 1, w, 1, br);
  fill(x + w - 1, y, 1, h, br);
}

/** A text field's or list's well: dark gray and black outside, white and light gray outside them. */
function well(x: number, y: number, w: number, h: number): void {
  frame(x, y, w, h, SHADOW, WHITE);
  frame(x + 1, y + 1, w - 2, h - 2, DARK, FACE);
}

/** A push button's edge, filled with `face`. */
function raised(x: number, y: number, w: number, h: number, face = FACE): void {
  fill(x, y, w, h, face);
  frame(x, y, w, h, WHITE, DARK);
  frame(x + 1, y + 1, w - 2, h - 2, FACE, SHADOW);
}

/** The controls' own font. */
const NATIVE = { font: PIXEL, size: FONT };

/** Text in font `f` (the controls' own unless given), cut to `w`. */
function label(
  x: number,
  y: number,
  s: string,
  w: number,
  color = BLACK,
  f: { font: number; size: number } = NATIVE,
): void {
  let t = s;
  while (t.length > 0 && textWidth(t, f.size, f.font) > w) t = t.slice(0, -1);
  text(x, y, t, color, undefined, f.size, f.font);
}

const textWidthOf = (s: string, f: { font: number; size: number } = NATIVE) =>
  textWidth(s, f.size, f.font);

/** A select's arrow button: up, or held down while its list is dropped. */
function arrowButton(x: number, y: number, h: number, down: boolean): void {
  if (down) {
    fill(x, y, 16, h, FACE);
    frame(x, y, 16, h, SHADOW, SHADOW);
  } else raised(x, y, 16, h);
  const ax = x + 4 + (down ? 1 : 0);
  const ay = y + Math.floor(h / 2) - 2 + (down ? 1 : 0);
  for (let k = 0; k < 4; k++) fill(ax + k, ay + k, 7 - 2 * k, 1, BLACK);
}

/** A field's box: its background, and CSS's border or else the sunken well. */
function fieldBox(it: Extract<Item, { t: "control" }>, y: number): void {
  const { x, w, h, look } = it;
  fill(x, y, w, h, look.bg ?? WHITE);
  if (look.border !== null)
    border({ t: "border", x, y, w, h, ...look.border }, y);
  else well(x, y, w, h);
}

function control(
  it: Extract<Item, { t: "control" }>,
  y: number,
  live: Live | null,
): void {
  const { x, w, h, el, look } = it;
  const lh = metrics(look.font, look.size).lineHeight;
  const form = live?.form ?? null;
  const focused = form !== null && form.focus === el;
  const caretOn = focused && live !== null && live.caretOn;
  // The edge's widths, and the box inside the padding.
  const edge = look.border?.widths ?? [2, 2, 2, 2];
  const [it0, ir, ib, il] = look.inset;
  const ix = x + il;
  const iy = y + it0;
  const iw = Math.max(0, w - il - ir);
  const ih = Math.max(0, h - it0 - ib);
  const color = look.color;
  switch (it.kind) {
    case "text": {
      fieldBox(it, y);
      const s =
        form !== null && el.tagName === "input" ? form.shown(el) : it.label;
      const ty = iy + Math.floor((ih - lh) / 2);
      // Scrolled along so that the caret shows.
      const room = iw - 1;
      const caret = focused ? Math.min(form.caret, s.length) : 0;
      let start = 0;
      while (start < caret && textWidthOf(s.slice(start, caret), look) > room)
        start++;
      label(ix, ty, s.slice(start), iw, color, look);
      if (caretOn)
        fill(ix + textWidthOf(s.slice(start, caret), look), ty, 1, lh, color);
      break;
    }
    case "area": {
      fieldBox(it, y);
      // The scroll bar, gray (nothing to scroll), along the right inside the edge.
      const sx = x + w - edge[1] - 16;
      const sy = y + edge[0];
      const sh = h - edge[0] - edge[2];
      fill(sx, sy, 16, sh, 0xe0e0e0);
      raised(sx, sy, 16, Math.min(16, sh));
      if (sh > 32) raised(sx, sy + sh - 16, 16, 16);
      const lines = (
        form !== null && el.tagName === "textarea" ? form.value(el) : it.label
      ).split("\n");
      const room = Math.max(0, sx - ix - 1);
      const fit = Math.max(1, Math.floor(ih / lh));
      // The caret's line and column; the lines scrolled so that it shows.
      let cl = 0;
      let cc = 0;
      if (focused) {
        let left = form.caret;
        while (cl < lines.length - 1 && left > lines[cl].length) {
          left -= lines[cl].length + 1;
          cl++;
        }
        cc = Math.min(left, lines[cl].length);
      }
      const top = focused ? Math.max(0, cl - fit + 1) : 0;
      for (let i = top; i < Math.min(lines.length, top + fit); i++)
        label(ix, iy + (i - top) * lh, lines[i], room, color, look);
      if (caretOn)
        fill(
          ix + Math.min(room - 1, textWidthOf(lines[cl].slice(0, cc), look)),
          iy + (cl - top) * lh,
          1,
          lh,
          color,
        );
      break;
    }
    case "button": {
      const down = form !== null && form.pressed === el;
      const face = look.bg ?? FACE;
      if (look.border !== null) {
        fill(x, y, w, h, face);
        border({ t: "border", x, y, w, h, ...look.border }, y);
      } else if (down) {
        // Held down: black, then dark gray, all round; the label a pixel down and right.
        fill(x, y, w, h, face);
        frame(x, y, w, h, BLACK, BLACK);
        frame(x + 1, y + 1, w - 2, h - 2, SHADOW, SHADOW);
      } else raised(x, y, w, h, face);
      const d = down ? 1 : 0;
      label(
        ix +
          Math.max(0, Math.floor((iw - textWidthOf(it.label, look)) / 2)) +
          d,
        iy + Math.floor((ih - lh) / 2) + d,
        it.label,
        iw,
        color,
        look,
      );
      break;
    }
    case "select": {
      fieldBox(it, y);
      const open =
        live !== null && live.dropped !== null && live.dropped.el === el;
      const ax = x + w - edge[1] - 16;
      arrowButton(ax, y + edge[0], h - edge[0] - edge[2], open);
      const s = form !== null ? form.chosenLabel(el) : it.label;
      const ty = iy + Math.floor((ih - lh) / 2);
      const room = Math.max(0, ax - ix - 2);
      if (focused && !open) {
        // Focused: the choice highlighted.
        fill(
          x + edge[3] + 1,
          y + edge[0] + 1,
          Math.max(0, ax - x - edge[3] - 2),
          h - edge[0] - edge[2] - 2,
          NAVY,
        );
        label(ix, ty, s, room, WHITE, look);
      } else label(ix, ty, s, room, color, look);
      break;
    }
    case "check":
      fill(x, y, w, h, WHITE);
      well(x, y, w, h);
      if (form !== null ? form.checked(el) : it.on)
        CHECK.forEach((r, ry) => {
          for (let rx = 0; rx < r.length; rx++)
            if (r[rx] === "k") fill(x + 3 + rx, y + 3 + ry, 1, 1, BLACK);
        });
      break;
    case "radio": {
      // A circle: the well's colors around a white middle.
      const rows = [
        "....gggg....",
        "..gg....gg..",
        ".g..dddd..wf",
        ".g.d....d.wf",
        "g.d......d.f",
        "g.d......d.f",
        "g.d......d.f",
        "g.d......d.f",
        ".g.d....d.wf",
        ".gfwddddwfw.",
        "..ff....ff..",
        "....ffff....",
      ];
      const colors: Record<string, number> = {
        g: SHADOW,
        d: DARK,
        w: FACE,
        f: WHITE,
      };
      rows.forEach((r, ry) => {
        for (let rx = 0; rx < r.length; rx++) {
          const c = r[rx];
          if (c in colors) fill(x + rx, y + ry, 1, 1, colors[c]);
          else if (ry > 1 && ry < 10 && rx > 1 && rx < 10)
            fill(x + rx, y + ry, 1, 1, WHITE);
        }
      });
      if (form !== null ? form.checked(el) : it.on) {
        fill(x + 5, y + 4, 2, 4, BLACK);
        fill(x + 4, y + 5, 4, 2, BLACK);
      }
      break;
    }
  }
}

/** A dropped list: a black line round it, the row under the pointer in navy. */
function dropList(d: Dropped, y: number): void {
  const h = d.shown * d.rowH + 2;
  fill(d.x, y, d.w, h, WHITE);
  frame(d.x, y, d.w, h, BLACK, BLACK);
  const lh = metrics(PIXEL, FONT).lineHeight;
  for (let i = 0; i < d.shown; i++) {
    const r = d.first + i;
    if (r >= d.rows.length) break;
    const ry = y + 1 + i * d.rowH;
    const hot = r === d.hot;
    if (hot) fill(d.x + 1, ry, d.w - 2, d.rowH, NAVY);
    label(
      d.x + 3,
      ry + Math.floor((d.rowH - lh) / 2),
      d.rows[r],
      d.w - 6,
      hot ? WHITE : BLACK,
    );
  }
}

/** A color `k` of the way to white (k > 0) or black (k < 0). */
function shade(c: number, k: number): number {
  const ch = (v: number) => Math.round(k > 0 ? v + (255 - v) * k : v * (1 + k));
  return (ch((c >> 16) & 255) << 16) | (ch((c >> 8) & 255) << 8) | ch(c & 255);
}

/** One side of a border: a band from (x, y), w x h, along x (top, bottom) or y; dashes and dots as `style` has them. */
function side(
  x: number,
  y: number,
  w: number,
  h: number,
  color: number,
  style: string,
  alongX: boolean,
): void {
  if (w <= 0 || h <= 0) return;
  if (style === "dashed" || style === "dotted") {
    const thick = alongX ? h : w;
    const len = alongX ? w : h;
    const on = style === "dotted" ? thick : Math.max(3, thick * 3);
    const step = on * 2;
    for (let p = 0; p < len; p += step) {
      const n = Math.min(on, len - p);
      if (alongX) fill(x + p, y, n, h, color);
      else fill(x, y + p, w, n, color);
    }
    return;
  }
  fill(x, y, w, h, color);
}

/** A picture that isn't there (yet): IE's frame (etched in), its icon at the top left and the alt text beside it. */
function missing(
  x: number,
  y: number,
  w: number,
  h: number,
  alt: string,
  broken: boolean,
): void {
  if (w >= 4 && h >= 4) frame(x, y, w, h, SHADOW, WHITE);
  const icon = whole(broken ? "ie/broken.png" : "ie/picture.png");
  if (w > 6 && h > 6)
    image(
      icon,
      x + 2,
      y + 2,
      Math.min(icon.width, w - 4),
      Math.min(icon.height, h - 4),
    );
  if (alt !== "" && w > 24) label(x + 20, y + 3, alt, w - 22);
}

/** A CSS border: each side within the box, the top and bottom taking the corners. */
function border(it: Extract<Item, { t: "border" }>, y: number): void {
  const [t, r, b, l] = it.widths;
  const { x, w, h } = it;
  // Each side's bands, outside in: (offset, width, color).
  const bands = (k: number, width: number): [number, number, number][] => {
    const c = it.colors[k];
    const st = it.styles[k];
    if (c < 0) return []; // transparent
    // Top and left are "light" for outset/ridge's outer half, dark for inset/groove's.
    const lit = k === 0 || k === 3;
    const dark = shade(c, -0.5);
    const light = shade(c, 0.5);
    switch (st) {
      case "double": {
        if (width < 3) return [[0, width, c]];
        const third = Math.floor(width / 3);
        return [
          [0, third, c],
          [width - third, third, c],
        ];
      }
      case "inset":
        return [[0, width, lit ? dark : light]];
      case "outset":
        return [[0, width, lit ? light : dark]];
      case "groove":
      case "ridge": {
        const half = Math.ceil(width / 2);
        const outerDark = (st === "groove") === lit;
        return [
          [0, half, outerDark ? dark : light],
          [half, width - half, outerDark ? light : dark],
        ];
      }
    }
    return [[0, width, c]];
  };
  const plain = (k: number) =>
    it.styles[k] === "dashed" || it.styles[k] === "dotted"
      ? it.styles[k]
      : "solid";
  for (const [o, n, c] of bands(0, t)) side(x, y + o, w, n, c, plain(0), true);
  for (const [o, n, c] of bands(2, b))
    side(x, y + h - b + o, w, n, c, plain(2), true);
  for (const [o, n, c] of bands(3, l))
    side(x + o, y + t, n, h - t - b, c, plain(3), false);
  for (const [o, n, c] of bands(1, r))
    side(x + w - r + o, y + t, n, h - t - b, c, plain(1), false);
}

/** `stops` placed: where each is along the gradient (0 to 1), those that didn't say spread evenly between those that did. */
function placeStops(
  stops: { color: number; at: number | null }[],
): { color: number; at: number }[] {
  const at = stops.map((s) => s.at);
  if (at[0] === null) at[0] = 0;
  if (at[at.length - 1] === null) at[at.length - 1] = 1;
  for (let k = 1; k < at.length; k++) {
    if (at[k] !== null) {
      at[k] = Math.max(at[k] as number, at[k - 1] as number);
      continue;
    }
    let j = k;
    while (at[j] === null) j++;
    const a = at[k - 1] as number;
    const b = Math.max(a, at[j] as number);
    for (let m = k; m < j; m++)
      at[m] = a + ((b - a) * (m - k + 1)) / (j - k + 1);
  }
  return stops.map((s, k) => ({ color: s.color, at: at[k] as number }));
}

/** The color `t` (0 to 1) along stops `st`. */
function colorAt(st: { color: number; at: number }[], t: number): number {
  if (t <= st[0].at) return st[0].color;
  for (let k = 1; k < st.length; k++) {
    if (t > st[k].at) continue;
    const a = st[k - 1];
    const b = st[k];
    const f = b.at > a.at ? (t - a.at) / (b.at - a.at) : 1;
    const mix = (sh: number) =>
      Math.round(
        ((a.color >> sh) & 255) +
          (((b.color >> sh) & 255) - ((a.color >> sh) & 255)) * f,
      );
    return (mix(16) << 16) | (mix(8) << 8) | mix(0);
  }
  return st[st.length - 1].color;
}

/** A linear gradient, a row (or a column) at a time: the nearest of down, up, right and left to its angle. Only rows from `y0` to `y1` (what shows). */
function gradient(
  it: Extract<Item, { t: "gradient" }>,
  y: number,
  y0: number,
  y1: number,
): void {
  const st = placeStops(it.stops);
  const a = it.angle;
  const across = (a > 45 && a <= 135) || (a > 225 && a <= 315);
  const back = (a > 225 && a <= 315) || a <= 45 || a > 315;
  if (across) {
    for (let k = 0; k < it.w; k++) {
      const t = (k + 0.5) / it.w;
      fill(it.x + k, y, 1, it.h, colorAt(st, back ? 1 - t : t));
    }
    return;
  }
  const from = Math.max(0, y0 - y);
  const to = Math.min(it.h, y1 - y);
  for (let k = from; k < to; k++) {
    const t = (k + 0.5) / it.h;
    fill(it.x, y + k, it.w, 1, colorAt(st, back ? 1 - t : t));
  }
}

/** A background picture in its box (x, y, w, h), from where `pos` puts it, repeated as it says. */
function bgImage(
  it: Extract<Item, { t: "bgimage" }>,
  y: number,
  pictures: Pictures,
  box: Clip,
): void {
  const full = pictures(it.src, -1, -1);
  if (
    full === null ||
    full === "error" ||
    full.width === 0 ||
    full.height === 0
  )
    return;
  // Its size: its own, or what background-size makes of the box's (auto keeps its shape).
  let iw = full.width;
  let ih = full.height;
  const z = it.size;
  if (z === "contain" || z === "cover") {
    const k = (z === "contain" ? Math.min : Math.max)(it.w / iw, it.h / ih);
    iw *= k;
    ih *= k;
  } else {
    const zw = lenPx(z[0], it.w);
    const zh = lenPx(z[1], it.h);
    if (zw !== null && zh !== null) [iw, ih] = [zw, zh];
    else if (zw !== null) [iw, ih] = [zw, (zw * ih) / iw];
    else if (zh !== null) [iw, ih] = [(zh * iw) / ih, zh];
  }
  iw = Math.max(1, Math.round(iw));
  ih = Math.max(1, Math.round(ih));
  const sized =
    iw === full.width && ih === full.height ? full : pictures(it.src, iw, ih);
  if (sized === null || sized === "error") return;
  const p = it.tint === undefined ? sized : tinted(it.src, sized, it.tint);
  const ox = it.x + Math.round(lenPx(it.pos[0], it.w - iw) as number);
  const oy = y + Math.round(lenPx(it.pos[1], it.h - ih) as number);
  const rx = it.repeat === "repeat" || it.repeat === "repeat-x";
  const ry = it.repeat === "repeat" || it.repeat === "repeat-y";
  // Repeated both ways from where it is: tiles from the box's edge on.
  const x0 = rx ? ox - Math.ceil((ox - it.x) / iw) * iw : ox;
  const y0 = ry ? oy - Math.ceil((oy - y) / ih) * ih : oy;
  const w = rx ? it.x + it.w - x0 : iw;
  const h = ry ? y + it.h - y0 : ih;
  clip(box.x, box.y, box.w, box.h);
  image(p, x0, y0, w, h, 1, rx || ry);
}

const tints = new Map<string, Surface>();

/** Color `c` where `s` is, as opaque as it (a mask), premultiplied. */
function tinted(key: string, s: Surface, c: number): Surface {
  const k = `${key}|${s.width}x${s.height}|${c}`;
  let out = tints.get(k);
  if (out === undefined) {
    const px = new Uint32Array(s.pixels.length);
    const r = (c >> 16) & 255;
    const g = (c >> 8) & 255;
    const b = c & 255;
    for (let i = 0; i < px.length; i++) {
      const a = s.pixels[i] >>> 24;
      if (a !== 0)
        px[i] =
          ((a << 24) |
            (((r * a + 127) / 255) << 16) |
            (((g * a + 127) / 255) << 8) |
            ((b * a + 127) / 255)) >>>
          0;
    }
    out = { pixels: px, width: s.width, height: s.height };
    if (tints.size > 200) tints.clear();
    tints.set(k, out);
  }
  return out;
}

/** Text with letter and word spacing: a character at a time. */
function spaced(it: Extract<Item, { t: "text" }>, y: number): void {
  let x = it.x;
  for (const ch of it.text) {
    text(x, y, ch, it.color, undefined, it.size, it.font);
    x +=
      textWidth(ch, it.size, it.font) +
      (it.ls ?? 0) +
      (ch === " " ? (it.ws ?? 0) : 0);
  }
}

/** Paints `laid` into `s`, the part `scroll` pixels down the page; the fields as `live` has them. With `only`, just that part of `s`. */
export function paintPage(
  s: Surface,
  laid: Laid,
  scroll: number,
  pictures: Pictures,
  live: Live | null = null,
  only: Clip | null = null,
): void {
  discard();
  const t0 = now();
  target(s, 0, 0);
  const whole: Clip = only ?? { x: 0, y: 0, w: s.width, h: s.height };
  /** Cuts to `c` (null: to nothing but what's painted), in the surface's coordinates. */
  const cutTo = (c: Clip | null): void => {
    if (only === null && c === null) return clip();
    const x0 = Math.max(whole.x, c?.x ?? -Infinity);
    const y0 = Math.max(whole.y, c?.y ?? -Infinity);
    const x1 = Math.min(whole.x + whole.w, c === null ? Infinity : c.x + c.w);
    const y1 = Math.min(whole.y + whole.h, c === null ? Infinity : c.y + c.h);
    clip(x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0));
  };
  cutTo(null);
  fill(whole.x, whole.y, whole.w, whole.h, laid.background);
  const top = scroll + whole.y;
  const bottom = top + whole.h;
  let drawn = 0;
  // The clip in force (in the surface's coordinates): set only when it changes.
  let cut: Clip | null = null;
  for (const it of laid.items) {
    if (it.y >= bottom || it.y + it.h <= top) continue;
    const c = it.clip;
    if (c !== undefined && (c.y >= bottom || c.y + c.h <= top)) continue;
    drawn++;
    const y = it.y - scroll;
    const want = c === undefined ? null : c;
    const same =
      want === cut ||
      (want !== null &&
        cut !== null &&
        want.x === cut.x &&
        want.y === cut.y &&
        want.w === cut.w &&
        want.h === cut.h);
    if (!same) {
      cutTo(want === null ? null : { ...want, y: want.y - scroll });
      cut = want;
    }
    const ti = now();
    switch (it.t) {
      case "rect":
        fill(it.x, y, it.w, it.h, it.color);
        break;
      case "gradient":
        gradient(
          it,
          y,
          Math.max(0, c === undefined ? 0 : c.y - scroll),
          Math.min(s.height, c === undefined ? s.height : c.y - scroll + c.h),
        );
        break;
      case "bgimage": {
        // Cut to its box, and to its clip.
        const x0 = Math.max(it.x, c?.x ?? -Infinity);
        const y0 = Math.max(y, c === undefined ? -Infinity : c.y - scroll);
        const x1 = Math.min(
          it.x + it.w,
          c === undefined ? Infinity : c.x + c.w,
        );
        const y1 = Math.min(
          y + it.h,
          c === undefined ? Infinity : c.y - scroll + c.h,
        );
        const { x: ox, y: oy } = whole;
        const bx0 = Math.max(x0, ox);
        const by0 = Math.max(y0, oy);
        const w = Math.min(x1, ox + whole.w) - bx0;
        const h = Math.min(y1, oy + whole.h) - by0;
        if (w > 0 && h > 0) bgImage(it, y, pictures, { x: bx0, y: by0, w, h });
        cutTo(null);
        cut = null;
        break;
      }
      case "text": {
        if (it.ls !== undefined || it.ws !== undefined) spaced(it, y);
        else text(it.x, y, it.text, it.color, undefined, it.size, it.font);
        const thick = Math.max(1, Math.round(it.size / 16));
        if (it.underline)
          fill(
            Math.round(it.x),
            y + it.base + 1,
            Math.ceil(it.w),
            thick,
            it.color,
          );
        if (it.strike)
          fill(
            Math.round(it.x),
            y + it.base - Math.round(it.base * 0.3),
            Math.ceil(it.w),
            thick,
            it.color,
          );
        break;
      }
      case "edge":
        for (let k = 0; k < it.width; k++) {
          const tl = it.color ?? (it.raised ? FACE : SHADOW);
          const br = it.color ?? (it.raised ? SHADOW : FACE);
          frame(it.x + k, y + k, it.w - 2 * k, it.h - 2 * k, tl, br);
        }
        break;
      case "image": {
        const p = pictures(it.src, it.w, it.h);
        if (p !== null && p !== "error") image(p, it.x, y, it.w, it.h);
        else missing(it.x, y, it.w, it.h, it.alt, p === "error");
        break;
      }
      case "canvas": {
        const p = live?.canvas?.(it.el) ?? null;
        if (p === null) break;
        const same = p.width === it.w && p.height === it.h;
        image(same ? p : nearest(p, it.w, it.h), it.x, y, it.w, it.h);
        break;
      }
      case "missing":
        missing(it.x, y, it.w, it.h, it.alt, it.broken);
        break;
      case "bullet": {
        const d = it.w;
        if (it.kind === "square") fill(it.x, y, d, d, it.color);
        else
          for (let ry = 0; ry < d; ry++) {
            // A circle, row by row: filled (disc) or its edge (circle).
            const dy = ry + 0.5 - d / 2;
            const half = Math.sqrt(Math.max(0, (d / 2) * (d / 2) - dy * dy));
            const x0 = Math.round(d / 2 - half);
            const x1 = Math.round(d / 2 + half);
            if (it.kind === "disc" || ry === 0 || ry === d - 1)
              fill(it.x + x0, y + ry, x1 - x0, 1, it.color);
            else {
              fill(it.x + x0, y + ry, 1, 1, it.color);
              fill(it.x + x1 - 1, y + ry, 1, 1, it.color);
            }
          }
        break;
      }
      case "control":
        control(it, y, live);
        break;
      case "border":
        border(it, y);
        break;
      case "field":
      case "box":
      case "frame":
        break;
    }
    span(it.t, ti);
  }
  if (cut !== null) cutTo(null);
  if (live !== null && live.dropped !== null)
    dropList(live.dropped, live.dropped.y - scroll);
  target();
  // Only paints slow enough to notice.
  if (now() - t0 >= 8) {
    span("paint", t0);
    report(
      `paint ${s.width}x${s.height} at ${Math.round(scroll)}: ${drawn} of ${laid.items.length} items`,
    );
  } else discard();
}

/** `s` at w x h, each pixel the nearest of the original's. */
function nearest(s: Surface, w: number, h: number): Surface {
  const px = new Uint32Array(Math.max(1, w * h));
  for (let y = 0; y < h; y++) {
    const sy = Math.min(s.height - 1, Math.floor(((y + 0.5) * s.height) / h));
    for (let x = 0; x < w; x++)
      px[y * w + x] =
        s.pixels[
          sy * s.width +
            Math.min(s.width - 1, Math.floor(((x + 0.5) * s.width) / w))
        ];
  }
  return { pixels: px, width: Math.max(1, w), height: Math.max(1, h) };
}

const scaled = new Map<string, Surface>();

/** Picture `s` at w x h, each pixel the nearest of the original's (kept for next time). */
export function scaleTo(
  key: string,
  s: Surface,
  w: number,
  h: number,
): Surface {
  if (s.width === w && s.height === h) return s;
  const k = `${key}|${w}x${h}`;
  let out = scaled.get(k);
  if (out === undefined) {
    const t0 = now();
    // Smaller both ways: averaged (a box filter), so that it's smooth; else the nearest pixels.
    if (w <= s.width && h <= s.height && w > 0 && h > 0) {
      out = shrinkSurface(s, w, h);
      if (scaled.size > 200) scaled.clear();
      scaled.set(k, out);
      span("picture scaled", t0);
      return out;
    }
    out = nearest(s, w, h);
    if (scaled.size > 200) scaled.clear();
    scaled.set(k, out);
    span("picture scaled", t0);
  }
  return out;
}
