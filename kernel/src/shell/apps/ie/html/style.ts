// What each element of a page looks like: IE 5.5's built-in look for the
// HTML elements (its defaults: Times New Roman 12pt, blue links, 15 and 10
// pixel body margins), the old presentational attributes (<font>, bgcolor,
// align, ...), then the page's style sheets (./css's cascade) and the
// `style` attribute, !important ones last. Boxes are as IE 5.5 has them: a
// width or height is the border box's (padding and border in it) unless
// `box-sizing: content-box` says otherwise, and a height is only the least
// the box is (but for one that clips what overflows it). ::before and
// ::after are looks of their own, with their content's text. Colors are
// parsed by color-string.
import colorString from "color-string";
import type { FontFamily } from "@/fb";
import { parseDecls, unescape } from "./css";
import type { Cascade, Decl } from "./css";
import { now, span } from "./perf";
import type { DefaultTreeAdapterTypes } from "parse5";

export type Element = DefaultTreeAdapterTypes.Element;
export type Node = DefaultTreeAdapterTypes.Node;

export type Display =
  | "block"
  | "inline"
  | "none"
  | "list-item"
  | "table"
  | "row"
  | "cell"
  | "inline-block";
export type Align = "left" | "center" | "right";
/** A length CSS gave: pixels, or a percentage of the containing block's width. */
export type Len = { v: number; pct: boolean };
/** Top, right, bottom, left. */
export type Sides<T> = [T, T, T, T];
export type Position = "static" | "relative" | "absolute" | "fixed";
/** A linear gradient: which way it goes (degrees, CSS's: 180 is down) and its stops (where along it, 0 to 1; null: spread evenly). */
export type Gradient = {
  angle: number;
  stops: { color: number; at: number | null }[];
};
/** A background picture's address as the page gave it, and what it's relative to (null: the page). */
export type BgImage = { url: string; base: string | null };
export type Repeat = "repeat" | "repeat-x" | "repeat-y" | "no-repeat";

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
  listStyle:
    | "disc"
    | "circle"
    | "square"
    | "decimal"
    | "lower-alpha"
    | "upper-alpha"
    | "lower-roman"
    | "upper-roman"
    | "none";
  /** How many lists it's in. */
  lists: number;
  /** Custom properties (--name), for var(). */
  vars: Record<string, string> | null;
  /** null: normal (the font's own); else pixels, or a factor of the font size (`factor`, which is what's inherited then). */
  lineHeight: { v: number; factor: boolean } | null;
  /** The first line's indent. */
  indent: Len;
  letterSpacing: number;
  wordSpacing: number;
  transform: "none" | "uppercase" | "lowercase" | "capitalize";
  visible: boolean;
  /** Whether it or a box it's in has opacity 0: nothing in it shows, whatever its visibility. */
  faded: boolean;
  /** Not inherited. */
  display: Display;
  background: number | null;
  bgImage: BgImage | null;
  bgRepeat: Repeat;
  /** Where the picture's top left is: x and y (a percentage is of the room the box has beyond the picture). */
  bgPos: [Len, Len];
  /** How big the picture is drawn: width and height (null: auto), or as big as fits in the box, or covers it. */
  bgSize: BgSize;
  /** mask-image's picture, and how it's placed (as a background's): the background is drawn through its alpha. */
  maskImage: BgImage | null;
  maskRepeat: Repeat;
  maskPos: [Len, Len];
  maskSize: BgSize;
  gradient: Gradient | null;
  marginTop: number;
  marginBottom: number;
  marginLeft: number;
  marginRight: number;
  /** margin-left/right: auto. */
  autoLeft: boolean;
  autoRight: boolean;
  padding: Sides<number>;
  borderWidth: Sides<number>;
  borderStyle: Sides<string>;
  /** null: the text's color. */
  borderColor: Sides<number | null>;
  /** Whether CSS said anything of the border (an image in a link then has none of its own). */
  borderSet: boolean;
  width: Len | null;
  height: Len | null;
  minWidth: Len | null;
  maxWidth: Len | null;
  minHeight: Len | null;
  contentBox: boolean;
  float: "none" | "left" | "right";
  clear: "none" | "left" | "right" | "both";
  /** overflow other than visible (then it holds its floats). */
  overflow: boolean;
  /** A table's border-collapse: collapse (no spacing between its cells). */
  collapse: boolean;
  /** Whether it's a flex container (display: flex, a block; inline-flex, an inline block), and how: ./layout's layoutFlex. */
  flex: boolean;
  flexDir: "row" | "row-reverse" | "column" | "column-reverse";
  flexWrap: boolean;
  justify: string;
  alignItems: string;
  /** As a flex item: align-self ("auto": the container's align-items), flex-grow, flex-shrink, flex-basis (null: auto) and order. */
  alignSelf: string;
  grow: number;
  shrink: number;
  basis: Len | null;
  order: number;
  /** gap: between rows and between columns. */
  rowGap: Len;
  colGap: Len;
  /** Whether it's a grid container (display: grid or inline-grid): its tracks and areas as CSS gives them (./layout's layoutGrid parses them). */
  grid: boolean;
  gridCols: string | null;
  gridRows: string | null;
  gridAreas: string[][] | null;
  gridAutoRows: string | null;
  gridAutoCols: string | null;
  justifyItems: string;
  /** As a grid item: where it goes (grid-row-start, -end, grid-column-start, -end: "auto", a line, "span n" or an area's name), and justify-self. */
  gridPlace: [string, string, string, string];
  justifySelf: string;
  /** What overflows it is cut off (overflow: hidden, auto, scroll, clip). */
  clips: boolean;
  position: Position;
  /** top, right, bottom, left (null: auto). */
  inset: Sides<Len | null>;
  /** transform's translations, across and down (a percentage is of the box's own size); the other transforms aren't done. */
  translate: [Len, Len][];
  /** vertical-align: "" (baseline, as nobody said otherwise), a keyword, or "length" (`valignLen`, up). */
  valign: string;
  valignLen: Len | null;
  /** ::before's and ::after's content: the value as CSS gave it, then its text. */
  content: string | null;
};

export type BgSize = [Len | null, Len | null] | "contain" | "cover";

type BoxProps =
  | "display"
  | "background"
  | "bgImage"
  | "bgRepeat"
  | "bgPos"
  | "bgSize"
  | "maskImage"
  | "maskRepeat"
  | "maskPos"
  | "maskSize"
  | "flex"
  | "flexDir"
  | "flexWrap"
  | "justify"
  | "alignItems"
  | "alignSelf"
  | "grow"
  | "shrink"
  | "basis"
  | "order"
  | "rowGap"
  | "colGap"
  | "grid"
  | "gridCols"
  | "gridRows"
  | "gridAreas"
  | "gridAutoRows"
  | "gridAutoCols"
  | "justifyItems"
  | "gridPlace"
  | "justifySelf"
  | "gradient"
  | "marginTop"
  | "marginBottom"
  | "marginLeft"
  | "marginRight"
  | "autoLeft"
  | "autoRight"
  | "padding"
  | "borderWidth"
  | "borderStyle"
  | "borderColor"
  | "borderSet"
  | "width"
  | "height"
  | "minWidth"
  | "maxWidth"
  | "minHeight"
  | "contentBox"
  | "float"
  | "clear"
  | "overflow"
  | "collapse"
  | "clips"
  | "position"
  | "inset"
  | "translate"
  | "valign"
  | "valignLen"
  | "content";

/** What isn't inherited, as each element starts. */
export function boxDefaults(): Pick<Css, BoxProps> {
  return {
    display: "inline",
    background: null,
    bgImage: null,
    bgRepeat: "repeat",
    bgPos: [ZERO, ZERO],
    bgSize: [null, null],
    maskImage: null,
    maskRepeat: "repeat",
    maskPos: [ZERO, ZERO],
    maskSize: [null, null],
    flex: false,
    flexDir: "row",
    flexWrap: false,
    justify: "flex-start",
    alignItems: "stretch",
    alignSelf: "auto",
    grow: 0,
    shrink: 1,
    basis: null,
    order: 0,
    rowGap: ZERO,
    colGap: ZERO,
    grid: false,
    gridCols: null,
    gridRows: null,
    gridAreas: null,
    gridAutoRows: null,
    gridAutoCols: null,
    justifyItems: "stretch",
    gridPlace: ["auto", "auto", "auto", "auto"],
    justifySelf: "auto",
    gradient: null,
    marginTop: 0,
    marginBottom: 0,
    marginLeft: 0,
    marginRight: 0,
    autoLeft: false,
    autoRight: false,
    padding: [0, 0, 0, 0],
    borderWidth: [0, 0, 0, 0],
    borderStyle: ["none", "none", "none", "none"],
    borderColor: [null, null, null, null],
    borderSet: false,
    width: null,
    height: null,
    minWidth: null,
    maxWidth: null,
    minHeight: null,
    contentBox: false,
    float: "none",
    clear: "none",
    overflow: false,
    collapse: false,
    clips: false,
    position: "static",
    inset: [null, null, null, null],
    translate: [],
    valign: "",
    valignLen: null,
    content: null,
  };
}

const ZERO: Len = { v: 0, pct: false };

/** A border's width as it's drawn (none and hidden have none). */
export function borderOf(css: Css): Sides<number> {
  return css.borderWidth.map((w, k) =>
    css.borderStyle[k] === "none" || css.borderStyle[k] === "hidden" ? 0 : w,
  ) as Sides<number>;
}

/** Length `l` against `of` (the containing block's width). */
export function lenPx(l: Len | null, of: number): number | null {
  if (l === null) return null;
  return l.pct ? (l.v * of) / 100 : l.v;
}

/** The page's own colors (<body>'s attributes). */
export type PageColors = { text: number; link: number; background: number };

export const DEFAULT_COLORS: PageColors = {
  text: 0x000000,
  link: 0x0000ff,
  background: 0xffffff,
};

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
    vars: null,
    lineHeight: null,
    indent: ZERO,
    letterSpacing: 0,
    wordSpacing: 0,
    transform: "none",
    visible: true,
    faded: false,
    ...boxDefaults(),
    display: "block",
  };
}

const NONE = new Set([
  "head",
  "script",
  "style",
  "title",
  "meta",
  "link",
  "base",
  "template",
  "object",
  "embed",
  "param",
  "map",
  "area",
  "option",
  "optgroup",
  "datalist",
  "audio",
  "video",
  "source",
  "track",
  "svg",
  "math",
  "noembed",
  "noframes",
]);
const BLOCK = new Set([
  "html",
  "body",
  "div",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "dl",
  "dt",
  "dd",
  "menu",
  "dir",
  "blockquote",
  "pre",
  "xmp",
  "listing",
  "plaintext",
  "form",
  "center",
  "hr",
  "address",
  "header",
  "footer",
  "nav",
  "main",
  "section",
  "article",
  "aside",
  "figure",
  "figcaption",
  "fieldset",
  "legend",
  "details",
  "summary",
  "frameset",
  "frame",
  "noscript",
  "caption",
  "hgroup",
  "search",
  "dialog",
]);
/** The <hN> sizes (2em, 1.5em, 1.17em, 1em, 0.83em, 0.67em) and their margins (in em of their own size). */
const HEADINGS: Record<string, [number, number]> = {
  h1: [32, 0.67],
  h2: [24, 0.83],
  h3: [19, 1],
  h4: [16, 1.33],
  h5: [13, 1.67],
  h6: [11, 2.33],
};
/** <font size=1..7>. */
export const FONT_SIZES = [10, 13, 16, 18, 24, 32, 48];
const KEYWORD_SIZES: Record<string, number> = {
  "xx-small": 9,
  "x-small": 10,
  small: 13,
  medium: 16,
  large: 18,
  "x-large": 24,
  "xx-large": 32,
};

/** The text in `n`. */
export function textOf(n: Node): string {
  if (n.nodeName === "#text")
    return (n as DefaultTreeAdapterTypes.TextNode).value;
  if ("childNodes" in n) return n.childNodes.map(textOf).join("");
  return "";
}

export function attr(el: Element, name: string): string | null {
  for (const a of el.attrs) if (a.name === name) return a.value;
  return null;
}

/** A color as HTML and CSS write them ("red", "#f00", "rgb(...)", and the old attributes' bare "ff0000"); null if it isn't one. */
const colors = new Map<string, number | null>();

export function parseColor(s: string | null): number | null {
  if (s === null) return null;
  let c = colors.get(s);
  if (c === undefined) {
    c = colorOf(s);
    if (colors.size > 4000) colors.clear();
    colors.set(s, c);
  }
  return c;
}

/** A border's color: -1 currentcolor, TRANSPARENT nothing drawn (the border still takes its room), else the color. */
export const TRANSPARENT = -2;
function borderColorOf(w: string): number | null {
  const lower = w.trim().toLowerCase();
  if (lower === "currentcolor") return -1;
  if (lower === "transparent") return TRANSPARENT;
  const c = parseColor(w);
  if (c !== null) return c;
  const rgb = colorString.get.rgb(lower);
  return rgb !== null && rgb[3] === 0 ? TRANSPARENT : null;
}

function colorOf(s: string): number | null {
  let v = s.trim();
  if (v === "") return null;
  if (/^[0-9a-fA-F]{6}$/.test(v) || /^[0-9a-fA-F]{3}$/.test(v)) v = "#" + v;
  const c = colorString.get.rgb(v);
  if (c === null) return null;
  if (c.length > 3 && c[3] === 0) return null; // transparent
  return ((c[0] << 16) | (c[1] << 8) | c[2]) >>> 0;
}

/** What 1rem is: the root's font size (./layout sets it once <html>'s is known). */
let remPx = 16;
/** The window's size, for vw and the like, in the page's own pixels; and whether something asked how high it is. */
const view = { w: 0, h: 0 };
let byWindow = false;
export function setView(w: number, h: number): void {
  view.w = w;
  view.h = h;
  byWindow = false;
}
export const usedView = (): boolean => byWindow;
export function setRem(px: number): void {
  remPx = px;
}

/** A length in pixels (px, pt, em, rem, ex, %, a bare number); `em` is the font size, `pct` what 100% is. */
const lengths = new Map<string, { n: number; unit: string } | null>();

export function parseLength(s: string, em: number, pct: number): number | null {
  if (/^\s*(calc|min|max|clamp)\(/i.test(s)) return calcLength(s, em, pct);
  let l = lengths.get(s);
  if (l === undefined) {
    const m =
      /^\s*(-?[0-9]*\.?[0-9]+)\s*(px|pt|pc|em|rem|ex|%|in|cm|mm|[sld]?v(?:w|h|min|max))?\s*$/i.exec(
        s,
      );
    l =
      m === null
        ? null
        : {
            n: Number(m[1]),
            // (Small, large or dynamic: the window has one size.)
            unit: (m[2] ?? "px").toLowerCase().replace(/^[sld]v/, "v"),
          };
    if (lengths.size > 4000) lengths.clear();
    lengths.set(s, l);
  }
  if (l === null) return null;
  const n = l.n;
  switch (l.unit) {
    case "px":
      return n;
    case "pt":
      return (n * 4) / 3;
    case "pc":
      return n * 16;
    case "em":
      return n * em;
    case "rem":
      return n * remPx;
    case "ex":
      return (n * em) / 2;
    case "%":
      return (n * pct) / 100;
    case "vw":
    case "vh":
    case "vmin":
    case "vmax":
      byWindow ||= l.unit !== "vw";
      return (
        (n / 100) *
        (l.unit === "vw"
          ? view.w
          : l.unit === "vh"
            ? view.h
            : Math[l.unit === "vmin" ? "min" : "max"](view.w, view.h))
      );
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
    const f = raw
      .trim()
      .replace(/^["']|["']$/g, "")
      .toLowerCase();
    if (f === "") continue;
    if (/mono|courier|consolas|lucida console|fixedsys|terminal/.test(f))
      return "monospace";
    if (
      f === "sans-serif" ||
      /arial|helvetica|verdana|tahoma|trebuchet|geneva|sans|segoe|lucida|system-ui|calibri/.test(
        f,
      )
    )
      return "sans-serif";
    if (
      f === "serif" ||
      /times|georgia|garamond|palatino|book|roman|cambria/.test(f)
    )
      return "serif";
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

const SIDES = ["top", "right", "bottom", "left"];
const BORDER_STYLES = new Set([
  "none",
  "hidden",
  "solid",
  "dashed",
  "dotted",
  "double",
  "groove",
  "ridge",
  "inset",
  "outset",
]);
const BORDER_WIDTHS: Record<string, number> = { thin: 1, medium: 3, thick: 5 };

/** `value`'s var()s put in from `vars` (null if one isn't there and has no fallback). */
function substitute(
  value: string,
  vars: Record<string, string> | null,
  depth = 0,
  within: string[] = [],
): string | null {
  if (!value.includes("var(")) return value;
  if (depth > 8) return null;
  let out = "";
  let i = 0;
  for (;;) {
    const at = value.indexOf("var(", i);
    if (at < 0) break;
    out += value.slice(i, at);
    // The matching parenthesis.
    let d = 1;
    let j = at + 4;
    while (j < value.length && d > 0) {
      if (value[j] === "(") d++;
      else if (value[j] === ")") d--;
      j++;
    }
    const inner = value.slice(at + 4, j - 1);
    const comma = inner.indexOf(",");
    const name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
    // A property that refers to itself (in a cycle) is no value: its fallback is used.
    const own = vars !== null && name in vars && !within.includes(name);
    let v: string | null = own
      ? (vars as Record<string, string>)[name]
      : comma < 0
        ? null
        : inner.slice(comma + 1).trim();
    if (v !== null)
      v = substitute(v, vars, depth + 1, own ? [...within, name] : within);
    if (v === null) return null;
    out += v;
    i = j;
  }
  return out + value.slice(i);
}

/** Words of a value, not split inside parentheses ("1px solid rgb(0, 0, 0)"). */
const wordLists = new Map<string, string[]>();
function words(v: string): string[] {
  let w = wordLists.get(v);
  if (w === undefined) {
    w = splitWords(v);
    if (wordLists.size > 4000) wordLists.clear();
    wordLists.set(v, w);
  }
  return w;
}

/** `v` split at white space (or `sep`) outside parentheses and strings. */
function splitWords(v: string, sep = ""): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let from = 0;
  for (let i = 0; i <= v.length; i++) {
    const c = i < v.length ? v[i] : "";
    if (quote !== "") {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (
      c === "" ||
      (depth === 0 &&
        (sep === ""
          ? c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f"
          : c === sep))
    ) {
      const w = v.slice(from, i).trim();
      if (w !== "" || sep !== "") out.push(w);
      from = i + 1;
    }
  }
  return out;
}

/** A length or percentage that may be negative (offsets, indents); undefined if it isn't one, null for auto. */
function offsetLen(value: string, em: number): Len | null | undefined {
  const lower = value.toLowerCase();
  if (lower === "auto") return null;
  const pct = /^\s*(-?[0-9]*\.?[0-9]+)%\s*$/.exec(value);
  if (pct !== null) return { v: Number(pct[1]), pct: true };
  const n = parseLength(value, em, 0);
  return n === null ? undefined : { v: n, pct: false };
}

/** line-height's value (undefined if it isn't one). */
function lineHeightOf(
  value: string,
  size: number,
): Css["lineHeight"] | undefined {
  const lower = value.trim().toLowerCase();
  if (lower === "normal") return null;
  if (/^[0-9]*\.?[0-9]+$/.test(lower))
    return { v: Number(lower), factor: true };
  const n = parseLength(lower, size, size);
  return n === null || n < 0 ? undefined : { v: n, factor: false };
}

/** A gradient (linear-gradient(...) and its prefixed and repeating forms); null if it isn't one we draw. */
function gradientOf(value: string): Gradient | null {
  const m =
    /^(-webkit-|-moz-|-o-|-ms-)?(?:repeating-)?linear-gradient\((.*)\)$/i.exec(
      value.trim(),
    );
  if (m === null) return null;
  const args = splitWords(m[2], ",");
  if (args.length === 0) return null;
  let angle = 180;
  const first = args[0].trim().toLowerCase();
  const SIDE: Record<string, number> = {
    top: 0,
    right: 90,
    bottom: 180,
    left: 270,
  };
  const deg = /^(-?[0-9]*\.?[0-9]+)(deg|turn|rad|grad)$/.exec(first);
  if (deg !== null) {
    const n = Number(deg[1]);
    angle =
      deg[2] === "turn"
        ? n * 360
        : deg[2] === "rad"
          ? (n * 180) / Math.PI
          : deg[2] === "grad"
            ? n * 0.9
            : n;
    // The old prefixed syntax counted angles from the right, anticlockwise.
    if (m[1] !== undefined) angle = 90 - angle;
    args.shift();
  } else {
    const sides = (first.startsWith("to ") ? first.slice(3) : first).split(
      /\s+/,
    );
    if (sides.length > 0 && sides.every((w) => w in SIDE)) {
      // "to bottom right" is between them; the prefixed "top" is where it starts.
      let a =
        sides.length === 2
          ? (SIDE[sides[0]] +
              SIDE[sides[1]] +
              (sides.includes("top") && sides.includes("left") ? 360 : 0)) /
            2
          : SIDE[sides[0]];
      if (!first.startsWith("to ")) a += 180;
      angle = a;
      args.shift();
    }
  }
  const stops: Gradient["stops"] = [];
  for (const a of args) {
    const ws = splitWords(a);
    if (ws.length === 0) continue;
    const color = parseColor(ws[0]);
    // A stop we can't draw (transparent: no alpha here) is left out.
    if (color === null) continue;
    const at =
      ws.length > 1 && /%$/.test(ws[1])
        ? Number(ws[1].slice(0, -1)) / 100
        : null;
    stops.push({ color, at: at === null || Number.isNaN(at) ? null : at });
  }
  if (stops.length === 0) return null;
  return { angle: ((angle % 360) + 360) % 360, stops };
}

/** The first color a gradient of any kind has (what it's drawn as when it can't be drawn as one). */
function gradientColor(value: string): number | null {
  const m = /gradient\((.*)\)$/i.exec(value.trim());
  if (m === null) return null;
  for (const a of splitWords(m[1], ",")) {
    const c = parseColor(splitWords(a)[0] ?? "");
    if (c !== null) return c;
  }
  return null;
}

/** background-position's words: x and y. */
function bgPosOf(ws: string[], em: number): [Len, Len] | null {
  const KW: Record<string, number> = {
    left: 0,
    top: 0,
    center: 50,
    right: 100,
    bottom: 100,
  };
  const vals: { l: Len; kw: string }[] = [];
  for (const w of ws) {
    const lower = w.toLowerCase();
    if (lower in KW) vals.push({ l: { v: KW[lower], pct: true }, kw: lower });
    else {
      const l = offsetLen(w, em);
      if (l === undefined || l === null) return null;
      vals.push({ l, kw: "" });
    }
  }
  if (vals.length === 0) return null;
  if (vals.length === 1) {
    // One word: the other is center ("top" is center top).
    const v = vals[0];
    return v.kw === "top" || v.kw === "bottom"
      ? [{ v: 50, pct: true }, v.l]
      : [v.l, { v: 50, pct: true }];
  }
  // Two (the 3 and 4 value forms' offsets are left out): y first if it says so.
  const [a, b] = vals;
  if (
    a.kw === "top" ||
    a.kw === "bottom" ||
    b.kw === "left" ||
    b.kw === "right"
  )
    return [b.l, a.l];
  return [a.l, b.l];
}

const REPEATS = new Set([
  "repeat",
  "repeat-x",
  "repeat-y",
  "no-repeat",
  "space",
  "round",
]);

/** background-repeat's words. */
function repeatOf(ws: string[]): Repeat {
  if (ws.length === 1)
    return ws[0] === "space" || ws[0] === "round"
      ? "repeat"
      : (ws[0] as Repeat);
  const x = ws[0] !== "no-repeat";
  const y = ws[1] !== "no-repeat";
  return x && y ? "repeat" : x ? "repeat-x" : y ? "repeat-y" : "no-repeat";
}

/** A url(...)'s address. */
function urlOf(w: string): string | null {
  const m = /^url\(\s*(["']?)(.*?)\1\s*\)$/is.exec(w.trim());
  return m === null ? null : unescape(m[2]);
}

/** grid-template-areas' strings: each a row of names (. for none); null for none or rows that differ in length. */
function areasOf(value: string): string[][] | null {
  const rows = [...value.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) =>
    (m[1] ?? m[2])
      .trim()
      .split(/\s+/)
      .map((n) => (/^\.+$/.test(n) ? "." : n)),
  );
  if (rows.length === 0 || rows.some((r) => r.length !== rows[0].length))
    return null;
  return rows;
}

/** `v` split at `sep` where it isn't in parentheses or quotes. */
function splitTop(v: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let q = "";
  let start = 0;
  for (let i = 0; i < v.length; i++) {
    const ch = v[i];
    if (q !== "") {
      if (ch === q) q = "";
    } else if (ch === '"' || ch === "'") q = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && ch === sep) {
      out.push(v.slice(start, i));
      start = i + 1;
    }
  }
  out.push(v.slice(start));
  return out;
}

/** background-size's words: contain, cover, or a width and a height (auto, a length or a percentage of the box's). */
function bgSizeOf(ws: string[], em: number): BgSize | null {
  if (
    ws.length === 1 &&
    (ws[0].toLowerCase() === "contain" || ws[0].toLowerCase() === "cover")
  )
    return ws[0].toLowerCase() as "contain" | "cover";
  if (ws.length < 1 || ws.length > 2) return null;
  const one = (w: string): Len | null | undefined => {
    if (w.toLowerCase() === "auto") return null;
    const l = boxLen(w, em);
    return l === null ? undefined : l;
  };
  const x = one(ws[0]);
  const y = ws.length > 1 ? one(ws[1]) : null;
  if (x === undefined || y === undefined) return null;
  return [x, y];
}

/** calc(), min(), max() and clamp() of lengths (percentages of `pct`): + - * / and parentheses; null if it isn't one. */
function calcLength(s: string, em: number, pct: number): number | null {
  const toks = s
    .toLowerCase()
    .match(
      /[a-z-]+\(|-?(?:[0-9]*\.)?[0-9]+(?:e[-+]?[0-9]+)?(?:[a-z]+|%)?|[-+*/(),]/g,
    );
  if (toks === null) return null;
  let i = 0;
  const fail = (): never => {
    throw new RangeError("calc");
  };
  const args = (): number[] => {
    const out = [sum()];
    while (toks[i] === ",") {
      i++;
      out.push(sum());
    }
    if (toks[i++] !== ")") fail();
    return out;
  };
  const atom = (): number => {
    const t = toks[i++];
    if (t === undefined) return fail();
    if (t === "(" || t === "calc(") {
      const v = sum();
      if (toks[i++] !== ")") fail();
      return v;
    }
    if (t === "min(") return Math.min(...args());
    if (t === "max(") return Math.max(...args());
    if (t === "clamp(") {
      const a = args();
      if (a.length !== 3) fail();
      return Math.max(a[0], Math.min(a[1], a[2]));
    }
    if (t === "-") return -atom();
    const m = /^(-?(?:[0-9]*\.)?[0-9]+(?:e[-+]?[0-9]+)?)([a-z]+|%)?$/.exec(t);
    if (m === null) return fail();
    if (m[2] === undefined) return Number(m[1]);
    const v = parseLength(m[1] + m[2], em, pct);
    return v === null ? fail() : v;
  };
  const product = (): number => {
    let v = atom();
    while (toks[i] === "*" || toks[i] === "/") {
      const op = toks[i++];
      const w = atom();
      v = op === "*" ? v * w : v / w;
    }
    return v;
  };
  const sum = (): number => {
    let v = product();
    while (toks[i] === "+" || toks[i] === "-") {
      const op = toks[i++];
      const w = product();
      v = op === "+" ? v + w : v - w;
    }
    return v;
  };
  try {
    const v = sum();
    return i === toks.length && Number.isFinite(v) ? v : null;
  } catch (e) {
    if (e instanceof RangeError) return null;
    throw e;
  }
}

/** One background layer's image: a picture or a gradient (the background color, if it's a gradient that can't be drawn). */
function bgImage(css: Css, w: string, base: string | null): boolean {
  const url = urlOf(w);
  if (url !== null) {
    css.bgImage = url === "" ? null : { url, base };
    return true;
  }
  if (/gradient\(/i.test(w)) {
    css.gradient = gradientOf(w);
    if (css.gradient === null) {
      // One with nothing to draw (all transparent) is no picture: a layer under it may have one.
      const c = gradientColor(w);
      if (c === null) return false;
      if (css.background === null) css.background = c;
    }
    return true;
  }
  return false;
}

/** The `background` shorthand: every layer's picture, repeat and position, and the last layer's color (what it doesn't say goes back to none). */
function backgroundShorthand(
  css: Css,
  value: string,
  base: string | null,
): void {
  css.background = null;
  css.bgImage = null;
  css.gradient = null;
  css.bgRepeat = "repeat";
  css.bgPos = [ZERO, ZERO];
  css.bgSize = [null, null];
  const layers = splitWords(value, ",");
  // The first layer that has a picture is the one drawn (the others are under it).
  let picked = false;
  layers.forEach((layer, k) => {
    const last = k === layers.length - 1;
    const ws = splitWords(layer);
    const slash = ws.indexOf("/");
    const before = slash < 0 ? ws : ws.slice(0, slash);
    const pos: string[] = [];
    const reps: string[] = [];
    let image = false;
    for (const w of before.flatMap((x) =>
      x.includes("/") && !x.startsWith("url(") ? x.split("/").slice(0, 1) : [x],
    )) {
      const lower = w.toLowerCase();
      if (/^(url\(|.*gradient\()/i.test(w)) {
        if (!picked) image = bgImage(css, w, base);
      } else if (REPEATS.has(lower)) reps.push(lower);
      else if (
        /^(left|right|top|bottom|center)$/.test(lower) ||
        /^-?[0-9.]/.test(lower)
      )
        pos.push(w);
      else if (last && lower !== "none") {
        const c = parseColor(w);
        if (c !== null) css.background = c;
      }
    }
    if (image && !picked) {
      picked = true;
      if (reps.length > 0) css.bgRepeat = repeatOf(reps);
      const p = bgPosOf(pos, css.size);
      if (p !== null) css.bgPos = p;
      if (slash >= 0) {
        // The words just after the slash that are sizes.
        const after: string[] = [];
        for (const w of ws.slice(slash + 1)) {
          if (
            after.length === 2 ||
            !/^(auto|contain|cover|calc\(|min\(|max\(|clamp\(|-?[0-9.])/i.test(
              w,
            )
          )
            break;
          after.push(w);
        }
        const z = bgSizeOf(after, css.size);
        if (z !== null) css.bgSize = z;
      }
    }
  });
}

/** ::before's or ::after's content as text (null: none, so there's no box). */
function contentText(value: string, el: Element): string | null {
  const lower = value.trim().toLowerCase();
  if (lower === "none" || lower === "normal" || lower === "") return null;
  let out = "";
  for (const w of splitWords(value)) {
    const q = w[0];
    if (q === '"' || q === "'")
      out += unescape(
        w.slice(1, w.endsWith(q) && w.length > 1 ? -1 : undefined),
      );
    else {
      const a = /^attr\(\s*([-\w]+)\s*\)$/i.exec(w);
      if (a !== null) out += attr(el, a[1].toLowerCase()) ?? "";
      else if (/^open-quote$/i.test(w)) out += "\u201c";
      else if (/^close-quote$/i.test(w)) out += "\u201d";
      else if (/^(no-open-quote|no-close-quote)$/i.test(w)) out += "";
      // counter(), url() and the rest give nothing.
    }
  }
  // Icon fonts' characters (the private use areas) aren't anything in our fonts.
  return out.replace(/[\ue000-\uf8ff]|[\udb80-\udbff][\udc00-\udfff]/g, "");
}

/** 1 to 4 values for the four sides, as margin and padding take them. */
function fourSides<T>(vals: (T | null)[]): Sides<T> | null {
  if (vals.length === 0 || vals.length > 4 || vals.some((v) => v === null))
    return null;
  const [t, r = t, b = t, l = r] = vals as T[];
  return [t, r, b, l];
}

/** A length or percentage for width and the like; undefined if it isn't one, null for auto/none. */
function boxLen(value: string, em: number): Len | null | undefined {
  const lower = value.toLowerCase();
  // calc() and the like, with a percentage in it, aren't one Len.
  if (/^\s*(calc|min|max|clamp)\(/.test(lower) && lower.includes("%"))
    return undefined;
  if (
    lower === "auto" ||
    lower === "none" ||
    lower === "initial" ||
    lower === "fit-content" ||
    lower === "max-content" ||
    lower === "min-content"
  )
    return null;
  const pct = /^\s*(-?[0-9]*\.?[0-9]+)%\s*$/.exec(value);
  if (pct !== null) return { v: Number(pct[1]), pct: true };
  const n = parseLength(value, em, 0);
  if (n === null || n < 0) return undefined;
  return { v: n, pct: false };
}

function borderWidth(w: string, em: number): number | null {
  const lower = w.toLowerCase();
  if (lower in BORDER_WIDTHS) return BORDER_WIDTHS[lower];
  const n = parseLength(w, em, 0);
  return n === null || n < 0 ? null : Math.round(n);
}

/** border, border-top, ...: width, style and color in any order. */
function borderShorthand(css: Css, sides: number[], value: string): void {
  let width = 3;
  let style = "none";
  let color: number | null = null;
  for (const w of words(value)) {
    const lower = w.toLowerCase();
    if (BORDER_STYLES.has(lower)) style = lower;
    else if (borderWidth(w, css.size) !== null)
      width = borderWidth(w, css.size) as number;
    else {
      const c = borderColorOf(w);
      if (c !== null) color = c === -1 ? null : c;
    }
  }
  for (const k of sides) {
    css.borderWidth[k] = width;
    css.borderStyle[k] = style;
    css.borderColor[k] = color;
  }
  css.borderSet = true;
}

/** Applies declarations, in order. */
function applyDecls(css: Css, decls: Decl[], parent: Css): void {
  for (let k = 0; k < decls.length; k++) {
    const d = decls[k];
    if (d.prop.charCodeAt(0) === 45 && d.prop.charCodeAt(1) === 45) continue;
    if (!d.vars) applyDecl(css, d.prop, d.value, d.lower, parent, d.base);
    else {
      const sub = substitute(d.value, css.vars);
      if (sub !== null) {
        const v = sub.trim();
        applyDecl(css, d.prop, v, v.toLowerCase(), parent, d.base);
      }
    }
  }
}

/** Applies one property: `value`, and it in lower case (its url()s relative to `base`). */
function applyDecl(
  css: Css,
  prop: string,
  value: string,
  lower: string,
  parent: Css,
  base: string | null,
): void {
  if (lower === "inherit") {
    inherit(css, prop, parent);
    return;
  }
  if (
    lower === "initial" ||
    lower === "unset" ||
    lower === "revert" ||
    lower === "revert-layer"
  )
    return;
  const sideOf = (p: string) => SIDES.indexOf(p);
  switch (prop) {
    case "color": {
      const c = lower === "currentcolor" ? parent.color : parseColor(value);
      if (c !== null) css.color = c;
      break;
    }
    case "background-color": {
      const c = parseColor(value);
      if (c !== null) css.background = c;
      else if (lower === "transparent") css.background = null;
      break;
    }
    case "background":
      backgroundShorthand(css, value, base);
      break;
    case "background-image":
      css.bgImage = null;
      css.gradient = null;
      // The first layer that has a picture (the others are under it).
      for (const layer of splitWords(value, ","))
        if (bgImage(css, layer.trim(), base)) break;
      break;
    case "background-repeat": {
      const ws = words(lower);
      if (ws.length > 0 && ws.length <= 2 && ws.every((w) => REPEATS.has(w)))
        css.bgRepeat = repeatOf(ws);
      break;
    }
    case "mask-image":
    case "-webkit-mask-image": {
      const u = urlOf(splitWords(value, ",")[0] ?? "");
      css.maskImage = u === null || u === "" ? null : { url: u, base };
      break;
    }
    case "mask-repeat":
    case "-webkit-mask-repeat": {
      const ws = words(lower);
      if (ws.length > 0 && ws.length <= 2 && ws.every((w) => REPEATS.has(w)))
        css.maskRepeat = repeatOf(ws);
      break;
    }
    case "mask-position":
    case "-webkit-mask-position": {
      const p = bgPosOf(words(splitWords(value, ",")[0] ?? ""), css.size);
      if (p !== null) css.maskPos = p;
      break;
    }
    case "mask-size":
    case "-webkit-mask-size": {
      const z = bgSizeOf(splitWords(splitWords(value, ",")[0] ?? ""), css.size);
      if (z !== null) css.maskSize = z;
      break;
    }
    case "mask":
    case "-webkit-mask": {
      // The shorthand: its picture, repeat and position (the rest as they start).
      css.maskImage = null;
      css.maskRepeat = "repeat";
      css.maskPos = [ZERO, ZERO];
      css.maskSize = [null, null];
      const ws = splitWords(splitWords(value, ",")[0] ?? "");
      const pos: string[] = [];
      const reps: string[] = [];
      for (const w of ws) {
        const u = urlOf(w);
        if (u !== null) css.maskImage = u === "" ? null : { url: u, base };
        else if (REPEATS.has(w.toLowerCase())) reps.push(w.toLowerCase());
        else if (
          /^(left|right|top|bottom|center)$/i.test(w) ||
          /^-?[0-9.]/.test(w)
        )
          pos.push(w);
      }
      if (reps.length > 0) css.maskRepeat = repeatOf(reps);
      const p = bgPosOf(pos, css.size);
      if (p !== null) css.maskPos = p;
      break;
    }
    case "background-size": {
      const z = bgSizeOf(splitWords(splitWords(value, ",")[0] ?? ""), css.size);
      if (z !== null) css.bgSize = z;
      break;
    }
    case "background-position": {
      const p = bgPosOf(words(splitWords(value, ",")[0] ?? ""), css.size);
      if (p !== null) css.bgPos = p;
      break;
    }
    case "font-weight":
      css.bold = lower === "bold" || lower === "bolder" || Number(lower) >= 600;
      break;
    case "font-style":
      css.italic = lower === "italic" || lower.startsWith("oblique");
      break;
    case "font-family": {
      const f = familyOf(value);
      if (f !== null) css.family = f;
      break;
    }
    case "font-size": {
      if (lower in KEYWORD_SIZES) css.size = KEYWORD_SIZES[lower];
      else if (lower === "smaller")
        css.size = Math.max(9, Math.round(parent.size / 1.2));
      else if (lower === "larger") css.size = Math.round(parent.size * 1.2);
      else {
        const n = parseLength(value, parent.size, parent.size);
        if (n !== null && n > 0)
          css.size = Math.max(6, Math.min(96, Math.round(n)));
      }
      break;
    }
    case "font": {
      // The size and the family, as "bold 12px Verdana, sans-serif" has them; what it doesn't say goes back to normal.
      const m =
        /(?:^|\s)([0-9.]+(?:px|pt|em|rem|%)|xx-small|x-small|small|medium|large|x-large|xx-large)(?:\s*\/\s*(\S+))?\s+(.+)$/.exec(
          lower,
        );
      if (m === null) break;
      if (m[1] in KEYWORD_SIZES) css.size = KEYWORD_SIZES[m[1]];
      else {
        const n = parseLength(m[1], parent.size, parent.size);
        if (n !== null && n > 0)
          css.size = Math.max(6, Math.min(96, Math.round(n)));
      }
      css.lineHeight =
        m[2] === undefined ? null : (lineHeightOf(m[2], css.size) ?? null);
      const f = familyOf(m[3]);
      if (f !== null) css.family = f;
      const before = lower.slice(0, m.index + 1);
      css.bold = /\b(bold|bolder|[6-9]00)\b/.test(before);
      css.italic = /\b(italic|oblique)\b/.test(before);
      break;
    }
    case "text-align":
      if (
        lower === "center" ||
        lower === "-webkit-center" ||
        lower === "-moz-center"
      )
        css.align = "center";
      else if (lower === "right" || lower === "end") css.align = "right";
      else if (lower === "left" || lower === "start" || lower === "justify")
        css.align = "left";
      break;
    case "text-decoration":
    case "text-decoration-line":
      css.underline = lower.includes("underline");
      css.strike = lower.includes("line-through");
      break;
    case "line-height": {
      const l = lineHeightOf(value, css.size);
      if (l !== undefined) css.lineHeight = l;
      break;
    }
    case "text-indent": {
      const l = offsetLen(value, css.size);
      if (l !== undefined && l !== null) css.indent = l;
      break;
    }
    case "letter-spacing":
    case "word-spacing": {
      const n = lower === "normal" ? 0 : parseLength(value, css.size, 0);
      if (n === null) break;
      if (prop === "letter-spacing") css.letterSpacing = n;
      else css.wordSpacing = n;
      break;
    }
    case "text-transform":
      if (
        lower === "none" ||
        lower === "uppercase" ||
        lower === "lowercase" ||
        lower === "capitalize"
      )
        css.transform = lower;
      break;
    case "visibility":
      if (lower === "visible") css.visible = true;
      else if (lower === "hidden" || lower === "collapse") css.visible = false;
      break;
    case "opacity": {
      // Only none at all is drawn as such (no translucency): what pages hide that way (check boxes under labels, menus) is gone.
      const n = lower.endsWith("%")
        ? parseFloat(lower) / 100
        : parseFloat(lower);
      if (!Number.isNaN(n)) css.faded = parent.faded || n <= 0;
      break;
    }
    case "transform": {
      const moves: [Len, Len][] = [];
      const zero: Len = { v: 0, pct: false };
      const len = (w: string | undefined) =>
        w === undefined ? zero : (offsetLen(w.trim(), css.size) ?? zero);
      for (const m of value.matchAll(/translate(x|y|3d)?\(([^)]*)\)/gi)) {
        const args = m[2].split(",");
        const kind = (m[1] ?? "").toLowerCase();
        moves.push(
          kind === "x"
            ? [len(args[0]), zero]
            : kind === "y"
              ? [zero, len(args[0])]
              : [len(args[0]), len(args[1])],
        );
      }
      css.translate = moves;
      break;
    }
    case "position":
      if (
        lower === "static" ||
        lower === "relative" ||
        lower === "absolute" ||
        lower === "fixed"
      )
        css.position = lower;
      else if (lower === "sticky" || lower === "-webkit-sticky")
        css.position = "static";
      break;
    case "top":
    case "right":
    case "bottom":
    case "left": {
      const l = offsetLen(value, css.size);
      if (l !== undefined) css.inset[sideOf(prop)] = l;
      break;
    }
    case "inset": {
      const sides = fourSides(
        words(value).map((w) => {
          const l = offsetLen(w, css.size);
          return l === undefined ? null : { l };
        }),
      );
      if (sides !== null)
        css.inset = sides.map((x) => x.l) as Sides<Len | null>;
      break;
    }
    case "vertical-align":
      if (
        /^(baseline|sub|super|top|middle|bottom|text-top|text-bottom)$/.test(
          lower,
        )
      ) {
        css.valign = lower;
        css.valignLen = null;
      } else {
        const l = offsetLen(value, css.size);
        if (l !== undefined && l !== null) {
          css.valign = "length";
          css.valignLen = l;
        }
      }
      break;
    case "content":
      css.content = value;
      break;
    case "white-space":
      css.pre =
        lower === "pre" || lower === "pre-wrap" || lower === "break-spaces";
      css.nowrap = lower === "nowrap";
      break;
    case "display":
      if (lower === "none") css.display = "none";
      else if (
        lower === "block" ||
        lower === "flex" ||
        lower === "grid" ||
        lower === "table" ||
        lower === "table-row" ||
        lower === "flow-root" ||
        lower === "table-row-group" ||
        lower === "table-caption"
      )
        css.display = "block";
      else if (lower === "inline" || lower === "contents")
        css.display = "inline";
      else if (
        lower === "inline-block" ||
        lower === "inline-flex" ||
        lower === "inline-grid" ||
        lower === "table-cell" ||
        lower === "inline-table"
      )
        css.display = "inline-block";
      else if (lower === "list-item") css.display = "list-item";
      if (lower === "flow-root") css.overflow = true;
      css.flex =
        lower === "flex" ||
        lower === "inline-flex" ||
        lower === "-webkit-flex" ||
        lower === "-webkit-inline-flex";
      css.grid = lower === "grid" || lower === "inline-grid";
      if (lower === "-webkit-flex") css.display = "block";
      else if (lower === "-webkit-inline-flex") css.display = "inline-block";
      break;
    case "flex-direction":
      if (
        lower === "row" ||
        lower === "row-reverse" ||
        lower === "column" ||
        lower === "column-reverse"
      )
        css.flexDir = lower;
      break;
    case "flex-wrap":
      if (lower === "nowrap" || lower === "wrap" || lower === "wrap-reverse")
        css.flexWrap = lower !== "nowrap";
      break;
    case "flex-flow":
      for (const w of words(lower)) {
        if (
          w === "row" ||
          w === "row-reverse" ||
          w === "column" ||
          w === "column-reverse"
        )
          css.flexDir = w;
        else if (w === "nowrap" || w === "wrap" || w === "wrap-reverse")
          css.flexWrap = w !== "nowrap";
      }
      break;
    case "justify-content":
      css.justify = lower.replace(/^(safe|unsafe)\s+/, "");
      break;
    case "align-items":
      css.alignItems = lower
        .replace(/^(safe|unsafe)\s+/, "")
        .replace(/^(first|last)\s+/, "");
      break;
    case "align-self":
      css.alignSelf = lower
        .replace(/^(safe|unsafe)\s+/, "")
        .replace(/^(first|last)\s+/, "");
      break;
    case "flex-grow":
    case "flex-shrink": {
      const n = Number(lower);
      if (lower !== "" && Number.isFinite(n) && n >= 0) {
        if (prop === "flex-grow") css.grow = n;
        else css.shrink = n;
      }
      break;
    }
    case "flex-basis": {
      if (lower === "auto" || lower === "content") css.basis = null;
      else {
        const l = boxLen(value, css.size);
        if (l !== undefined) css.basis = l;
      }
      break;
    }
    case "flex": {
      // none: 0 0 auto; auto: 1 1 auto; a number alone: n 1 0; else grow, shrink and basis in any order.
      if (lower === "none") [css.grow, css.shrink, css.basis] = [0, 0, null];
      else if (lower === "auto")
        [css.grow, css.shrink, css.basis] = [1, 1, null];
      else if (lower === "initial")
        [css.grow, css.shrink, css.basis] = [0, 1, null];
      else {
        const nums: number[] = [];
        let basis: Len | null | undefined;
        for (const w of words(lower)) {
          if (/^[0-9]*\.?[0-9]+$/.test(w) && nums.length < 2)
            nums.push(Number(w));
          else if (w === "auto" || w === "content") basis = null;
          else {
            const l = boxLen(w, css.size);
            if (l !== undefined) basis = l;
          }
        }
        if (nums.length === 0 && basis === undefined) break;
        css.grow = nums[0] ?? 1;
        css.shrink = nums[1] ?? 1;
        css.basis = basis === undefined ? ZERO : basis;
      }
      break;
    }
    case "grid-template-columns":
      css.gridCols = lower === "none" ? null : lower;
      break;
    case "grid-template-rows":
      css.gridRows = lower === "none" ? null : lower;
      break;
    case "grid-template-areas":
      css.gridAreas = areasOf(value);
      break;
    case "grid-template": {
      // none; rows / columns; or areas with their rows' sizes after each, then / columns.
      if (lower === "none") {
        css.gridRows = css.gridCols = null;
        css.gridAreas = null;
        break;
      }
      const slash = splitTop(value, "/");
      const rows = slash[0] ?? "";
      css.gridCols = slash.length > 1 ? slash[1].trim().toLowerCase() : null;
      if (/["']/.test(rows)) {
        css.gridAreas = areasOf(rows);
        const sizes = rows
          .replace(/"[^"]*"|'[^']*'/g, "\u0000")
          .split("\u0000")
          .slice(1)
          .map((t) => t.trim().toLowerCase() || "auto");
        css.gridRows = sizes.join(" ");
      } else css.gridRows = rows.trim().toLowerCase();
      break;
    }
    case "grid-auto-rows":
      css.gridAutoRows = lower;
      break;
    case "grid-auto-columns":
      css.gridAutoCols = lower;
      break;
    case "justify-items":
      css.justifyItems = lower.replace(/^(safe|unsafe|legacy)\s+/, "");
      break;
    case "justify-self":
      css.justifySelf = lower.replace(/^(safe|unsafe)\s+/, "");
      break;
    case "grid-row-start":
    case "grid-row-end":
    case "grid-column-start":
    case "grid-column-end": {
      const k = [
        "grid-row-start",
        "grid-row-end",
        "grid-column-start",
        "grid-column-end",
      ].indexOf(prop);
      const p: [string, string, string, string] = [...css.gridPlace];
      // Areas' names keep their case.
      p[k] = value.trim();
      css.gridPlace = p;
      break;
    }
    case "grid-row":
    case "grid-column": {
      // start / end; a name alone is that area's both ends; anything else alone, auto at the end.
      const parts = splitTop(value, "/").map((t) => t.trim());
      const a = parts[0] ?? "auto";
      const b =
        parts[1] ??
        (/^-?[a-z_][-\w]*$/i.test(a) &&
        a.toLowerCase() !== "auto" &&
        !/^span/i.test(a)
          ? a
          : "auto");
      const p: [string, string, string, string] = [...css.gridPlace];
      if (prop === "grid-row") [p[0], p[1]] = [a, b];
      else [p[2], p[3]] = [a, b];
      css.gridPlace = p;
      break;
    }
    case "grid-area": {
      // row-start / column-start / row-end / column-end; a name stands for what's left out.
      const parts = splitTop(value, "/").map((t) => t.trim());
      const a = parts[0] ?? "auto";
      const named = (v: string) =>
        /^-?[a-z_][-\w]*$/i.test(v) &&
        v.toLowerCase() !== "auto" &&
        !/^span/i.test(v);
      const c = parts[1] ?? (named(a) ? a : "auto");
      const b = parts[2] ?? (named(a) ? a : "auto");
      const d = parts[3] ?? (named(c) ? c : "auto");
      css.gridPlace = [a, b, c, d];
      break;
    }
    case "order": {
      const n = parseInt(lower, 10);
      if (!Number.isNaN(n)) css.order = n;
      break;
    }
    case "gap":
    case "grid-gap":
    case "row-gap":
    case "column-gap":
    case "grid-row-gap":
    case "grid-column-gap": {
      const ws = words(lower);
      const one = (w: string): Len | null =>
        w === "normal" ? ZERO : (boxLen(w, css.size) ?? null);
      const a = one(ws[0] ?? "");
      if (a === null) break;
      if (prop === "gap" || prop === "grid-gap") {
        css.rowGap = a;
        css.colGap = ws.length > 1 ? (one(ws[1]) ?? a) : a;
      } else if (prop.includes("row")) css.rowGap = a;
      else css.colGap = a;
      break;
    }
    case "list-style-type":
    case "list-style":
      for (const w of lower.split(/\s+/))
        if (
          /^(disc|circle|square|decimal|lower-alpha|upper-alpha|lower-roman|upper-roman|none|lower-latin|upper-latin|decimal-leading-zero)$/.test(
            w,
          )
        )
          css.listStyle = (
            w === "lower-latin"
              ? "lower-alpha"
              : w === "upper-latin"
                ? "upper-alpha"
                : w === "decimal-leading-zero"
                  ? "decimal"
                  : w
          ) as Css["listStyle"];
      break;
    case "margin-top":
    case "margin-bottom":
    case "margin-left":
    case "margin-right": {
      const k = sideOf(prop.slice(7));
      if (k === 3 || k === 1) {
        if (k === 3) css.autoLeft = lower === "auto";
        else css.autoRight = lower === "auto";
      }
      const n = lower === "auto" ? 0 : parseLength(value, css.size, 0);
      if (n === null) break;
      if (k === 0) css.marginTop = n;
      else if (k === 1) css.marginRight = n;
      else if (k === 2) css.marginBottom = n;
      else css.marginLeft = n;
      break;
    }
    case "margin": {
      const ws = words(value);
      const sides = fourSides(
        ws.map((p) =>
          p.toLowerCase() === "auto" ? 0 : parseLength(p, css.size, 0),
        ),
      );
      if (sides === null) break;
      [css.marginTop, css.marginRight, css.marginBottom, css.marginLeft] =
        sides;
      const autos = fourSides(ws.map((p) => p.toLowerCase() === "auto"));
      if (autos !== null) {
        css.autoRight = autos[1];
        css.autoLeft = autos[3];
      }
      break;
    }
    case "padding": {
      const sides = fourSides(
        words(value).map((p) => parseLength(p, css.size, 0)),
      );
      if (sides !== null && sides.every((n) => n >= 0)) css.padding = sides;
      break;
    }
    case "padding-top":
    case "padding-right":
    case "padding-bottom":
    case "padding-left": {
      const n = parseLength(value, css.size, 0);
      if (n !== null && n >= 0) css.padding[sideOf(prop.slice(8))] = n;
      break;
    }
    case "border":
      borderShorthand(css, [0, 1, 2, 3], value);
      break;
    case "border-top":
    case "border-right":
    case "border-bottom":
    case "border-left":
      borderShorthand(css, [sideOf(prop.slice(7))], value);
      break;
    case "border-width": {
      const sides = fourSides(
        words(value).map((w) => borderWidth(w, css.size)),
      );
      if (sides !== null) css.borderWidth = sides;
      css.borderSet = true;
      break;
    }
    case "border-style": {
      const sides = fourSides(
        words(lower).map((w) => (BORDER_STYLES.has(w) ? w : null)),
      );
      if (sides !== null) css.borderStyle = sides;
      css.borderSet = true;
      break;
    }
    case "border-color": {
      const sides = fourSides(words(value).map(borderColorOf));
      if (sides !== null)
        css.borderColor = sides.map((c) => (c === -1 ? null : c)) as Sides<
          number | null
        >;
      break;
    }
    case "border-top-width":
    case "border-right-width":
    case "border-bottom-width":
    case "border-left-width": {
      const n = borderWidth(value, css.size);
      if (n !== null) css.borderWidth[sideOf(prop.split("-")[1])] = n;
      css.borderSet = true;
      break;
    }
    case "border-top-style":
    case "border-right-style":
    case "border-bottom-style":
    case "border-left-style":
      if (BORDER_STYLES.has(lower))
        css.borderStyle[sideOf(prop.split("-")[1])] = lower;
      css.borderSet = true;
      break;
    case "border-top-color":
    case "border-right-color":
    case "border-bottom-color":
    case "border-left-color": {
      const c = borderColorOf(value);
      if (c !== null)
        css.borderColor[sideOf(prop.split("-")[1])] = c === -1 ? null : c;
      break;
    }
    case "width":
    case "height":
    case "min-width":
    case "max-width":
    case "min-height": {
      const l = boxLen(value, css.size);
      if (l === undefined) break;
      if (prop === "width") css.width = l;
      else if (prop === "height") css.height = l;
      else if (prop === "min-width") css.minWidth = l;
      else if (prop === "max-width") css.maxWidth = l;
      else css.minHeight = l;
      break;
    }
    case "border-collapse":
      css.collapse = lower === "collapse";
      break;
    case "box-sizing":
      css.contentBox = lower === "content-box";
      break;
    case "float":
      if (lower === "left" || lower === "right" || lower === "none")
        css.float = lower;
      else if (lower === "inline-start") css.float = "left";
      else if (lower === "inline-end") css.float = "right";
      break;
    case "clear":
      if (
        lower === "left" ||
        lower === "right" ||
        lower === "both" ||
        lower === "none"
      )
        css.clear = lower;
      break;
    case "overflow":
    case "overflow-x":
    case "overflow-y": {
      const ws = lower.split(/\s+/);
      css.overflow = ws.some((w) => w !== "visible" && w !== "clip");
      const clips = ws.some(
        (w) =>
          w === "hidden" ||
          w === "auto" ||
          w === "scroll" ||
          w === "clip" ||
          w === "overlay",
      );
      // One axis that's visible leaves what the other said.
      if (prop === "overflow" || clips) css.clips = clips;
      break;
    }
  }
}

/** `prop: inherit`. */
function inherit(css: Css, prop: string, parent: Css): void {
  switch (prop) {
    case "color":
      css.color = parent.color;
      break;
    case "background-color":
    case "background":
      css.background = parent.background;
      break;
    case "font-weight":
      css.bold = parent.bold;
      break;
    case "font-style":
      css.italic = parent.italic;
      break;
    case "font-family":
      css.family = parent.family;
      break;
    case "font-size":
      css.size = parent.size;
      break;
    case "line-height":
      css.lineHeight = parent.lineHeight;
      break;
    case "visibility":
      css.visible = parent.visible;
      break;
    case "opacity":
      css.faded = parent.faded;
      break;
    case "font":
      css.bold = parent.bold;
      css.italic = parent.italic;
      css.size = parent.size;
      css.family = parent.family;
      break;
    case "text-align":
      css.align = parent.align;
      break;
    case "width":
      css.width = parent.width;
      break;
    case "float":
      css.float = parent.float;
      break;
  }
}

/** The custom properties of `decls` over the inherited ones. */
function customProps(css: Css, groups: Decl[][]): void {
  let vars: Record<string, string> | null = null;
  for (const decls of groups)
    for (const d of decls)
      if (d.prop.startsWith("--")) {
        if (vars === null) vars = { ...(css.vars ?? {}) };
        vars[d.prop] = d.value;
      }
  if (vars !== null) css.vars = vars;
}

/** Element `el`'s look, inside `parent`'s. */
export function computeCss(
  el: Element,
  parent: Css,
  colors: PageColors,
  cascade: Cascade | null = null,
): Css {
  const t0 = now();
  const tag = el.tagName;
  const css: Css = { ...parent, ...boxDefaults() };
  // A <dialog> shows only while it's open.
  if (
    NONE.has(tag) ||
    attr(el, "hidden") !== null ||
    (tag === "dialog" && attr(el, "open") === null)
  )
    css.display = "none";
  else if (BLOCK.has(tag)) css.display = "block";
  else if (tag === "li") css.display = "list-item";
  else if (tag === "table") css.display = "table";
  else if (tag === "tr") css.display = "row";
  else if (tag === "td" || tag === "th") css.display = "cell";
  else if (tag === "thead" || tag === "tbody" || tag === "tfoot")
    css.display = "block";
  else if (
    tag === "input" &&
    (attr(el, "type") ?? "").toLowerCase() === "hidden"
  )
    css.display = "none";
  else if (
    tag === "img" ||
    tag === "iframe" ||
    tag === "canvas" ||
    tag === "input" ||
    tag === "button" ||
    tag === "select" ||
    tag === "textarea"
  )
    css.display = "inline-block";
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
      if (tag !== "small") css.valign = tag === "sub" ? "sub" : "super";
      break;
    case "input":
    case "button":
    case "select":
    case "textarea":
      // Controls have the system's font and colors, not the page's, unless CSS says so (font: inherit too).
      css.family = "pixel";
      css.size = 13;
      css.bold = css.italic = css.underline = css.strike = false;
      css.color = 0x000000;
      css.lineHeight = null;
      css.letterSpacing = css.wordSpacing = 0;
      css.transform = "none";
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
      css.padding[3] = 40;
      // Only a list that isn't in another list has margins; the bullets go disc, circle, square as they nest.
      css.marginTop = css.marginBottom = parent.lists === 0 ? em(1) : 0;
      css.listStyle =
        tag === "ol"
          ? "decimal"
          : parent.lists === 0
            ? "disc"
            : parent.lists === 1
              ? "circle"
              : "square";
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
    case "body": {
      // IE's body margins: 10 pixels at the sides, 15 at the top and bottom (or what the page says).
      const n = (name: string) => {
        const v = attr(el, name);
        const k = v === null ? NaN : parseInt(v, 10);
        return Number.isNaN(k) ? null : Math.max(0, k);
      };
      css.marginLeft = css.marginRight =
        n("leftmargin") ?? n("marginwidth") ?? 10;
      css.marginTop = css.marginBottom =
        n("topmargin") ?? n("marginheight") ?? 15;
      break;
    }
    case "fieldset":
      css.marginLeft = css.marginRight = 2;
      css.padding = [
        Math.round(css.size * 0.35),
        Math.round(css.size * 0.75),
        Math.round(css.size * 0.625),
        Math.round(css.size * 0.75),
      ];
      css.borderWidth = [2, 2, 2, 2];
      css.borderStyle = ["groove", "groove", "groove", "groove"];
      css.borderColor = [0xc0c0c0, 0xc0c0c0, 0xc0c0c0, 0xc0c0c0];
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
  if (
    (align === "center" || align === "right" || align === "left") &&
    tag !== "img" &&
    tag !== "iframe" &&
    tag !== "table"
  )
    css.align = align;
  // Pictures and tables with align=left/right float.
  if (
    (tag === "img" || tag === "iframe" || tag === "table") &&
    (align === "left" || align === "right")
  )
    css.float = align;
  if (tag === "div" && align === "middle") css.align = "center";
  if (
    tag === "td" ||
    tag === "th" ||
    tag === "table" ||
    tag === "tr" ||
    tag === "body"
  ) {
    const bg = parseColor(attr(el, "bgcolor"));
    if (bg !== null) css.background = bg;
  }
  if ((tag === "td" || tag === "th") && attr(el, "nowrap") !== null)
    css.nowrap = true;
  const type = (attr(el, "type") ?? "").toLowerCase();
  if ((tag === "ol" || tag === "ul" || tag === "li") && type !== "") {
    const map: Record<string, Css["listStyle"]> = {
      "1": "decimal",
      a: "lower-alpha",
      A: "upper-alpha",
      i: "lower-roman",
      I: "upper-roman",
      disc: "disc",
      circle: "circle",
      square: "square",
    };
    const raw = attr(el, "type") ?? "";
    css.listStyle = map[raw] ?? map[type] ?? css.listStyle;
  }
  // Then the page's style sheets and the style attribute, the !important ones of both last.
  const matched = cascade === null ? null : cascade.declsFor(el);
  const style = attr(el, "style");
  const inline = style === null ? [] : inlineDecls(style);
  if (matched !== null || inline.length > 0) {
    const groups = [
      matched?.normal ?? [],
      inline,
      matched?.important ?? [],
      inline.filter((d) => d.important),
    ];
    customProps(css, groups);
    applyDecls(css, groups[0], parent);
    applyDecls(
      css,
      inline.filter((d) => !d.important),
      parent,
    );
    applyDecls(css, groups[2], parent);
    applyDecls(css, groups[3], parent);
  }
  boxFixups(css);
  if (css.faded) css.visible = false;
  // What's cut to a box of a pixel or none (the "visually hidden" text of screen readers) shows nothing.
  const tiny = (l: Len | null) => l !== null && !l.pct && l.v <= 1;
  if (css.overflow && (tiny(css.width) || tiny(css.height)))
    css.display = "none";
  span("computeCss (with match)", t0);
  return css;
}

/** What follows from the rest: floats and what's positioned out of the flow are blocks. */
function boxFixups(css: Css): void {
  if (css.position === "absolute" || css.position === "fixed")
    css.float = "none";
  if (
    (css.float !== "none" ||
      css.position === "absolute" ||
      css.position === "fixed") &&
    (css.display === "inline" || css.display === "list-item")
  )
    css.display = "block";
}

/** The look of `el`'s ::before or ::after (`el` in `css`), with its text as `content`; null if it has none. */
export function computePseudo(
  el: Element,
  pe: "before" | "after",
  css: Css,
  cascade: Cascade | null,
): Css | null {
  if (cascade === null || !cascade.has(pe)) return null;
  const m = cascade.declsFor(el, pe);
  if (m.normal.length === 0 && m.important.length === 0) return null;
  const p: Css = { ...css, ...boxDefaults() };
  customProps(p, [m.normal, m.important]);
  applyDecls(p, m.normal, css);
  applyDecls(p, m.important, css);
  if (p.faded) p.visible = false;
  if (p.content === null) return null;
  const text = contentText(p.content, el);
  if (text === null) return null;
  p.content = text;
  boxFixups(p);
  return p;
}

const inlineCache = new Map<string, Decl[]>();

/** A style attribute's declarations. */
function inlineDecls(style: string): Decl[] {
  let d = inlineCache.get(style);
  if (d === undefined) {
    d = parseDecls(style);
    if (inlineCache.size > 5000) inlineCache.clear();
    inlineCache.set(style, d);
  }
  return d;
}
