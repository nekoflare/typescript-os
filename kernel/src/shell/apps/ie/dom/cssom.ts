// Style, as scripts have it: an element's `style` (its attribute, by
// property), and getComputedStyle, worked out by the same cascade IE lays
// the page out with (../html/style), from the sheets IE sends.
import { interfaceNamed } from "./idl";
import { StyleSheets, parseDecls, setScopeOf } from "../html/css";
import type { Cascade } from "../html/css";
import { computeCss, rootCss } from "../html/style";
import type { Css, Len, PageColors } from "../html/style";
import type { SheetSource } from "./protocol";
import {
  getAttr,
  hostOf,
  isElement,
  nodeOf,
  parsed,
  setAttr,
  version,
} from "./tree";
import type { Raw } from "./tree";

const kebab = (s: string): string => {
  if (s === "cssFloat" || s === "styleFloat") return "float";
  return s
    .replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
    .replace(/^(webkit|moz|ms)-/, "-$1-");
};

type Pair = { prop: string; value: string; important: boolean };
const listOf = (n: Raw): Pair[] => parseDecls(getAttr(n, "style") ?? "");
const textOf = (l: Pair[]): string =>
  l
    .map((d) => `${d.prop}: ${d.value}${d.important ? " !important" : ""};`)
    .join(" ");

/** Lengths IE takes as pixels when they're bare numbers. */
const PIXELS =
  /^(width|height|top|left|right|bottom|(min|max)-(width|height)|(margin|padding)(-\w+)?|font-size)$/;

function put(n: Raw, prop: string, v: unknown, important: boolean): void {
  let value = v === null || v === undefined ? "" : String(v).trim();
  if (PIXELS.test(prop) && /^-?\d+(\.\d+)?$/.test(value) && value !== "0")
    value += "px";
  // (One value: no more declarations in it.)
  if (/[;{}]/.test(value.replace(/"[^"]*"|'[^']*'|\([^)]*\)/g, ""))) return;
  const l = listOf(n);
  const at = l.findIndex((d) => d.prop === prop);
  if (value === "") {
    if (at < 0) return;
    l.splice(at, 1);
  } else if (at < 0) l.push({ prop, value, important });
  else if (l[at].value === value && l[at].important === important) return;
  else l[at] = { prop, value, important };
  setAttr(n, "style", textOf(l));
}

const methods = {
  getPropertyValue: (n: Raw) => (p: string) =>
    listOf(n).find((d) => d.prop === String(p))?.value ?? "",
  getPropertyPriority: (n: Raw) => (p: string) =>
    listOf(n).find((d) => d.prop === String(p))?.important ? "important" : "",
  setProperty: (n: Raw) => (p: string, v: unknown, how?: string) =>
    put(n, String(p), v, how === "important"),
  removeProperty: (n: Raw) => (p: string) => {
    const was = methods.getPropertyValue(n)(p);
    put(n, String(p), "", false);
    return was;
  },
  item: (n: Raw) => (i: number) => listOf(n)[i]?.prop ?? "",
};

const CSSStyleDeclaration = interfaceNamed("CSSStyleDeclaration");
const styles = new WeakMap<Raw, object>();

export function styleOf(n: Raw): any {
  let s = styles.get(n);
  if (s === undefined) {
    s = new Proxy(Object.create(CSSStyleDeclaration.prototype) as object, {
      get(t, k) {
        if (typeof k === "symbol") return Reflect.get(t, k);
        if (k === "cssText") return getAttr(n, "style") ?? "";
        if (k === "length") return listOf(n).length;
        if (Object.hasOwn(methods, k))
          return methods[k as keyof typeof methods](n);
        if (/^\d+$/.test(k)) return methods.item(n)(Number(k)) || undefined;
        // IE's: numbers.
        const px = /^(pixel|pos)(Left|Top|Width|Height|Right|Bottom)$/.exec(k);
        const prop = kebab(px === null ? k : px[2].toLowerCase());
        const v = listOf(n).find((d) => d.prop === prop)?.value ?? "";
        return px === null ? v : parseFloat(v) || 0;
      },
      set(_t, k, v) {
        if (typeof k === "symbol") return false;
        if (k === "cssText") setAttr(n, "style", String(v));
        else {
          const px = /^(pixel|pos)(Left|Top|Width|Height|Right|Bottom)$/.exec(
            k,
          );
          put(n, kebab(px === null ? k : px[2].toLowerCase()), v, false);
        }
        return true;
      },
      // "opacity" in el.style: whether there's such a property. There is, as far as we know.
      has: (_t, k) => typeof k === "string" && /^[a-z]/i.test(k),
    });
    styles.set(n, s);
  }
  return s;
}

// ---- Computed ----

setScopeOf((el) => {
  const h = hostOf(el as unknown as Raw);
  return h === null ? null : parsed(h);
});

let sheets = new StyleSheets();
let made: { version: number; width: number; cascade: Cascade } | null = null;
let looks = new Map<Raw, Css>();

/** The page's sheets, as IE got them. */
export function setSheets(
  list: SheetSource[],
  imports: [string, string][],
): void {
  const texts = new Map(imports);
  sheets = new StyleSheets();
  for (const s of list) {
    const host = s.host === undefined ? null : nodeOf(s.host);
    if (s.host !== undefined && host === null) continue;
    sheets.scope = host === null ? null : parsed(host);
    sheets.add(s.text, s.url, s.media, (href, base) => {
      try {
        const url = new URL(href, base).href;
        const text = texts.get(url);
        return text === undefined ? null : { text, url };
      } catch {
        return null;
      }
    });
  }
  made = null;
}

const COLORS: PageColors = { text: 0, link: 0x0000ff, background: 0xffffff };

function cssOf(n: Raw, width: number): Css {
  if (made === null || made.version !== version || made.width !== width) {
    sheets.touched();
    made = { version, width, cascade: sheets.at({ width }) };
    looks = new Map();
  }
  const had = looks.get(n);
  if (had !== undefined) return had;
  const p = n.parentNode?.host ?? n.parentNode;
  const parent = isElement(p) ? cssOf(p, width) : rootCss(COLORS);
  const css = computeCss(parsed(n), parent, COLORS, made.cascade);
  looks.set(n, css);
  return css;
}

const color = (c: number | null): string =>
  c === null || c < 0
    ? "rgba(0, 0, 0, 0)"
    : `rgb(${(c >> 16) & 255}, ${(c >> 8) & 255}, ${c & 255})`;
const len = (l: Len | null, none = "auto"): string =>
  l === null ? none : `${l.v}${l.pct ? "%" : "px"}`;
const DISPLAY: Record<string, string> = {
  row: "table-row",
  cell: "table-cell",
};

/** An element's computed style (`box`: where it is, if it shows). */
export function computedOf(
  n: Raw,
  width: number,
  box: { w: number; h: number } | null,
): Record<string, string> {
  let r: Record<string, string> = {};
  const css = isElement(n) ? cssOf(n, width) : null;
  if (css !== null) {
    r = {
      display: css.flex
        ? "flex"
        : css.grid
          ? "grid"
          : (DISPLAY[css.display] ?? css.display),
      visibility: css.visible ? "visible" : "hidden",
      position: css.position,
      float: css.float,
      clear: css.clear,
      color: color(css.color),
      backgroundColor: color(css.background),
      fontSize: `${css.size}px`,
      fontWeight: css.bold ? "700" : "400",
      fontStyle: css.italic ? "italic" : "normal",
      fontFamily: String(css.family),
      textAlign: css.align,
      textTransform: css.transform,
      textDecoration: css.underline
        ? "underline"
        : css.strike
          ? "line-through"
          : "none",
      whiteSpace: css.pre ? "pre" : css.nowrap ? "nowrap" : "normal",
      overflow: css.clips ? "hidden" : "visible",
      opacity: css.faded ? "0" : "1",
      zIndex: "auto",
      boxSizing: css.contentBox ? "content-box" : "border-box",
      cursor: "auto",
      width: box === null ? len(css.width) : `${box.w}px`,
      height: box === null ? len(css.height) : `${box.h}px`,
      top: len(css.inset[0]),
      right: len(css.inset[1]),
      bottom: len(css.inset[2]),
      left: len(css.inset[3]),
      marginTop: `${css.marginTop}px`,
      marginRight: `${css.marginRight}px`,
      marginBottom: `${css.marginBottom}px`,
      marginLeft: `${css.marginLeft}px`,
      paddingTop: `${css.padding[0]}px`,
      paddingRight: `${css.padding[1]}px`,
      paddingBottom: `${css.padding[2]}px`,
      paddingLeft: `${css.padding[3]}px`,
    };
    r.cssFloat = r.styleFloat = r.float;
  }
  const by = (k: string): string => {
    const name = kebab(k).replace(/-([a-z])/g, (_, c: string) =>
      c.toUpperCase(),
    );
    return r[name] ?? "";
  };
  Object.setPrototypeOf(r, CSSStyleDeclaration.prototype);
  return new Proxy(r, {
    get: (t, k) =>
      typeof k === "symbol"
        ? Reflect.get(t, k)
        : k === "getPropertyValue"
          ? by
          : k in t
            ? t[k]
            : by(k),
  });
}
