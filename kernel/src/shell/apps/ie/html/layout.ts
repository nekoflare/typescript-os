// Lays a parsed page (parse5's tree) out at a width, as IE 5.5 in its usual
// (quirks) mode would: blocks one under another with their margins
// collapsing, text in lines broken at spaces and aligned, lists with their
// bullets and numbers, tables sized from what is in their cells (the auto
// table algorithm: each column between its narrowest and its widest
// content), images (their own size, or the one the page gives), and form
// controls drawn as Windows draws them. What comes out is a display list for
// ./paint, the links' boxes and the anchors' places. No floats yet (an
// image or table with align=left/right stays in the flow).
import { font, textWidth } from "../../../../fb";
import { metrics } from "../../../../text";
import { FONT } from "../../paint/widgets";
import { attr, computeCss, parseColor, rootCss } from "./style";
import type { Css, Element, Node, PageColors } from "./style";
import type { DefaultTreeAdapterTypes } from "parse5";

type ChildNode = DefaultTreeAdapterTypes.ChildNode;

/** What ./paint draws (y from the top of the page). */
export type Item =
  | { t: "text"; x: number; y: number; w: number; h: number; base: number; text: string; font: number; size: number; color: number; underline: boolean; strike: boolean }
  | { t: "rect"; x: number; y: number; w: number; h: number; color: number }
  /** A 3D edge `width` pixels wide: light top left (raised) or dark (sunken); or all one color. */
  | { t: "edge"; x: number; y: number; w: number; h: number; width: number; raised: boolean; color?: number }
  | { t: "image"; x: number; y: number; w: number; h: number; src: string }
  /** A picture that isn't there (yet): IE's frame with its alt text. */
  | { t: "missing"; x: number; y: number; w: number; h: number; alt: string; broken: boolean }
  | { t: "bullet"; x: number; y: number; w: number; h: number; kind: "disc" | "circle" | "square"; color: number }
  /** A form field (its label and state as the page gives them; ./form has what they are now). */
  | { t: "control"; x: number; y: number; w: number; h: number; kind: "text" | "button" | "check" | "radio" | "select" | "area"; label: string; on: boolean; el: Element }
  /** Where a picture button is (nothing to paint: the picture is). */
  | { t: "field"; x: number; y: number; w: number; h: number; el: Element };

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
  /** The form fields, in the page's order. */
  fields: FieldBox[];
};

/** A picture's size once it's loaded, "error" if it couldn't be, null while it's coming. */
export type ImageSize = { w: number; h: number } | "error" | null;

type Ctx = {
  colors: PageColors;
  zoom: number;
  resolve: (ref: string) => string | null;
  imageSize: (src: string) => ImageSize;
  images: Set<string>;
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

// ---- Text ----

const widths = new Map<string, number>();
function measure(s: string, f: number, size: number): number {
  const key = `${f}:${size}:${s}`;
  let w = widths.get(key);
  if (w === undefined) {
    w = textWidth(s, size, f);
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
  | { k: "br"; css: Css }
  | { k: "anchor"; name: string };

const isSpace = (c: string) => c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";

/** Text `s` in `css` as tokens, white space collapsed (unless it's preformatted). `space` says whether the text before ended in a space. */
function textTokens(s: string, css: Css, bg: number | null, ctx: Ctx, out: Token[], state: { space: boolean }): void {
  const f = fontOf(css);
  const size = sizeOf(css, ctx);
  if (css.pre) {
    // Lines broken only at newlines; tabs to the next multiple of 8.
    const lines = s.replace(/\r\n?/g, "\n").split("\n");
    lines.forEach((line, i) => {
      if (i > 0) out.push({ k: "br", css });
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

/** Lines of tokens, broken where they must be and where they fit no more. */
function breakLines(tokens: Token[], width: number): Token[][] {
  const lines: Token[][] = [];
  let line: Token[] = [];
  let w = 0;
  const finish = () => {
    while (line.length && line[line.length - 1].k === "space") line.pop();
    lines.push(line);
    line = [];
    w = 0;
  };
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.k === "br") {
      line.push(t);
      finish();
      i++;
      continue;
    }
    if (t.k === "anchor") {
      line.push(t);
      i++;
      continue;
    }
    if (t.k === "space" && t.breaks) {
      // No space at the start of a line.
      if (line.some((x) => x.k === "word" || x.k === "atom")) {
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
    if (line.some((x) => x.k === "word" || x.k === "atom") && w + cw > width) finish();
    for (let k = i; k < j; k++) {
      const u = tokens[k];
      line.push(u);
      if (u.k === "word" || u.k === "atom" || u.k === "space") w += u.w;
    }
    i = j;
  }
  if (line.length) finish();
  return lines;
}

/** Lays out a run of inline tokens in lines at (x, y), `width` wide. */
function layoutInline(tokens: Token[], x: number, y: number, width: number, align: Css["align"], out: Item[] | null, ctx: Ctx): Box {
  if (!tokens.some((t) => t.k !== "space" && t.k !== "anchor")) return EMPTY;
  const lines = breakLines(tokens, width);
  let cy = y;
  let used = 0;
  for (const line of lines) {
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
    used = Math.max(used, Math.ceil(lw));
    if (ctx.baseline === null && content) ctx.baseline = cy + asc;
    if (out !== null) {
      let px = x + (align === "center" ? Math.max(0, (width - lw) / 2) : align === "right" ? Math.max(0, width - lw) : 0);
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
  let w = lengthAttr(el, "width", width);
  let h = lengthAttr(el, "height", width);
  const alt = attr(el, "alt") ?? "";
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
  const border = css.href !== null ? lengthAttr(el, "border", 0) ?? 2 : lengthAttr(el, "border", 0) ?? 0;
  const hspace = lengthAttr(el, "hspace", 0) ?? 0;
  const vspace = lengthAttr(el, "vspace", 0) ?? 0;
  const iw = w as number;
  const ih = h as number;
  return {
    w: iw + 2 * border + 2 * hspace,
    h: ih + 2 * border + 2 * vspace,
    draw: (x, y, out) => {
      const ix = x + hspace + border;
      const iy = y + vspace + border;
      if (border > 0) out.push({ t: "edge", x: x + hspace, y: y + vspace, w: iw + 2 * border, h: ih + 2 * border, width: border, raised: false, color: css.color });
      if (size !== null && size !== "error" && src !== null) out.push({ t: "image", x: ix, y: iy, w: iw, h: ih, src });
      else out.push({ t: "missing", x: ix, y: iy, w: iw, h: ih, alt, broken: size === "error" });
    },
  };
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
    const cc = computeCss(c, css, ctx.colors);
    if (cc.display === "none") continue;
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
  const c = computeCss(el, css, ctx.colors);
  if (c.display === "none") return;
  const name = attr(el, "id") ?? (el.tagName === "a" ? attr(el, "name") : null);
  if (name !== null) tokens.push({ k: "anchor", name });
  const tag = el.tagName;
  if (tag === "br") {
    tokens.push({ k: "br", css: c });
    state.space = false;
    return;
  }
  if (tag === "img" || tag === "input" || tag === "select" || tag === "textarea" || tag === "button") {
    const atom = tag === "img" ? imageAtom(el, c, width, ctx) : controlAtom(el, ctx);
    if (atom !== null) tokens.push({ k: "atom", atom, css: c, w: atom.w });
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
    if (!run.some((t) => t.k !== "space" && t.k !== "anchor")) {
      // Only anchors: they're where the next thing is.
      for (const t of run) if (t.k === "anchor" && ctx.anchors !== null && out !== null && !ctx.anchors.has(t.name)) ctx.anchors.set(t.name, cy + pending);
      return;
    }
    cy += pending;
    pending = 0;
    const r = layoutInline(run, x, cy, width, css.align, out, ctx);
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
    const c = computeCss(el, css, ctx.colors);
    if (c.display === "none") continue;
    if (!blockLevel(c) && !hasBlock(el, c, ctx)) {
      collectInline(el, css, null, width, tokens, state, ctx);
      continue;
    }
    flush();
    // A block: its top margin collapses with the one above it; a cell's first block has none, as in IE.
    const top = started || pending > 0 ? Math.max(pending, c.marginTop) : cell ? 0 : c.marginTop;
    cy += top;
    pending = 0;
    const name = attr(el, "id") ?? (el.tagName === "a" ? attr(el, "name") : null);
    if (name !== null && ctx.anchors !== null && out !== null && !ctx.anchors.has(name)) ctx.anchors.set(name, cy);
    const ml = c.marginLeft;
    const r = layoutBlock(el, c, x + ml, cy, Math.max(0, width - ml - c.marginRight), out, ctx, list);
    cy += r.height;
    used = Math.max(used, ml + r.used + c.marginRight);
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
  // A background goes under what is in it: its place in the list is kept until its height is known.
  const bgAt = out !== null && css.background !== null ? out.push({ t: "rect", x, y, w: width, h: 0, color: css.background }) - 1 : -1;
  const pad = css.paddingLeft;
  let ownList = list;
  if (tag === "ol" || tag === "ul" || tag === "menu" || tag === "dir") ownList = { n: Number(attr(el, "start") ?? "1") - 1 || 0 };
  let r: Box;
  if (css.display === "list-item") {
    const n = list === null ? 1 : ++list.n;
    const value = attr(el, "value");
    if (value !== null && list !== null && !Number.isNaN(Number(value))) list.n = Number(value);
    const saved = ctx.baseline;
    ctx.baseline = null;
    r = layoutChildren(el.childNodes, css, x + pad, y, width - pad, out, ctx, null);
    const base = ctx.baseline ?? y + metrics(fontOf(css), sizeOf(css, ctx)).baseline;
    ctx.baseline = saved ?? (ctx.baseline === null ? null : base);
    if (out !== null && css.listStyle !== "none") {
      const size = sizeOf(css, ctx);
      const f = fontOf(css);
      const m = metrics(f, size);
      if (css.listStyle === "disc" || css.listStyle === "circle" || css.listStyle === "square") {
        const d = Math.max(4, Math.round(size / 3) - (css.listStyle === "square" ? 0 : 0));
        out.push({ t: "bullet", kind: css.listStyle, x: x + pad - 11 - d, y: base - Math.round(m.baseline * 0.35) - Math.ceil(d / 2), w: d, h: d, color: css.color });
      } else {
        const text = marker(css.listStyle, list === null ? n : list.n);
        const w = measure(text, f, size);
        out.push({ t: "text", x: x + pad - 6 - w, y: base - m.baseline, w, h: m.lineHeight, base: m.baseline, text, font: f, size, color: css.color, underline: false, strike: false });
      }
    }
    if (r.height === 0) r = { ...r, height: metrics(fontOf(css), sizeOf(css, ctx)).lineHeight };
  } else r = layoutChildren(el.childNodes, css, x + pad, y, width - pad, out, ctx, ownList);
  if (bgAt >= 0 && out !== null) (out[bgAt] as { h: number }).h = r.height;
  return { height: r.height, used: pad + r.used, trailing: bgAt >= 0 ? 0 : r.trailing };
}

// ---- Tables ----

type Cell = { el: Element; css: Css; row: number; col: number; colspan: number; rowspan: number; min: number; max: number; fixed: number | null; pct: number | null; valign: string };

/** How a cell's content measures: as narrow as it gets, and as wide as it wants. */
function measureCell(el: Element, css: Css, width: number, ctx: Ctx): Box {
  let byWidth = ctx.measured.get(el);
  if (byWidth === undefined) {
    byWidth = new Map();
    ctx.measured.set(el, byWidth);
  }
  let r = byWidth.get(width);
  if (r === undefined) {
    const saved = ctx.baseline;
    const links = ctx.links;
    ctx.links = null;
    r = layoutChildren(el.childNodes, css, 0, 0, width, null, ctx, null, true);
    ctx.links = links;
    ctx.baseline = saved;
    byWidth.set(width, r);
  }
  return r;
}

const BIG = 1 << 20;

function layoutTable(el: Element, css: Css, x: number, y: number, avail: number, out: Item[] | null, ctx: Ctx): Box {
  const borderAttr = attr(el, "border");
  const border = borderAttr === null ? 0 : borderAttr.trim() === "" ? 1 : Math.max(0, parseInt(borderAttr, 10) || 0);
  const spacing = Math.max(0, parseInt(attr(el, "cellspacing") ?? "2", 10) || 0);
  const padding = Math.max(0, parseInt(attr(el, "cellpadding") ?? "1", 10) || 0);
  const cellBorder = border > 0 ? 1 : 0;
  const borderColor = parseColor(attr(el, "bordercolor"));

  // The rows, from the table and its row groups, and their cells on a grid (row spans take places below them).
  const rows: { el: Element; css: Css }[] = [];
  const caption: Element[] = [];
  const addRows = (parent: Element, pcss: Css) => {
    for (const c of parent.childNodes) {
      if (!("tagName" in c)) continue;
      const e = c as Element;
      if (e.tagName === "tr") rows.push({ el: e, css: computeCss(e, pcss, ctx.colors) });
      else if (e.tagName === "thead" || e.tagName === "tbody" || e.tagName === "tfoot") addRows(e, computeCss(e, pcss, ctx.colors));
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
      const cellCss = computeCss(e, row.css, ctx.colors);
      if (cellCss.background === null && row.css.background !== null) cellCss.background = row.css.background;
      const wv = attr(e, "width");
      const pct = wv !== null && wv.trim().endsWith("%") ? parseFloat(wv) : null;
      const fixed = wv !== null && pct === null ? parseInt(wv, 10) || null : null;
      cells.push({ el: e, css: cellCss, row: r, col, colspan, rowspan, min: 0, max: 0, fixed, pct, valign: (attr(e, "valign") ?? rowValign).toLowerCase() });
      col += colspan;
      cols = Math.max(cols, col);
    }
  });

  const extra = 2 * padding + 2 * cellBorder;
  for (const c of cells) {
    const inner = c.css.nowrap ? measureCell(c.el, c.css, BIG, ctx) : measureCell(c.el, c.css, 0, ctx);
    const wide = measureCell(c.el, c.css, BIG, ctx);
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
  const given = wv === null ? null : wv.trim().endsWith("%") ? Math.floor((parseFloat(wv) * avail) / 100) : parseInt(wv, 10) || null;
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
  const tx = x + (align === "center" || (align === "" && css.align === "center") ? Math.max(0, Math.floor((avail - realW) / 2)) : align === "right" || (align === "" && css.align === "right") ? Math.max(0, avail - realW) : 0);
  const colX: number[] = [];
  let cx = tx + border + spacing;
  for (let k = 0; k < cols; k++) {
    colX.push(cx);
    cx += widths[k] + spacing;
  }

  // The caption, above.
  let cy = y;
  for (const cap of caption) {
    const cc = computeCss(cap, css, ctx.colors);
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
    const r = out !== null ? layoutChildren(c.el.childNodes, c.css, 0, 0, w - extra, items, ctx, null, true) : measureCell(c.el, c.css, w - extra, ctx);
    ctx.links = savedLinks;
    ctx.anchors = savedAnchors;
    const hAttr = lengthAttr(c.el, "height", 0) ?? 0;
    return { cell: c, w, h: Math.max(r.height + extra, hAttr), items, links, anchors: [...anchors], content: r.height };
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
    if (border > 0) out.push({ t: "edge", x: tx, y: top, w: realW, h: tableH, width: border, raised: true, color: borderColor ?? undefined });
    for (const d of done) {
      const c = d.cell;
      const cx0 = colX[c.col];
      const cy0 = rowY[c.row];
      const ch = rowY[c.row + c.rowspan - 1] + rowH[c.row + c.rowspan - 1] - cy0;
      if (c.css.background !== null) out.push({ t: "rect", x: cx0, y: cy0, w: d.w, h: ch, color: c.css.background });
      if (cellBorder > 0) out.push({ t: "edge", x: cx0, y: cy0, w: d.w, h: ch, width: 1, raised: false, color: borderColor ?? undefined });
      const room = ch - extra - d.content;
      const dy = c.valign === "top" || c.valign === "baseline" ? 0 : c.valign === "bottom" ? room : Math.floor(room / 2);
      const ox = cx0 + padding + cellBorder;
      const oy = cy0 + padding + cellBorder + Math.max(0, dy);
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

/** Lays out document `doc` at `width`; `resolve` makes a page's link or picture address absolute (null: not one to follow). */
export function layoutPage(doc: DefaultTreeAdapterTypes.Document, width: number, resolve: (ref: string) => string | null, imageSize: (src: string) => ImageSize, zoom = 1): Laid {
  const html = doc.childNodes.find((n) => n.nodeName === "html") as Element | undefined;
  const body = html?.childNodes.find((n) => n.nodeName === "body" || n.nodeName === "frameset") as Element | undefined;
  const colors: PageColors = {
    text: parseColor(body ? attr(body, "text") : null) ?? 0x000000,
    link: parseColor(body ? attr(body, "link") : null) ?? 0x0000ff,
    background: parseColor(body ? attr(body, "bgcolor") : null) ?? 0xffffff,
  };
  const ctx: Ctx = {
    colors,
    zoom,
    resolve,
    imageSize,
    images: new Set(),
    links: [],
    anchors: new Map(),
    baseline: null,
    measured: new Map(),
    blockish: new Map(),
  };
  const items: Item[] = [];
  let height = 0;
  let used = 0;
  if (body !== undefined) {
    const root = rootCss(colors);
    const css = computeCss(body, root, colors);
    if (css.background !== null) colors.background = css.background;
    css.background = null;
    // IE's body margins: 10 pixels at the sides, 15 at the top and bottom (or what the page says).
    const n = (name: string) => {
      const v = attr(body, name);
      return v === null ? null : parseInt(v, 10);
    };
    const mx = n("leftmargin") ?? n("marginwidth") ?? 10;
    const my = n("topmargin") ?? n("marginheight") ?? 15;
    const r = layoutChildren(body.childNodes, css, mx, my, Math.max(0, width - 2 * mx), items, ctx);
    height = my + r.height + my;
    used = mx + r.used + mx;
  }
  const fields = items.filter((it): it is FieldBox => it.t === "control" || it.t === "field");
  return { items, links: ctx.links ?? [], anchors: ctx.anchors ?? new Map(), height, width: used, background: colors.background, images: [...ctx.images], fields };
}

export { textOf };
