// Lays a parsed page (parse5's tree) out at a width, as IE 5.5 in its usual
// (quirks) mode would: blocks one under another with their margins
// collapsing, text in lines broken at spaces and aligned, lists with their
// bullets and numbers, tables sized from what is in their cells (the auto
// table algorithm: each column between its narrowest and its widest
// content), images (their own size, or the one the page gives), and form
// controls drawn as Windows draws them. Boxes have their CSS widths,
// heights, padding, borders and backgrounds (pictures and linear
// gradients), and floats (CSS's, and pictures and tables with
// align=left/right) go to the side with the lines around them. Lines are as
// tall as their line-height says, with what's in them vertical-aligned.
// Relatively positioned boxes are moved after they're laid out; absolutely
// positioned ones (and fixed ones, as absolute ones on the page) are laid
// out when their containing block's size is known. What a box that clips
// holds is cut to its padding box. ::before and ::after are elements of
// their own, at the ends of their element's content. What comes out is a
// display list for ./paint, the links' boxes and the anchors' places.
import { font, textWidth } from "@/fb";
import { metrics } from "@/text";
import { FONT } from "@/shell/apps/paint/widgets";
import type { Cascade, StyleSheets } from "./css";
import { count, discard, now, report, span } from "./perf";
import {
  attr,
  borderOf,
  boxDefaults,
  computeCss,
  computePseudo,
  lenPx,
  parseColor,
  parseLength,
  rootCss,
  setRem,
  setView,
  usedView,
  textOf,
} from "./style";
import type {
  BgSize,
  Css,
  Element,
  Len,
  Node,
  PageColors,
  Repeat,
  Sides,
} from "./style";
import type { DefaultTreeAdapterTypes } from "parse5";

type ChildNode = DefaultTreeAdapterTypes.ChildNode;

/** A rectangle on the page, that what's drawn is cut to. */
export type Clip = { x: number; y: number; w: number; h: number };

/** What ./paint draws (y from the top of the page); `top`: a float's or a positioned box's, painted over the blocks; `clip`: what it's cut to. */
export type Item =
  /** `ls` and `ws`: letter and word spacing, pixels more after each character and each space. */
  (
    | {
        t: "text";
        x: number;
        y: number;
        w: number;
        h: number;
        base: number;
        text: string;
        font: number;
        size: number;
        color: number;
        underline: boolean;
        strike: boolean;
        ls?: number;
        ws?: number;
        /** The element it's in, for a page with scripts. */
        el?: Element;
      }
    | { t: "rect"; x: number; y: number; w: number; h: number; color: number }
    /** A background picture (drawn if it's come), repeated as `repeat` says from `pos`; with `tint`, a mask: that color where the picture is. */
    | {
        t: "bgimage";
        x: number;
        y: number;
        w: number;
        h: number;
        src: string;
        repeat: Repeat;
        pos: [Len, Len];
        size: BgSize;
        tint?: number;
      }
    /** A linear gradient; `angle` as CSS has it (180: down), `stops` where along it (0 to 1, null: spread evenly). */
    | {
        t: "gradient";
        x: number;
        y: number;
        w: number;
        h: number;
        angle: number;
        stops: { color: number; at: number | null }[];
      }
    /** A 3D edge `width` pixels wide: light top left (raised) or dark (sunken); or all one color. */
    | {
        t: "edge";
        x: number;
        y: number;
        w: number;
        h: number;
        width: number;
        raised: boolean;
        color?: number;
      }
    /** A picture: drawn if it's come, else IE's frame with its alt text (./paint decides, so a picture coming needs no layout). */
    | {
        t: "image";
        x: number;
        y: number;
        w: number;
        h: number;
        src: string;
        alt: string;
      }
    /** A canvas: what the page's scripts drew on it. */
    | {
        t: "canvas";
        x: number;
        y: number;
        w: number;
        h: number;
        el: Element;
      }
    /** A picture that isn't there (yet): IE's frame with its alt text. */
    | {
        t: "missing";
        x: number;
        y: number;
        w: number;
        h: number;
        alt: string;
        broken: boolean;
      }
    | {
        t: "bullet";
        x: number;
        y: number;
        w: number;
        h: number;
        kind: "disc" | "circle" | "square";
        color: number;
      }
    /** A form field (its label and state as the page gives them; ./form has what they are now). */
    | {
        t: "control";
        x: number;
        y: number;
        w: number;
        h: number;
        kind: "text" | "button" | "check" | "radio" | "select" | "area";
        label: string;
        on: boolean;
        el: Element;
        look: ControlLook;
      }
    /** Where a picture button is (nothing to paint: the picture is). */
    | { t: "field"; x: number; y: number; w: number; h: number; el: Element }
    /** Where a frame's page shows (./view's to draw, over the page's own). */
    | { t: "frame"; x: number; y: number; w: number; h: number; el: Element }
    /** Where an element's border box is, for a page with scripts (nothing to paint). */
    | { t: "box"; x: number; y: number; w: number; h: number; el: Element }
    /** A CSS border: each side's width, color and style. */
    | {
        t: "border";
        x: number;
        y: number;
        w: number;
        h: number;
        widths: Sides<number>;
        colors: Sides<number>;
        styles: Sides<string>;
      }
  ) & { top?: boolean; clip?: Clip };

/** A control as CSS has it. */
export type ControlLook = {
  font: number;
  size: number;
  color: number;
  /** null: the control's own (white, or a button's face). */
  bg: number | null;
  /** CSS's border, in place of the control's 3D edge (null: that edge, 2 pixels). */
  border: {
    widths: Sides<number>;
    colors: Sides<number>;
    styles: Sides<string>;
  } | null;
  /** From the border box's edge to the text: border and padding. */
  inset: Sides<number>;
};

/** A form field's box on the page. */
export type FieldBox = Extract<Item, { t: "control" | "field" }>;

export type LinkBox = {
  x: number;
  y: number;
  w: number;
  h: number;
  href: string;
};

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
  /** Whether the window's height was taken (by boxes positioned on the page, or its background): a new layout is needed when it changes. */
  byHeight: boolean;
};

/** A picture's size once it's loaded, "error" if it couldn't be, null while it's coming. */
export type ImageSize = { w: number; h: number } | "error" | null;

/** An absolutely positioned box waiting for its containing block's size, and where it would have been in the flow. */
type AbsBox = { el: Element; css: Css; sx: number; sy: number };
/** A containing block's absolutely positioned boxes. */
type Containing = { boxes: AbsBox[] };

/** ::before and ::after: elements of our own, with their looks. */
type PseudoEl = Element & { pseudoCss?: Css };

type Ctx = {
  colors: PageColors;
  cascade: Cascade | null;
  /** The positioned boxes of the nearest positioned block, and of the page (fixed ones). */
  abs: Containing;
  page: Containing;
  /** The element whose background picture is the page's (not drawn again in its box). */
  canvas: Element | null;
  /** Elements' content with their ::before and ::after, as made in the look they had. */
  kids: Map<Element, { css: Css; nodes: ChildNode[] }>;
  /** The floats of the block that holds them now. */
  floats: Floats;
  /** Elements' looks, as they were computed in the parent's (the same parent object: the same look). */
  styles: Map<Element, { parent: Css; css: Css }>;
  /** Elements' narrowest and widest (for floats and inline blocks). */
  intrinsic: Map<Element, { min: number; max: number }>;
  zoom: number;
  /** An address made absolute (against `base`, a style sheet's; else the page's). */
  resolve: (ref: string, base?: string | null) => string | null;
  imageSize: (src: string) => ImageSize;
  images: Set<string>;
  sizedBy: Set<string>;
  links: LinkBox[] | null;
  anchors: Map<string, number> | null;
  /** The first line's baseline, for a list item's marker. */
  baseline: number | null;
  measured: Map<Element, Map<number, Box>>;
  blockish: Map<Element, boolean>;
  /** For a page with scripts, whose elements' boxes are wanted: whose each look is. */
  owners: Map<Css, Element> | null;
};

/** What laying something out at a width gave: its height, how wide its content is, and the margin below it still to collapse. */
type Box = { height: number; used: number; trailing: number };

const EMPTY: Box = { height: 0, used: 0, trailing: 0 };

/** Element `el`'s look inside `parent`'s, computed once a layout. */
function styleOf(el: Element, parent: Css, ctx: Ctx): Css {
  const pseudo = (el as PseudoEl).pseudoCss;
  if (pseudo !== undefined) return pseudo;
  const hit = ctx.styles.get(el);
  if (hit !== undefined && hit.parent === parent) return hit.css;
  const css = computeCss(el, parent, ctx.colors, ctx.cascade);
  ctx.styles.set(el, { parent, css });
  ctx.owners?.set(css, el);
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
    return this.boxes.filter(
      (f) =>
        f.y < y1 &&
        f.y + f.h > y &&
        (f.left ? f.x + f.w > x0 : f.x < x0 + width),
    );
  }

  /** What's left of [x0, x0 + width] beside the floats over the band [y, y + h). */
  room(
    x0: number,
    width: number,
    y: number,
    h: number,
  ): { l: number; r: number } {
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
  place(
    left: boolean,
    w: number,
    h: number,
    x0: number,
    width: number,
    y: number,
  ): { x: number; y: number } {
    let py = Math.max(y, this.lastTop);
    for (let guard = 0; guard < 1000; guard++) {
      const { l, r } = this.room(x0, width, py, h);
      const b =
        r - l >= w || (l === x0 && r === x0 + width)
          ? null
          : this.below(x0, width, py, h);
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
    for (const f of this.boxes)
      if (side === "both" || (side === "left") === f.left)
        y = Math.max(y, f.y + f.h);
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
const sizeOf = (css: Css, ctx: Ctx) =>
  Math.max(6, Math.round(css.size * ctx.zoom));

// ---- Inline content ----

type Atom = {
  w: number;
  h: number;
  draw: (x: number, y: number, out: Item[]) => void;
};

/** How the inline elements a piece of a line is in move it: relative positioning (dx, dy), and vertical-align (`raise`, up). */
type Shift = { dx: number; dy: number; raise: number };
const NOSHIFT: Shift = { dx: 0, dy: 0, raise: 0 };

/** A piece of a line: a word, a space, a box (a picture, a control; `va`, its vertical-align), a forced break, an anchor, or where an absolutely positioned box would be. */
type Token =
  | {
      k: "word";
      text: string;
      css: Css;
      bg: number | null;
      w: number;
      at: Shift;
    }
  | {
      k: "space";
      text: string;
      css: Css;
      bg: number | null;
      w: number;
      breaks: boolean;
      at: Shift;
    }
  | { k: "atom"; atom: Atom; css: Css; w: number; at: Shift; va: string }
  | { k: "br"; css: Css; clear: Css["clear"] }
  | { k: "anchor"; name: string }
  /** A float, put at the side when the lines reach it (its box made then). */
  | { k: "float"; el: Element; css: Css; atom: Atom | null }
  | { k: "abs"; el: Element; css: Css };

const isSpace = (c: string) =>
  c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";

/** Text `s` as text-transform has it (`space`: whether a word starts it). */
function transformed(s: string, css: Css, space: boolean): string {
  switch (css.transform) {
    case "uppercase":
      return s.toUpperCase();
    case "lowercase":
      return s.toLowerCase();
    case "capitalize":
      return s.replace(
        /(^|[\s\u00a0])(\S)/g,
        (all, sp: string, c: string, at: number) =>
          at === 0 && sp === "" && !space ? all : sp + c.toUpperCase(),
      );
  }
  return s;
}

/** Text `s` in `css` as tokens, white space collapsed (unless it's preformatted). `space` says whether the text before ended in a space. */
function textTokens(
  s: string,
  css: Css,
  bg: number | null,
  ctx: Ctx,
  out: Token[],
  state: { space: boolean },
  at: Shift,
): void {
  const f = fontOf(css);
  const size = sizeOf(css, ctx);
  const ls = css.letterSpacing * ctx.zoom;
  const ws = css.wordSpacing * ctx.zoom;
  // Letter and word spacing widen what they're in.
  const wide = (t: string) => {
    let w = measure(t, f, size);
    if (ls !== 0) w += ls * t.length;
    if (ws !== 0)
      for (let k = 0; k < t.length; k++) if (t.charCodeAt(k) === 32) w += ws;
    return w;
  };
  if (css.transform !== "none") s = transformed(s, css, state.space);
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
      if (text !== "")
        out.push({ k: "word", text, css, bg, w: wide(text), at });
    });
    state.space = false;
    return;
  }
  let i = 0;
  while (i < s.length) {
    if (isSpace(s[i])) {
      while (i < s.length && isSpace(s[i])) i++;
      if (!state.space)
        out.push({
          k: "space",
          text: " ",
          css,
          bg,
          w: wide(" "),
          breaks: !css.nowrap,
          at,
        });
      state.space = true;
      continue;
    }
    let j = i;
    while (j < s.length && !isSpace(s[j])) j++;
    const word = s.slice(i, j);
    out.push({ k: "word", text: word, css, bg, w: wide(word), at });
    state.space = false;
    i = j;
  }
}

/** Puts float `t` at the side of [x, x + width] from `y`; how far into the block it reaches (for how wide the block's content is). */
function placeFloat(
  t: Extract<Token, { k: "float" }>,
  x: number,
  y: number,
  width: number,
  out: Item[] | null,
  ctx: Ctx,
): number {
  const a = t.atom ?? (t.atom = shrinkBox(t.el, t.css, width, ctx));
  const left = t.css.float !== "right";
  const p = ctx.floats.place(left, a.w, a.h, x, width, y);
  if (out !== null) {
    const start = out.length;
    a.draw(p.x, p.y, out);
    for (let k = start; k < out.length; k++) out[k].top = true;
    if (t.css.href !== null && t.css.visible && ctx.links !== null)
      addLink(ctx, t.css.href, p.x, p.y, a.w, a.h);
  }
  return left ? p.x + a.w - x : x + width - p.x;
}

const hasContent = (line: Token[]) =>
  line.some((x) => x.k === "word" || x.k === "atom");

/** A text's ascent and descent in a line: its font's, or its line-height's with the leading shared above and below. */
function textExtent(css: Css, ctx: Ctx): { a: number; d: number } {
  const m = metrics(fontOf(css), sizeOf(css, ctx));
  if (css.lineHeight === null)
    return { a: m.baseline, d: m.lineHeight - m.baseline };
  const lh = Math.max(
    0,
    Math.round(
      css.lineHeight.factor
        ? css.lineHeight.v * sizeOf(css, ctx)
        : css.lineHeight.v * ctx.zoom,
    ),
  );
  const a = m.baseline + Math.floor((lh - m.lineHeight) / 2);
  return { a, d: lh - a };
}

/** How far above the baseline vertical-align: middle centers a box (half the x-height). */
const middleOf = (css: Css, ctx: Ctx) => Math.round(sizeOf(css, ctx) * 0.25);

/**
 * Lays out a run of inline tokens in lines at (x, y), `width` wide (the
 * block's `css`), beside the floats; the first line `indent` in.
 */
function layoutInline(
  tokens: Token[],
  x: number,
  y: number,
  width: number,
  css: Css,
  out: Item[] | null,
  ctx: Ctx,
  indent = 0,
): Box {
  if (!tokens.some((t) => t.k !== "space" && t.k !== "anchor")) return EMPTY;
  count(out === null ? "lines measured" : "lines laid");
  const align = css.align;
  const fl = ctx.floats;
  // How tall a line is taken to be, to see which floats are beside it; and the block's own line-height, which every line has at least.
  const own = textExtent(css, ctx);
  const band = own.a + own.d;
  const strut = css.lineHeight !== null ? own : null;
  let cy = y;
  let used = 0;
  let i = 0;
  let first = true;
  while (i < tokens.length) {
    const ind = first ? indent : 0;
    let room = fl.room(x, width, cy, band);
    let avail = room.r - room.l - ind;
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
      if (t.k === "anchor" || t.k === "abs") {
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
          avail = room.r - room.l - ind;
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
        else if (u.k !== "anchor" && u.k !== "abs") break;
        j++;
      }
      if (hasContent(line) && w + cw > avail) break;
      if (!hasContent(line) && w + cw > avail && avail < width - ind) {
        // Too wide for beside the floats: under them.
        const b = fl.below(x, width, cy, band);
        if (b !== null) {
          cy = b;
          room = fl.room(x, width, cy, band);
          avail = room.r - room.l - ind;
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
    // The line's height: what's on it above and below the baseline, each piece as its line-height and vertical-align have it.
    let asc = 0;
    let desc = 0;
    let lw = 0;
    let content = false;
    let tallTop = 0;
    let tallBottom = 0;
    for (const t of line) {
      if (t.k === "word" || t.k === "space") {
        const e = textExtent(t.css, ctx);
        asc = Math.max(asc, e.a + t.at.raise);
        desc = Math.max(desc, e.d - t.at.raise);
        lw += t.w;
        if (t.k === "word") content = true;
      } else if (t.k === "atom") {
        const h = t.atom.h;
        const r = t.at.raise;
        lw += t.w;
        content = true;
        switch (t.va) {
          case "top":
            tallTop = Math.max(tallTop, h);
            break;
          case "bottom":
            tallBottom = Math.max(tallBottom, h);
            break;
          case "middle": {
            const q = middleOf(t.css, ctx);
            asc = Math.max(asc, Math.ceil(h / 2) + q + r);
            desc = Math.max(desc, h - Math.ceil(h / 2) - q - r);
            break;
          }
          case "text-top":
          case "text-bottom": {
            const m = metrics(fontOf(t.css), sizeOf(t.css, ctx));
            const above =
              t.va === "text-top"
                ? m.baseline
                : h - (m.lineHeight - m.baseline);
            asc = Math.max(asc, above + r);
            desc = Math.max(desc, h - above - r);
            break;
          }
          default:
            asc = Math.max(asc, h + r);
            desc = Math.max(desc, -r);
        }
      } else if (t.k === "br" && !content) {
        const e = textExtent(t.css, ctx);
        asc = Math.max(asc, e.a);
        desc = Math.max(desc, e.d);
      }
    }
    if (strut !== null && content) {
      asc = Math.max(asc, strut.a);
      desc = Math.max(desc, strut.d);
    }
    // Boxes at the top or bottom of the line make it as tall as they are, if it isn't.
    let lh = asc + desc;
    if (tallTop > lh) {
      desc += tallTop - lh;
      lh = tallTop;
    }
    if (tallBottom > lh) {
      asc += tallBottom - lh;
      lh = tallBottom;
    }
    used = Math.max(used, Math.ceil(lw) + (width - avail));
    if (ctx.baseline === null && content) ctx.baseline = cy + asc;
    if (out !== null) {
      const start = room.l + ind;
      let px =
        start +
        (align === "center"
          ? Math.max(0, (avail - lw) / 2)
          : align === "right"
            ? Math.max(0, avail - lw)
            : 0);
      px = Math.round(px);
      // Words and spaces of one look in a row go out as one piece of text.
      let run: {
        text: string;
        css: Css;
        bg: number | null;
        x: number;
        w: number;
        at: Shift;
      } | null = null;
      const flush = () => {
        if (run === null) return;
        const rc = run.css;
        if (rc.visible) {
          const f = fontOf(rc);
          const size = sizeOf(rc, ctx);
          const m = metrics(f, size);
          const ty = cy + asc - run.at.raise - m.baseline + run.at.dy;
          const rx = run.x + run.at.dx;
          if (run.bg !== null)
            out.push({
              t: "rect",
              x: Math.round(rx),
              y: ty,
              w: Math.ceil(run.w),
              h: m.lineHeight,
              color: run.bg,
            });
          const it: Item = {
            t: "text",
            x: rx,
            y: ty,
            w: run.w,
            h: m.lineHeight,
            base: m.baseline,
            text: run.text,
            font: f,
            size,
            color: rc.color,
            underline: rc.underline,
            strike: rc.strike,
          };
          const owner = ctx.owners?.get(rc);
          if (owner !== undefined) it.el = owner;
          if (rc.letterSpacing !== 0) it.ls = rc.letterSpacing * ctx.zoom;
          if (rc.wordSpacing !== 0) it.ws = rc.wordSpacing * ctx.zoom;
          out.push(it);
          if (rc.href !== null && ctx.links !== null)
            addLink(
              ctx,
              rc.href,
              rx,
              Math.min(cy, ty),
              run.w,
              Math.max(lh, m.lineHeight),
            );
        }
        run = null;
      };
      for (const t of line) {
        if (t.k === "word" || t.k === "space") {
          if (
            run !== null &&
            run.css === t.css &&
            run.bg === t.bg &&
            run.at === t.at
          ) {
            run.text += t.text;
            run.w += t.w;
          } else {
            flush();
            run = {
              text: t.text,
              css: t.css,
              bg: t.bg,
              x: px,
              w: t.w,
              at: t.at,
            };
          }
          px += t.w;
        } else if (t.k === "atom") {
          flush();
          const h = t.atom.h;
          const r = t.at.raise;
          let ay: number;
          switch (t.va) {
            case "top":
              ay = cy;
              break;
            case "bottom":
              ay = cy + lh - h;
              break;
            case "middle":
              ay = cy + asc - middleOf(t.css, ctx) - r - Math.ceil(h / 2);
              break;
            case "text-top":
            case "text-bottom": {
              const m = metrics(fontOf(t.css), sizeOf(t.css, ctx));
              ay =
                t.va === "text-top"
                  ? cy + asc - r - m.baseline
                  : cy + asc - r + (m.lineHeight - m.baseline) - h;
              break;
            }
            default:
              ay = cy + asc - r - h;
          }
          const ax = Math.round(px) + t.at.dx;
          ay += t.at.dy;
          t.atom.draw(ax, ay, out);
          if (t.css.href !== null && t.css.visible && ctx.links !== null)
            addLink(ctx, t.css.href, ax, ay, t.w, h);
          px += t.w;
        } else if (
          t.k === "anchor" &&
          ctx.anchors !== null &&
          !ctx.anchors.has(t.name)
        )
          ctx.anchors.set(t.name, cy);
        else if (t.k === "abs") queueAbs(ctx, t.el, t.css, Math.round(px), cy);
      }
      flush();
    }
    cy += lh;
    first = false;
    for (const t of later)
      used = Math.max(used, placeFloat(t, x, cy, width, out, ctx));
    if (clear !== "none") cy = Math.max(cy, fl.clearY(clear));
  }
  return { height: cy - y, used, trailing: 0 };
}

function addLink(
  ctx: Ctx,
  href: string,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const url = ctx.resolve(href);
  if (url === null || ctx.links === null) return;
  const last = ctx.links[ctx.links.length - 1];
  // Pieces of one link on one line are one box.
  if (
    last !== undefined &&
    last.href === url &&
    last.y === y &&
    last.h === h &&
    Math.abs(last.x + last.w - x) < 1
  ) {
    last.w = x + w - last.x;
    return;
  }
  ctx.links.push({ x: Math.round(x), y, w: Math.ceil(w), h, href: url });
}

// ---- Positioning, clipping, backgrounds ----

/** Where in the display list and the links what's laid out next starts. */
type Mark = { items: number; links: number };
const mark = (out: Item[], ctx: Ctx): Mark => ({
  items: out.length,
  links: ctx.links?.length ?? 0,
});

/** Item `it` moved by (dx, dy), with what it's cut to. */
function moveItem(it: Item, dx: number, dy: number): void {
  it.x += dx;
  it.y += dy;
  if (it.clip !== undefined)
    it.clip = { ...it.clip, x: it.clip.x + dx, y: it.clip.y + dy };
}

/** What was laid out since `m` moved by (dx, dy) (relative positioning). */
function shiftFrom(
  out: Item[],
  ctx: Ctx,
  m: Mark,
  dx: number,
  dy: number,
): void {
  if (dx === 0 && dy === 0) return;
  for (let k = m.items; k < out.length; k++) moveItem(out[k], dx, dy);
  if (ctx.links !== null)
    for (let k = m.links; k < ctx.links.length; k++) {
      ctx.links[k].x += dx;
      ctx.links[k].y += dy;
    }
}

/** How far relative positioning moves a box (`cb`: its containing block's width; a percentage of its height is taken as none). */
function relX(css: Css, cb: number): number {
  const [, r, , l] = css.inset;
  const v =
    l !== null ? lenPx(l, cb) : r !== null ? -(lenPx(r, cb) as number) : 0;
  return Math.round(v ?? 0);
}
function relY(css: Css): number {
  const [t, , b] = css.inset;
  const v =
    t !== null ? (t.pct ? 0 : t.v) : b !== null ? (b.pct ? 0 : -b.v) : 0;
  return Math.round(v);
}

/** How far up vertical-align moves an inline element (in `parent`) from its parent's baseline. */
function raiseOf(css: Css, parent: Css, ctx: Ctx): number {
  switch (css.valign) {
    case "sub":
      return -Math.round(sizeOf(parent, ctx) * 0.2);
    case "super":
      return Math.round(sizeOf(parent, ctx) / 3);
    case "length": {
      const l = css.valignLen as Len;
      if (!l.pct) return Math.round(l.v * ctx.zoom);
      const e = textExtent(css, ctx);
      return Math.round(((e.a + e.d) * l.v) / 100);
    }
  }
  return 0;
}

/** The shift what's in inline element `css` (in `parent`, in a block `width` wide) has, inside `at`. */
function shiftIn(
  at: Shift,
  css: Css,
  parent: Css,
  width: number,
  ctx: Ctx,
): Shift {
  const raise = raiseOf(css, parent, ctx);
  const rel = css.position === "relative";
  if (raise === 0 && !rel) return at;
  return {
    dx: at.dx + (rel ? relX(css, width) : 0),
    dy: at.dy + (rel ? relY(css) : 0),
    raise: at.raise + raise,
  };
}

const outOfFlow = (css: Css) =>
  css.position === "absolute" || css.position === "fixed";

/** Absolutely positioned `el` waits for its containing block; (sx, sy) is where it would have been. */
function queueAbs(
  ctx: Ctx,
  el: Element,
  css: Css,
  sx: number,
  sy: number,
): void {
  (css.position === "fixed" ? ctx.page : ctx.abs).boxes.push({
    el,
    css,
    sx,
    sy,
  });
}

/** Lays out the boxes of containing block `cb`, its padding box at (x, y), w x h; how far down they reach. */
function placeAbs(
  cb: Containing,
  x: number,
  y: number,
  w: number,
  h: number,
  out: Item[],
  ctx: Ctx,
): number {
  let bottom = 0;
  // Boxes in them come to the same list, after them.
  for (let n = 0; n < cb.boxes.length; n++) {
    const { el, css: c, sx, sy } = cb.boxes[n];
    const [t, r, b, l] = c.inset.map((len, k) =>
      len === null ? null : (lenPx(len, k % 2 === 0 ? h : w) as number),
    );
    // Both sides given and no size: as wide (or tall) as they leave.
    let css = c;
    if (c.width === null && l !== null && r !== null)
      css = {
        ...css,
        width: {
          v: Math.max(0, w - l - r - c.marginLeft - c.marginRight),
          pct: false,
        },
        contentBox: false,
      };
    if (c.height === null && t !== null && b !== null)
      css = {
        ...css,
        height: {
          v: Math.max(0, h - t - b - c.marginTop - c.marginBottom),
          pct: false,
        },
        contentBox: false,
      };
    const outer = ctx.floats;
    ctx.floats = new Floats();
    const a = shrinkBox(el, css, Math.max(0, w - (l ?? 0) - (r ?? 0)), ctx);
    const ax = Math.round(
      l !== null ? x + l : r !== null ? x + w - r - a.w : sx,
    );
    const ay = Math.round(
      t !== null ? y + t : b !== null ? y + h - b - a.h : sy,
    );
    const start = out.length;
    a.draw(ax, ay, out);
    ctx.floats = outer;
    for (let k = start; k < out.length; k++) out[k].top = true;
    bottom = Math.max(bottom, ay + a.h);
  }
  cb.boxes = [];
  return bottom;
}

/** What's been laid out since item `from` cut to `c`; what's all outside it is left out. */
function clipItems(out: Item[], from: number, c: Clip): void {
  let to = from;
  for (let k = from; k < out.length; k++) {
    const it = out[k];
    const old = it.clip;
    const x0 = Math.max(c.x, old?.x ?? -Infinity);
    const y0 = Math.max(c.y, old?.y ?? -Infinity);
    const x1 = Math.min(
      c.x + c.w,
      old === undefined ? Infinity : old.x + old.w,
    );
    const y1 = Math.min(
      c.y + c.h,
      old === undefined ? Infinity : old.y + old.h,
    );
    if (
      x1 <= x0 ||
      y1 <= y0 ||
      it.x >= x1 ||
      it.y >= y1 ||
      it.x + it.w <= x0 ||
      it.y + it.h <= y0
    )
      continue;
    it.clip = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    out[to++] = it;
  }
  out.length = to;
}

/** Box `css`'s background at (x, y), w x h: its color, gradient and picture (`picture`: false for the page's, which the page draws). */
function pushBackground(
  out: Item[],
  css: Css,
  x: number,
  y: number,
  w: number,
  h: number,
  ctx: Ctx,
  picture = true,
): void {
  if (css.maskImage !== null) {
    // Masked: its color through the mask's picture (nothing while that's coming), which is what icons drawn that way are.
    const src = ctx.resolve(css.maskImage.url, css.maskImage.base);
    if (src !== null && css.background !== null) {
      ctx.images.add(src);
      out.push({
        t: "bgimage",
        x,
        y,
        w,
        h,
        src,
        repeat: css.maskRepeat,
        pos: css.maskPos,
        size: css.maskSize,
        tint: css.background,
      });
    }
    return;
  }
  if (css.background !== null)
    out.push({ t: "rect", x, y, w, h, color: css.background });
  if (!picture) return;
  if (css.gradient !== null)
    out.push({
      t: "gradient",
      x,
      y,
      w,
      h,
      angle: css.gradient.angle,
      stops: css.gradient.stops,
    });
  if (css.bgImage !== null) {
    const src = ctx.resolve(css.bgImage.url, css.bgImage.base);
    if (src !== null) {
      ctx.images.add(src);
      out.push({
        t: "bgimage",
        x,
        y,
        w,
        h,
        src,
        repeat: css.bgRepeat,
        pos: css.bgPos,
        size: css.bgSize,
      });
    }
  }
}

/** Says that `el`'s border box is at (x, y), w x h, if that's wanted. */
function pushBox(
  out: Item[],
  el: Element,
  x: number,
  y: number,
  w: number,
  h: number,
  ctx: Ctx,
): void {
  if (ctx.owners !== null) out.push({ t: "box", x, y, w, h, el });
}

/** What has no ::before or ::after. */
const NO_PSEUDO = new Set([
  "br",
  "hr",
  "wbr",
  "img",
  "iframe",
  "canvas",
  "input",
  "select",
  "textarea",
  "button",
  "table",
  "tr",
  "thead",
  "tbody",
  "tfoot",
]);

/** Element `el`'s content (in `css`), with its ::before and ::after. */
function kids(el: Element, css: Css, ctx: Ctx): ChildNode[] {
  const cascade = ctx.cascade;
  if (
    cascade === null ||
    (!cascade.has("before") && !cascade.has("after")) ||
    (el as PseudoEl).pseudoCss !== undefined ||
    NO_PSEUDO.has(el.tagName)
  )
    return el.childNodes;
  const hit = ctx.kids.get(el);
  if (hit !== undefined && hit.css === css) return hit.nodes;
  const make = (pe: "before" | "after"): ChildNode[] => {
    const p = computePseudo(el, pe, css, cascade);
    if (p === null || p.display === "none") return [];
    const e = {
      nodeName: `::${pe}`,
      tagName: `::${pe}`,
      attrs: [],
      namespaceURI: el.namespaceURI,
      childNodes: [] as ChildNode[],
      parentNode: el,
      pseudoCss: p,
    };
    e.childNodes.push({
      nodeName: "#text",
      value: p.content ?? "",
      parentNode: e,
    } as unknown as ChildNode);
    return [e as unknown as ChildNode];
  };
  const before = make("before");
  const after = make("after");
  const nodes =
    before.length === 0 && after.length === 0
      ? el.childNodes
      : [...before, ...el.childNodes, ...after];
  ctx.kids.set(el, { css, nodes });
  return nodes;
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

function imageAtom(
  el: Element,
  css: Css,
  width: number,
  ctx: Ctx,
): Atom | null {
  const canvas = el.tagName === "canvas";
  const raw = canvas ? null : attr(el, "src");
  const src = raw === null ? null : ctx.resolve(raw.trim());
  if (src !== null) ctx.images.add(src);
  // (A canvas's attributes are how many pixels it has, which CSS gives a size.)
  const size = canvas
    ? {
        w: lengthAttr(el, "width", 0) ?? 300,
        h: lengthAttr(el, "height", 0) ?? 150,
      }
    : src === null
      ? "error"
      : ctx.imageSize(src);
  const cssW = lenPx(css.width, width);
  const cssH = css.height !== null && !css.height.pct ? css.height.v : null;
  const said = (name: string) => (canvas ? null : lengthAttr(el, name, width));
  let w = cssW !== null ? Math.round(cssW) : said("width");
  let h = cssH !== null ? Math.round(cssH) : said("height");
  const alt = attr(el, "alt") ?? "";
  if ((w === null || h === null) && src !== null) ctx.sizedBy.add(src);
  if (size !== null && size !== "error") {
    if (w === null && h === null) {
      w = size.w;
      h = size.h;
    } else if (w === null)
      w = size.h > 0 ? Math.round(((h as number) * size.w) / size.h) : 0;
    else if (h === null) h = size.w > 0 ? Math.round((w * size.h) / size.w) : 0;
  } else if (w === null || h === null) {
    // IE's placeholder: as big as the alt text, or the icon.
    const tw =
      alt === "" ? 0 : Math.ceil(measure(alt, CONTROL_FONT, FONT)) + 24;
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
  const old =
    css.href !== null
      ? (lengthAttr(el, "border", 0) ?? 2)
      : (lengthAttr(el, "border", 0) ?? 0);
  const sides: Sides<number> = css.borderSet
    ? borderOf(css)
    : [old, old, old, old];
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
      pushBox(out, el, x + hspace, y + vspace, bw, bh, ctx);
      if (css.borderSet) pushBorder(out, css, x + hspace, y + vspace, bw, bh);
      else if (old > 0)
        out.push({
          t: "edge",
          x: x + hspace,
          y: y + vspace,
          w: bw,
          h: bh,
          width: old,
          raised: false,
          color: css.color,
        });
      if (canvas) out.push({ t: "canvas", x: ix, y: iy, w: iw, h: ih, el });
      else if (src !== null)
        out.push({ t: "image", x: ix, y: iy, w: iw, h: ih, src, alt });
      else
        out.push({
          t: "missing",
          x: ix,
          y: iy,
          w: iw,
          h: ih,
          alt,
          broken: true,
        });
    },
  };
}

/** An <iframe>: 300 x 150 unless it says, in a sunken edge unless it's not to have one. */
function frameAtom(el: Element, css: Css, width: number, ctx: Ctx): Atom {
  const cssW = lenPx(css.width, width);
  const cssH = css.height !== null && !css.height.pct ? css.height.v : null;
  const [pt, pr, pb, pl] = css.padding;
  const edge =
    !css.borderSet && !/^(0|no)$/i.test(attr(el, "frameborder") ?? "1") ? 2 : 0;
  const sides: Sides<number> = css.borderSet
    ? borderOf(css)
    : [edge, edge, edge, edge];
  const across = sides[1] + sides[3] + pl + pr;
  const down = sides[0] + sides[2] + pt + pb;
  const heightAttr = attr(el, "height") ?? "";
  let w = Math.round(cssW ?? lengthAttr(el, "width", width) ?? 300);
  let h = Math.round(
    cssH ??
      (heightAttr.includes("%") ? null : lengthAttr(el, "height", 0)) ??
      150,
  );
  // (The attributes' sizes are the page's in it; CSS's too, unless it says border-box.)
  if (!css.contentBox) {
    if (cssW !== null) w -= across;
    if (cssH !== null) h -= down;
  }
  const max = lenPx(css.maxWidth, width);
  if (max !== null) w = Math.min(w, Math.round(max));
  const min = lenPx(css.minWidth, width);
  if (min !== null) w = Math.max(w, Math.round(min));
  w = Math.max(0, w);
  h = Math.max(0, h);
  const bw = w + across;
  const bh = h + down;
  return {
    w: bw,
    h: bh,
    draw: (x, y, out) => {
      pushBox(out, el, x, y, bw, bh, ctx);
      if (css.borderSet) pushBorder(out, css, x, y, bw, bh);
      else if (edge > 0)
        out.push({
          t: "edge",
          x,
          y,
          w: bw,
          h: bh,
          width: edge,
          raised: false,
          color: css.color,
        });
      out.push({
        t: "frame",
        x: x + sides[3] + pl,
        y: y + sides[0] + pt,
        w,
        h,
        el,
      });
    },
  };
}

/** What stands for an element that isn't its content: a picture, a frame, a control. */
const replacedAtom = (el: Element, css: Css, avail: number, ctx: Ctx): Atom =>
  (el.tagName === "img" || el.tagName === "canvas"
    ? imageAtom(el, css, avail, ctx)
    : el.tagName === "iframe"
      ? frameAtom(el, css, avail, ctx)
      : controlAtom(el, css, avail, ctx)) ?? { w: 0, h: 0, draw: () => {} };

/** Box `css`'s border round (x, y, w, h), if it has one. */
function pushBorder(
  out: Item[],
  css: Css,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const widths = borderOf(css);
  if (widths.every((b) => b === 0)) return;
  out.push({
    t: "border",
    x,
    y,
    w,
    h,
    widths,
    colors: css.borderColor.map((c) => c ?? css.color) as Sides<number>,
    styles: [...css.borderStyle] as Sides<string>,
  });
}

/** The control's own padding, inside its 3D edge, where CSS gives none. */
const OWN_PAD: Record<string, Sides<number>> = {
  text: [1, 1, 1, 1],
  area: [0, 1, 0, 1],
  select: [1, 2, 1, 2],
  button: [2, 4, 2, 4],
};

/**
 * A form control: as wide and high as CSS says (its border box), else as
 * its content and the attributes have it; CSS's border, background,
 * padding, font and color in place of the control's own. Check boxes and
 * radio buttons are as Windows draws them whatever CSS says.
 */
function controlAtom(
  el: Element,
  css: Css,
  avail: number,
  ctx: Ctx,
): Atom | null {
  const tag = el.tagName;
  const type = (
    attr(el, "type") ?? (tag === "button" ? "submit" : "text")
  ).toLowerCase();
  const f = fontOf(css);
  const size = sizeOf(css, ctx);
  const lh = metrics(f, size).lineHeight;
  const cw = (s: string) => Math.ceil(measure(s, f, size));
  const native: ControlLook = {
    font: CONTROL_FONT,
    size: FONT,
    color: 0x000000,
    bg: null,
    border: null,
    inset: [2, 2, 2, 2],
  };
  /** A control whose content box is cw0 x ch0 (`content` lays out what's in it, given that box). */
  const make = (
    kind: Extract<Item, { t: "control" }>["kind"],
    cw0: number,
    ch0: number,
    label: string,
    on = false,
    content?: (x: number, y: number, w: number, h: number, out: Item[]) => void,
  ): Atom => {
    const widths: Sides<number> = css.borderSet ? borderOf(css) : [2, 2, 2, 2];
    const pad: Sides<number> = css.padding.some((p) => p !== 0)
      ? css.padding
      : OWN_PAD[kind];
    const inset = widths.map((b, k) => b + pad[k]) as Sides<number>;
    let w = cw0 + inset[1] + inset[3];
    let h = ch0 + inset[0] + inset[2];
    // The border box's, as CSS gives it (content-box: plus border and padding, where CSS gave the border).
    const given = (l: Len | null, of: number, across: boolean) => {
      // A percentage of no width in particular (a cell's widest) is none.
      const v = l !== null && l.pct && of >= BIG ? null : lenPx(l, of);
      if (v === null) return null;
      return Math.round(
        css.contentBox && css.borderSet
          ? v + (across ? inset[1] + inset[3] : inset[0] + inset[2])
          : v,
      );
    };
    const gw = given(css.width, avail, true);
    if (gw !== null) w = gw;
    const max = given(css.maxWidth, avail, true);
    if (max !== null) w = Math.min(w, max);
    const min = given(css.minWidth, avail, true);
    if (min !== null) w = Math.max(w, min);
    if (css.height !== null && !css.height.pct)
      h = given(css.height, 0, false) as number;
    if (css.minHeight !== null && !css.minHeight.pct)
      h = Math.max(h, given(css.minHeight, 0, false) as number);
    w = Math.max(w, inset[1] + inset[3]);
    h = Math.max(h, inset[0] + inset[2]);
    const look: ControlLook = {
      font: f,
      size,
      color: css.color,
      bg: css.background,
      border: css.borderSet
        ? {
            widths,
            colors: css.borderColor.map((c) => c ?? css.color) as Sides<number>,
            styles: [...css.borderStyle] as Sides<string>,
          }
        : null,
      inset,
    };
    return {
      w,
      h,
      draw: (x, y, out) => {
        out.push({ t: "control", kind, x, y, w, h, label, on, el, look });
        content?.(
          x + inset[3],
          y + inset[0],
          Math.max(0, w - inset[1] - inset[3]),
          Math.max(0, h - inset[0] - inset[2]),
          out,
        );
      },
    };
  };
  /** Check boxes and radio buttons: Windows's, with a margin round them. */
  const box = (kind: "check" | "radio", s: number): Atom => ({
    w: s + 6,
    h: s + 6,
    draw: (x, y, out) =>
      out.push({
        t: "control",
        kind,
        x: x + 3,
        y: y + 3,
        w: s,
        h: s,
        label: "",
        on: attr(el, "checked") !== null,
        el,
        look: native,
      }),
  });
  if (tag === "textarea") {
    const cols = Number(attr(el, "cols") ?? "20") || 20;
    const rows = Number(attr(el, "rows") ?? "2") || 2;
    // The scroll bar is in the content box.
    return make(
      "area",
      cols * cw("0") + 16,
      rows * lh,
      textOf(el).replace(/^\n/, ""),
    );
  }
  if (tag === "select") {
    const options = el.childNodes.flatMap((c) =>
      c.nodeName === "option"
        ? [c as Element]
        : c.nodeName === "optgroup"
          ? (c as Element).childNodes
              .filter((o) => o.nodeName === "option")
              .map((o) => o as Element)
          : [],
    );
    const label = (o: Element) => textOf(o).replace(/\s+/g, " ").trim();
    const chosen =
      options.find((o) => attr(o, "selected") !== null) ?? options[0];
    const w = Math.max(16, ...options.map((o) => cw(label(o)))) + 2 + 16;
    const size = Number(attr(el, "size") ?? "1");
    if (size > 1 || attr(el, "multiple") !== null)
      return make(
        "area",
        w,
        Math.max(1, size || 4) * lh,
        options.map(label).join("\n"),
      );
    return make("select", w, lh, chosen === undefined ? "" : label(chosen));
  }
  if (tag === "button") {
    // Its content is HTML, laid out on the face, centered, as wide as it is unless CSS says otherwise.
    // An inline block's, so that it keeps its floats, and keeps out of the button's own (when it floats).
    const inner: Css = {
      ...css,
      ...boxDefaults(),
      display: "inline-block",
      align: "center",
    };
    const saved = ctx.baseline;
    const wide = layoutBlock(el, inner, 0, 0, BIG, null, ctx, null).used;
    const high = layoutBlock(el, inner, 0, 0, wide, null, ctx, null).height;
    ctx.baseline = saved;
    return make("button", wide, high || lh, "", false, (x, y, w, h, out) => {
      const keep = ctx.baseline;
      const hc = layoutBlock(el, inner, 0, 0, w, null, ctx, null).height;
      layoutBlock(
        el,
        inner,
        x,
        y + Math.max(0, Math.floor((h - hc) / 2)),
        w,
        out,
        ctx,
        null,
      );
      ctx.baseline = keep;
    });
  }
  switch (type) {
    case "submit":
    case "reset":
    case "button": {
      const label =
        attr(el, "value") ??
        (type === "submit" ? "Submit Query" : type === "reset" ? "Reset" : "");
      return make("button", Math.max(cw(label), 8), lh, label);
    }
    case "checkbox":
      return box("check", 13);
    case "radio":
      return box("radio", 12);
    case "image": {
      const pic = imageAtom(el, css, avail, ctx);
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
      return make("text", 20 * cw("0") + 20, lh, "");
    default: {
      const n = Number(attr(el, "size") ?? "20") || 20;
      const value = attr(el, "value") ?? "";
      return make(
        "text",
        n * cw("0") + 20,
        lh,
        type === "password" ? "*".repeat(value.length) : value,
      );
    }
  }
}

// ---- Blocks ----

/** Whether element `el` (in `css`) takes a block of its own, rather than going in a line. */
const blockLevel = (css: Css) =>
  css.display === "block" ||
  css.display === "list-item" ||
  css.display === "table" ||
  css.display === "row" ||
  css.display === "cell";

/** Whether an inline element has a block in it (then it's laid out as a block: <a href><div>...</div></a>). */
function hasBlock(el: Element, css: Css, ctx: Ctx): boolean {
  let v = ctx.blockish.get(el);
  if (v !== undefined) return v;
  v = false;
  for (const c of kids(el, css, ctx)) {
    if (!("tagName" in c)) continue;
    const cc = styleOf(c, css, ctx);
    if (cc.display === "none" || cc.float !== "none" || outOfFlow(cc)) continue;
    if (blockLevel(cc) || (cc.display === "inline" && hasBlock(c, cc, ctx))) {
      v = true;
      break;
    }
  }
  ctx.blockish.set(el, v);
  return v;
}

/** Adds the inline content of `node` (in `css`) to `tokens`. */
function collectInline(
  node: ChildNode,
  css: Css,
  bg: number | null,
  width: number,
  tokens: Token[],
  state: { space: boolean },
  ctx: Ctx,
  at: Shift = NOSHIFT,
): void {
  if (node.nodeName === "#text") {
    textTokens(
      (node as DefaultTreeAdapterTypes.TextNode).value,
      css,
      bg,
      ctx,
      tokens,
      state,
      at,
    );
    return;
  }
  if (!("tagName" in node)) return;
  const el = node as Element;
  const c = styleOf(el, css, ctx);
  if (c.display === "none") return;
  const name = attr(el, "id") ?? (el.tagName === "a" ? attr(el, "name") : null);
  if (name !== null) tokens.push({ k: "anchor", name });
  const tag = el.tagName;
  if (outOfFlow(c)) {
    tokens.push({ k: "abs", el, css: c });
    return;
  }
  if (c.float !== "none") {
    tokens.push({ k: "float", el, css: c, atom: null });
    return;
  }
  if (tag === "br") {
    const old = (attr(el, "clear") ?? "").toLowerCase();
    const clear: Css["clear"] =
      c.clear !== "none"
        ? c.clear
        : old === "all" || old === "both"
          ? "both"
          : old === "left" || old === "right"
            ? old
            : "none";
    tokens.push({ k: "br", css: c, clear });
    state.space = false;
    return;
  }
  if (REPLACED.has(tag) || c.display === "inline-block") {
    const atom = shrinkBox(el, c, width, ctx);
    // Its own relative positioning is its box's; what it's in moves it, and so does its vertical-align.
    const raise = raiseOf(c, css, ctx);
    tokens.push({
      k: "atom",
      atom,
      css: c,
      w: atom.w,
      at: raise === 0 ? at : { ...at, raise: at.raise + raise },
      va: c.valign,
    });
    state.space = false;
    return;
  }
  if (tag === "wbr") {
    tokens.push({ k: "space", text: "", css: c, bg, w: 0, breaks: true, at });
    return;
  }
  const inner = c.visible ? (c.background ?? bg) : bg;
  const inAt = shiftIn(at, c, css, width, ctx);
  for (const child of kids(el, c, ctx))
    collectInline(child, c, inner, width, tokens, state, ctx, inAt);
}

/** Lays out `nodes`, the content of a block in `css`, at (x, y), `width` wide. */
function layoutChildren(
  nodes: ChildNode[],
  css: Css,
  x: number,
  y: number,
  width: number,
  out: Item[] | null,
  ctx: Ctx,
  list: { n: number } | null = null,
  cell = false,
): Box {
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
      // Only floats, anchors and positioned boxes: they go where the next thing is.
      for (const t of run) {
        if (t.k === "float")
          used = Math.max(
            used,
            placeFloat(t, x, cy + pending, width, out, ctx),
          );
        else if (
          t.k === "anchor" &&
          ctx.anchors !== null &&
          out !== null &&
          !ctx.anchors.has(t.name)
        )
          ctx.anchors.set(t.name, cy + pending);
        else if (t.k === "abs" && out !== null)
          queueAbs(ctx, t.el, t.css, x, cy + pending);
      }
      return;
    }
    cy += pending;
    pending = 0;
    // The block's first line is indented.
    const indent = started ? 0 : Math.round(lenPx(css.indent, width) as number);
    const r = layoutInline(run, x, cy, width, css, out, ctx, indent);
    cy += r.height;
    used = Math.max(used, r.used);
    started = true;
  };
  for (const node of nodes) {
    if (!("tagName" in node)) {
      if (node.nodeName === "#text")
        collectInline(node, css, null, width, tokens, state, ctx);
      continue;
    }
    const el = node as Element;
    const c = styleOf(el, css, ctx);
    if (c.display === "none") continue;
    if (outOfFlow(c)) {
      // Where it would be: after the lines so far, or here.
      if (tokens.length > 0) tokens.push({ k: "abs", el, css: c });
      else if (out !== null) queueAbs(ctx, el, c, x, cy + pending);
      continue;
    }
    if (c.float !== "none") {
      tokens.push({ k: "float", el, css: c, atom: null });
      continue;
    }
    // An inline element with a block in it is laid out as a block (<a href><div>...</div></a>); an inline block isn't.
    if (!blockLevel(c) && (c.display !== "inline" || !hasBlock(el, c, ctx))) {
      collectInline(el, css, null, width, tokens, state, ctx);
      continue;
    }
    flush();
    // A block: its top margin collapses with the one above it; a cell's first block has none, as in IE.
    const top =
      started || pending > 0
        ? Math.max(pending, c.marginTop)
        : cell
          ? 0
          : c.marginTop;
    cy += top;
    pending = 0;
    if (c.clear !== "none") cy = Math.max(cy, ctx.floats.clearY(c.clear));
    const ml = c.marginLeft;
    const mr = c.marginRight;
    // A block that holds its floats (a table, one with a width, ...) goes beside the floats there, or under them if it doesn't fit.
    let fx = x;
    let fw = width;
    if (holdsFloats(c)) {
      const need = c.display === "table" ? 0 : (specWidth(c, width) ?? 0);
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
    const name =
      attr(el, "id") ?? (el.tagName === "a" ? attr(el, "name") : null);
    if (
      name !== null &&
      ctx.anchors !== null &&
      out !== null &&
      !ctx.anchors.has(name)
    )
      ctx.anchors.set(name, cy);
    const avail = Math.max(0, fw - ml - mr);
    let bx = fx + ml;
    // Where it'd be without centering: how wide the content is doesn't count the room auto margins take.
    const leftX = bx;
    let bw = avail;
    let spec: number | null = null;
    // A picture or control made a block: its own box, on a line of its own.
    const replaced = REPLACED.has(el.tagName)
      ? replacedAtom(el, c, avail, ctx)
      : null;
    if (c.display !== "table") {
      spec = replaced !== null ? replaced.w : specWidth(c, width);
      bw = Math.round(spec ?? clampWidth(c, avail, width));
      // Auto margins center it (or put it right); so does text-align in IE.
      const over = Math.max(0, avail - bw);
      if (c.autoLeft && c.autoRight) bx += Math.floor(over / 2);
      else if (c.autoLeft) bx += over;
      else if (!c.autoRight && css.align === "center")
        bx += Math.floor(over / 2);
      else if (!c.autoRight && css.align === "right") bx += over;
    }
    const rel =
      out !== null && c.position === "relative" ? mark(out, ctx) : null;
    let r: Box;
    if (replaced !== null) {
      if (out !== null && c.visible) replaced.draw(Math.round(bx), cy, out);
      r = { height: replaced.h, used: replaced.w, trailing: 0 };
    } else r = layoutBlock(el, c, Math.round(bx), cy, bw, out, ctx, list);
    if (rel !== null && out !== null)
      shiftFrom(out, ctx, rel, relX(c, width), relY(c));
    cy += r.height;
    used = Math.max(used, leftX - x + (spec !== null ? bw : r.used) + mr);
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
    for (let v = k; v > 0; v = Math.floor((v - 1) / 26))
      s = String.fromCharCode(97 + ((v - 1) % 26)) + s;
    return s;
  };
  const roman = (k: number) => {
    const t: [number, string][] = [
      [1000, "m"],
      [900, "cm"],
      [500, "d"],
      [400, "cd"],
      [100, "c"],
      [90, "xc"],
      [50, "l"],
      [40, "xl"],
      [10, "x"],
      [9, "ix"],
      [5, "v"],
      [4, "iv"],
      [1, "i"],
    ];
    let s = "";
    let v = k;
    for (const [a, r] of t)
      while (v >= a) {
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
function layoutBlock(
  el: Element,
  css: Css,
  x: number,
  y: number,
  width: number,
  out: Item[] | null,
  ctx: Ctx,
  list: { n: number } | null,
): Box {
  const tag = el.tagName;
  if (css.display === "table")
    return layoutTable(el, css, x, y, width, out, ctx);
  if (tag === "hr") {
    const size = Math.max(1, lengthAttr(el, "size", 0) ?? 2);
    const w = Math.min(width, lengthAttr(el, "width", width) ?? width);
    const align = (attr(el, "align") ?? "center").toLowerCase();
    const hx =
      x +
      (align === "left"
        ? 0
        : align === "right"
          ? width - w
          : Math.floor((width - w) / 2));
    if (out !== null && css.visible) {
      const color = parseColor(attr(el, "color"));
      if (attr(el, "noshade") !== null || color !== null)
        out.push({ t: "rect", x: hx, y, w, h: size, color: color ?? 0x808080 });
      else {
        // Etched: gray at the top and left, white at the bottom and right.
        out.push(
          { t: "rect", x: hx, y, w, h: 1, color: 0x808080 },
          { t: "rect", x: hx, y, w: 1, h: size, color: 0x808080 },
        );
        out.push(
          { t: "rect", x: hx, y: y + size - 1, w, h: 1, color: 0xffffff },
          {
            t: "rect",
            x: hx + w - 1,
            y: y + 1,
            w: 1,
            h: size - 1,
            color: 0xffffff,
          },
        );
      }
    }
    return { height: size, used: w, trailing: 0 };
  }
  // A background and border go under what is in it: their places in the list are kept until its height is known.
  const boxAt = out !== null ? out.length : -1;
  const moved =
    out !== null && css.translate.length > 0 ? mark(out, ctx) : null;
  if (out !== null && css.visible) {
    pushBox(out, el, x, y, width, 0, ctx);
    pushBackground(out, css, x, y, width, 0, ctx, el !== ctx.canvas);
    pushBorder(out, css, x, y, width, 0);
  }
  const contentAt = out !== null ? out.length : -1;
  const hasBg = out !== null && css.background !== null;
  // A positioned block is the containing block of the absolutely positioned boxes in it.
  const positioned = out !== null && css.position !== "static";
  const outerAbs = ctx.abs;
  if (positioned) ctx.abs = { boxes: [] };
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
  if (tag === "ol" || tag === "ul" || tag === "menu" || tag === "dir")
    ownList = { n: Number(attr(el, "start") ?? "1") - 1 || 0 };
  let r: Box;
  if (css.display === "list-item") {
    const n = list === null ? 1 : ++list.n;
    const value = attr(el, "value");
    if (value !== null && list !== null && !Number.isNaN(Number(value)))
      list.n = Number(value);
    const saved = ctx.baseline;
    ctx.baseline = null;
    r = layoutChildren(kids(el, css, ctx), css, ix, iy, iw, out, ctx, null);
    const base =
      ctx.baseline ?? iy + metrics(fontOf(css), sizeOf(css, ctx)).baseline;
    ctx.baseline = saved ?? (ctx.baseline === null ? null : base);
    if (out !== null && css.listStyle !== "none" && css.visible) {
      const size = sizeOf(css, ctx);
      const f = fontOf(css);
      const m = metrics(f, size);
      if (
        css.listStyle === "disc" ||
        css.listStyle === "circle" ||
        css.listStyle === "square"
      ) {
        const d = Math.max(4, Math.round(size / 3));
        out.push({
          t: "bullet",
          kind: css.listStyle,
          x: ix - 11 - d,
          y: base - Math.round(m.baseline * 0.35) - Math.ceil(d / 2),
          w: d,
          h: d,
          color: css.color,
        });
      } else {
        const text = marker(css.listStyle, list === null ? n : list.n);
        const w = measure(text, f, size);
        out.push({
          t: "text",
          x: ix - 6 - w,
          y: base - m.baseline,
          w,
          h: m.lineHeight,
          base: m.baseline,
          text,
          font: f,
          size,
          color: css.color,
          underline: false,
          strike: false,
        });
      }
    }
    if (r.height === 0)
      r = { ...r, height: metrics(fontOf(css), sizeOf(css, ctx)).lineHeight };
  } else if (css.flex) {
    // Its content box's height, if CSS gives it one (a column's room).
    const ih =
      css.height === null || css.height.pct
        ? null
        : Math.max(
            0,
            Math.round(
              css.contentBox ? css.height.v : css.height.v - bt - pt - pb - bb,
            ),
          );
    // And the least it is (min-height), which a single line fills too.
    const least =
      css.minHeight === null || css.minHeight.pct
        ? 0
        : Math.max(
            0,
            Math.round(
              css.contentBox
                ? css.minHeight.v
                : css.minHeight.v - bt - pt - pb - bb,
            ),
          );
    r = layoutFlex(kids(el, css, ctx), css, ix, iy, iw, ih, out, ctx, least);
  } else if (css.grid) {
    const ih =
      css.height === null || css.height.pct
        ? null
        : Math.max(
            0,
            Math.round(
              css.contentBox ? css.height.v : css.height.v - bt - pt - pb - bb,
            ),
          );
    r = layoutGrid(kids(el, css, ctx), css, ix, iy, iw, ih, out, ctx);
  } else
    r = layoutChildren(kids(el, css, ctx), css, ix, iy, iw, out, ctx, ownList);
  let h = r.height;
  let trailing = r.trailing;
  if (own || pb > 0 || bb > 0) {
    // The last margin is inside: padding or a border closes it in.
    h += trailing;
    trailing = 0;
  } else if (hasBg) trailing = 0;
  if (own) {
    h = Math.max(h, ctx.floats.clearY("both") - iy);
    ctx.floats = outer;
  }
  let total = bt + pt + h + pb + bb;
  // A height is only the least it is, as in IE 5.5.
  const given = (l: Len) =>
    Math.round(css.contentBox ? l.v + bt + pt + pb + bb : l.v);
  // One that clips is as tall as it says, and what's below that is cut off.
  if (css.clips && css.height !== null && !css.height.pct)
    total = given(css.height);
  else if (css.height !== null && !css.height.pct)
    total = Math.max(total, given(css.height));
  if (css.minHeight !== null && !css.minHeight.pct)
    total = Math.max(total, given(css.minHeight));
  if (out !== null) {
    for (let k = boxAt; k < contentAt; k++) out[k].h = total;
    const pad: Clip = {
      x: x + bl,
      y: y + bt,
      w: Math.max(0, width - bl - br),
      h: Math.max(0, total - bt - bb),
    };
    if (positioned) {
      const cb = ctx.abs;
      ctx.abs = outerAbs;
      placeAbs(cb, pad.x, pad.y, pad.w, pad.h, out, ctx);
    }
    if (css.clips) clipItems(out, contentAt, pad);
    // transform: translate() moves what it drew, by lengths or shares of its own size.
    if (moved !== null) {
      let dx = 0;
      let dy = 0;
      for (const [tx, ty] of css.translate) {
        dx += lenPx(tx, width) as number;
        dy += lenPx(ty, total) as number;
      }
      shiftFrom(out, ctx, moved, Math.round(dx), Math.round(dy));
    }
  }
  return { height: total, used: bl + pl + r.used + pr + br, trailing };
}

// ---- Widths ----

const REPLACED = new Set([
  "img",
  "iframe",
  "canvas",
  "input",
  "select",
  "textarea",
  "button",
]);

/** Whether a box keeps its floats in it, and keeps out of the floats beside it: floats, tables, cells, inline blocks, overflow other than visible, and (IE's "layout") a width or height. */
function holdsFloats(css: Css): boolean {
  return (
    css.float !== "none" ||
    outOfFlow(css) ||
    css.overflow ||
    css.flex ||
    css.grid ||
    css.display === "table" ||
    css.display === "cell" ||
    css.display === "inline-block" ||
    css.width !== null ||
    css.height !== null
  );
}

/** Padding and border across. */
function chromeX(css: Css): number {
  const b = borderOf(css);
  return b[1] + b[3] + css.padding[1] + css.padding[3];
}

/** A width CSS gave, as the border box's. */
const borderBox = (css: Css, v: number) =>
  css.contentBox ? v + chromeX(css) : v;

/** Border box width `w` within min-width and max-width (`cb`: the containing block's width). */
function clampWidth(css: Css, w: number, cb: number): number {
  const max = lenPx(css.maxWidth, cb);
  if (max !== null) w = Math.min(w, borderBox(css, max));
  const min = lenPx(css.minWidth, cb);
  if (min !== null) w = Math.max(w, borderBox(css, min));
  return Math.max(w, chromeX(css));
}

/** How many intrinsic() measurements are under way: while one is, a percentage width is auto (it's of a width that isn't known yet). */
let measuring = 0;

/** The border box's width CSS gives (null: auto). */
function specWidth(css: Css, cb: number): number | null {
  if (measuring > 0 && css.width !== null && css.width.pct) return null;
  const w = lenPx(css.width, cb);
  return w === null ? null : Math.round(clampWidth(css, borderBox(css, w), cb));
}

/** How narrow element `el`'s border box gets, and how wide it wants to be. */
function intrinsic(
  el: Element,
  css: Css,
  ctx: Ctx,
): { min: number; max: number } {
  let v = ctx.intrinsic.get(el);
  if (v === undefined) {
    count("intrinsic widths");
    const saved = ctx.baseline;
    measuring++;
    let min: number;
    let max: number;
    try {
      min = layoutBlock(el, css, 0, 0, 0, null, ctx, null).used;
      max = layoutBlock(el, css, 0, 0, BIG, null, ctx, null).used;
    } finally {
      measuring--;
    }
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
    const a = replacedAtom(el, css, avail, ctx);
    return relative(
      {
        w: a.w + ml + mr,
        h: a.h + mt + mb,
        draw: (x, y, out) => css.visible && a.draw(x + ml, y + mt, out),
      },
      css,
      avail,
      ctx,
    );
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
      w = Math.round(
        clampWidth(css, Math.min(Math.max(min, room), max), avail),
      );
    }
    h = layoutBlock(el, css, 0, 0, w, null, ctx, null).height;
  }
  ctx.baseline = saved;
  return relative(
    {
      w: w + ml + mr,
      h: h + mt + mb,
      draw: (x, y, out) => {
        const keep = ctx.baseline;
        if (css.display === "table")
          layoutTable(el, css, x + ml, y + mt, w, out, ctx);
        else layoutBlock(el, css, x + ml, y + mt, w, out, ctx, null);
        ctx.baseline = keep;
      },
    },
    css,
    avail,
    ctx,
  );
}

/** Box `a` drawn where relative positioning (`css`'s, in a containing block `cb` wide) moves it. */
function relative(a: Atom, css: Css, cb: number, ctx: Ctx): Atom {
  if (css.position !== "relative") return a;
  const dx = relX(css, cb);
  const dy = relY(css);
  if (dx === 0 && dy === 0) return a;
  return {
    ...a,
    draw: (x, y, out) => {
      const m = mark(out, ctx);
      a.draw(x, y, out);
      shiftFrom(out, ctx, m, dx, dy);
    },
  };
}

// ---- Flex ----

/** A flex item: an element, or a run of text in the container (an anonymous one). */
type FlexItem = {
  css: Css;
  el: Element | null;
  /** Its narrowest and widest border box (min-content, max-content). */
  min: number;
  max: number;
  /** Its border box's height at width `w`. */
  height: (w: number) => number;
  /** Lays it out at (x, y), `w` wide, and `h` tall if it's stretched (null: as tall as it is). */
  draw: (
    x: number,
    y: number,
    w: number,
    h: number | null,
    out: Item[],
  ) => void;
  /** A picture or a control: its size is its own. */
  fixed: boolean;
};

/** `f` run with floats of its own (a flex item holds its floats), and the baseline as it was. */
function apart<T>(ctx: Ctx, f: () => T): T {
  const floats = ctx.floats;
  const baseline = ctx.baseline;
  ctx.floats = new Floats();
  try {
    return f();
  } finally {
    ctx.floats = floats;
    ctx.baseline = baseline;
  }
}

/** The flex items of a container's `nodes` (in `css`), in their order; positioned ones are queued where the container starts. */
function flexItems(
  nodes: ChildNode[],
  css: Css,
  x: number,
  y: number,
  width: number,
  out: Item[] | null,
  ctx: Ctx,
): FlexItem[] {
  const items: { item: FlexItem; order: number }[] = [];
  let text: ChildNode[] = [];
  const flushText = () => {
    if (
      text.every(
        (n) =>
          !/[^ \t\n\r\f]/.test((n as DefaultTreeAdapterTypes.TextNode).value),
      )
    ) {
      text = [];
      return;
    }
    const run = text;
    text = [];
    const anon: Css = { ...css, ...boxDefaults(), display: "block" };
    const at = (w: number, o: Item[] | null, ax = 0, ay = 0) =>
      apart(ctx, () => layoutChildren(run, anon, ax, ay, w, o, ctx));
    items.push({
      order: 0,
      item: {
        css: anon,
        el: null,
        min: at(0, null).used,
        max: at(BIG, null).used,
        height: (w) => at(w, null).height,
        draw: (dx, dy, w, _h, o) => void at(w, o, dx, dy),
        fixed: false,
      },
    });
  };
  for (const node of nodes) {
    if (!("tagName" in node)) {
      if (node.nodeName === "#text") text.push(node);
      continue;
    }
    const el = node as Element;
    const c = styleOf(el, css, ctx);
    if (c.display === "none") continue;
    if (outOfFlow(c)) {
      if (out !== null) queueAbs(ctx, el, c, x, y);
      continue;
    }
    flushText();
    const rel =
      (draw: (dx: number, dy: number, o: Item[]) => void) =>
      (dx: number, dy: number, o: Item[]) => {
        const name = attr(el, "id");
        if (name !== null && ctx.anchors !== null && !ctx.anchors.has(name))
          ctx.anchors.set(name, dy);
        const m = c.position === "relative" ? mark(o, ctx) : null;
        draw(dx, dy, o);
        if (m !== null) shiftFrom(o, ctx, m, relX(c, width), relY(c));
      };
    let item: FlexItem;
    if (REPLACED.has(el.tagName)) {
      const a = replacedAtom(el, c, width, ctx);
      const draw = rel((dx, dy, o) => {
        if (c.visible) a.draw(dx, dy, o);
      });
      item = {
        css: c,
        el,
        min: a.w,
        max: a.w,
        height: () => a.h,
        draw: (dx, dy, _w, _h, o) => draw(dx, dy, o),
        fixed: true,
      };
    } else if (c.display === "table") {
      const at = (w: number, o: Item[] | null, ax = 0, ay = 0) =>
        apart(ctx, () => layoutTable(el, c, ax, ay, w, o, ctx));
      const draw = (w: number) => rel((dx, dy, o) => void at(w, o, dx, dy));
      item = {
        css: c,
        el,
        min: at(0, null).used,
        max: at(BIG, null).used,
        height: (w) => at(w, null).height,
        draw: (dx, dy, w, _h, o) => draw(w)(dx, dy, o),
        fixed: false,
      };
    } else {
      const { min, max } = apart(ctx, () => intrinsic(el, c, ctx));
      const at = (w: number, cc: Css, o: Item[] | null, ax = 0, ay = 0) =>
        apart(ctx, () => layoutBlock(el, cc, ax, ay, w, o, ctx, null));
      item = {
        css: c,
        el,
        min,
        max,
        height: (w) => at(w, c, null).height,
        draw: (dx, dy, w, h, o) =>
          // Stretched: as tall as that (a height of its own, border box).
          rel(
            (ex, ey, oo) =>
              void at(
                w,
                h === null
                  ? c
                  : {
                      ...c,
                      height: { v: h, pct: false },
                      minHeight: null,
                      contentBox: false,
                    },
                oo,
                ex,
                ey,
              ),
          )(dx, dy, o),
        fixed: false,
      };
    }
    items.push({ item, order: c.order });
  }
  flushText();
  // By order, and as they were where that's the same.
  return items
    .map((v, i) => ({ ...v, i }))
    .sort((a, b) => a.order - b.order || a.i - b.i)
    .map((v) => v.item);
}

/** Where an item goes across its line: start, end, center or stretch. */
function crossAlign(
  container: Css,
  c: Css,
): "start" | "end" | "center" | "stretch" {
  const a = c.alignSelf === "auto" ? container.alignItems : c.alignSelf;
  if (a === "center") return "center";
  if (a === "end" || a === "flex-end" || a === "self-end") return "end";
  if (a === "stretch" || a === "normal") return "stretch";
  return "start";
}

/**
 * Lays out a flex container's `nodes` in its content box at (x, y), `width`
 * wide (and `innerH` tall, if CSS says): the items in lines along its
 * direction, each line's free space given to the items that grow, or taken
 * from those that shrink (within their min and max sizes), the rest spread
 * by justify-content and auto margins; across, aligned or stretched.
 * Lines go one after another (align-content isn't done); baseline alignment
 * is the start's.
 */
function layoutFlex(
  nodes: ChildNode[],
  css: Css,
  x: number,
  y: number,
  width: number,
  innerH: number | null,
  out: Item[] | null,
  ctx: Ctx,
  least = 0,
): Box {
  count("flex containers");
  const items = flexItems(nodes, css, x, y, width, out, ctx);
  if (items.length === 0)
    return { height: Math.max(innerH ?? 0, least), used: 0, trailing: 0 };
  const row = css.flexDir === "row" || css.flexDir === "row-reverse";
  const reverse = css.flexDir.endsWith("reverse");
  const colGap = Math.round(lenPx(css.colGap, width) as number);
  const rowGap = Math.round(lenPx(css.rowGap, innerH ?? 0) as number);
  const mainGap = row ? colGap : rowGap;
  const crossGap = row ? rowGap : colGap;
  // Each item's margins along and across, its width when it's in a column, and its flex base size, hypothetical size and limits along.
  type Sized = {
    it: FlexItem;
    m0: number;
    m1: number;
    c0: number;
    c1: number;
    cw: number;
    own: number;
    base: number;
    hypo: number;
    lo: number;
    hi: number;
    size: number;
    frozen: boolean;
  };
  const sized: Sized[] = items.map((it) => {
    const c = it.css;
    const [m0, m1, c0, c1] = row
      ? [c.marginLeft, c.marginRight, c.marginTop, c.marginBottom]
      : [c.marginTop, c.marginBottom, c.marginLeft, c.marginRight];
    let cw = 0;
    let own = 0;
    let base: number;
    let lo: number;
    let hi = Infinity;
    if (row) {
      // Percentages are of the container's width, which isn't known while it's measured.
      const pctOk = (l: Len | null) => l !== null && !(measuring > 0 && l.pct);
      const basis = pctOk(c.basis) ? lenPx(c.basis, width) : null;
      const w = pctOk(c.width) ? lenPx(c.width, width) : null;
      base = it.fixed
        ? it.max
        : basis !== null
          ? borderBox(c, basis)
          : w !== null
            ? borderBox(c, w)
            : it.max;
      const minW = lenPx(c.minWidth, width);
      // A min-width of auto: no narrower than its content (or than the width it's given), unless it clips.
      lo =
        minW !== null
          ? borderBox(c, minW)
          : c.overflow
            ? 0
            : it.fixed
              ? it.max
              : Math.min(it.min, w !== null ? borderBox(c, w) : Infinity);
      const maxW = lenPx(c.maxWidth, width);
      if (maxW !== null) hi = borderBox(c, maxW);
      lo = Math.max(lo, chromeX(c));
    } else {
      const room = Math.max(0, width - c.marginLeft - c.marginRight);
      const spec = it.fixed ? it.max : specWidth(c, width);
      // Stretched across, unless it has a width or an auto margin there.
      cw =
        spec ??
        (crossAlign(css, c) === "stretch" && !c.autoLeft && !c.autoRight
          ? room
          : Math.round(
              clampWidth(c, Math.min(Math.max(it.min, room), it.max), width),
            ));
      const content = it.height(cw);
      own = content;
      const basis =
        c.basis === null
          ? null
          : c.basis.pct
            ? innerH === null
              ? null
              : lenPx(c.basis, innerH)
            : c.basis.v;
      base = basis ?? content;
      lo =
        c.minHeight !== null && !c.minHeight.pct
          ? c.minHeight.v
          : c.overflow || c.height !== null
            ? 0
            : content;
    }
    const hypo = Math.max(lo, Math.min(hi, base));
    return {
      it,
      m0,
      m1,
      c0,
      c1,
      cw,
      own,
      base,
      hypo,
      lo,
      hi,
      size: hypo,
      frozen: false,
    };
  });
  // Lines: one, or broken where the next item wouldn't fit.
  const mainRoom = row ? width : innerH;
  const lines: Sized[][] = [];
  if (!css.flexWrap || mainRoom === null) lines.push(sized);
  else {
    let line: Sized[] = [];
    let used = 0;
    for (const s of sized) {
      const outer = s.hypo + s.m0 + s.m1;
      if (line.length > 0 && used + mainGap + outer > mainRoom) {
        lines.push(line);
        line = [];
        used = 0;
      }
      used += (line.length > 0 ? mainGap : 0) + outer;
      line.push(s);
    }
    lines.push(line);
  }
  // Each line's sizes along it: the free space given out by flex-grow, or taken by flex-shrink (weighted by size), within the limits.
  let contentUsed = 0;
  for (const line of lines) {
    const gaps = mainGap * (line.length - 1);
    const margins = line.reduce((t, s) => t + s.m0 + s.m1, 0);
    const hypoSum = line.reduce((t, s) => t + s.hypo, 0);
    const room = mainRoom ?? hypoSum + margins + gaps;
    const growing = hypoSum + margins + gaps < room;
    for (const s of line) {
      const factor = growing ? s.it.css.grow : s.it.css.shrink;
      s.frozen = factor === 0 || (growing ? s.base > s.hypo : s.base < s.hypo);
      s.size = s.frozen ? s.hypo : s.base;
    }
    const initialFree =
      room -
      gaps -
      margins -
      line.reduce((t, s) => t + (s.frozen ? s.hypo : s.base), 0);
    for (let round = 0; round < 10 && line.some((s) => !s.frozen); round++) {
      const open = line.filter((s) => !s.frozen);
      let free =
        room -
        gaps -
        margins -
        line.reduce((t, s) => t + (s.frozen ? s.size : s.base), 0);
      const sumGrow = open.reduce((t, s) => t + s.it.css.grow, 0);
      if (growing && sumGrow < 1) free = Math.min(free, initialFree * sumGrow);
      if (growing)
        for (const s of open)
          s.size =
            s.base + (sumGrow > 0 ? (free * s.it.css.grow) / sumGrow : 0);
      else {
        const sumScaled = open.reduce(
          (t, s) => t + s.it.css.shrink * s.base,
          0,
        );
        for (const s of open)
          s.size =
            s.base +
            (sumScaled > 0 ? (free * s.it.css.shrink * s.base) / sumScaled : 0);
      }
      // Clamped to their limits; then those that went past them are frozen, and the rest shares again.
      let violation = 0;
      const clamped = open.map((s) => {
        const v = Math.max(s.lo, Math.min(s.hi, s.size));
        violation += v - s.size;
        return v;
      });
      open.forEach((s, k) => {
        const over = clamped[k] - s.size;
        s.size = clamped[k];
        if (
          violation === 0 ||
          (violation > 0 && over > 0) ||
          (violation < 0 && over < 0)
        )
          s.frozen = true;
      });
    }
    for (const s of line) s.size = Math.max(0, Math.round(s.size));
    contentUsed = Math.max(
      contentUsed,
      line.reduce((t, s) => t + Math.min(s.size, s.hypo) + s.m0 + s.m1, 0) +
        gaps,
    );
  }
  // Across: each item's size (its height in a row, at its width), and each line's (the tallest; a single line is the container's own, if it has one).
  const crossOf = new Map<Sized, number>();
  const cross = (s: Sized) => {
    let v = crossOf.get(s);
    if (v === undefined) {
      v = row ? s.it.height(s.size) : s.cw;
      crossOf.set(s, v);
    }
    return v;
  };
  const lineCross = lines.map((line, k) => {
    if (lines.length === 1 && !css.flexWrap) {
      const own = row ? innerH : width;
      if (own !== null) return own;
    }
    if (!row && lines.length === 1) return width;
    const tallest = line.reduce(
      (t, s) => Math.max(t, cross(s) + s.c0 + s.c1),
      0,
    );
    // A single line of a row without a height is as tall as its tallest item, but no less than the container's min-height.
    return row && lines.length === 1 && !css.flexWrap
      ? Math.max(tallest, least)
      : (void k, tallest);
  });
  // Place them.
  let lc = 0;
  lines.forEach((line, k) => {
    const lineSize = lineCross[k];
    const room =
      mainRoom ??
      line.reduce((t, s) => t + s.size + s.m0 + s.m1, 0) +
        mainGap * (line.length - 1);
    let free =
      room -
      line.reduce((t, s) => t + s.size + s.m0 + s.m1, 0) -
      mainGap * (line.length - 1);
    // Auto margins (a row's left and right) take the free space first.
    const autos = row
      ? line.reduce(
          (t, s) =>
            t + (s.it.css.autoLeft ? 1 : 0) + (s.it.css.autoRight ? 1 : 0),
          0,
        )
      : 0;
    const autoEach = autos > 0 && free > 0 ? free / autos : 0;
    if (autoEach > 0) free = 0;
    const n = line.length;
    let start = 0;
    let between = 0;
    switch (css.justify) {
      case "flex-end":
      case "end":
        start = free;
        break;
      case "right":
        start = reverse ? 0 : free;
        break;
      case "center":
        start = free / 2;
        break;
      case "space-between":
        between = free > 0 && n > 1 ? free / (n - 1) : 0;
        break;
      case "space-around":
        if (free > 0) {
          between = free / n;
          start = between / 2;
        } else start = free / 2;
        break;
      case "space-evenly":
        if (free > 0) {
          between = free / (n + 1);
          start = between;
        } else start = free / 2;
        break;
    }
    let pos = start;
    for (const s of line) {
      const c = s.it.css;
      pos += s.m0 + (row && c.autoLeft ? autoEach : 0);
      // Along: from the start, or from the end for a reversed direction.
      const along = Math.round(reverse ? room - pos - s.size : pos);
      pos +=
        s.size + s.m1 + (row && c.autoRight ? autoEach : 0) + mainGap + between;
      // Across: aligned in the line, or stretched to it.
      const align = crossAlign(css, c);
      const natural = cross(s);
      const stretch =
        align === "stretch" && !s.it.fixed && (row ? c.height === null : false);
      const size = stretch ? Math.max(0, lineSize - s.c0 - s.c1) : natural;
      const spare = lineSize - s.c0 - s.c1 - size;
      // A column's items' auto margins (left and right) put them across before alignment does.
      const autoAcross = !row && (c.autoLeft || c.autoRight);
      const off = autoAcross
        ? c.autoLeft && c.autoRight
          ? spare / 2
          : c.autoLeft
            ? spare
            : 0
        : align === "center"
          ? spare / 2
          : align === "end"
            ? spare
            : 0;
      const across = Math.round(lc + s.c0 + off);
      if (out !== null) {
        if (row)
          s.it.draw(x + along, y + across, s.size, stretch ? size : null, out);
        else
          s.it.draw(
            x + across,
            y + along,
            s.cw,
            s.size !== s.own ? s.size : null,
            out,
          );
      }
    }
    lc += lineSize + crossGap;
  });
  const crossTotal =
    lineCross.reduce((t, v) => t + v, 0) + crossGap * (lines.length - 1);
  if (row)
    return {
      height: Math.max(innerH ?? 0, crossTotal),
      used: contentUsed,
      trailing: 0,
    };
  // A column: as tall as what's in it (or as it says), as wide as its widest item's natural width.
  const tall =
    innerH ??
    Math.max(
      least,
      lines.reduce(
        (t, line) =>
          Math.max(
            t,
            line.reduce((u, s) => u + s.size + s.m0 + s.m1, 0) +
              mainGap * (line.length - 1),
          ),
        0,
      ),
    );
  const wide = sized.reduce(
    (t, s) =>
      Math.max(
        t,
        (s.it.fixed
          ? s.it.max
          : (specWidth(s.it.css, width) ??
            Math.min(s.it.max, Math.max(s.it.min, width - s.c0 - s.c1)))) +
          s.c0 +
          s.c1,
      ),
    0,
  );
  return { height: tall, used: wide, trailing: 0 };
}

// ---- Grid ----

/** One end of a track's size: pixels, a share of the free space, or what's in it decides (auto, min-content, max-content). */
type TrackEnd =
  | { k: "px"; v: number }
  | { k: "fr"; v: number }
  | { k: "auto" }
  | { k: "min" }
  | { k: "max" };
/** A track: the least and the most it is (minmax()). */
type Track = { lo: TrackEnd; hi: TrackEnd };

const AUTO_TRACK: Track = { lo: { k: "auto" }, hi: { k: "auto" } };

/** Words of a value, not split inside parentheses. */
function topWords(v: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of v) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (depth === 0 && /\s/.test(ch)) {
      if (cur !== "") out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur !== "") out.push(cur);
  return out;
}

/** A track size's one end (`of`: what a percentage is of; null: not known, then auto). */
function trackEnd(t: string, of: number | null, em: number): TrackEnd | null {
  if (t === "auto") return { k: "auto" };
  if (t === "min-content") return { k: "min" };
  if (t === "max-content") return { k: "max" };
  const fr = /^([0-9]*\.?[0-9]+)fr$/.exec(t);
  if (fr !== null) return { k: "fr", v: Number(fr[1]) };
  if (t.includes("%") && (of === null || measuring > 0)) return { k: "auto" };
  const v = parseLength(t, em, of ?? 0);
  return v === null ? null : { k: "px", v: Math.max(0, v) };
}

/** grid-template-columns' or -rows' tracks (line names left out); repeat(auto-fill or auto-fit, ...) as many times as fit in `of` with `gap` between. */
function parseTracks(
  value: string | null,
  of: number | null,
  em: number,
  gap: number,
): Track[] {
  if (value === null) return [];
  const out: Track[] = [];
  const one = (w: string): Track[] => {
    const mm = /^minmax\((.*),(.*)\)$/.exec(w);
    if (mm !== null) {
      const lo = trackEnd(mm[1].trim(), of, em);
      const hi = trackEnd(mm[2].trim(), of, em);
      if (lo === null || hi === null) return [];
      return [{ lo: lo.k === "fr" ? { k: "auto" } : lo, hi }];
    }
    const fc = /^fit-content\((.*)\)$/.exec(w);
    if (fc !== null) return [{ lo: { k: "auto" }, hi: { k: "max" } }];
    const e = trackEnd(w, of, em);
    if (e === null) return [];
    return [e.k === "fr" ? { lo: { k: "auto" }, hi: e } : { lo: e, hi: e }];
  };
  for (const w of topWords(value.replace(/\[[^\]]*\]/g, " "))) {
    const rep = /^repeat\(\s*([^,]+),(.*)\)$/.exec(w);
    if (rep === null) {
      out.push(...one(w));
      continue;
    }
    const list = topWords(rep[2].trim()).flatMap(one);
    if (list.length === 0) continue;
    let n = parseInt(rep[1], 10);
    if (rep[1].trim() === "auto-fill" || rep[1].trim() === "auto-fit") {
      // As many as fit: each track as its fixed size (its most, else its least).
      const each =
        list.reduce(
          (t, k) =>
            t + (k.hi.k === "px" ? k.hi.v : k.lo.k === "px" ? k.lo.v : 0),
          0,
        ) +
        gap * list.length;
      n =
        of === null || each <= 0
          ? 1
          : Math.max(1, Math.floor((of + gap) / each));
    }
    if (!(n > 0)) continue;
    for (let k = 0; k < Math.min(n, 1000); k++) out.push(...list);
  }
  return out;
}

/** One end of an item's place along an axis: auto, a span, a line (1-based; negative from the end) or a name. */
type GridLine =
  | { k: "auto" }
  | { k: "span"; n: number }
  | { k: "line"; n: number }
  | { k: "name"; name: string };

function gridLine(v: string): GridLine {
  const t = v.trim();
  const lower = t.toLowerCase();
  if (lower === "auto" || t === "") return { k: "auto" };
  const span = /^span\s+(\d+)$/.exec(lower) ?? /^(\d+)\s+span$/.exec(lower);
  if (span !== null)
    return { k: "span", n: Math.max(1, parseInt(span[1], 10)) };
  if (lower.startsWith("span")) return { k: "span", n: 1 };
  const n = parseInt(t, 10);
  if (/^-?\d+$/.test(t) && n !== 0) return { k: "line", n };
  return { k: "name", name: t.split(/\s+/)[0] };
}

/**
 * Lays out a grid container's `nodes` in its content box at (x, y), `width`
 * wide (`innerH` tall, if CSS says): its tracks as grid-template-columns
 * and -rows (and grid-template-areas) say, with implicit ones as
 * grid-auto-rows and -columns do; the items where they're put (lines,
 * spans, areas' names), the rest placed a row at a time in the first room
 * there is. Columns are sized by what's in them within their minmax(), fr
 * columns sharing what's left; rows by how tall what's in them is at the
 * columns' widths; items stretched in their areas or aligned. Columns
 * aren't filled first (grid-auto-flow: column is row) and dense isn't done.
 */
function layoutGrid(
  nodes: ChildNode[],
  css: Css,
  x: number,
  y: number,
  width: number,
  innerH: number | null,
  out: Item[] | null,
  ctx: Ctx,
): Box {
  count("grid containers");
  const items = flexItems(nodes, css, x, y, width, out, ctx);
  const em = css.size;
  const colGap = Math.round(lenPx(css.colGap, width) as number);
  const rowGap = Math.round(lenPx(css.rowGap, innerH ?? 0) as number);
  const areas = css.gridAreas;
  // The areas' names: where each is (0-based lines, end exclusive).
  const named = new Map<
    string,
    { r0: number; r1: number; c0: number; c1: number }
  >();
  if (areas !== null)
    areas.forEach((row, r) =>
      row.forEach((name, c) => {
        if (name === ".") return;
        const a = named.get(name);
        if (a === undefined)
          named.set(name, { r0: r, r1: r + 1, c0: c, c1: c + 1 });
        else {
          a.r0 = Math.min(a.r0, r);
          a.r1 = Math.max(a.r1, r + 1);
          a.c0 = Math.min(a.c0, c);
          a.c1 = Math.max(a.c1, c + 1);
        }
      }),
    );
  const colTracks = parseTracks(
    css.gridCols,
    measuring > 0 ? null : width,
    em,
    colGap,
  );
  const rowTracks = parseTracks(css.gridRows, innerH, em, rowGap);
  const explicitCols = Math.max(colTracks.length, areas?.[0]?.length ?? 0);
  const explicitRows = Math.max(rowTracks.length, areas?.length ?? 0);
  // Where along an axis: a start (0-based, null: to be placed) and a span.
  const resolve = (
    a: GridLine,
    b: GridLine,
    explicit: number,
    rows: boolean,
  ): { start: number | null; span: number } => {
    const line = (l: GridLine, end: boolean): number | null => {
      if (l.k === "line")
        return l.n > 0 ? l.n - 1 : Math.max(0, explicit + 1 + l.n);
      if (l.k !== "name") return null;
      const base = l.name.replace(/-(start|end)$/, "");
      const area = named.get(base);
      if (area === undefined) return null;
      const atEnd =
        l.name.endsWith("-end") || (end && !l.name.endsWith("-start"));
      return rows ? (atEnd ? area.r1 : area.r0) : atEnd ? area.c1 : area.c0;
    };
    const s = line(a, false);
    const e = line(b, true);
    if (s !== null && e !== null)
      return { start: Math.min(s, e), span: Math.max(1, Math.abs(e - s)) };
    if (s !== null) return { start: s, span: b.k === "span" ? b.n : 1 };
    if (e !== null) {
      const n = a.k === "span" ? a.n : 1;
      return { start: Math.max(0, e - n), span: n };
    }
    return {
      start: null,
      span: a.k === "span" ? a.n : b.k === "span" ? b.n : 1,
    };
  };
  type Placed = { it: FlexItem; r: number; c: number; rs: number; cs: number };
  const placing = items.map((it) => {
    const [rs, re, cs, ce] = it.css.gridPlace.map(gridLine);
    return {
      it,
      row: resolve(rs, re, explicitRows, true),
      col: resolve(cs, ce, explicitCols, false),
    };
  });
  let cols = explicitCols;
  for (const p of placing)
    cols = Math.max(cols, (p.col.start ?? 0) + p.col.span);
  cols = Math.max(cols, 1);
  // Taken cells, and the items placed: first those with both places given, then those with a row, then the rest.
  const taken = new Set<number>();
  const free = (r: number, c: number, rs: number, cs: number) => {
    if (c + cs > cols) return false;
    for (let i = r; i < r + rs; i++)
      for (let j = c; j < c + cs; j++)
        if (taken.has(i * 4096 + j)) return false;
    return true;
  };
  const take = (r: number, c: number, rs: number, cs: number) => {
    for (let i = r; i < r + rs; i++)
      for (let j = c; j < c + cs; j++) taken.add(i * 4096 + j);
  };
  const placed: Placed[] = [];
  for (const p of placing)
    if (p.row.start !== null && p.col.start !== null) {
      placed.push({
        it: p.it,
        r: p.row.start,
        c: p.col.start,
        rs: p.row.span,
        cs: p.col.span,
      });
      take(p.row.start, p.col.start, p.row.span, p.col.span);
    }
  for (const p of placing)
    if (p.row.start !== null && p.col.start === null) {
      let c = 0;
      while (
        !free(p.row.start, c, p.row.span, Math.min(p.col.span, cols)) &&
        c < cols
      )
        c++;
      if (c >= cols) c = 0;
      const cs = Math.min(p.col.span, cols);
      placed.push({ it: p.it, r: p.row.start, c, rs: p.row.span, cs });
      take(p.row.start, c, p.row.span, cs);
    }
  let curR = 0;
  let curC = 0;
  for (const p of placing) {
    if (p.row.start !== null) continue;
    const cs = Math.min(p.col.span, cols);
    let r = curR;
    let c = p.col.start ?? curC;
    if (p.col.start !== null && p.col.start < curC) r++;
    for (let guard = 0; guard < 100000; guard++) {
      if (free(r, c, p.row.span, cs)) break;
      if (p.col.start !== null) r++;
      else if (++c + cs > cols) {
        c = 0;
        r++;
      }
    }
    placed.push({ it: p.it, r, c, rs: p.row.span, cs });
    take(r, c, p.row.span, cs);
    curR = r;
    curC = c + cs;
  }
  let rows = explicitRows;
  for (const p of placed) rows = Math.max(rows, p.r + p.rs);
  // The tracks: explicit, then implicit ones as grid-auto-* say (repeating), else auto.
  const autoCols = parseTracks(css.gridAutoCols, null, em, 0);
  const autoRows = parseTracks(css.gridAutoRows, null, em, 0);
  const trackAt = (list: Track[], autos: Track[], i: number) =>
    list[i] ??
    (autos.length > 0 ? autos[(i - list.length) % autos.length] : AUTO_TRACK);
  // Sizes tracks along an axis from what's in them: `contrib` gives an item's least and most there (with its margins).
  const size = (
    n: number,
    list: Track[],
    autos: Track[],
    room: number | null,
    gap: number,
    span: (p: Placed) => [number, number],
    contrib: (p: Placed) => [number, number],
  ): { sizes: number[]; content: number } => {
    const tracks = Array.from({ length: n }, (_, i) => trackAt(list, autos, i));
    const base = tracks.map((t) => (t.lo.k === "px" ? t.lo.v : 0));
    const limit = tracks.map((t) => (t.hi.k === "px" ? t.hi.v : 0));
    const most = new Array<number>(n).fill(0);
    const sorted = [...placed].sort((a, b) => span(a)[1] - span(b)[1]);
    for (const p of sorted) {
      const [s0, sn] = span(p);
      const [lo, hi] = contrib(p);
      const idx = Array.from({ length: sn }, (_, k) => s0 + k).filter(
        (i) => i < n,
      );
      if (idx.length === 0) continue;
      const gaps = gap * (idx.length - 1);
      // Spread over the tracks it spans that size by content.
      const soft = idx.filter((i) => tracks[i].lo.k !== "px");
      const grow = (arr: number[], need: number, which: number[]) => {
        const have = idx.reduce((t, i) => t + arr[i], 0) + gaps;
        if (need > have && which.length > 0)
          for (const i of which) arr[i] += (need - have) / which.length;
      };
      if (sn === 1) {
        const t = tracks[idx[0]];
        if (t.lo.k === "auto" || t.lo.k === "min")
          base[idx[0]] = Math.max(base[idx[0]], lo);
        else if (t.lo.k === "max") base[idx[0]] = Math.max(base[idx[0]], hi);
        most[idx[0]] = Math.max(most[idx[0]], t.hi.k === "min" ? lo : hi);
      } else {
        grow(base, lo, soft);
        grow(
          most,
          hi,
          idx.filter((i) => tracks[i].hi.k !== "px"),
        );
      }
    }
    for (let i = 0; i < n; i++) {
      const hk = tracks[i].hi.k;
      if (hk !== "px")
        limit[i] = Math.max(base[i], hk === "fr" ? base[i] : most[i]);
      else limit[i] = Math.max(limit[i], base[i]);
    }
    const sizes = [...base];
    const total = (arr: number[]) =>
      arr.reduce((t, v) => t + v, 0) + gap * Math.max(0, n - 1);
    // What it takes without stretching: for content sizing.
    const content = total(
      tracks.map((t, i) =>
        t.hi.k === "fr" ? Math.max(base[i], most[i]) : limit[i],
      ),
    );
    if (room !== null) {
      // Grow the tracks that aren't fr toward their limits, sharing what's free.
      for (let round = 0; round < 10; round++) {
        const left = room - total(sizes);
        const open = tracks
          .map((t, i) => i)
          .filter((i) => tracks[i].hi.k !== "fr" && sizes[i] < limit[i]);
        if (left <= 0.5 || open.length === 0) break;
        const share = left / open.length;
        for (const i of open) sizes[i] = Math.min(limit[i], sizes[i] + share);
      }
      // Then the fr tracks share what's left, none less than its least.
      let frs = tracks.map((t, i) => i).filter((i) => tracks[i].hi.k === "fr");
      for (let round = 0; round < 10 && frs.length > 0; round++) {
        const fixed =
          sizes.reduce((t, v, i) => t + (frs.includes(i) ? 0 : v), 0) +
          gap * Math.max(0, n - 1);
        const sum = Math.max(
          1,
          frs.reduce((t, i) => t + (tracks[i].hi as { v: number }).v, 0),
        );
        const unit = Math.max(0, room - fixed) / sum;
        const under = frs.filter(
          (i) => base[i] > unit * (tracks[i].hi as { v: number }).v,
        );
        for (const i of frs)
          sizes[i] = Math.max(
            base[i],
            unit * (tracks[i].hi as { v: number }).v,
          );
        if (under.length === 0) break;
        frs = frs.filter((i) => !under.includes(i));
      }
    } else
      for (let i = 0; i < n; i++)
        sizes[i] =
          tracks[i].hi.k === "fr" ? Math.max(base[i], most[i]) : limit[i];
    return { sizes: sizes.map((v) => Math.max(0, Math.round(v))), content };
  };
  const ml = (p: Placed) => p.it.css.marginLeft + p.it.css.marginRight;
  const mv = (p: Placed) => p.it.css.marginTop + p.it.css.marginBottom;
  const spanned = (sizes: number[], s0: number, sn: number, gap: number) =>
    sizes.slice(s0, s0 + sn).reduce((t, v) => t + v, 0) +
    gap * (Math.min(sn, sizes.length - s0) - 1);
  const ownWidth = (p: Placed) =>
    p.it.fixed ? p.it.max : specWidth(p.it.css, width);
  const colSizes = size(
    cols,
    colTracks,
    autoCols,
    width >= BIG ? null : width,
    colGap,
    (p) => [p.c, p.cs],
    (p) => {
      const w = ownWidth(p);
      return w !== null
        ? [w + ml(p), w + ml(p)]
        : [p.it.min + ml(p), p.it.max + ml(p)];
    },
  );
  // Each item's width in its area: stretched, or as wide as it is.
  const widthIn = new Map<Placed, { w: number; stretch: boolean }>();
  for (const p of placed) {
    const area = Math.max(
      0,
      spanned(colSizes.sizes, p.c, p.cs, colGap) - ml(p),
    );
    const j =
      p.it.css.justifySelf === "auto" ? css.justifyItems : p.it.css.justifySelf;
    const own = ownWidth(p);
    const stretch =
      own === null &&
      (j === "stretch" || j === "normal" || j === "legacy") &&
      !p.it.css.autoLeft &&
      !p.it.css.autoRight;
    widthIn.set(p, {
      w:
        own ??
        (stretch
          ? area
          : Math.round(
              clampWidth(
                p.it.css,
                Math.min(Math.max(p.it.min, area), p.it.max),
                width,
              ),
            )),
      stretch,
    });
  }
  const heightOf = new Map<Placed, number>();
  for (const p of placed)
    heightOf.set(p, p.it.height((widthIn.get(p) as { w: number }).w));
  const rowSizes = size(
    rows,
    rowTracks,
    autoRows,
    innerH,
    rowGap,
    (p) => [p.r, p.rs],
    (p) => {
      const h = (heightOf.get(p) as number) + mv(p);
      return [h, h];
    },
  );
  const offsets = (sizes: number[], gap: number) => {
    const o: number[] = [];
    let t = 0;
    for (const v of sizes) {
      o.push(t);
      t += v + gap;
    }
    return o;
  };
  const cx = offsets(colSizes.sizes, colGap);
  const ry = offsets(rowSizes.sizes, rowGap);
  if (out !== null)
    for (const p of placed) {
      const c = p.it.css;
      const { w, stretch } = widthIn.get(p) as { w: number; stretch: boolean };
      const areaW = spanned(colSizes.sizes, p.c, p.cs, colGap);
      const areaH = spanned(rowSizes.sizes, p.r, p.rs, rowGap);
      const spareX = areaW - ml(p) - w;
      const j = c.justifySelf === "auto" ? css.justifyItems : c.justifySelf;
      const dx =
        c.autoLeft || c.autoRight
          ? c.autoLeft && c.autoRight
            ? spareX / 2
            : c.autoLeft
              ? spareX
              : 0
          : stretch
            ? 0
            : j === "center"
              ? spareX / 2
              : j === "end" ||
                  j === "right" ||
                  j === "flex-end" ||
                  j === "self-end"
                ? spareX
                : 0;
      const align = crossAlign(css, c);
      const own = heightOf.get(p) as number;
      const tall = align === "stretch" && !p.it.fixed && c.height === null;
      const h = tall ? Math.max(0, areaH - mv(p)) : own;
      const spareY = areaH - mv(p) - h;
      const dy = align === "center" ? spareY / 2 : align === "end" ? spareY : 0;
      p.it.draw(
        Math.round(x + cx[p.c] + c.marginLeft + dx),
        Math.round(y + ry[p.r] + c.marginTop + dy),
        w,
        tall && h !== own ? h : null,
        out,
      );
    }
  const tall =
    rowSizes.sizes.reduce((t, v) => t + v, 0) + rowGap * Math.max(0, rows - 1);
  return {
    height: Math.max(innerH ?? 0, tall),
    used: Math.min(colSizes.content, BIG),
    trailing: 0,
  };
}

/** Lays out `nodes` as a block that holds its floats (the page, a cell). */
function layoutFlow(
  nodes: ChildNode[],
  css: Css,
  x: number,
  y: number,
  width: number,
  out: Item[] | null,
  ctx: Ctx,
  cell = false,
): Box {
  const outer = ctx.floats;
  ctx.floats = new Floats();
  const r = layoutChildren(nodes, css, x, y, width, out, ctx, null, cell);
  const bottom = ctx.floats.clearY("both") - y;
  ctx.floats = outer;
  return bottom > r.height + r.trailing
    ? { height: bottom, used: r.used, trailing: 0 }
    : r;
}

// ---- Tables ----

/** `ins`: how far in from its edges its content is (border and padding), top, right, bottom, left. */
type Cell = {
  el: Element;
  css: Css;
  row: number;
  col: number;
  colspan: number;
  rowspan: number;
  min: number;
  max: number;
  fixed: number | null;
  pct: number | null;
  valign: string;
  ins: Sides<number>;
};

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
    r = layoutFlow(kids(el, css, ctx), css, 0, 0, width, null, ctx, true);
    ctx.links = links;
    ctx.baseline = saved;
    byWidth.set(width, r);
  }
  return r;
}

const BIG = 1 << 20;

function layoutTable(
  el: Element,
  css: Css,
  x: number,
  y: number,
  avail: number,
  out: Item[] | null,
  ctx: Ctx,
): Box {
  count(out === null ? "tables measured" : "tables laid");
  const borderAttr = attr(el, "border");
  const oldBorder =
    borderAttr === null
      ? 0
      : borderAttr.trim() === ""
        ? 1
        : Math.max(0, parseInt(borderAttr, 10) || 0);
  // A border CSS gave is drawn as CSS has it (the same width all round, for the grid).
  const cssBorder = css.borderSet && borderOf(css).some((b) => b > 0);
  const border = cssBorder ? Math.max(...borderOf(css)) : oldBorder;
  const spacing = css.collapse
    ? 0
    : Math.max(0, parseInt(attr(el, "cellspacing") ?? "2", 10) || 0);
  const padding = Math.max(
    0,
    parseInt(attr(el, "cellpadding") ?? "1", 10) || 0,
  );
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
      else if (
        e.tagName === "thead" ||
        e.tagName === "tbody" ||
        e.tagName === "tfoot"
      )
        addRows(e, styleOf(e, pcss, ctx));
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
      const colspan = Math.max(
        1,
        Math.min(100, parseInt(attr(e, "colspan") ?? "1", 10) || 1),
      );
      const rowspan = Math.max(
        1,
        Math.min(rows.length - r, parseInt(attr(e, "rowspan") ?? "1", 10) || 1),
      );
      for (let rr = r; rr < r + rowspan; rr++) {
        taken[rr] = taken[rr] ?? [];
        for (let cc = col; cc < col + colspan; cc++) taken[rr][cc] = true;
      }
      const cellCss = styleOf(e, row.css, ctx);
      if (cellCss.background === null && row.css.background !== null)
        cellCss.background = row.css.background;
      const wv = attr(e, "width");
      let pct = wv !== null && wv.trim().endsWith("%") ? parseFloat(wv) : null;
      let fixed = wv !== null && pct === null ? parseInt(wv, 10) || null : null;
      // CSS's width and padding over the attributes; its border over the grid's.
      const b = cellCss.borderSet
        ? borderOf(cellCss)
        : [cellBorder, cellBorder, cellBorder, cellBorder];
      const p = cellCss.padding.some((v) => v > 0)
        ? cellCss.padding
        : [padding, padding, padding, padding];
      const ins: Sides<number> = [
        b[0] + p[0],
        b[1] + p[1],
        b[2] + p[2],
        b[3] + p[3],
      ];
      if (cellCss.width !== null) {
        pct = cellCss.width.pct ? cellCss.width.v : null;
        fixed = cellCss.width.pct
          ? null
          : Math.round(
              cellCss.contentBox
                ? cellCss.width.v + ins[1] + ins[3]
                : cellCss.width.v,
            );
      }
      // CSS's vertical-align over the attribute.
      const cssValign =
        cellCss.valign === "top" ||
        cellCss.valign === "bottom" ||
        cellCss.valign === "middle" ||
        cellCss.valign === "baseline"
          ? cellCss.valign
          : row.css.valign === "top" ||
              row.css.valign === "bottom" ||
              row.css.valign === "middle"
            ? row.css.valign
            : null;
      cells.push({
        el: e,
        css: cellCss,
        row: r,
        col,
        colspan,
        rowspan,
        min: 0,
        max: 0,
        fixed,
        pct,
        valign: cssValign ?? (attr(e, "valign") ?? rowValign).toLowerCase(),
        ins,
      });
      col += colspan;
      cols = Math.max(cols, col);
    }
  });

  for (const c of cells) {
    const inner = c.css.nowrap
      ? measureCell(c.el, c.css, BIG, ctx)
      : measureCell(c.el, c.css, 0, ctx);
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
      const span = (a: number[]) =>
        a.slice(c.col, c.col + c.colspan).reduce((s, v) => s + v, 0) +
        (c.colspan - 1) * spacing;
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
  const given =
    specWidth(css, avail) ??
    (wv === null
      ? null
      : wv.trim().endsWith("%")
        ? Math.floor((parseFloat(wv) * avail) / 100)
        : parseInt(wv, 10) || null);
  const tableW = Math.max(
    sumMin + frame,
    given !== null ? given : Math.min(avail, sumMax + frame),
  );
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
      for (const k of free)
        widths[k] =
          maxW[k] +
          (freeMax > 0 ? (over * maxW[k]) / freeMax : over / free.length);
    } else if (left <= freeMin) for (const k of free) widths[k] = minW[k];
    else
      for (const k of free)
        widths[k] =
          minW[k] +
          ((maxW[k] - minW[k]) * (left - freeMin)) /
            Math.max(1, freeMax - freeMin);
  }
  // Whole pixels, the remainder to the last column.
  let acc = 0;
  for (let k = 0; k < cols; k++) {
    const w = Math.floor(widths[k]);
    widths[k] = w;
    acc += w;
  }
  if (cols > 0 && free.length > 0 && given !== null)
    widths[cols - 1] += Math.max(0, inner - acc);
  const realW = widths.reduce((s, v) => s + v, 0) + frame;

  const align = (attr(el, "align") ?? "").toLowerCase();
  const centered =
    (css.autoLeft && css.autoRight) ||
    align === "center" ||
    (align === "" && !css.autoLeft && !css.autoRight && css.align === "center");
  const right =
    !centered &&
    (css.autoLeft ||
      align === "right" ||
      (align === "" && !css.autoRight && css.align === "right"));
  const tx =
    x +
    (centered
      ? Math.max(0, Math.floor((avail - realW) / 2))
      : right
        ? Math.max(0, avail - realW)
        : 0);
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
    const r = layoutChildren(
      kids(cap, cc, ctx),
      { ...cc, align: "center" },
      tx,
      cy,
      realW,
      out,
      ctx,
    );
    cy += r.height;
  }
  const top = cy;

  // The cells laid out at their widths; then the rows' heights.
  /** `abs`: the positioned boxes the cell gave its containing blocks outside it (laid out where the cell was, at 0, 0). */
  type Done = {
    cell: Cell;
    w: number;
    h: number;
    items: Item[] | null;
    links: LinkBox[];
    anchors: [string, number][];
    content: number;
    abs: AbsBox[];
  };
  const done: Done[] = cells.map((c) => {
    const w =
      widths.slice(c.col, c.col + c.colspan).reduce((s, v) => s + v, 0) +
      (c.colspan - 1) * spacing;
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
    const absFrom = ctx.abs.boxes.length;
    const pageFrom = ctx.page.boxes.length;
    const r =
      out !== null
        ? layoutFlow(
            kids(c.el, c.css, ctx),
            c.css,
            0,
            0,
            inner,
            items,
            ctx,
            true,
          )
        : measureCell(c.el, c.css, inner, ctx);
    const abs =
      ctx.abs === ctx.page
        ? ctx.abs.boxes.slice(absFrom)
        : [...ctx.abs.boxes.slice(absFrom), ...ctx.page.boxes.slice(pageFrom)];
    ctx.links = savedLinks;
    ctx.anchors = savedAnchors;
    const hAttr =
      c.css.height !== null && !c.css.height.pct
        ? c.css.height.v
        : (lengthAttr(c.el, "height", 0) ?? 0);
    return {
      cell: c,
      w,
      h: Math.max(r.height + c.ins[0] + c.ins[2], hAttr),
      items,
      links,
      anchors: [...anchors],
      content: r.height,
      abs,
    };
  });
  const rowH = new Array<number>(rows.length).fill(0);
  rows.forEach((row, r) => (rowH[r] = lengthAttr(row.el, "height", 0) ?? 0));
  for (const d of done)
    if (d.cell.rowspan === 1)
      rowH[d.cell.row] = Math.max(rowH[d.cell.row], d.h);
  for (const d of done)
    if (d.cell.rowspan > 1) {
      const r0 = d.cell.row;
      const have =
        rowH.slice(r0, r0 + d.cell.rowspan).reduce((s, v) => s + v, 0) +
        (d.cell.rowspan - 1) * spacing;
      if (d.h > have) rowH[r0 + d.cell.rowspan - 1] += d.h - have;
    }
  // A table given a height stretches its rows.
  const hGiven = lengthAttr(el, "height", 0);
  const naturalH =
    rowH.reduce((s, v) => s + v, 0) + (rows.length + 1) * spacing + 2 * border;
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
    if (css.visible) {
      pushBox(out, el, tx, top, realW, tableH, ctx);
      pushBackground(out, css, tx, top, realW, tableH, ctx);
      if (cssBorder) pushBorder(out, css, tx, top, realW, tableH);
      else if (border > 0)
        out.push({
          t: "edge",
          x: tx,
          y: top,
          w: realW,
          h: tableH,
          width: border,
          raised: true,
          color: borderColor ?? undefined,
        });
    }
    for (const d of done) {
      const c = d.cell;
      const cx0 = colX[c.col];
      const cy0 = rowY[c.row];
      const ch =
        rowY[c.row + c.rowspan - 1] + rowH[c.row + c.rowspan - 1] - cy0;
      if (c.css.visible) {
        pushBox(out, c.el, cx0, cy0, d.w, ch, ctx);
        pushBackground(out, c.css, cx0, cy0, d.w, ch, ctx);
        if (c.css.borderSet) pushBorder(out, c.css, cx0, cy0, d.w, ch);
        else if (cellBorder > 0)
          out.push({
            t: "edge",
            x: cx0,
            y: cy0,
            w: d.w,
            h: ch,
            width: 1,
            raised: false,
            color: borderColor ?? undefined,
          });
      }
      const room = ch - c.ins[0] - c.ins[2] - d.content;
      const dy =
        c.valign === "top" || c.valign === "baseline"
          ? 0
          : c.valign === "bottom"
            ? room
            : Math.floor(room / 2);
      const ox = cx0 + c.ins[3];
      const oy = cy0 + c.ins[0] + Math.max(0, dy);
      for (const it of d.items ?? []) {
        moveItem(it, ox, oy);
        out.push(it);
      }
      for (const b of d.abs) {
        b.sx += ox;
        b.sy += oy;
      }
      if (ctx.links !== null)
        for (const l of d.links)
          ctx.links.push({ ...l, x: l.x + ox, y: l.y + oy });
      if (ctx.anchors !== null)
        for (const [n, ay] of d.anchors)
          if (!ctx.anchors.has(n)) ctx.anchors.set(n, ay + oy);
    }
  }
  return { height: cy - y + tableH, used: tx - x + realW, trailing: 0 };
}

// ---- The page ----

/**
 * Lays out document `doc` (with its style sheets) at `width`, in a window
 * `viewHeight` tall; `resolve` makes a page's link or picture address
 * absolute, against `base` if it's given (a style sheet's), else the page's
 * (null: not one to follow). With `boxes`, the display list says where the
 * elements are too (elementAt, boxesOf), for the page's scripts.
 */
export function layoutPage(
  doc: DefaultTreeAdapterTypes.Document,
  sheets: StyleSheets | null,
  width: number,
  resolve: (ref: string, base?: string | null) => string | null,
  imageSize: (src: string) => ImageSize,
  zoom = 1,
  viewHeight = 0,
  boxes = false,
): Laid {
  discard();
  const t0 = now();
  const html = doc.childNodes.find((n) => n.nodeName === "html") as
    Element | undefined;
  const body = html?.childNodes.find(
    (n) => n.nodeName === "body" || n.nodeName === "frameset",
  ) as Element | undefined;
  const colors: PageColors = {
    text: parseColor(body ? attr(body, "text") : null) ?? 0x000000,
    link: parseColor(body ? attr(body, "link") : null) ?? 0x0000ff,
    background: 0xffffff,
  };
  const page: Containing = { boxes: [] };
  const ctx: Ctx = {
    colors,
    cascade: sheets === null ? null : sheets.at({ width: width / zoom }),
    abs: page,
    page,
    canvas: null,
    kids: new Map(),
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
    owners: boxes ? new Map() : null,
  };
  let items: Item[] = [];
  let height = 0;
  let used = 0;
  let byHeight = false;
  setView(width / zoom, viewHeight / zoom);
  if (html !== undefined) {
    const root = rootCss(colors);
    // <html>'s own rem is the initial size; everything else's is <html>'s.
    setRem(16);
    const htmlCss = computeCss(html, root, colors, ctx.cascade);
    setRem(htmlCss.size);
    const bodyCss =
      body === undefined
        ? null
        : computeCss(body, htmlCss, colors, ctx.cascade);
    // The window's background is <html>'s, or else <body>'s; tables start over in body's color.
    colors.background =
      htmlCss.background ?? bodyCss?.background ?? colors.background;
    if (bodyCss !== null) colors.text = bodyCss.color;
    // So are its picture and gradient, drawn over the whole page.
    const hasPicture = (c: Css) => c.bgImage !== null || c.gradient !== null;
    const canvas = hasPicture(htmlCss)
      ? htmlCss
      : bodyCss !== null && hasPicture(bodyCss)
        ? bodyCss
        : null;
    if (canvas === bodyCss) ctx.canvas = body ?? null;
    const r = layoutFlow(
      kids(html, htmlCss, ctx),
      htmlCss,
      0,
      0,
      Math.max(0, width),
      items,
      ctx,
    );
    height = r.height + r.trailing;
    used = r.used;
    // The page's positioned boxes, in the window (and they make the page taller if they're below it).
    byHeight = page.boxes.length > 0 || canvas !== null;
    height = Math.max(
      height,
      placeAbs(
        page,
        0,
        0,
        Math.max(0, width),
        Math.max(height, viewHeight),
        items,
        ctx,
      ),
    );
    if (canvas !== null) {
      const under: Item[] = [];
      pushBackground(
        under,
        { ...canvas, background: null },
        0,
        0,
        Math.max(width, used),
        Math.max(height, viewHeight),
        ctx,
      );
      items = [...under, ...items];
    }
  }
  byHeight ||= usedView();
  const fields = items.filter(
    (it): it is FieldBox => it.t === "control" || it.t === "field",
  );
  // Floats paint over the blocks round them.
  if (items.some((it) => it.top))
    items = [...items.filter((it) => !it.top), ...items.filter((it) => it.top)];
  span("layout", t0);
  report(
    `layout at ${width} px: ${items.length} items, ${Math.round(height)} px tall`,
  );
  return {
    items,
    links: ctx.links ?? [],
    anchors: ctx.anchors ?? new Map(),
    height,
    width: used,
    background: colors.background,
    images: [...ctx.images],
    sizedBy: [...ctx.sizedBy],
    fields,
    byHeight,
  };
}

/** The innermost element at (x, y) of the page (null: none), as it's painted: what's on top. */
export function elementAt(laid: Laid, x: number, y: number): Element | null {
  for (let i = laid.items.length - 1; i >= 0; i--) {
    const it = laid.items[i];
    if (!("el" in it) || it.el === undefined) continue;
    if (x < it.x || y < it.y || x >= it.x + it.w || y >= it.y + it.h) continue;
    const c = it.clip;
    if (
      c !== undefined &&
      (x < c.x || y < c.y || x >= c.x + c.w || y >= c.y + c.h)
    )
      continue;
    // (::before and ::after are their element's.)
    if (!it.el.tagName.startsWith("::")) return it.el;
    return it.el.parentNode as Element;
  }
  return null;
}

/** Where each element that shows is: its border box, or for one in lines, what holds its text and what's in it. */
export function boxesOf(laid: Laid): Map<Element, Clip> {
  const own = new Map<Element, Clip>();
  const inline = new Map<Element, Clip>();
  const add = (el: Element, b: Clip) => {
    const r = inline.get(el);
    if (r === undefined) {
      inline.set(el, { x: b.x, y: b.y, w: b.w, h: b.h });
      return;
    }
    const x1 = Math.max(r.x + r.w, b.x + b.w);
    const y1 = Math.max(r.y + r.h, b.y + b.h);
    r.x = Math.min(r.x, b.x);
    r.y = Math.min(r.y, b.y);
    r.w = x1 - r.x;
    r.h = y1 - r.y;
  };
  for (const it of laid.items)
    if (it.t === "box" || it.t === "control" || it.t === "field")
      own.set(it.el, { x: it.x, y: it.y, w: it.w, h: it.h });
  const up = (from: Element, b: Clip) => {
    for (
      let e: Element | null = from;
      e !== null && "tagName" in e && !own.has(e);
      e = e.parentNode as Element | null
    )
      add(e, b);
  };
  for (const it of laid.items)
    if (it.t === "text" && it.el !== undefined) up(it.el, it);
  for (const [el, b] of [...own]) up(el.parentNode as Element, b);
  for (const [el, b] of inline) own.set(el, b);
  return own;
}

export { textOf };
