// Paints the part of a laid-out page (./layout's display list) that shows
// through the window, into a surface: text, backgrounds, CSS borders, IE's
// 3D table edges, the pictures (scaled to the size the page gives, nearest
// pixel, as IE 5.5 did) or IE's placeholder for one still coming or broken,
// and form controls as Windows 2000 draws them.
import { fill, font, image, target, text, textWidth } from "../../../../fb";
import type { Surface } from "../../../../fb";
import { metrics } from "../../../../text";
import { FONT } from "../../paint/widgets";
import { whole } from "../art";
import type { FormState } from "./form";
import type { Item, Laid } from "./layout";
import { discard, now, report, span } from "./perf";
import type { Element } from "./style";

const WHITE = 0xffffff;
const BLACK = 0x000000;
const FACE = 0xc0c0c0;
const SHADOW = 0x808080;
const DARK = 0x404040;
const PIXEL = font("pixel", false, false);
/** A check box's mark. */
const CHECK = ["......k", ".....kk", "k...kkk", "kk.kkk.", "kkkkk..", ".kkk...", "..k...."];

/** The pictures, scaled: `src` at w x h (null while it's coming, "error" if it can't). */
export type Pictures = (src: string, w: number, h: number) => Surface | "error" | null;

/** A select's list, dropped down: where (on the page), its rows, the first one shown and the one under the pointer. */
export type Dropped = { el: Element; x: number; y: number; w: number; rowH: number; rows: string[]; first: number; shown: number; hot: number };

/** The fields as they are now (typed in, ticked, the caret's place), and whether the caret shows this moment. */
export type Live = { form: FormState; caretOn: boolean; dropped: Dropped | null };

const NAVY = 0x000080;

function frame(x: number, y: number, w: number, h: number, tl: number, br: number): void {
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

/** A push button's edge. */
function raised(x: number, y: number, w: number, h: number): void {
  fill(x, y, w, h, FACE);
  frame(x, y, w, h, WHITE, DARK);
  frame(x + 1, y + 1, w - 2, h - 2, FACE, SHADOW);
}

/** Text in the controls' font, cut to `w`. */
function label(x: number, y: number, s: string, w: number, color = BLACK): void {
  let t = s;
  while (t.length > 0 && textWidthOf(t) > w) t = t.slice(0, -1);
  text(x, y, t, color, undefined, FONT, PIXEL);
}

const textWidthOf = (s: string) => textWidth(s, FONT, PIXEL);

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

function control(it: Extract<Item, { t: "control" }>, y: number, live: Live | null): void {
  const { x, w, h, el } = it;
  const lh = metrics(PIXEL, FONT).lineHeight;
  const form = live?.form ?? null;
  const focused = form !== null && form.focus === el;
  const caretOn = focused && live !== null && live.caretOn;
  switch (it.kind) {
    case "text": {
      fill(x, y, w, h, WHITE);
      well(x, y, w, h);
      const s = form !== null && el.tagName === "input" ? form.shown(el) : it.label;
      const ty = y + Math.floor((h - lh) / 2);
      // Scrolled along so that the caret shows.
      const room = w - 7;
      const caret = focused ? Math.min(form.caret, s.length) : 0;
      let start = 0;
      while (start < caret && textWidthOf(s.slice(start, caret)) > room) start++;
      label(x + 3, ty, s.slice(start), w - 6);
      if (caretOn) fill(x + 3 + textWidthOf(s.slice(start, caret)), ty, 1, lh, BLACK);
      break;
    }
    case "area": {
      fill(x, y, w, h, WHITE);
      well(x, y, w, h);
      // The scroll bar, gray (nothing to scroll), along the right.
      fill(x + w - 18, y + 2, 16, h - 4, 0xe0e0e0);
      raised(x + w - 18, y + 2, 16, Math.min(16, h - 4));
      if (h > 36) raised(x + w - 18, y + h - 18, 16, 16);
      const lines = (form !== null && el.tagName === "textarea" ? form.value(el) : it.label).split("\n");
      const fit = Math.max(1, Math.floor((h - 4) / lh));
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
      for (let i = top; i < Math.min(lines.length, top + fit); i++) label(x + 3, y + 2 + (i - top) * lh, lines[i], w - 24);
      if (caretOn) fill(x + 3 + Math.min(w - 25, textWidthOf(lines[cl].slice(0, cc))), y + 2 + (cl - top) * lh, 1, lh, BLACK);
      break;
    }
    case "button": {
      const down = form !== null && form.pressed === el;
      if (down) {
        // Held down: black, then dark gray, all round; the label a pixel down and right.
        fill(x, y, w, h, FACE);
        frame(x, y, w, h, BLACK, BLACK);
        frame(x + 1, y + 1, w - 2, h - 2, SHADOW, SHADOW);
      } else raised(x, y, w, h);
      const d = down ? 1 : 0;
      label(x + Math.floor((w - textWidthOf(it.label)) / 2) + d, y + Math.floor((h - lh) / 2) + d, it.label, w - 4);
      break;
    }
    case "select": {
      fill(x, y, w, h, WHITE);
      well(x, y, w, h);
      const open = live !== null && live.dropped !== null && live.dropped.el === el;
      arrowButton(x + w - 18, y + 2, h - 4, open);
      const s = form !== null ? form.chosenLabel(el) : it.label;
      const ty = y + Math.floor((h - lh) / 2);
      if (focused && !open) {
        // Focused: the choice highlighted.
        fill(x + 3, y + 3, w - 22, h - 6, NAVY);
        label(x + 4, ty, s, w - 25, WHITE);
      } else label(x + 4, ty, s, w - 25);
      break;
    }
    case "check":
      fill(x, y, w, h, WHITE);
      well(x, y, w, h);
      if (form !== null ? form.checked(el) : it.on)
        CHECK.forEach((r, ry) => {
          for (let rx = 0; rx < r.length; rx++) if (r[rx] === "k") fill(x + 3 + rx, y + 3 + ry, 1, 1, BLACK);
        });
      break;
    case "radio": {
      // A circle: the well's colors around a white middle.
      const rows = ["....gggg....", "..gg....gg..", ".g..dddd..wf", ".g.d....d.wf", "g.d......d.f", "g.d......d.f", "g.d......d.f", "g.d......d.f", ".g.d....d.wf", ".gfwddddwfw.", "..ff....ff..", "....ffff...."];
      const colors: Record<string, number> = { g: SHADOW, d: DARK, w: FACE, f: WHITE };
      rows.forEach((r, ry) => {
        for (let rx = 0; rx < r.length; rx++) {
          const c = r[rx];
          if (c in colors) fill(x + rx, y + ry, 1, 1, colors[c]);
          else if (ry > 1 && ry < 10 && rx > 1 && rx < 10) fill(x + rx, y + ry, 1, 1, WHITE);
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
    label(d.x + 3, ry + Math.floor((d.rowH - lh) / 2), d.rows[r], d.w - 6, hot ? WHITE : BLACK);
  }
}

/** A color `k` of the way to white (k > 0) or black (k < 0). */
function shade(c: number, k: number): number {
  const ch = (v: number) => Math.round(k > 0 ? v + (255 - v) * k : v * (1 + k));
  return (ch((c >> 16) & 255) << 16) | (ch((c >> 8) & 255) << 8) | ch(c & 255);
}

/** One side of a border: a band from (x, y), w x h, along x (top, bottom) or y; dashes and dots as `style` has them. */
function side(x: number, y: number, w: number, h: number, color: number, style: string, alongX: boolean): void {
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
function missing(x: number, y: number, w: number, h: number, alt: string, broken: boolean): void {
  if (w >= 4 && h >= 4) frame(x, y, w, h, SHADOW, WHITE);
  const icon = whole(broken ? "ie/broken.png" : "ie/picture.png");
  if (w > 6 && h > 6) image(icon, x + 2, y + 2, Math.min(icon.width, w - 4), Math.min(icon.height, h - 4));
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
    // Top and left are "light" for outset/ridge's outer half, dark for inset/groove's.
    const lit = k === 0 || k === 3;
    const dark = shade(c, -0.5);
    const light = shade(c, 0.5);
    switch (st) {
      case "double": {
        if (width < 3) return [[0, width, c]];
        const third = Math.floor(width / 3);
        return [[0, third, c], [width - third, third, c]];
      }
      case "inset":
        return [[0, width, lit ? dark : light]];
      case "outset":
        return [[0, width, lit ? light : dark]];
      case "groove":
      case "ridge": {
        const half = Math.ceil(width / 2);
        const outerDark = st === "groove" === lit;
        return [[0, half, outerDark ? dark : light], [half, width - half, outerDark ? light : dark]];
      }
    }
    return [[0, width, c]];
  };
  const plain = (k: number) => (it.styles[k] === "dashed" || it.styles[k] === "dotted" ? it.styles[k] : "solid");
  for (const [o, n, c] of bands(0, t)) side(x, y + o, w, n, c, plain(0), true);
  for (const [o, n, c] of bands(2, b)) side(x, y + h - b + o, w, n, c, plain(2), true);
  for (const [o, n, c] of bands(3, l)) side(x + o, y + t, n, h - t - b, c, plain(3), false);
  for (const [o, n, c] of bands(1, r)) side(x + w - r + o, y + t, n, h - t - b, c, plain(1), false);
}

/** Paints `laid` into `s`, the part `scroll` pixels down the page; the fields as `live` has them. */
export function paintPage(s: Surface, laid: Laid, scroll: number, pictures: Pictures, live: Live | null = null): void {
  discard();
  const t0 = now();
  target(s, 0, 0);
  fill(0, 0, s.width, s.height, laid.background);
  const top = scroll;
  const bottom = scroll + s.height;
  let drawn = 0;
  for (const it of laid.items) {
    if (it.y >= bottom || it.y + it.h <= top) continue;
    drawn++;
    const y = it.y - scroll;
    const ti = now();
    switch (it.t) {
      case "rect":
        fill(it.x, y, it.w, it.h, it.color);
        break;
      case "text": {
        text(it.x, y, it.text, it.color, undefined, it.size, it.font);
        const thick = Math.max(1, Math.round(it.size / 16));
        if (it.underline) fill(Math.round(it.x), y + it.base + 1, Math.ceil(it.w), thick, it.color);
        if (it.strike) fill(Math.round(it.x), y + it.base - Math.round(it.base * 0.3), Math.ceil(it.w), thick, it.color);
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
            if (it.kind === "disc" || ry === 0 || ry === d - 1) fill(it.x + x0, y + ry, x1 - x0, 1, it.color);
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
        break;
    }
    span(it.t, ti);
  }
  if (live !== null && live.dropped !== null) dropList(live.dropped, live.dropped.y - scroll);
  target();
  // Only paints slow enough to notice.
  if (now() - t0 >= 8) {
    span("paint", t0);
    report(`paint ${s.width}x${s.height} at ${Math.round(scroll)}: ${drawn} of ${laid.items.length} items`);
  } else discard();
}

const scaled = new Map<string, Surface>();

/** Picture `s` at w x h, each pixel the nearest of the original's (kept for next time). */
export function scaleTo(key: string, s: Surface, w: number, h: number): Surface {
  if (s.width === w && s.height === h) return s;
  const k = `${key}|${w}x${h}`;
  let out = scaled.get(k);
  if (out === undefined) {
    const t0 = now();
    const px = new Uint32Array(Math.max(1, w * h));
    for (let y = 0; y < h; y++) {
      const sy = Math.min(s.height - 1, Math.floor(((y + 0.5) * s.height) / h));
      for (let x = 0; x < w; x++) px[y * w + x] = s.pixels[sy * s.width + Math.min(s.width - 1, Math.floor(((x + 0.5) * s.width) / w))];
    }
    out = { pixels: px, width: Math.max(1, w), height: Math.max(1, h) };
    if (scaled.size > 200) scaled.clear();
    scaled.set(k, out);
    span("picture scaled", t0);
  }
  return out;
}
