// Lays a parsed page (parse5's tree) out at a width, as IE 5.5 in its usual
// (quirks) mode would: blocks one under another with their margins
// collapsing, text in lines broken at spaces and aligned, lists with their
// bullets and numbers, tables sized from what is in their cells (the auto
// table algorithm: each column between its narrowest and its widest
// content), images (their own size, or the one the page gives), and form
// controls drawn as Windows draws them. Boxes have their CSS widths,
// heights, padding and borders, and floats (CSS's, and pictures and tables
// with align=left/right) go to the side with the lines around them. What
// comes out is a display list for ./paint, the links' boxes and the
// anchors' places.
import { font, textWidth } from "../../../../fb";
import { metrics } from "../../../../text";
import { FONT } from "../../paint/widgets";
import type { Cascade, StyleSheets } from "./css";
import { count, discard, now, report, span } from "./perf";
import { attr, borderOf, computeCss, lenPx, parseColor, rootCss } from "./style";
import type { Css, Element, Node, PageColors, Sides } from "./style";
import type { DefaultTreeAdapterTypes } from "parse5";

type ChildNode = DefaultTreeAdapterTypes.ChildNode;

/** What ./paint draws (y from the top of the page); `top`: a float's, painted over the blocks. */
export type Item = (
  | { t: "text"; x: number; y: number; w: number; h: number; base: number; text: string; font: number; size: number; color: number; underline: boolean; strike: boolean }
  | { t: "rect"; x: number; y: number; w: number; h: number; color: number }
  /** A 3D edge `width` pixels wide: light top left (raised) or dark (sunken); or all one color. */
  | { t: "edge"; x: number; y: number; w: number; h: number; width: number; raised: boolean; color?: number }
  /** A picture: drawn if it's come, else IE's frame with its alt text (./paint decides, so a picture coming needs no layout). */
  | { t: "image"; x: number; y: number; w: number; h: number; src: string; alt: string }
  /** A picture that isn't there (yet): IE's frame with its alt text. */
  | { t: "missing"; x: number; y: number; w: number; h: number; alt: string; broken: boolean }
  | { t: "bullet"; x: number; y: number; w: number; h: number; kind: "disc" | "circle" | "square"; color: number }
  /** A form field (its label and state as the page gives them; ./form has what they are now). */
  | { t: "control"; x: number; y: number; w: number; h: number; kind: "text" | "button" | "check" | "radio" | "select" | "area"; label: string; on: boolean; el: Element }
  /** Where a picture button is (nothing to paint: the picture is). */
  | { t: "field"; x: number; y: number; w: number; h: number; el: Element }
  /** A CSS border: each side's width, color and style. */
  | { t: "border"; x: number; y: number; w: number; h: number; widths: Sides<number>; colors: Sides<number>; styles: Sides<string> }
) & { top?: boolean };

/** A form field's box on the page. */
export type FieldBox = Extract<Item, { t: "control" | "field" }>;

export type LinkBox = { x: number; y: number; w: number; h: number; href: string };

export type Laid = {
  items: Item[];
  links: LinkBox[];
  /** Where the anchors (<a name>, ids) are. */
  anchors: Map<string, number>;
  height: number;
  width: number;
  background: number;
  /** Every picture the page shows (resolved URLs). */
  images: string[];
  /** The pictures whose sizes the layout took (no width and height given): a new layout is needed only when one of these comes. */
  sizedBy: string[];
  /** The form fields, in the page's order. */
  fields: FieldBox[];
};

/** A picture's size once it's loaded, "error" if it couldn't be, null while it's coming. */
export type ImageSize = { w: number; h: number } | "error" | null;

type Ctx = {
  colors: PageColors;
  cascade: Cascade | null;
  /** The floats of the block that holds them now. */
  floats: Floats;
  /** Elements' looks, as they were computed in the parent's (the same parent object: the same look). */
  styles: Map<Element, { parent: Css; css: Css }>;
  /** Elements' narrowest and widest (for floats and inline blocks). */
  intrinsic: Map<Element, { min: number; max: number }>;
  zoom: number;
  resolve: (ref: string) => string | null;
  imageSize: (src: string) => ImageSize;
  images: Set<string>;
  sizedBy: Set<string>;
  links: LinkBox[] | null;
  anchors: Map<string, number> | null;
  /** The first line's baseline, for a list item's marker. */
  baseline: number | null;
  measured: Map<Element, Map<number, Box>>;
  blockish: Map<Element, boolean>;
};

/** What laying something out at a width gave: its height, how wide its content is, and the margin below it still to collapse. */
type Box = { height: number; used: number; trailing: number };

const EMPTY: Box = { height: 0, used: 0, trailing: 0 };

/** Element `el`'s look inside `parent`'s, computed once a layout. */
function styleOf(el: Element, parent: Css, ctx: Ctx): Css {
  const hit = ctx.styles.get(el);
  if (hit !== undefined && hit.parent === parent) return hit.css;
  const css = computeCss(el, parent, ctx.colors, ctx.cascade);
  ctx.styles.set(el, { parent, css });
  return css;
}

// ---- Floats ----

type FloatBox = { left: boolean; x: number; y: number; w: number; h: number };

/** The floats in a block that holds them (the page, a cell, a float, ...): where they are, for the lines and boxes beside them. */
class Floats {
  boxes: FloatBox[] = [];
  /** No float goes higher than one before it. */
  private lastTop = -Infinity;

  /** The floats that reach into [x0, x0 + width] over the band [y, y + h). */
  private over(x0: number, width: number, y: number, h: number): FloatBox[] {
    const y1 = y + Math.max(1, h);
    return this.boxes.filter((f) => f.y < y1 && f.y + f.h > y && (f.left ? f.x + f.w > x0 : f.x < x0 + width));
  }

  /** What's left of [x0, x0 + width] beside the floats over the band [y, y + h). */
  room(x0: number, width: number, y: number, h: number): { l: number; r: number } {
    let l = x0;
    let r = x0 + width;
    for (const f of this.over(x0, width, y, h)) {
      if (f.left) l = Math.max(l, f.x + f.w);
      else r = Math.min(r, f.x);
    }
    return { l, r: Math.max(l, r) };
  }

  /** The first place below `y` where one of the floats over the band ends (null: none there). */
  below(x0: number, width: number, y: number, h: number): number | null {
    let best: number | null = null;
    for (const f of this.over(x0, width, y, h)) {
      const b = f.y + f.h;
      if (b > y && (best === null || b < best)) best = b;
    }
    return best;
  }

  /** Puts a float w x h at the side, as high as it goes from `y`. */
  place(left: boolean, w: number, h: number, x0: number, width: number, y: number): { x: number; y: number } {
    let py = Math.max(y, this.lastTop);
    for (let guard = 0; guard < 1000; guard++) {
      const { l, r } = this.room(x0, width, py, h);
      const b = r - l >= w || (l === x0 && r === x0 + width) ? null : this.below(x0, width, py, h);
      if (b === null) {
        const x = left ? l : Math.max(l, r - w);
        this.boxes.push({ left, x, y: py, w, h });
        this.lastTop = py;
        return { x, y: py };
      }
      py = b;
    }
    return { x: x0, y: py };
  }

  /** Below the floats on a side (clear). */
  clearY(side: Css["clear"]): number {
    let y = -Infinity;
    for (const f of this.boxes) if (side === "both" || (side === "left") === f.left) y = Math.max(y, f.y + f.h);
    return y;
  }
}

// ---- Text ----

const widths = new Map<string, number>();
function measure(s: string, f: number, size: number): number {
  const key = `${f}:${size}:${s}`;
  let w = widths.get(key);
  if (w === undefined) {
    const t0 = now();
    w = textWidth(s, size, f);
    span("textWidth", t0);
    if (widths.size > 20000) widths.clear();
    widths.set(key, w);
  }
  return w;
}

const fontOf = (css: Css) => font(css.family, css.bold, css.italic);
const sizeOf = (css: Css, ctx: Ctx) => Math.max(6, Math.round(css.size * ctx.zoom));

// ---- Inline content ----

type Atom = { w: number; h: number; draw: (x: number, y: number, out: Item[]) => void };

/** A piece of a line: a word, a space, a box (a picture, a control), a forced break, or an anchor. */
type Token =
  | { k: "word"; text: string; css: Css; bg: number | null; w: number }
  | { k: "space"; text: string; css: Css; bg: number | null; w: number; breaks: boolean }
  | { k: "atom"; atom: Atom; css: Css; w: number }
  | { k: "br"; css: Css; clear: Css["clear"] }
  | { k: "anchor"; name: string }
  /** A float, put at the side when the lines reach it (its box made then). */
  | { k: "float"; el: Element; css: Css; atom: Atom | null };

const isSpace = (c: string) => c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";

/** Text `s` in `css` as tokens, white space collapsed (unless it's preformatted). `space` says whether the text before ended in a space. */
function textTokens(s: string, css: Css, bg: number | null, ctx: Ctx, out: Token[], state: { space: boolean }): void {
  const f = fontOf(css);
  const size = sizeOf(css, ctx);
  if (css.pre) {
    // Lines broken only at newlines; tabs to the next multiple of 8.
    const lines = s.replace(/\r\n?/g, "\n").split("\n");
    lines.forEach((line, i) => {
      if (i > 0) out.push({ k: "br", css, clear: "none" });
      let col = 0;
      let text = "";
      for (const c of line) {
        if (c === "\t") {
          const n = 8 - (col % 8);
          text += " ".repeat(n);
          col += n;
        } else {
          text += c;
          col++;
        }
      }
      if (text !== "") out.push({ k: "word", text, css, bg, w: measure(text, f, size) });
    });
    state.space = false;
    return;
  }
  let i = 0;
  while (i < s.length) {
    if (isSpace(s[i])) {
      while (i < s.length && isSpace(s[i])) i++;
      if (!state.space) out.push({ k: "space", text: " ", css, bg, w: measure(" ", f, size), breaks: !css.nowrap });
      state.space = true;
      continue;
    }
    let j = i;
    while (j < s.length && !isSpace(s[j])) j++;
    const word = s.slice(i, j);
    out.push({ k: "word", text: word, css, bg, w: measure(word, f, size) });
    state.space = false;
    i = j;
  }
}

/** Puts float `t` at the side of [x, x + width] from `y`; how far into the block it reaches (for how wide the block's content is). */
function placeFloat(t: Extract<Token, { k: "float" }>, x: number, y: number, width: number, out: Item[] | null, ctx: Ctx): number {
  const a = t.atom ?? (t.atom = shrinkBox(t.el, t.css, width, ctx));
  const left = t.css.float !== "right";
  const p = ctx.floats.place(left, a.w, a.h, x, width, y);
  if (out !== null) {
    const start = out.length;
    a.draw(p.x, p.y, out);
    for (let k = start; k < out.length; k++) out[k].top = true;
    if (t.css.href !== null && ctx.links !== null) addLink(ctx, t.css.href, p.x, p.y, a.w, a.h);
  }
  return left ? p.x + a.w - x : x + width - p.x;
}

const hasContent = (line: Token[]) => line.some((x) => x.k === "word" || x.k === "atom");

/** Lays out a run of inline tokens in lines at (x, y), `width` wide (the block's `css`), beside the floats. */
function layoutInline(tokens: Token[], x: number, y: number, width: number, css: Css, out: Item[] | null, ctx: Ctx): Box {
  if (!tokens.some((t) => t.k !== "space" && t.k !== "anchor")) return EMPTY;
  count(out === null ? "lines measured" : "lines laid");
  const align = css.align;
  const fl = ctx.floats;
  // How tall a line is taken to be, to see which floats are beside it.
  const band = metrics(fontOf(css), sizeOf(css, ctx)).lineHeight;
  let cy = y;
  let used = 0;
  let i = 0;
  while (i < tokens.length) {
    let room = fl.room(x, width, cy, band);
    let avail = room.r - room.l;
    const line: Token[] = [];
    let w = 0;
    const later: Extract<Token, { k: "float" }>[] = [];
    let clear: Css["clear"] = "none";
    while (i < tokens.length) {
      const t = tokens[i];
      if (t.k === "br") {
        line.push(t);
        clear = t.clear;
        i++;
        break;
      }
      if (t.k === "anchor") {
        line.push(t);
        i++;
        continue;
      }
      if (t.k === "float") {
        i++;
        // At this line's top if it fits beside what's on it; else under it.
        const a = t.atom ?? (t.atom = shrinkBox(t.el, t.css, width, ctx));
        if (!hasContent(line) || w + a.w <= avail) {
          used = Math.max(used, placeFloat(t, x, cy, width, out, ctx));
          room = fl.room(x, width, cy, band);
          avail = room.r - room.l;
        } else later.push(t);
        continue;
      }
      if (t.k === "space" && t.breaks) {
        // No space at the start of a line.
        if (hasContent(line)) {
          line.push(t);
          w += t.w;
        }
        i++;
        continue;
      }
      // What can't be broken: this and the words, boxes and non-breaking spaces right after it.
      let j = i;
      let cw = 0;
      while (j < tokens.length) {
        const u = tokens[j];
        if (u.k === "word" || u.k === "atom") cw += u.w;
        else if (u.k === "space" && !u.breaks) cw += u.w;
        else if (u.k !== "anchor") break;
        j++;
      }
      if (hasContent(line) && w + cw > avail) break;
      if (!hasContent(line) && w + cw > avail && avail < width) {
        // Too wide for beside the floats: under them.
        const b = fl.below(x, width, cy, band);
        if (b !== null) {
          cy = b;
          room = fl.room(x, width, cy, band);
          avail = room.r - room.l;
          continue;
        }
      }
      for (let k = i; k < j; k++) {
        const u = tokens[k];
        line.push(u);
        if (u.k === "word" || u.k === "atom" || u.k === "space") w += u.w;
      }
      i = j;
    }
    while (line.length && line[line.length - 1].k === "space") line.pop();
    let asc = 0;
    let desc = 0;
    let lw = 0;
    let content = false;
    for (const t of line) {
      if (t.k === "word" || t.k === "space") {
        const m = metrics(fontOf(t.css), sizeOf(t.css, ctx));
        asc = Math.max(asc, m.baseline);
        desc = Math.max(desc, m.lineHeight - m.baseline);
        lw += t.w;
        if (t.k === "word") content = true;
      } else if (t.k === "atom") {
        asc = Math.max(asc, t.atom.h);
        lw += t.w;
        content = true;
      } else if (t.k === "br" && !content) {
        const m = metrics(fontOf(t.css), sizeOf(t.css, ctx));
        asc = Math.max(asc, m.baseline);
        desc = Math.max(desc, m.lineHeight - m.baseline);
      }
    }
    const lh = asc + desc;
    used = Math.max(used, Math.ceil(lw) + (width - avail));
    if (ctx.baseline === null && content) ctx.baseline = cy + asc;
    if (out !== null) {
      let px = room.l + (align === "center" ? Math.max(0, (avail - lw) / 2) : align === "right" ? Math.max(0, avail - lw) : 0);
      px = Math.round(px);
      // Words and spaces of one look in a row go out as one piece of text.
      let run: { text: string; css: Css; bg: number | null; x: number; w: number } | null = null;
      const flush = () => {
        if (run === null) return;
        const f = fontOf(run.css);
        const size = sizeOf(run.css, ctx);
        const m = metrics(f, size);
        const ty = cy + asc - m.baseline;
        if (run.bg !== null) out.push({ t: "rect", x: Math.round(run.x), y: cy, w: Math.ceil(run.w), h: lh, color: run.bg });
        out.push({ t: "text", x: run.x, y: ty, w: run.w, h: m.lineHeight, base: m.baseline, text: run.text, font: f, size, color: run.css.color, underline: run.css.underline, strike: run.css.strike });
        if (run.css.href !== null && ctx.links !== null) addLink(ctx, run.css.href, run.x, cy, run.w, lh);
        run = null;
      };
      for (const t of line) {
        if (t.k === "word" || t.k === "space") {
          if (run !== null && run.css === t.css && run.bg === t.bg) {
            run.text += t.text;
            run.w += t.w;
          } else {
            flush();
            run = { text: t.text, css: t.css, bg: t.bg, x: px, w: t.w };
          }
          px += t.w;
        } else if (t.k === "atom") {
          flush();
          t.atom.draw(Math.round(px), cy + asc - t.atom.h, out);
          if (t.css.href !== null && ctx.links !== null) addLink(ctx, t.css.href, Math.round(px), cy + asc - t.atom.h, t.w, t.atom.h);
          px += t.w;
        } else if (t.k === "anchor" && ctx.anchors !== null && !ctx.anchors.has(t.name)) ctx.anchors.set(t.name, cy);
      }
      flush();
    }
    cy += lh;
    for (const t of later) used = Math.max(used, placeFloat(t, x, cy, width, out, ctx));
    if (clear !== "none") cy = Math.max(cy, fl.clearY(clear));
  }
  return { height: cy - y, used, trailing: 0 };
}

function addLink(ctx: Ctx, href: string, x: number, y: number, w: number, h: number): void {
  const url = ctx.resolve(href);
  if (url === null || ctx.links === null) return;
  const last = ctx.links[ctx.links.length - 1];
  // Pieces of one link on one line are one box.
  if (last !== undefined && last.href === url && last.y === y && last.h === h && Math.abs(last.x + last.w - x) < 1) {
    last.w = x + w - last.x;
    return;
  }
  ctx.links.push({ x: Math.round(x), y, w: Math.ceil(w), h, href: url });
}

// ---- Pictures and controls ----

const CONTROL_FONT = font("pixel", false, false);

/** An attribute that is a length: pixels, or a percentage of `of`. */
function lengthAttr(el: Element, name: string, of: number): number | null {
  const v = attr(el, name);
  if (v === null) return null;
  const t = v.trim();
  if (t.endsWith("%")) {
    const n = parseFloat(t);
    return Number.isNaN(n) ? null : Math.round((n * of) / 100);
  }
  const n = parseInt(t, 10);
  return Number.isNaN(n) || n < 0 ? null : n;
}

function textOf(n: Node): string {
  if (n.nodeName === "#text") return (n as DefaultTreeAdapterTypes.TextNode).value;
  if ("childNodes" in n) return n.childNodes.map(textOf).join("");
  return "";
}

function imageAtom(el: Element, css: Css, width: number, ctx: Ctx): Atom | null {
  const raw = attr(el, "src");
  const src = raw === null ? null : ctx.resolve(raw.trim());
  if (src !== null) ctx.images.add(src);
  const size = src === null ? "error" : ctx.imageSize(src);
  const cssW = lenPx(css.width, width);
  const cssH = css.height !== null && !css.height.pct ? css.height.v : null;
  let w = cssW !== null ? Math.round(cssW) : lengthAttr(el, "width", width);
  let h = cssH !== null ? Math.round(cssH) : lengthAttr(el, "height", width);
  const alt = attr(el, "alt") ?? "";
  if ((w === null || h === null) && src !== null) ctx.sizedBy.add(src);
  if (size !== null && size !== "error") {
    if (w === null && h === null) {
      w = size.w;
      h = size.h;
    } else if (w === null) w = size.h > 0 ? Math.round(((h as number) * size.w) / size.h) : 0;
    else if (h === null) h = size.w > 0 ? Math.round((w * size.h) / size.w) : 0;
  } else if (w === null || h === null) {
    // IE's placeholder: as big as the alt text, or the icon.
    const tw = alt === "" ? 0 : Math.ceil(measure(alt, CONTROL_FONT, FONT)) + 24;
    w = w ?? Math.max(28, tw);
    h = h ?? (alt === "" ? 30 : 30);
  }
  // max-width: 100% and the like keep its shape.
  const max = lenPx(css.maxWidth, width);
  if (max !== null && (w as number) > max && (w as number) > 0) {
    h = Math.round(((h as number) * max) / (w as number));
    w = Math.round(max);
  }
  // A border CSS gave, or the old one (two pixels round a picture in a link).
  const old = css.href !== null ? lengthAttr(el, "border", 0) ?? 2 : lengthAttr(el, "border", 0) ?? 0;
  const sides: Sides<number> = css.borderSet ? borderOf(css) : [old, old, old, old];
  const [pt, pr, pb, pl] = css.padding;
  const hspace = lengthAttr(el, "hspace", 0) ?? 0;
  const vspace = lengthAttr(el, "vspace", 0) ?? 0;
  const iw = w as number;
  const ih = h as number;
  const bw = sides[3] + pl + iw + pr + sides[1];
  const bh = sides[0] + pt + ih + pb + sides[2];
  return {
    w: bw + 2 * hspace,
    h: bh + 2 * vspace,
    draw: (x, y, out) => {
      const ix = x + hspace + sides[3] + pl;
      const iy = y + vspace + sides[0] + pt;
      if (css.borderSet) pushBorder(out, css, x + hspace, y + vspace, bw, bh);
      else if (old > 0) out.push({ t: "edge", x: x + hspace, y: y + vspace, w: bw, h: bh, width: old, raised: false, color: css.color });
      if (src !== null) out.push({ t: "image", x: ix, y: iy, w: iw, h: ih, src, alt });
      else out.push({ t: "missing", x: ix, y: iy, w: iw, h: ih, alt, broken: true });
    },
  };
}

/** Box `css`'s border round (x, y, w, h), if it has one. */
function pushBorder(out: Item[], css: Css, x: number, y: number, w: number, h: number): void {
  const widths = borderOf(css);
  if (widths.every((b) => b === 0)) return;
  out.push({ t: "border", x, y, w, h, widths, colors: css.borderColor.map((c) => c ?? css.color) as Sides<number>, styles: [...css.borderStyle] as Sides<string> });
}

function controlAtom(el: Element, ctx: Ctx): Atom | null {
  const tag = el.tagName;
  const type = (attr(el, "type") ?? (tag === "button" ? "submit" : "text")).toLowerCase();
  const cw = (s: string) => Math.ceil(measure(s, CONTROL_FONT, FONT));
  const make = (kind: Extract<Item, { t: "control" }>["kind"], w: number, h: number, label: string, on = false, margin = 0): Atom => ({
    w: w + 2 * margin,
    h: h + 2 * margin,
    draw: (x, y, out) => out.push({ t: "control", kind, x: x + margin, y: y + margin, w, h, label, on, el }),
  });
  if (tag === "textarea") {
    const cols = Number(attr(el, "cols") ?? "20") || 20;
    const rows = Number(attr(el, "rows") ?? "2") || 2;
    return make("area", cols * 6 + 4 + 16, rows * 13 + 4, textOf(el).replace(/^\n/, ""));
  }
  if (tag === "select") {
    const options = el.childNodes.flatMap((c) => (c.nodeName === "option" ? [c as Element] : c.nodeName === "optgroup" ? (c as Element).childNodes.filter((o) => o.nodeName === "option").map((o) => o as Element) : []));
    const label = (o: Element) => textOf(o).replace(/\s+/g, " ").trim();
    const chosen = options.find((o) => attr(o, "selected") !== null) ?? options[0];
    const w = Math.max(16, ...options.map((o) => cw(label(o)))) + 4 + 16 + 4;
    const size = Number(attr(el, "size") ?? "1");
    if (size > 1 || attr(el, "multiple") !== null)
      return make("area", w, Math.max(1, size || 4) * 13 + 4, options.map(label).join("\n"));
    return make("select", w, 21, chosen === undefined ? "" : label(chosen));
  }
  if (tag === "button") {
    const label = textOf(el).replace(/\s+/g, " ").trim();
    return make("button", cw(label) + 12, 23, label);
  }
  switch (type) {
    case "submit":
    case "reset":
    case "button": {
      const label = attr(el, "value") ?? (type === "submit" ? "Submit Query" : type === "reset" ? "Reset" : "");
      return make("button", Math.max(cw(label) + 12, 20), 23, label);
    }
    case "checkbox":
      return make("check", 13, 13, "", attr(el, "checked") !== null, 3);
    case "radio":
      return make("radio", 12, 12, "", attr(el, "checked") !== null, 3);
    case "image": {
      const pic = imageAtom(el, rootCss(ctx.colors), 0, ctx);
      if (pic === null) return null;
      return {
        ...pic,
        draw: (x, y, out) => {
          pic.draw(x, y, out);
          out.push({ t: "field", x, y, w: pic.w, h: pic.h, el });
        },
      };
    }
    case "file":
      return make("text", 20 * 6 + 4, 21, "");
    default: {
      const size = Number(attr(el, "size") ?? "20") || 20;
      const value = attr(el, "value") ?? "";
      return make("text", size * 6 + 26, 21, type === "password" ? "*".repeat(value.length) : value);
    }
  }
}

// ---- Blocks ----

/** Whether element `el` (in `css`) takes a block of its own, rather than going in a line. */
const blockLevel = (css: Css) => css.display === "block" || css.display === "list-item" || css.display === "table" || css.display === "row" || css.display === "cell";

/** Whether an inline element has a block in it (then it's laid out as a block: <a href><div>...</div></a>). */
function hasBlock(el: Element, css: Css, ctx: Ctx): boolean {
  let v = ctx.blockish.get(el);
  if (v !== undefined) return v;
  v = false;
  for (const c of el.childNodes) {
    if (!("tagName" in c)) continue;
    const cc = styleOf(c, css, ctx);
    if (cc.display === "none" || cc.float !== "none") continue;
    if (blockLevel(cc) || (cc.display === "inline" && hasBlock(c, cc, ctx))) {
      v = true;
      break;
    }
  }
  ctx.blockish.set(el, v);
  return v;
}

/** Adds the inline content of `node` (in `css`) to `tokens`. */
function collectInline(node: ChildNode, css: Css, bg: number | null, width: number, tokens: Token[], state: { space: boolean }, ctx: Ctx): void {
  if (node.nodeName === "#text") {
    textTokens((node as DefaultTreeAdapterTypes.TextNode).value, css, bg, ctx, tokens, state);
    return;
  }
  if (!("tagName" in node)) return;
  const el = node as Element;
  const c = styleOf(el, css, ctx);
  if (c.display === "none") return;
  const name = attr(el, "id") ?? (el.tagName === "a" ? attr(el, "name") : null);
  if (name !== null) tokens.push({ k: "anchor", name });
  const tag = el.tagName;
  if (c.float !== "none") {
    tokens.push({ k: "float", el, css: c, atom: null });
    return;
  }
  if (tag === "br") {
    const old = (attr(el, "clear") ?? "").toLowerCase();
    const clear: Css["clear"] = c.clear !== "none" ? c.clear : old === "all" || old === "both" ? "both" : old === "left" || old === "right" ? old : "none";
    tokens.push({ k: "br", css: c, clear });
    state.space = false;
    return;
  }
  if (REPLACED.has(tag) || c.display === "inline-block") {
    const atom = shrinkBox(el, c, width, ctx);
    tokens.push({ k: "atom", atom, css: c, w: atom.w });
    state.space = false;
    return;
  }
  if (tag === "wbr") {
    tokens.push({ k: "space", text: "", css: c, bg, w: 0, breaks: true });
    return;
  }
  const inner = c.background ?? bg;
  for (const child of el.childNodes) collectInline(child, c, inner, width, tokens, state, ctx);
}

/** Lays out `nodes`, the content of a block in `css`, at (x, y), `width` wide. */
function layoutChildren(nodes: ChildNode[], css: Css, x: number, y: number, width: number, out: Item[] | null, ctx: Ctx, list: { n: number } | null = null, cell = false): Box {
  let cy = y;
  let pending = 0;
  let used = 0;
  let tokens: Token[] = [];
  const state = { space: true };
  let started = false;
  const flush = () => {
    if (tokens.length === 0) return;
    const run = tokens;
    tokens = [];
    state.space = true;
    if (!run.some((t) => t.k === "word" || t.k === "atom" || t.k === "br")) {
      // Only floats and anchors: they go where the next thing is.
      for (const t of run) {
        if (t.k === "float") used = Math.max(used, placeFloat(t, x, cy + pending, width, out, ctx));
        else if (t.k === "anchor" && ctx.anchors !== null && out !== null && !ctx.anchors.has(t.name)) ctx.anchors.set(t.name, cy + pending);
      }
      return;
    }
    cy += pending;
    pending = 0;
    const r = layoutInline(run, x, cy, width, css, out, ctx);
    cy += r.height;
    used = Math.max(used, r.used);
    started = true;
  };
  for (const node of nodes) {
    if (!("tagName" in node)) {
      if (node.nodeName === "#text") collectInline(node, css, null, width, tokens, state, ctx);
      continue;
    }
    const el = node as Element;
    const c = styleOf(el, css, ctx);
    if (c.display === "none") continue;
    if (c.float !== "none") {
      tokens.push({ k: "float", el, css: c, atom: null });
      continue;
    }
    if (!blockLevel(c) && !hasBlock(el, c, ctx)) {
      collectInline(el, css, null, width, tokens, state, ctx);
      continue;
    }
    flush();
    // A block: its top margin collapses with the one above it; a cell's first block has none, as in IE.
    const top = started || pending > 0 ? Math.max(pending, c.marginTop) : cell ? 0 : c.marginTop;
    cy += top;
    pending = 0;
    if (c.clear !== "none") cy = Math.max(cy, ctx.floats.clearY(c.clear));
    const ml = c.marginLeft;
    const mr = c.marginRight;
    // A block that holds its floats (a table, one with a width, ...) goes beside the floats there, or under them if it doesn't fit.
    let fx = x;
    let fw = width;
    if (holdsFloats(c)) {
      const need = c.display === "table" ? 0 : specWidth(c, width) ?? 0;
      for (let guard = 0; guard < 100; guard++) {
        const room = ctx.floats.room(x, width, cy, 1);
        fx = room.l;
        fw = room.r - room.l;
        if (fw >= width || need + ml + mr <= fw) break;
        const b = ctx.floats.below(x, width, cy, 1);
        if (b === null) break;
        cy = b;
      }
    }
    const name = attr(el, "id") ?? (el.tagName === "a" ? attr(el, "name") : null);
    if (name !== null && ctx.anchors !== null && out !== null && !ctx.anchors.has(name)) ctx.anchors.set(name, cy);
    const avail = Math.max(0, fw - ml - mr);
    let bx = fx + ml;
    let bw = avail;
    let spec: number | null = null;
    if (c.display !== "table") {
      spec = specWidth(c, width);
      bw = Math.round(spec ?? clampWidth(c, avail, width));
      // Auto margins center it (or put it right); so does text-align in IE.
      const over = Math.max(0, avail - bw);
      if (c.autoLeft && c.autoRight) bx += Math.floor(over / 2);
      else if (c.autoLeft) bx += over;
      else if (!c.autoRight && css.align === "center") bx += Math.floor(over / 2);
      else if (!c.autoRight && css.align === "right") bx += over;
    }
    const r = layoutBlock(el, c, Math.round(bx), cy, bw, out, ctx, list);
    cy += r.height;
    used = Math.max(used, bx - x + (spec !== null ? bw : r.used) + mr);
    pending = Math.max(c.marginBottom, r.trailing);
    started = true;
  }
  flush();
  return { height: cy - y, used, trailing: pending };
}

/** The marker of list item number `n`. */
function marker(style: Css["listStyle"], n: number): string {
  const alpha = (k: number) => {
    let s = "";
    for (let v = k; v > 0; v = Math.floor((v - 1) / 26)) s = String.fromCharCode(97 + ((v - 1) % 26)) + s;
    return s;
  };
  const roman = (k: number) => {
    const t: [number, string][] = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
    let s = "";
    let v = k;
    for (const [a, r] of t) while (v >= a) {
      s += r;
      v -= a;
    }
    return s;
  };
  switch (style) {
    case "decimal":
      return `${n}.`;
    case "lower-alpha":
      return `${alpha(n)}.`;
    case "upper-alpha":
      return `${alpha(n).toUpperCase()}.`;
    case "lower-roman":
      return `${roman(n)}.`;
    case "upper-roman":
      return `${roman(n).toUpperCase()}.`;
  }
  return "";
}

/** Lays out block element `el` (in `css`, its margins already taken) at (x, y), `width` wide. */
function layoutBlock(el: Element, css: Css, x: number, y: number, width: number, out: Item[] | null, ctx: Ctx, list: { n: number } | null): Box {
  const tag = el.tagName;
  if (css.display === "table") return layoutTable(el, css, x, y, width, out, ctx);
  if (tag === "hr") {
    const size = Math.max(1, lengthAttr(el, "size", 0) ?? 2);
    const w = Math.min(width, lengthAttr(el, "width", width) ?? width);
    const align = (attr(el, "align") ?? "center").toLowerCase();
    const hx = x + (align === "left" ? 0 : align === "right" ? width - w : Math.floor((width - w) / 2));
    if (out !== null) {
      const color = parseColor(attr(el, "color"));
      if (attr(el, "noshade") !== null || color !== null) out.push({ t: "rect", x: hx, y, w, h: size, color: color ?? 0x808080 });
      else {
        // Etched: gray at the top and left, white at the bottom and right.
        out.push({ t: "rect", x: hx, y, w, h: 1, color: 0x808080 }, { t: "rect", x: hx, y, w: 1, h: size, color: 0x808080 });
        out.push({ t: "rect", x: hx, y: y + size - 1, w, h: 1, color: 0xffffff }, { t: "rect", x: hx + w - 1, y: y + 1, w: 1, h: size - 1, color: 0xffffff });
      }
    }
    return { height: size, used: w, trailing: 0 };
  }
  // A background and border go under what is in it: their places in the list are kept until its height is known.
  const bgAt = out !== null && css.background !== null ? out.push({ t: "rect", x, y, w: width, h: 0, color: css.background }) - 1 : -1;
  const bdAt = out !== null ? out.length : -1;
  if (out !== null) pushBorder(out, css, x, y, width, 0);
  const hasBorder = out !== null && out.length > bdAt;
  const [bt, br, bb, bl] = borderOf(css);
  const [pt, pr, pb, pl] = css.padding;
  const ix = x + bl + pl;
  const iy = y + bt + pt;
  const iw = Math.max(0, width - bl - pl - pr - br);
  // A block that holds its floats has its own.
  const own = holdsFloats(css);
  const outer = ctx.floats;
  if (own) ctx.floats = new Floats();
  let ownList = list;
  if (tag === "ol" || tag === "ul" || tag === "menu" || tag === "dir") ownList = { n: Number(attr(el, "start") ?? "1") - 1 || 0 };
  let r: Box;
  if (css.display === "list-item") {
    const n = list === null ? 1 : ++list.n;
    const value = attr(el, "value");
    if (value !== null && list !== null && !Number.isNaN(Number(value))) list.n = Number(value);
    const saved = ctx.baseline;
    ctx.baseline = null;
    r = layoutChildren(el.childNodes, css, ix, iy, iw, out, ctx, null);
    const base = ctx.baseline ?? iy + metrics(fontOf(css), sizeOf(css, ctx)).baseline;
    ctx.baseline = saved ?? (ctx.baseline === null ? null : base);
    if (out !== null && css.listStyle !== "none") {
      const size = sizeOf(css, ctx);
      const f = fontOf(css);
      const m = metrics(f, size);
      if (css.listStyle === "disc" || css.listStyle === "circle" || css.listStyle === "square") {
        const d = Math.max(4, Math.round(size / 3));
        out.push({ t: "bullet", kind: css.listStyle, x: ix - 11 - d, y: base - Math.round(m.baseline * 0.35) - Math.ceil(d / 2), w: d, h: d, color: css.color });
      } else {
        const text = marker(css.listStyle, list === null ? n : list.n);
        const w = measure(text, f, size);
        out.push({ t: "text", x: ix - 6 - w, y: base - m.baseline, w, h: m.lineHeight, base: m.baseline, text, font: f, size, color: css.color, underline: false, strike: false });
      }
    }
    if (r.height === 0) r = { ...r, height: metrics(fontOf(css), sizeOf(css, ctx)).lineHeight };
  } else r = layoutChildren(el.childNodes, css, ix, iy, iw, out, ctx, ownList);
  let h = r.height;
  let trailing = r.trailing;
  if (own || pb > 0 || bb > 0) {
    // The last margin is inside: padding or a border closes it in.
    h += trailing;
    trailing = 0;
  } else if (bgAt >= 0) trailing = 0;
  if (own) {
    h = Math.max(h, ctx.floats.clearY("both") - iy);
    ctx.floats = outer;
  }
  let total = bt + pt + h + pb + bb;
  // A height is only the least it is, as in IE 5.5.
  for (const l of [css.height, css.minHeight])
    if (l !== null && !l.pct) total = Math.max(total, Math.round(css.contentBox ? l.v + bt + pt + pb + bb : l.v));
  if (bgAt >= 0 && out !== null) (out[bgAt] as { h: number }).h = total;
  if (hasBorder && out !== null) (out[bdAt] as { h: number }).h = total;
  return { height: total, used: bl + pl + r.used + pr + br, trailing };
}

// ---- Widths ----

const REPLACED = new Set(["img", "input", "select", "textarea", "button"]);

/** Whether a box keeps its floats in it, and keeps out of the floats beside it: floats, tables, cells, inline blocks, overflow other than visible, and (IE's "layout") a width or height. */
function holdsFloats(css: Css): boolean {
  return css.float !== "none" || css.overflow || css.display === "table" || css.display === "cell" || css.display === "inline-block" || css.width !== null || css.height !== null;
}

/** Padding and border across. */
function chromeX(css: Css): number {
  const b = borderOf(css);
  return b[1] + b[3] + css.padding[1] + css.padding[3];
}

/** A width CSS gave, as the border box's. */
const borderBox = (css: Css, v: number) => (css.contentBox ? v + chromeX(css) : v);

/** Border box width `w` within min-width and max-width (`cb`: the containing block's width). */
function clampWidth(css: Css, w: number, cb: number): number {
  const max = lenPx(css.maxWidth, cb);
  if (max !== null) w = Math.min(w, borderBox(css, max));
  const min = lenPx(css.minWidth, cb);
  if (min !== null) w = Math.max(w, borderBox(css, min));
  return Math.max(w, chromeX(css));
}

/** The border box's width CSS gives (null: auto). */
function specWidth(css: Css, cb: number): number | null {
  const w = lenPx(css.width, cb);
  return w === null ? null : Math.round(clampWidth(css, borderBox(css, w), cb));
}

/** How narrow element `el`'s border box gets, and how wide it wants to be. */
function intrinsic(el: Element, css: Css, ctx: Ctx): { min: number; max: number } {
  let v = ctx.intrinsic.get(el);
  if (v === undefined) {
    count("intrinsic widths");
    const saved = ctx.baseline;
    const min = layoutBlock(el, css, 0, 0, 0, null, ctx, null).used;
    const max = layoutBlock(el, css, 0, 0, BIG, null, ctx, null).used;
    ctx.baseline = saved;
    v = { min, max: Math.max(min, max) };
    ctx.intrinsic.set(el, v);
  }
  return v;
}

/** A float's or inline block's box in a containing block `avail` wide: as wide as CSS says, or as its content (shrink to fit); with its margins. */
function shrinkBox(el: Element, css: Css, avail: number, ctx: Ctx): Atom {
  const tag = el.tagName;
  count("shrink boxes");
  const mt = css.marginTop;
  const mb = css.marginBottom;
  const ml = css.marginLeft;
  const mr = css.marginRight;
  if (REPLACED.has(tag)) {
    const a = (tag === "img" ? imageAtom(el, css, avail, ctx) : controlAtom(el, ctx)) ?? { w: 0, h: 0, draw: () => {} };
    return { w: a.w + ml + mr, h: a.h + mt + mb, draw: (x, y, out) => a.draw(x + ml, y + mt, out) };
  }
  const room = Math.max(0, avail - ml - mr);
  const saved = ctx.baseline;
  let w: number;
  let h: number;
  if (css.display === "table") {
    const r = layoutTable(el, css, 0, 0, room, null, ctx);
    w = r.used;
    h = r.height;
  } else {
    const spec = specWidth(css, avail);
    if (spec !== null) w = spec;
    else {
      const { min, max } = intrinsic(el, css, ctx);
      w = Math.round(clampWidth(css, Math.min(Math.max(min, room), max), avail));
    }
    h = layoutBlock(el, css, 0, 0, w, null, ctx, null).height;
  }
  ctx.baseline = saved;
  return {
    w: w + ml + mr,
    h: h + mt + mb,
    draw: (x, y, out) => {
      const keep = ctx.baseline;
      if (css.display === "table") layoutTable(el, css, x + ml, y + mt, w, out, ctx);
      else layoutBlock(el, css, x + ml, y + mt, w, out, ctx, null);
      ctx.baseline = keep;
    },
  };
}

/** Lays out `nodes` as a block that holds its floats (the page, a cell). */
function layoutFlow(nodes: ChildNode[], css: Css, x: number, y: number, width: number, out: Item[] | null, ctx: Ctx, cell = false): Box {
  const outer = ctx.floats;
  ctx.floats = new Floats();
  const r = layoutChildren(nodes, css, x, y, width, out, ctx, null, cell);
  const bottom = ctx.floats.clearY("both") - y;
  ctx.floats = outer;
  return bottom > r.height + r.trailing ? { height: bottom, used: r.used, trailing: 0 } : r;
}

// ---- Tables ----

/** `ins`: how far in from its edges its content is (border and padding), top, right, bottom, left. */
type Cell = { el: Element; css: Css; row: number; col: number; colspan: number; rowspan: number; min: number; max: number; fixed: number | null; pct: number | null; valign: string; ins: Sides<number> };

/** How a cell's content measures: as narrow as it gets, and as wide as it wants. */
function measureCell(el: Element, css: Css, width: number, ctx: Ctx): Box {
  let byWidth = ctx.measured.get(el);
  if (byWidth === undefined) {
    byWidth = new Map();
    ctx.measured.set(el, byWidth);
  }
  let r = byWidth.get(width);
  if (r === undefined) {
    count("cell measured");
    const saved = ctx.baseline;
    const links = ctx.links;
    ctx.links = null;
    r = layoutFlow(el.childNodes, css, 0, 0, width, null, ctx, true);
    ctx.links = links;
    ctx.baseline = saved;
    byWidth.set(width, r);
  }
  return r;
}

const BIG = 1 << 20;

function layoutTable(el: Element, css: Css, x: number, y: number, avail: number, out: Item[] | null, ctx: Ctx): Box {
  count(out === null ? "tables measured" : "tables laid");
  const borderAttr = attr(el, "border");
  const oldBorder = borderAttr === null ? 0 : borderAttr.trim() === "" ? 1 : Math.max(0, parseInt(borderAttr, 10) || 0);
  // A border CSS gave is drawn as CSS has it (the same width all round, for the grid).
  const cssBorder = css.borderSet && borderOf(css).some((b) => b > 0);
  const border = cssBorder ? Math.max(...borderOf(css)) : oldBorder;
  const spacing = css.collapse ? 0 : Math.max(0, parseInt(attr(el, "cellspacing") ?? "2", 10) || 0);
  const padding = Math.max(0, parseInt(attr(el, "cellpadding") ?? "1", 10) || 0);
  const cellBorder = oldBorder > 0 ? 1 : 0;
  const borderColor = parseColor(attr(el, "bordercolor"));

  // The rows, from the table and its row groups, and their cells on a grid (row spans take places below them).
  const rows: { el: Element; css: Css }[] = [];
  const caption: Element[] = [];
  const addRows = (parent: Element, pcss: Css) => {
    for (const c of parent.childNodes) {
      if (!("tagName" in c)) continue;
      const e = c as Element;
      if (e.tagName === "tr") rows.push({ el: e, css: styleOf(e, pcss, ctx) });
      else if (e.tagName === "thead" || e.tagName === "tbody" || e.tagName === "tfoot") addRows(e, styleOf(e, pcss, ctx));
      else if (e.tagName === "caption") caption.push(e);
    }
  };
  addRows(el, css);
  const cells: Cell[] = [];
  const taken: boolean[][] = [];
  let cols = 0;
  rows.forEach((row, r) => {
    let col = 0;
    const rowValign = (attr(row.el, "valign") ?? "middle").toLowerCase();
    for (const c of row.el.childNodes) {
      if (!("tagName" in c)) continue;
      const e = c as Element;
      if (e.tagName !== "td" && e.tagName !== "th") continue;
      while (taken[r]?.[col]) col++;
      const colspan = Math.max(1, Math.min(100, parseInt(attr(e, "colspan") ?? "1", 10) || 1));
      const rowspan = Math.max(1, Math.min(rows.length - r, parseInt(attr(e, "rowspan") ?? "1", 10) || 1));
      for (let rr = r; rr < r + rowspan; rr++) {
        taken[rr] = taken[rr] ?? [];
        for (let cc = col; cc < col + colspan; cc++) taken[rr][cc] = true;
      }
      const cellCss = styleOf(e, row.css, ctx);
      if (cellCss.background === null && row.css.background !== null) cellCss.background = row.css.background;
      const wv = attr(e, "width");
      let pct = wv !== null && wv.trim().endsWith("%") ? parseFloat(wv) : null;
      let fixed = wv !== null && pct === null ? parseInt(wv, 10) || null : null;
      // CSS's width and padding over the attributes; its border over the grid's.
      const b = cellCss.borderSet ? borderOf(cellCss) : [cellBorder, cellBorder, cellBorder, cellBorder];
      const p = cellCss.padding.some((v) => v > 0) ? cellCss.padding : [padding, padding, padding, padding];
      const ins: Sides<number> = [b[0] + p[0], b[1] + p[1], b[2] + p[2], b[3] + p[3]];
      if (cellCss.width !== null) {
        pct = cellCss.width.pct ? cellCss.width.v : null;
        fixed = cellCss.width.pct ? null : Math.round(cellCss.contentBox ? cellCss.width.v + ins[1] + ins[3] : cellCss.width.v);
      }
      cells.push({ el: e, css: cellCss, row: r, col, colspan, rowspan, min: 0, max: 0, fixed, pct, valign: (attr(e, "valign") ?? rowValign).toLowerCase(), ins });
      col += colspan;
      cols = Math.max(cols, col);
    }
  });

  for (const c of cells) {
    const inner = c.css.nowrap ? measureCell(c.el, c.css, BIG, ctx) : measureCell(c.el, c.css, 0, ctx);
    const wide = measureCell(c.el, c.css, BIG, ctx);
    const extra = c.ins[1] + c.ins[3];
    c.min = inner.used + extra;
    c.max = Math.max(c.min, wide.used + extra);
    if (c.fixed !== null) {
      c.min = Math.max(c.min, c.fixed);
      c.max = Math.max(c.min, c.fixed);
    }
  }
  // Each column between its cells' narrowest and widest; cells across columns widen theirs evenly if they must.
  const minW = new Array<number>(cols).fill(0);
  const maxW = new Array<number>(cols).fill(0);
  const pctW = new Array<number>(cols).fill(0);
  for (const c of cells)
    if (c.colspan === 1) {
      minW[c.col] = Math.max(minW[c.col], c.min);
      maxW[c.col] = Math.max(maxW[c.col], c.max);
      if (c.pct !== null) pctW[c.col] = Math.max(pctW[c.col], c.pct);
    }
  for (const c of cells)
    if (c.colspan > 1) {
      const span = (a: number[]) => a.slice(c.col, c.col + c.colspan).reduce((s, v) => s + v, 0) + (c.colspan - 1) * spacing;
      const grow = (a: number[], want: number) => {
        const have = span(a);
        if (want <= have) return;
        const each = (want - have) / c.colspan;
        for (let k = c.col; k < c.col + c.colspan; k++) a[k] += each;
      };
      grow(minW, c.min);
      grow(maxW, Math.max(c.max, span(minW)));
    }
  for (let k = 0; k < cols; k++) maxW[k] = Math.max(maxW[k], minW[k]);
  const sumMin = minW.reduce((s, v) => s + v, 0);
  const sumMax = maxW.reduce((s, v) => s + v, 0);
  const frame = 2 * border + (cols + 1) * spacing;

  const wv = attr(el, "width");
  const given = specWidth(css, avail) ?? (wv === null ? null : wv.trim().endsWith("%") ? Math.floor((parseFloat(wv) * avail) / 100) : parseInt(wv, 10) || null);
  const tableW = Math.max(sumMin + frame, given !== null ? given : Math.min(avail, sumMax + frame));
  const inner = tableW - frame;
  // Columns with a percentage get it (or their narrowest); the rest share what is left.
  const widths = new Array<number>(cols).fill(0);
  let left = inner;
  let freeMin = 0;
  let freeMax = 0;
  for (let k = 0; k < cols; k++) {
    if (pctW[k] > 0) {
      widths[k] = Math.max(minW[k], Math.floor((pctW[k] * inner) / 100));
      left -= widths[k];
    } else {
      freeMin += minW[k];
      freeMax += maxW[k];
    }
  }
  const free = [...Array(cols).keys()].filter((k) => pctW[k] === 0);
  if (free.length > 0) {
    if (left >= freeMax) {
      // Room for everything: what is over goes to the columns as wide as they want (a table given a width), evenly when they want nothing.
      const over = given !== null ? left - freeMax : 0;
      for (const k of free) widths[k] = maxW[k] + (freeMax > 0 ? (over * maxW[k]) / freeMax : over / free.length);
    } else if (left <= freeMin) for (const k of free) widths[k] = minW[k];
    else for (const k of free) widths[k] = minW[k] + ((maxW[k] - minW[k]) * (left - freeMin)) / Math.max(1, freeMax - freeMin);
  }
  // Whole pixels, the remainder to the last column.
  let acc = 0;
  for (let k = 0; k < cols; k++) {
    const w = Math.floor(widths[k]);
    widths[k] = w;
    acc += w;
  }
  if (cols > 0 && free.length > 0 && given !== null) widths[cols - 1] += Math.max(0, inner - acc);
  const realW = widths.reduce((s, v) => s + v, 0) + frame;

  const align = (attr(el, "align") ?? "").toLowerCase();
  const centered = (css.autoLeft && css.autoRight) || align === "center" || (align === "" && !css.autoLeft && !css.autoRight && css.align === "center");
  const right = !centered && (css.autoLeft || align === "right" || (align === "" && !css.autoRight && css.align === "right"));
  const tx = x + (centered ? Math.max(0, Math.floor((avail - realW) / 2)) : right ? Math.max(0, avail - realW) : 0);
  const colX: number[] = [];
  let cx = tx + border + spacing;
  for (let k = 0; k < cols; k++) {
    colX.push(cx);
    cx += widths[k] + spacing;
  }

  // The caption, above.
  let cy = y;
  for (const cap of caption) {
    const cc = styleOf(cap, css, ctx);
    const r = layoutChildren(cap.childNodes, { ...cc, align: "center" }, tx, cy, realW, out, ctx);
    cy += r.height;
  }
  const top = cy;

  // The cells laid out at their widths; then the rows' heights.
  type Done = { cell: Cell; w: number; h: number; items: Item[] | null; links: LinkBox[]; anchors: [string, number][]; content: number };
  const done: Done[] = cells.map((c) => {
    const w = widths.slice(c.col, c.col + c.colspan).reduce((s, v) => s + v, 0) + (c.colspan - 1) * spacing;
    const items: Item[] | null = out !== null ? [] : null;
    const savedLinks = ctx.links;
    const savedAnchors = ctx.anchors;
    const links: LinkBox[] = [];
    const anchors = new Map<string, number>();
    if (out !== null) {
      ctx.links = savedLinks !== null ? links : null;
      ctx.anchors = savedAnchors !== null ? anchors : null;
    }
    const inner = Math.max(0, w - c.ins[1] - c.ins[3]);
    const r = out !== null ? layoutFlow(c.el.childNodes, c.css, 0, 0, inner, items, ctx, true) : measureCell(c.el, c.css, inner, ctx);
    ctx.links = savedLinks;
    ctx.anchors = savedAnchors;
    const hAttr = c.css.height !== null && !c.css.height.pct ? c.css.height.v : lengthAttr(c.el, "height", 0) ?? 0;
    return { cell: c, w, h: Math.max(r.height + c.ins[0] + c.ins[2], hAttr), items, links, anchors: [...anchors], content: r.height };
  });
  const rowH = new Array<number>(rows.length).fill(0);
  rows.forEach((row, r) => (rowH[r] = lengthAttr(row.el, "height", 0) ?? 0));
  for (const d of done) if (d.cell.rowspan === 1) rowH[d.cell.row] = Math.max(rowH[d.cell.row], d.h);
  for (const d of done)
    if (d.cell.rowspan > 1) {
      const r0 = d.cell.row;
      const have = rowH.slice(r0, r0 + d.cell.rowspan).reduce((s, v) => s + v, 0) + (d.cell.rowspan - 1) * spacing;
      if (d.h > have) rowH[r0 + d.cell.rowspan - 1] += d.h - have;
    }
  // A table given a height stretches its rows.
  const hGiven = lengthAttr(el, "height", 0);
  const naturalH = rowH.reduce((s, v) => s + v, 0) + (rows.length + 1) * spacing + 2 * border;
  if (hGiven !== null && hGiven > naturalH && rows.length > 0) {
    const each = (hGiven - naturalH) / rows.length;
    for (let r = 0; r < rows.length; r++) rowH[r] += each;
    for (let r = 0; r < rows.length; r++) rowH[r] = Math.floor(rowH[r]);
  }
  const rowY: number[] = [];
  let ry = top + border + spacing;
  for (let r = 0; r < rows.length; r++) {
    rowY.push(ry);
    ry += rowH[r] + spacing;
  }
  const tableH = (rows.length > 0 ? ry - top : 2 * spacing) + border;

  if (out !== null) {
    if (css.background !== null) out.push({ t: "rect", x: tx, y: top, w: realW, h: tableH, color: css.background });
    if (cssBorder) pushBorder(out, css, tx, top, realW, tableH);
    else if (border > 0) out.push({ t: "edge", x: tx, y: top, w: realW, h: tableH, width: border, raised: true, color: borderColor ?? undefined });
    for (const d of done) {
      const c = d.cell;
      const cx0 = colX[c.col];
      const cy0 = rowY[c.row];
      const ch = rowY[c.row + c.rowspan - 1] + rowH[c.row + c.rowspan - 1] - cy0;
      if (c.css.background !== null) out.push({ t: "rect", x: cx0, y: cy0, w: d.w, h: ch, color: c.css.background });
      if (c.css.borderSet) pushBorder(out, c.css, cx0, cy0, d.w, ch);
      else if (cellBorder > 0) out.push({ t: "edge", x: cx0, y: cy0, w: d.w, h: ch, width: 1, raised: false, color: borderColor ?? undefined });
      const room = ch - c.ins[0] - c.ins[2] - d.content;
      const dy = c.valign === "top" || c.valign === "baseline" ? 0 : c.valign === "bottom" ? room : Math.floor(room / 2);
      const ox = cx0 + c.ins[3];
      const oy = cy0 + c.ins[0] + Math.max(0, dy);
      for (const it of d.items ?? []) {
        it.x += ox;
        it.y += oy;
        out.push(it);
      }
      if (ctx.links !== null) for (const l of d.links) ctx.links.push({ ...l, x: l.x + ox, y: l.y + oy });
      if (ctx.anchors !== null) for (const [n, ay] of d.anchors) if (!ctx.anchors.has(n)) ctx.anchors.set(n, ay + oy);
    }
  }
  return { height: cy - y + tableH, used: tx - x + realW, trailing: 0 };
}

// ---- The page ----

/** Lays out document `doc` (with its style sheets) at `width`; `resolve` makes a page's link or picture address absolute (null: not one to follow). */
export function layoutPage(doc: DefaultTreeAdapterTypes.Document, sheets: StyleSheets | null, width: number, resolve: (ref: string) => string | null, imageSize: (src: string) => ImageSize, zoom = 1): Laid {
  discard();
  const t0 = now();
  const html = doc.childNodes.find((n) => n.nodeName === "html") as Element | undefined;
  const body = html?.childNodes.find((n) => n.nodeName === "body" || n.nodeName === "frameset") as Element | undefined;
  const colors: PageColors = {
    text: parseColor(body ? attr(body, "text") : null) ?? 0x000000,
    link: parseColor(body ? attr(body, "link") : null) ?? 0x0000ff,
    background: 0xffffff,
  };
  const ctx: Ctx = {
    colors,
    cascade: sheets === null ? null : sheets.at({ width: width / zoom }),
    floats: new Floats(),
    intrinsic: new Map(),
    styles: new Map(),
    zoom,
    resolve,
    imageSize,
    images: new Set(),
    sizedBy: new Set(),
    links: [],
    anchors: new Map(),
    baseline: null,
    measured: new Map(),
    blockish: new Map(),
  };
  let items: Item[] = [];
  let height = 0;
  let used = 0;
  if (html !== undefined) {
    const root = rootCss(colors);
    const htmlCss = computeCss(html, root, colors, ctx.cascade);
    const bodyCss = body === undefined ? null : computeCss(body, htmlCss, colors, ctx.cascade);
    // The window's background is <html>'s, or else <body>'s; tables start over in body's color.
    colors.background = htmlCss.background ?? bodyCss?.background ?? colors.background;
    if (bodyCss !== null) colors.text = bodyCss.color;
    const r = layoutFlow(html.childNodes, htmlCss, 0, 0, Math.max(0, width), items, ctx);
    height = r.height + r.trailing;
    used = r.used;
  }
  const fields = items.filter((it): it is FieldBox => it.t === "control" || it.t === "field");
  // Floats paint over the blocks round them.
  if (items.some((it) => it.top)) items = [...items.filter((it) => !it.top), ...items.filter((it) => it.top)];
  span("layout", t0);
  report(`layout at ${width} px: ${items.length} items, ${Math.round(height)} px tall`);
  return { items, links: ctx.links ?? [], anchors: ctx.anchors ?? new Map(), height, width: used, background: colors.background, images: [...ctx.images], sizedBy: [...ctx.sizedBy], fields };
}

export { textOf };
