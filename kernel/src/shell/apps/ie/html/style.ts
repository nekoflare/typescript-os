// What each element of a page looks like: IE 5.5's built-in look for the
// HTML elements (its defaults: Times New Roman 12pt, blue links, 15 and 10
// pixel body margins), the old presentational attributes (<font>, bgcolor,
// align, ...) and the `style` attribute's simpler properties. No style
// sheets yet. Colors are parsed by color-string, `style` by style-to-object.
import colorString from "color-string";
import styleToObject from "style-to-object";
import type { FontFamily } from "../../../../fb";
import type { DefaultTreeAdapterTypes } from "parse5";

export type Element = DefaultTreeAdapterTypes.Element;
export type Node = DefaultTreeAdapterTypes.Node;

export type Display = "block" | "inline" | "none" | "list-item" | "table" | "row" | "cell" | "inline-block";
export type Align = "left" | "center" | "right";

/** An element's computed look. The first group is inherited. */
export type Css = {
  family: FontFamily;
  bold: boolean;
  italic: boolean;
  size: number;
  color: number;
  underline: boolean;
  strike: boolean;
  align: Align;
  /** White space kept and lines only broken at newlines (<pre>). */
  pre: boolean;
  nowrap: boolean;
  /** The link it's in. */
  href: string | null;
  listStyle: "disc" | "circle" | "square" | "decimal" | "lower-alpha" | "upper-alpha" | "lower-roman" | "upper-roman" | "none";
  /** How many lists it's in. */
  lists: number;
  /** Not inherited. */
  display: Display;
  background: number | null;
  marginTop: number;
  marginBottom: number;
  marginLeft: number;
  marginRight: number;
  paddingLeft: number;
};

/** The page's own colors (<body>'s attributes). */
export type PageColors = { text: number; link: number; background: number };

export const DEFAULT_COLORS: PageColors = { text: 0x000000, link: 0x0000ff, background: 0xffffff };

/** The root's look: Times New Roman 12pt (DejaVu Serif, 16px), black. */
export function rootCss(colors: PageColors): Css {
  return {
    family: "serif",
    bold: false,
    italic: false,
    size: 16,
    color: colors.text,
    underline: false,
    strike: false,
    align: "left",
    pre: false,
    nowrap: false,
    href: null,
    listStyle: "disc",
    lists: 0,
    display: "block",
    background: null,
    marginTop: 0,
    marginBottom: 0,
    marginLeft: 0,
    marginRight: 0,
    paddingLeft: 0,
  };
}

const NONE = new Set(["head", "script", "style", "title", "meta", "link", "base", "template", "iframe", "object", "embed", "param", "map", "area", "option", "optgroup", "datalist", "audio", "video", "source", "track", "svg", "math", "canvas", "noembed", "noframes"]);
const BLOCK = new Set([
  "html", "body", "div", "p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "dl", "dt", "dd", "menu", "dir", "blockquote", "pre", "xmp", "listing", "plaintext",
  "form", "center", "hr", "address", "header", "footer", "nav", "main", "section", "article", "aside", "figure", "figcaption", "fieldset", "legend", "details",
  "summary", "frameset", "frame", "noscript", "caption", "hgroup", "search", "dialog",
]);
/** The <hN> sizes (2em, 1.5em, 1.17em, 1em, 0.83em, 0.67em) and their margins (in em of their own size). */
const HEADINGS: Record<string, [number, number]> = { h1: [32, 0.67], h2: [24, 0.83], h3: [19, 1], h4: [16, 1.33], h5: [13, 1.67], h6: [11, 2.33] };
/** <font size=1..7>. */
export const FONT_SIZES = [10, 13, 16, 18, 24, 32, 48];
const KEYWORD_SIZES: Record<string, number> = { "xx-small": 9, "x-small": 10, small: 13, medium: 16, large: 18, "x-large": 24, "xx-large": 32 };

export function attr(el: Element, name: string): string | null {
  for (const a of el.attrs) if (a.name === name) return a.value;
  return null;
}

/** A color as HTML and CSS write them ("red", "#f00", "rgb(...)", and the old attributes' bare "ff0000"); null if it isn't one. */
export function parseColor(s: string | null): number | null {
  if (s === null) return null;
  let v = s.trim();
  if (v === "") return null;
  if (/^[0-9a-fA-F]{6}$/.test(v) || /^[0-9a-fA-F]{3}$/.test(v)) v = "#" + v;
  const c = colorString.get.rgb(v);
  if (c === null) return null;
  if (c.length > 3 && c[3] === 0) return null; // transparent
  return ((c[0] << 16) | (c[1] << 8) | c[2]) >>> 0;
}

/** A length in pixels (px, pt, em, ex, %, a bare number); `em` is the font size, `pct` what 100% is. */
export function parseLength(s: string, em: number, pct: number): number | null {
  const m = /^\s*(-?[0-9]*\.?[0-9]+)\s*(px|pt|pc|em|rem|ex|%|in|cm|mm)?\s*$/i.exec(s);
  if (m === null) return null;
  const n = Number(m[1]);
  switch ((m[2] ?? "px").toLowerCase()) {
    case "px":
      return n;
    case "pt":
      return (n * 4) / 3;
    case "pc":
      return n * 16;
    case "em":
      return n * em;
    case "rem":
      return n * 16;
    case "ex":
      return (n * em) / 2;
    case "%":
      return (n * pct) / 100;
    case "in":
      return n * 96;
    case "cm":
      return (n * 96) / 2.54;
    case "mm":
      return (n * 96) / 25.4;
  }
  return null;
}

/** The family of a font list ("Verdana, Arial, sans-serif"): the first one known. */
function familyOf(list: string): FontFamily | null {
  for (const raw of list.split(",")) {
    const f = raw.trim().replace(/^["']|["']$/g, "").toLowerCase();
    if (f === "") continue;
    if (/mono|courier|consolas|lucida console|fixedsys|terminal/.test(f)) return "monospace";
    if (f === "sans-serif" || /arial|helvetica|verdana|tahoma|trebuchet|geneva|sans|segoe|lucida|system-ui|calibri/.test(f)) return "sans-serif";
    if (f === "serif" || /times|georgia|garamond|palatino|book|roman|cambria/.test(f)) return "serif";
  }
  return null;
}

/** <font size="+1">, "-2", "5". */
function fontSize(v: string, base: number): number {
  const t = v.trim();
  const n = parseInt(t, 10);
  if (Number.isNaN(n)) return base;
  // Relative sizes are from the default 3.
  const index = t.startsWith("+") || t.startsWith("-") ? 3 + n : n;
  return FONT_SIZES[Math.max(1, Math.min(7, index)) - 1];
}

/** Applies a `style` attribute's properties. */
function applyStyle(css: Css, style: string, parent: Css): void {
  let decls: Record<string, string> | null = null;
  try {
    decls = styleToObject(style);
  } catch {
    return;
  }
  if (decls === null) return;
  for (const key of Object.keys(decls)) {
    const prop = key.toLowerCase();
    const value = decls[key].replace(/\s*!important\s*$/i, "").trim();
    const lower = value.toLowerCase();
    switch (prop) {
      case "color": {
        const c = parseColor(value);
        if (c !== null) css.color = c;
        break;
      }
      case "background-color":
      case "background": {
        // `background` takes the first word that is a color.
        const words = prop === "background" ? value.split(/\s+(?![^(]*\))/) : [value];
        for (const w of words) {
          const c = parseColor(w);
          if (c !== null) {
            css.background = c;
            break;
          }
        }
        break;
      }
      case "font-weight":
        css.bold = lower === "bold" || lower === "bolder" || Number(lower) >= 600;
        break;
      case "font-style":
        css.italic = lower === "italic" || lower === "oblique";
        break;
      case "font-family": {
        const f = familyOf(value);
        if (f !== null) css.family = f;
        break;
      }
      case "font-size": {
        if (lower in KEYWORD_SIZES) css.size = KEYWORD_SIZES[lower];
        else if (lower === "smaller") css.size = Math.max(9, Math.round(parent.size / 1.2));
        else if (lower === "larger") css.size = Math.round(parent.size * 1.2);
        else {
          const n = parseLength(value, parent.size, parent.size);
          if (n !== null && n > 0) css.size = Math.max(6, Math.min(96, Math.round(n)));
        }
        break;
      }
      case "font": {
        // The size and the family, as "bold 12px Verdana, sans-serif" has them.
        const m = /(?:^|\s)([0-9.]+(?:px|pt|em|%))(?:\/\S+)?\s+(.+)$/.exec(value);
        if (m !== null) {
          const n = parseLength(m[1], parent.size, parent.size);
          if (n !== null && n > 0) css.size = Math.max(6, Math.min(96, Math.round(n)));
          const f = familyOf(m[2]);
          if (f !== null) css.family = f;
        }
        if (/\bbold\b/.test(lower)) css.bold = true;
        if (/\bitalic\b/.test(lower)) css.italic = true;
        break;
      }
      case "text-align":
        if (lower === "center" || lower === "right" || lower === "left") css.align = lower;
        break;
      case "text-decoration":
      case "text-decoration-line":
        css.underline = lower.includes("underline");
        css.strike = lower.includes("line-through");
        break;
      case "white-space":
        css.pre = lower === "pre" || lower === "pre-wrap";
        css.nowrap = lower === "nowrap";
        break;
      case "display":
        if (lower === "none") css.display = "none";
        else if (lower === "block" || lower === "flex" || lower === "grid") css.display = "block";
        else if (lower === "inline" || lower === "inline-flex") css.display = "inline";
        else if (lower === "inline-block") css.display = "inline-block";
        else if (lower === "list-item") css.display = "list-item";
        break;
      case "visibility":
        break;
      case "list-style-type":
      case "list-style":
        for (const w of lower.split(/\s+/)) if (/^(disc|circle|square|decimal|lower-alpha|upper-alpha|lower-roman|upper-roman|none)$/.test(w)) css.listStyle = w as Css["listStyle"];
        break;
      case "margin-top":
      case "margin-bottom":
      case "margin-left":
      case "margin-right": {
        const n = parseLength(value, css.size, 0);
        if (n === null) break;
        if (prop === "margin-top") css.marginTop = n;
        else if (prop === "margin-bottom") css.marginBottom = n;
        else if (prop === "margin-left") css.marginLeft = n;
        else css.marginRight = n;
        break;
      }
      case "margin": {
        const parts = value.split(/\s+/).map((p) => parseLength(p, css.size, 0));
        if (parts.some((p) => p === null)) break;
        const [t, r = t, b = t, l = r] = parts as number[];
        css.marginTop = t;
        css.marginRight = r;
        css.marginBottom = b;
        css.marginLeft = l;
        break;
      }
      case "padding-left": {
        const n = parseLength(value, css.size, 0);
        if (n !== null) css.paddingLeft = n;
        break;
      }
    }
  }
}

/** Element `el`'s look, inside `parent`'s. */
export function computeCss(el: Element, parent: Css, colors: PageColors): Css {
  const tag = el.tagName;
  const css: Css = { ...parent, display: "inline", background: null, marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0, paddingLeft: 0 };
  if (NONE.has(tag) || attr(el, "hidden") !== null) css.display = "none";
  else if (BLOCK.has(tag)) css.display = "block";
  else if (tag === "li") css.display = "list-item";
  else if (tag === "table") css.display = "table";
  else if (tag === "tr") css.display = "row";
  else if (tag === "td" || tag === "th") css.display = "cell";
  else if (tag === "thead" || tag === "tbody" || tag === "tfoot") css.display = "block";
  else if (tag === "input" && (attr(el, "type") ?? "").toLowerCase() === "hidden") css.display = "none";
  else if (tag === "img" || tag === "input" || tag === "button" || tag === "select" || tag === "textarea") css.display = "inline-block";
  const em = (n: number) => Math.round(n * css.size);
  switch (tag) {
    case "b":
    case "strong":
      css.bold = true;
      break;
    case "i":
    case "em":
    case "cite":
    case "var":
    case "dfn":
    case "address":
      css.italic = true;
      break;
    case "u":
    case "ins":
      css.underline = true;
      break;
    case "s":
    case "strike":
    case "del":
      css.strike = true;
      break;
    case "tt":
    case "code":
    case "kbd":
    case "samp":
      css.family = "monospace";
      css.size = Math.round(parent.size * 0.8125);
      break;
    case "pre":
    case "xmp":
    case "listing":
    case "plaintext":
      css.family = "monospace";
      css.size = Math.round(parent.size * 0.8125);
      css.pre = true;
      css.marginTop = css.marginBottom = 13;
      break;
    case "big":
      css.size = Math.round(parent.size * 1.2);
      break;
    case "small":
    case "sub":
    case "sup":
      css.size = Math.max(9, Math.round(parent.size / 1.2));
      break;
    case "nobr":
      css.nowrap = true;
      break;
    case "center":
      css.align = "center";
      break;
    case "p":
      css.marginTop = css.marginBottom = em(1);
      break;
    case "blockquote":
      css.marginTop = css.marginBottom = em(1);
      css.marginLeft = css.marginRight = 40;
      break;
    case "ul":
    case "ol":
    case "menu":
    case "dir":
      css.paddingLeft = 40;
      // Only a list that isn't in another list has margins; the bullets go disc, circle, square as they nest.
      css.marginTop = css.marginBottom = parent.lists === 0 ? em(1) : 0;
      css.listStyle = tag === "ol" ? "decimal" : parent.lists === 0 ? "disc" : parent.lists === 1 ? "circle" : "square";
      css.lists = parent.lists + 1;
      break;
    case "dl":
      css.marginTop = css.marginBottom = em(1);
      break;
    case "dd":
      css.marginLeft = 40;
      break;
    case "th":
      css.bold = true;
      css.align = "center";
      break;
    case "td":
    case "tr":
    case "table":
      // Tables start over at the left; IE in quirks mode doesn't carry the font size or color into them either.
      if (tag === "table") {
        css.align = "left";
        css.size = 16;
        css.bold = false;
        css.italic = false;
        css.color = colors.text;
        css.family = "serif";
      }
      break;
    case "hr":
      css.marginTop = css.marginBottom = 7;
      break;
    case "a":
      if (attr(el, "href") !== null) {
        css.href = attr(el, "href");
        css.color = colors.link;
        css.underline = true;
      }
      break;
    case "font": {
      const c = parseColor(attr(el, "color"));
      if (c !== null) css.color = c;
      const s = attr(el, "size");
      if (s !== null) css.size = fontSize(s, parent.size);
      const f = attr(el, "face");
      if (f !== null) css.family = familyOf(f) ?? css.family;
      break;
    }
    case "basefont": {
      css.display = "none";
      break;
    }
  }
  if (tag in HEADINGS) {
    const [size, margin] = HEADINGS[tag];
    css.size = size;
    css.bold = true;
    css.marginTop = css.marginBottom = Math.round(size * margin);
  }
  // align="center" and friends (not on images and tables, which float or center themselves).
  const align = (attr(el, "align") ?? "").toLowerCase();
  if ((align === "center" || align === "right" || align === "left") && tag !== "img" && tag !== "table") css.align = align;
  if (tag === "div" && align === "middle") css.align = "center";
  if (tag === "td" || tag === "th" || tag === "table" || tag === "tr" || tag === "body") {
    const bg = parseColor(attr(el, "bgcolor"));
    if (bg !== null) css.background = bg;
  }
  if ((tag === "td" || tag === "th") && attr(el, "nowrap") !== null) css.nowrap = true;
  const type = (attr(el, "type") ?? "").toLowerCase();
  if ((tag === "ol" || tag === "ul" || tag === "li") && type !== "") {
    const map: Record<string, Css["listStyle"]> = { "1": "decimal", a: "lower-alpha", A: "upper-alpha", i: "lower-roman", I: "upper-roman", disc: "disc", circle: "circle", square: "square" };
    const raw = attr(el, "type") ?? "";
    css.listStyle = map[raw] ?? map[type] ?? css.listStyle;
  }
  const style = attr(el, "style");
  if (style !== null) applyStyle(css, style, parent);
  return css;
}
