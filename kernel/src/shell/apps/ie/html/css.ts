// Style sheets for IE: <style> and <link rel=stylesheet> text parsed into
// rules (comments, strings and escapes as CSS Syntax has them; @media and
// @supports by what ./style does, @import followed by ./load, other at-rules skipped),
// selectors matched against parse5's tree, and the cascade: what applies to
// an element (or its ::before and ::after), by specificity and order,
// !important last. Rules are kept in
// buckets by the id, class or tag their selector ends in, so an element is
// only tried against those that could match it. Media queries are
// evaluated against the window's width when the page is laid out.
import type { DefaultTreeAdapterTypes } from "parse5";
import { count, now, span } from "./perf";

type Element = DefaultTreeAdapterTypes.Element;

/**
 * A declaration; `lower` is its value in lower case, `vars` whether it has
 * var()s (then both are worked out again for each element), `base` the
 * address its url()s are relative to (null: the page's).
 */
export type Decl = {
  prop: string;
  value: string;
  important: boolean;
  lower: string;
  vars: boolean;
  base: string | null;
};

/** The pseudo-elements rules can be for ("": the element itself). */
export type PseudoElement = "" | "before" | "after";

// ---- Text ----

// Text is scanned by char code, and cut with slice: no string is made for
// a character (that, and joining a sheet back a character at a time, made
// Wikipedia's sheets take seconds).
const BACKSLASH = 92;
const NEWLINE = 10;

/** `s` without its comments (strings kept as they are). */
function stripComments(s: string): string {
  if (s.indexOf("/*") < 0) return s;
  const parts: string[] = [];
  let from = 0;
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === 47 && s.charCodeAt(i + 1) === 42) {
      parts.push(s.slice(from, i), " ");
      const end = s.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      from = i;
      continue;
    }
    if (c === 34 || c === 39) {
      i = skipString(s, i);
      continue;
    }
    i++;
  }
  parts.push(s.slice(from));
  return parts.join("");
}

/** Where the string that starts at `i` ends (after its closing quote). */
function skipString(s: string, i: number): number {
  const q = s.charCodeAt(i);
  const n = s.length;
  let j = i + 1;
  for (;;) {
    if (j >= n) return n;
    const c = s.charCodeAt(j);
    if (c === q || c === NEWLINE) return j + 1;
    j += c === BACKSLASH ? 2 : 1;
  }
}

/** Where the next of `stops` (one or two characters) is in `s` from `i`, outside strings, (), [] and {} (s.length if none). */
function scanTo(s: string, i: number, stops: string): number {
  let depth = 0;
  const n = s.length;
  const a = stops.charCodeAt(0);
  const b = stops.length > 1 ? stops.charCodeAt(1) : -1;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === 34 || c === 39) {
      i = skipString(s, i);
      continue;
    }
    if (c === BACKSLASH) {
      i += 2;
      continue;
    }
    if (depth === 0 && (c === a || c === b)) return i;
    if (c === 40 || c === 91 || c === 123) depth++;
    else if ((c === 41 || c === 93 || c === 125) && depth > 0) depth--;
    i++;
  }
  return n;
}

/** Whether char code `c` can be in an identifier (letters, digits, -, _, and all past ASCII). */
function identCode(c: number): boolean {
  return (
    (c >= 97 && c <= 122) ||
    (c >= 65 && c <= 90) ||
    (c >= 48 && c <= 57) ||
    c === 45 ||
    c === 95 ||
    c >= 0xa0
  );
}

/** Whether char code `c` is white space. */
const spaceCode = (c: number) =>
  c === 32 || c === 10 || c === 9 || c === 13 || c === 12;

/** `s` split at top-level `sep`s. */
function splitTop(s: string, sep: string): string[] {
  const parts: string[] = [];
  let i = 0;
  while (i <= s.length) {
    const j = scanTo(s, i, sep);
    parts.push(s.slice(i, j));
    i = j + 1;
  }
  return parts;
}

/** CSS escapes (\41, \:) undone. */
export function unescape(s: string): string {
  if (!s.includes("\\")) return s;
  return s.replace(/\\([0-9a-fA-F]{1,6}\s?|[^\n])/g, (_, e: string) => {
    if (/^[0-9a-fA-F]/.test(e)) {
      const n = parseInt(e, 16);
      return n === 0 || n > 0x10ffff ? "�" : String.fromCodePoint(n);
    }
    return e;
  });
}

/** A block's declarations (nested rules skipped). */
export function parseDecls(block: string): Decl[] {
  const out: Decl[] = [];
  let i = 0;
  while (i < block.length) {
    const j = scanTo(block, i, ";{");
    if (block[j] === "{") {
      // A nested rule: skipped, with what it holds.
      const close = scanTo(block, j + 1, "}");
      i = close + 1;
      continue;
    }
    const d = block.slice(i, j);
    i = j + 1;
    const colon = scanTo(d, 0, ":");
    if (colon >= d.length) continue;
    const prop = d.slice(0, colon).trim();
    let value = d.slice(colon + 1).trim();
    if (prop === "" || value === "") continue;
    let important = false;
    const imp = /!\s*important\s*$/i.exec(value);
    if (imp !== null) {
      important = true;
      value = value.slice(0, imp.index).trim();
    }
    out.push({
      prop: prop.startsWith("--") ? prop : prop.toLowerCase(),
      value,
      important,
      lower: value.toLowerCase(),
      vars: value.includes("var("),
      base: null,
    });
  }
  return out;
}

// ---- Selectors ----

type Attr = { name: string; op: string; value: string; i: boolean };
type Pseudo =
  | { k: "nth"; a: number; b: number; ofType: boolean; last: boolean }
  | { k: "not" | "is"; list: Complex[] }
  /** The element whose shadow tree the sheet's for (null: whatever it is). */
  | { k: "host"; list: Complex[] | null }
  | {
      k:
        | "first-child"
        | "last-child"
        | "only-child"
        | "first-of-type"
        | "last-of-type"
        | "only-of-type"
        | "root"
        | "empty"
        | "link"
        | "checked"
        | "disabled"
        | "enabled"
        | "never"
        | "any";
    };
/** `pe`: the pseudo-element it ends in (::before, ::after). */
type Compound = {
  tag: string | null;
  id: string | null;
  classes: string[];
  attrs: Attr[];
  pseudos: Pseudo[];
  pe: PseudoElement;
};
/** Compounds from the right, each with the combinator to the one left of it. */
/** `need`: the ancestor filter's bits the tags, ids and classes its ancestors must have set (see bloomOf). */
/** `pe`: the pseudo-element it selects ("": the element). */
type Complex = {
  parts: { c: Compound; comb: string }[];
  spec: number;
  need: number[];
  pe: PseudoElement;
};

/** Pseudo-classes that are states we never have (hover, focus, ...), and those of forms we treat as always so. */
const NEVER = new Set([
  "hover",
  "active",
  "focus",
  "focus-within",
  "focus-visible",
  "visited",
  "target",
  "target-within",
  "indeterminate",
  "invalid",
  "user-invalid",
  "placeholder-shown",
  "autofill",
  "-webkit-autofill",
  "fullscreen",
  "modal",
  "popover-open",
  "playing",
  "paused",
  "defined",
  "scope",
  "current",
  "past",
  "future",
  "open",
  "closed",
  "read-only",
  "default",
  "optional",
  "required",
  "valid",
  "user-valid",
  "in-range",
  "out-of-range",
  "blank",
  "local-link",
  "any-link-hover",
  "host",
  "state",
]);

class Bad extends Error {}

function ident(s: string, i: number): [string, number] {
  let j = i;
  for (; j < s.length;) {
    const c = s.charCodeAt(j);
    if (c === BACKSLASH) j += 2;
    else if (identCode(c)) j++;
    else break;
  }
  if (j === i) throw new Bad();
  return [unescape(s.slice(i, j)), j];
}

/** an+b as :nth-child takes it. */
function parseNth(s: string): [number, number] {
  const t = s.trim().toLowerCase().replace(/\s+/g, "");
  if (t === "odd") return [2, 1];
  if (t === "even") return [2, 0];
  const m = /^([+-]?\d*)n([+-]\d+)?$/.exec(t);
  if (m !== null)
    return [
      m[1] === "" || m[1] === "+" ? 1 : m[1] === "-" ? -1 : Number(m[1]),
      m[2] === undefined ? 0 : Number(m[2]),
    ];
  if (/^[+-]?\d+$/.test(t)) return [0, Number(t)];
  throw new Bad();
}

function parseCompound(s: string, i: number): [Compound, number] {
  const c: Compound = {
    tag: null,
    id: null,
    classes: [],
    attrs: [],
    pseudos: [],
    pe: "",
  };
  const start = i;
  const first = s.charCodeAt(i);
  if (first === 42) i++;
  else if (identCode(first) || first === BACKSLASH) {
    const [name, j] = ident(s, i);
    c.tag = name.toLowerCase();
    i = j;
  }
  for (;;) {
    const ch = s.charAt(i);
    if (ch === "#") {
      const [name, j] = ident(s, i + 1);
      c.id = name;
      i = j;
    } else if (ch === ".") {
      const [name, j] = ident(s, i + 1);
      c.classes.push(name);
      i = j;
    } else if (ch === "[") {
      const close = scanTo(s, i + 1, "]");
      if (close >= s.length) throw new Bad();
      const m =
        /^\s*((?:\*|[-\w]*)\|(?!=))?([-\w]+)\s*(?:([~|^$*]?=)\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s\]]+)\s*([iIsS])?)?\s*$/.exec(
          s.slice(i + 1, close),
        );
      if (m === null) throw new Bad();
      let v = m[4] ?? "";
      if (v.startsWith('"') || v.startsWith("'")) v = v.slice(1, -1);
      c.attrs.push({
        name: m[2].toLowerCase(),
        op: m[3] ?? "",
        value: unescape(v),
        i: (m[5] ?? "").toLowerCase() === "i",
      });
      i = close + 1;
    } else if (ch === ":") {
      if (s[i + 1] === ":") {
        // Pseudo-elements: ::before and ::after are made; the rest never are.
        const [pname, j0] = ident(s, i + 2);
        let j = j0;
        if (s[j] === "(") j = scanTo(s, j + 1, ")") + 1;
        const pe = pname.toLowerCase();
        if ((pe === "before" || pe === "after") && c.pe === "") c.pe = pe;
        else c.pseudos.push({ k: "never" });
        i = j;
        continue;
      }
      const [raw, j0] = ident(s, i + 1);
      const name = raw.toLowerCase();
      let j = j0;
      let arg: string | null = null;
      if (s[j] === "(") {
        const close = scanTo(s, j + 1, ")");
        if (close >= s.length) throw new Bad();
        arg = s.slice(j + 1, close);
        j = close + 1;
      }
      i = j;
      if (arg !== null) {
        switch (name) {
          case "host":
            c.pseudos.push({ k: "host", list: parseList(arg) });
            break;
          case "not":
          case "is":
          case "matches":
          case "-webkit-any":
          case "where":
          case "has": {
            if (name === "has") {
              c.pseudos.push({ k: "never" });
              break;
            }
            const list = parseList(arg, name !== "not");
            if (name === "where") for (const x of list) x.spec = 0;
            c.pseudos.push({ k: name === "not" ? "not" : "is", list });
            break;
          }
          case "nth-child":
          case "nth-last-child":
          case "nth-of-type":
          case "nth-last-of-type": {
            const [a, b] = parseNth(arg.replace(/\s+of\s+.*$/i, ""));
            c.pseudos.push({
              k: "nth",
              a,
              b,
              ofType: name.endsWith("of-type"),
              last: name.includes("last"),
            });
            break;
          }
          case "lang":
          case "dir":
          case "host-context":
          case "state":
          case "current":
          case "past":
          case "future":
            c.pseudos.push({ k: "never" });
            break;
          default:
            throw new Bad();
        }
        continue;
      }
      switch (name) {
        case "host":
          c.pseudos.push({ k: "host", list: null });
          break;
        case "first-child":
        case "last-child":
        case "only-child":
        case "first-of-type":
        case "last-of-type":
        case "only-of-type":
        case "root":
        case "empty":
        case "link":
        case "checked":
        case "disabled":
        case "enabled":
          c.pseudos.push({ k: name });
          break;
        case "any-link":
          c.pseudos.push({ k: "link" });
          break;
        // CSS 2's pseudo-elements, written with one colon.
        case "before":
        case "after":
          if (c.pe === "") c.pe = name;
          else c.pseudos.push({ k: "never" });
          break;
        case "first-line":
        case "first-letter":
          c.pseudos.push({ k: "never" });
          break;
        default:
          if (NEVER.has(name) || name.startsWith("-"))
            c.pseudos.push({ k: "never" });
          else throw new Bad();
      }
    } else break;
  }
  if (i === start) throw new Bad();
  return [c, i];
}

function specOf(c: Compound): number {
  let a = c.id !== null ? 1 : 0;
  let b = c.classes.length + c.attrs.length;
  let t = c.tag !== null ? 1 : 0;
  for (const p of c.pseudos) {
    if (p.k === "not" || p.k === "is") {
      const m = Math.max(0, ...p.list.map((x) => x.spec));
      a += Math.floor(m / 1e6);
      b += Math.floor(m / 1e3) % 1e3;
      t += m % 1e3;
    } else if (p.k !== "never") b++;
  }
  if (c.pe !== "") t++;
  return a * 1e6 + b * 1e3 + t;
}

function parseComplex(s: string): Complex {
  const t = s.trim();
  if (t === "") throw new Bad();
  const seq: { c: Compound; comb: string }[] = [];
  let i = 0;
  let comb = "";
  while (i < t.length) {
    const [c, j] = parseCompound(t, i);
    seq.push({ c, comb });
    i = j;
    let k = i;
    while (k < t.length && spaceCode(t.charCodeAt(k))) k++;
    if (k >= t.length) break;
    if (t[k] === ">" || t[k] === "+" || t[k] === "~") {
      comb = t[k];
      k++;
      while (k < t.length && spaceCode(t.charCodeAt(k))) k++;
    } else if (k > i) comb = " ";
    else throw new Bad();
    i = k;
  }
  if (i < t.length || seq.length === 0) throw new Bad();
  // From the right: each part's comb says how it relates to the one left of it.
  const parts: { c: Compound; comb: string }[] = [];
  for (let k = seq.length - 1; k >= 0; k--)
    parts.push({ c: seq[k].c, comb: k > 0 ? seq[k].comb : "" });
  // What the compounds that are ancestors' must have (those past a descendant or child combinator).
  const need: number[] = [];
  let up = false;
  for (let m = 1; m < parts.length; m++) {
    if (parts[m - 1].comb === " " || parts[m - 1].comb === ">") up = true;
    if (!up) continue;
    const c = parts[m].c;
    if (c.tag !== null) need.push(hashKey(c.tag));
    if (c.id !== null) need.push(hashKey("#" + c.id));
    for (const k of c.classes) need.push(hashKey("." + k));
  }
  // A pseudo-element only at the end.
  for (let k = 0; k < seq.length - 1; k++)
    if (seq[k].c.pe !== "") throw new Bad();
  return {
    parts,
    spec: seq.reduce((s2, p) => s2 + specOf(p.c), 0),
    need,
    pe: seq[seq.length - 1].c.pe,
  };
}

/** A selector list; with `forgiving` (:is, :where) the ones that don't parse are left out. */
function parseList(s: string, forgiving = false): Complex[] {
  const out: Complex[] = [];
  for (const part of splitTop(s, ",")) {
    try {
      const x = parseComplex(part);
      // Inside :is() and :not(), a pseudo-element matches nothing.
      if (forgiving && x.pe !== "") continue;
      out.push(x);
    } catch (e) {
      if (!forgiving || !(e instanceof Bad)) throw e;
    }
  }
  return out;
}

// ---- Matching ----

const isEl = (n: unknown): n is Element =>
  typeof n === "object" && n !== null && "tagName" in n;

function attrOf(el: Element, name: string): string | null {
  for (const a of el.attrs) if (a.name === name) return a.value;
  return null;
}

/** Counts the changes to trees (a page's scripts make them): what was worked out of an element before the last is worked out again. */
let changes = 0;
export function treeChanged(): void {
  changes++;
}

/** What matching asks of an element, worked out once (until the tree changes): its id, classes, parent, its parent's element children, and its ancestors' filter. */
type Info = {
  at: number;
  id: string | null;
  classes: string[];
  parent: Element | null;
  children: Element[] | null;
  bloom: Int32Array | null;
};
/** An element's Info is kept on it (a property lookup, cheaper than a WeakMap's). */
type WithInfo = Element & { cssInfo?: Info };

function info(el: Element): Info {
  let i = (el as WithInfo).cssInfo;
  if (i === undefined || i.at !== changes) {
    const c = attrOf(el, "class");
    const p = el.parentNode;
    i = {
      at: changes,
      id: attrOf(el, "id"),
      classes:
        c === null ? [] : c.split(/[ \t\n\r\f]+/).filter((x) => x !== ""),
      parent: isEl(p) ? p : null,
      children: null,
      bloom: null,
    };
    (el as WithInfo).cssInfo = i;
  }
  return i;
}

const parentEl = (el: Element): Element | null => info(el).parent;

function siblings(el: Element): Element[] {
  const p = info(el).parent;
  if (p === null) {
    const q = el.parentNode;
    return q === null ? [el] : (q.childNodes.filter(isEl) as Element[]);
  }
  const pi = info(p);
  if (pi.children === null)
    pi.children = p.childNodes.filter(isEl) as Element[];
  return pi.children;
}

/** A tag, #id or .class as one of the ancestor filter's 256 bits. */
function hashKey(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++)
    h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0) & 255;
}

function setBit(b: Int32Array, k: number): void {
  b[k >> 5] |= 1 << (k & 31);
}

/**
 * The tags, ids and classes of `el`'s ancestors, as bits (a Bloom filter):
 * a rule whose ancestors' bits aren't all there can't match, and isn't
 * tried. Most rules of a large sheet are let go of that way.
 */
function bloomOf(el: Element): Int32Array {
  const i = info(el);
  if (i.bloom !== null) return i.bloom;
  const b = new Int32Array(8);
  const p = i.parent;
  if (p !== null) {
    b.set(bloomOf(p));
    const pi = info(p);
    setBit(b, hashKey(p.tagName));
    if (pi.id !== null) setBit(b, hashKey("#" + pi.id));
    for (const c of pi.classes) setBit(b, hashKey("." + c));
  }
  i.bloom = b;
  return b;
}

/** Whether ancestors with filter `b` may be what `x` needs of them. */
function mayMatch(b: Int32Array, x: Complex): boolean {
  const need = x.need;
  for (let k = 0; k < need.length; k++) {
    const bit = need[k];
    if ((b[bit >> 5] & (1 << (bit & 31))) === 0) return false;
  }
  return true;
}

function nthMatches(a: number, b: number, n: number): boolean {
  if (a === 0) return n === b;
  const k = (n - b) / a;
  return Number.isInteger(k) && k >= 0;
}

function matchAttr(el: Element, a: Attr): boolean {
  let v = attrOf(el, a.name);
  if (v === null) return false;
  let want = a.value;
  if (a.i || a.name === "type") {
    v = v.toLowerCase();
    want = want.toLowerCase();
  }
  switch (a.op) {
    case "":
      return true;
    case "=":
      return v === want;
    case "~=":
      return want !== "" && v.split(/\s+/).includes(want);
    case "|=":
      return v === want || v.startsWith(want + "-");
    case "^=":
      return want !== "" && v.startsWith(want);
    case "$=":
      return want !== "" && v.endsWith(want);
    case "*=":
      return want !== "" && v.includes(want);
  }
  return false;
}

function matchCompound(el: Element, c: Compound): boolean {
  if (c.tag !== null && el.tagName !== c.tag) return false;
  if (c.id !== null || c.classes.length > 0) {
    const i = info(el);
    if (c.id !== null && i.id !== c.id) return false;
    for (const k of c.classes) if (!i.classes.includes(k)) return false;
  }
  for (const a of c.attrs) if (!matchAttr(el, a)) return false;
  for (const p of c.pseudos) {
    switch (p.k) {
      case "never":
        return false;
      case "any":
        break;
      case "not":
        if (p.list.some((x) => matchComplex(el, x))) return false;
        break;
      case "is":
        if (!p.list.some((x) => matchComplex(el, x))) return false;
        break;
      // (Whether it's the element: Buckets.match.)
      case "host":
        if (p.list !== null && !p.list.some((x) => matchComplex(el, x)))
          return false;
        break;
      case "root":
        if (parentEl(el) !== null) return false;
        break;
      case "empty":
        if (
          el.childNodes.some(
            (n) =>
              isEl(n) ||
              (n.nodeName === "#text" &&
                (n as DefaultTreeAdapterTypes.TextNode).value !== ""),
          )
        )
          return false;
        break;
      case "link":
        if (!(
          (el.tagName === "a" || el.tagName === "area") &&
          attrOf(el, "href") !== null
        ))
          return false;
        break;
      case "checked":
        if (!(
          liveChecked?.(el) ??
          (attrOf(el, "checked") !== null || attrOf(el, "selected") !== null)
        ))
          return false;
        break;
      case "disabled":
      case "enabled": {
        const form = [
          "input",
          "button",
          "select",
          "textarea",
          "option",
          "optgroup",
          "fieldset",
        ].includes(el.tagName);
        if (!form || (attrOf(el, "disabled") !== null) !== (p.k === "disabled"))
          return false;
        break;
      }
      default: {
        const all = siblings(el);
        const list =
          p.k === "nth"
            ? p.ofType
              ? all.filter((s) => s.tagName === el.tagName)
              : all
            : p.k.endsWith("of-type")
              ? all.filter((s) => s.tagName === el.tagName)
              : all;
        const at = list.indexOf(el);
        if (p.k === "nth") {
          const n = p.last ? list.length - at : at + 1;
          if (!nthMatches(p.a, p.b, n)) return false;
        } else if (p.k.startsWith("first")) {
          if (at !== 0) return false;
        } else if (p.k.startsWith("last")) {
          if (at !== list.length - 1) return false;
        } else if (list.length !== 1) return false;
      }
    }
  }
  return true;
}

function matchFrom(el: Element, parts: Complex["parts"], k: number): boolean {
  if (!matchCompound(el, parts[k].c)) return false;
  if (k === parts.length - 1) return true;
  const comb = parts[k].comb;
  if (comb === ">") {
    const p = parentEl(el);
    return p !== null && matchFrom(p, parts, k + 1);
  }
  if (comb === " ") {
    for (let p = parentEl(el); p !== null; p = parentEl(p))
      if (matchFrom(p, parts, k + 1)) return true;
    return false;
  }
  const sib = siblings(el);
  const at = sib.indexOf(el);
  if (comb === "+") return at > 0 && matchFrom(sib[at - 1], parts, k + 1);
  for (let j = at - 1; j >= 0; j--)
    if (matchFrom(sib[j], parts, k + 1)) return true;
  return false;
}

function matchComplex(el: Element, x: Complex): boolean {
  return matchFrom(el, x.parts, 0);
}

/** Whether a box is ticked now, or an option chosen, where there's somebody who knows (null: as its attributes say). */
let liveChecked: ((el: Element) => boolean | null) | null = null;
export function setLiveChecked(f: typeof liveChecked): void {
  liveChecked = f;
}

const matchers = new Map<string, (el: Element) => boolean>();
/** What tells whether an element matches selector list `s` (querySelector's); null if it doesn't parse. */
export function matcherOf(s: string): ((el: Element) => boolean) | null {
  let m = matchers.get(s);
  if (m === undefined) {
    let list: Complex[];
    try {
      list = parseList(s);
    } catch (e) {
      if (e instanceof Bad) return null;
      throw e;
    }
    m = (el) => list.some((x) => x.pe === "" && matchComplex(el, x));
    if (matchers.size > 500) matchers.clear();
    matchers.set(s, m);
  }
  return m;
}

// ---- Media queries ----

/** How wide the window is, for a query. */
export type Media = { width: number };

function lengthPx(v: string): number | null {
  const m = /^\s*(-?[0-9]*\.?[0-9]+)\s*(px|em|rem|pt)?\s*$/i.exec(v);
  if (m === null) return null;
  const n = Number(m[1]);
  const u = (m[2] ?? "px").toLowerCase();
  return u === "em" || u === "rem" ? n * 16 : u === "pt" ? (n * 4) / 3 : n;
}

function feature(f: string, media: Media): boolean {
  const t = f.trim().toLowerCase();
  // Ranges: (width >= 600px), (400px < width <= 800px).
  const range =
    /^(?:([^<>=]+?)\s*(<=|<|>=|>|=)\s*)?(width|height|aspect-ratio)\s*(?:(<=|<|>=|>|=)\s*([^<>=]+))?$/.exec(
      t,
    );
  if (
    range !== null &&
    (range[1] !== undefined || range[4] !== undefined) &&
    range[3] === "width"
  ) {
    const cmp = (a: number, op: string, b: number) =>
      op === "<"
        ? a < b
        : op === "<="
          ? a <= b
          : op === ">"
            ? a > b
            : op === ">="
              ? a >= b
              : a === b;
    if (range[1] !== undefined) {
      const v = lengthPx(range[1]);
      if (v === null || !cmp(v, range[2], media.width)) return false;
    }
    if (range[4] !== undefined) {
      const v = lengthPx(range[5]);
      if (v === null || !cmp(media.width, range[4], v)) return false;
    }
    return true;
  }
  const colon = t.indexOf(":");
  const name = (colon < 0 ? t : t.slice(0, colon)).trim();
  const value = colon < 0 ? null : t.slice(colon + 1).trim();
  const px = value === null ? null : lengthPx(value);
  switch (name) {
    case "min-width":
    case "min-device-width":
      return px !== null && media.width >= px;
    case "max-width":
    case "max-device-width":
      return px !== null && media.width <= px;
    case "width":
      return px !== null && media.width === px;
    case "orientation":
      return value === "landscape";
    case "prefers-color-scheme":
      return value === "light";
    case "prefers-reduced-motion":
    case "prefers-reduced-transparency":
    case "prefers-contrast":
      return value === "no-preference";
    case "hover":
    case "any-hover":
      return value === null || value === "hover";
    case "pointer":
    case "any-pointer":
      return value === null || value === "fine";
    case "color":
      return true;
    case "min-resolution":
    case "-webkit-min-device-pixel-ratio":
    case "min--moz-device-pixel-ratio": {
      const n = value === null ? NaN : parseFloat(value);
      return (
        !Number.isNaN(n) &&
        n <= (value !== null && value.endsWith("dpi") ? 96 : 1)
      );
    }
    case "max-resolution":
    case "-webkit-max-device-pixel-ratio":
      return true;
    case "grid":
      return value === "0";
    case "scripting":
      return value === "none";
  }
  return false;
}

/** Whether a media query list ("screen and (max-width: 600px), print") is true here. Empty is all. */
/** The properties ./style does something with (for @supports): what else a page tests for, it falls back from. */
const PROPERTIES = new Set(
  (
    "color background-color background background-image background-repeat background-position font-weight font-style font-family font-size font " +
    "text-align text-decoration text-decoration-line line-height text-indent letter-spacing word-spacing text-transform visibility opacity position top right bottom left inset " +
    "vertical-align content white-space display list-style-type list-style margin margin-top margin-bottom margin-left margin-right padding padding-top padding-right " +
    "padding-bottom padding-left border border-top border-right border-bottom border-left border-width border-style border-color border-top-width border-right-width " +
    "border-bottom-width border-left-width border-top-style border-right-style border-bottom-style border-left-style border-top-color border-right-color " +
    "border-bottom-color border-left-color width height min-width max-width min-height border-collapse box-sizing float clear overflow overflow-x overflow-y " +
    "grid grid-template grid-template-columns grid-template-rows grid-template-areas grid-area grid-row grid-column grid-row-start grid-row-end grid-column-start grid-column-end grid-auto-rows grid-auto-columns justify-items justify-self " +
    "flex flex-direction flex-wrap flex-flow flex-grow flex-shrink flex-basis justify-content align-items align-self order gap row-gap column-gap " +
    "background-size mask mask-image mask-position mask-size mask-repeat -webkit-mask -webkit-mask-image -webkit-mask-position -webkit-mask-size -webkit-mask-repeat"
  ).split(" "),
);
/** The displays laid out as what they are. */
const DISPLAYS = new Set([
  "none",
  "block",
  "inline",
  "inline-block",
  "list-item",
  "table",
  "table-row",
  "table-cell",
  "inline-table",
  "table-row-group",
  "table-caption",
  "flow-root",
  "contents",
  "flex",
  "inline-flex",
  "grid",
  "inline-grid",
]);

/** Whether an @supports condition holds: (property: value) for what ./style does, selector() for any, combined by not, and and or. */
export function supportsMatches(cond: string): boolean {
  const c = cond.trim();
  if (/^not\b/i.test(c)) return !supportsMatches(c.slice(3));
  const ors = splitWordsTop(c, "or");
  if (ors.length > 1) return ors.some(supportsMatches);
  const ands = splitWordsTop(c, "and");
  if (ands.length > 1) return ands.every(supportsMatches);
  const fn = /^([-\w]+)\((.*)\)$/s.exec(c);
  if (fn !== null) return fn[1].toLowerCase() === "selector";
  if (!c.startsWith("(") || !c.endsWith(")")) return false;
  const inner = c.slice(1, -1).trim();
  const colon = inner.indexOf(":");
  if (colon < 0 || /^\(|^not\b|^[-\w]+\(/i.test(inner))
    return supportsMatches(inner);
  const prop = inner.slice(0, colon).trim().toLowerCase();
  const value = inner
    .slice(colon + 1)
    .trim()
    .toLowerCase();
  if (prop.startsWith("--")) return true;
  if (!PROPERTIES.has(prop)) return false;
  return prop !== "display" || DISPLAYS.has(value);
}

/** `s` split at `word` (and, or) where it stands between parenthesized parts, outside them. */
function splitWordsTop(s: string, word: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (
      depth === 0 &&
      /\s/.test(ch) &&
      s.slice(i + 1, i + 1 + word.length).toLowerCase() === word &&
      /\s|\(/.test(s[i + 1 + word.length] ?? "")
    ) {
      out.push(s.slice(start, i));
      start = i + 1 + word.length;
      i = start - 1;
    }
  }
  out.push(s.slice(start));
  return out.map((x) => x.trim()).filter((x) => x !== "");
}

export function mediaMatches(list: string, media: Media): boolean {
  if (list.trim() === "") return true;
  return splitTop(list, ",").some((q) => {
    let t = q.trim().toLowerCase();
    if (t === "") return false;
    let not = false;
    if (t.startsWith("not ")) {
      not = true;
      t = t.slice(4).trim();
    } else if (t.startsWith("only ")) t = t.slice(5).trim();
    let ok = true;
    for (const part of splitTop(
      t.replace(/\)\s+and\s+/g, ") and ").replace(/^(\w+)\s+and\s+/, "$1 and "),
      " ",
    ).filter((p) => p !== "" && p !== "and")) {
      if (part.startsWith("(")) ok &&= feature(part.slice(1, -1), media);
      else ok &&= part === "all" || part === "screen";
    }
    return not ? !ok : ok;
  });
}

// ---- Sheets and the cascade ----

/** A sheet an @import names (`href`, in a sheet at `base`): its text and address, or null if there's none. */
export type Imported = (
  href: string,
  base: string,
) => { text: string; url: string } | null;

export type Matched = { normal: Decl[]; important: Decl[] };

type Rule = {
  sel: Complex;
  decls: Decl[];
  order: number;
  media: string[];
  /** The shadow tree's it's for (its element), or the page's (null); and whether it's for that element itself (:host). */
  scope: Element | null;
  host: boolean;
};

/** The element whose shadow tree `el` is in: IE's copy of the tree says it on each; the world's has the trees. */
export let scopeOf = (el: Element): Element | null =>
  (el as { scope?: Element }).scope ?? null;
export function setScopeOf(f: (el: Element) => Element | null): void {
  scopeOf = f;
}

/** A page's style sheets, parsed (in the page's order). */
export class StyleSheets {
  readonly rules: Rule[] = [];
  /** The shadow tree what's added is for. */
  scope: Element | null = null;
  private cascade: { key: string; c: Cascade } | null = null;

  /**
   * Adds sheet `text`, from `base` (with `media` around it: <link media>,
   * @import's). Its @imports are what `imported` gives for an address in a
   * sheet from a base (the sheet and its own address), in their place.
   */
  add(
    text: string,
    base: string,
    media: string[] = [],
    imported: Imported = () => null,
    depth = 0,
  ): void {
    this.parse(stripComments(text), base, media, imported, depth);
  }

  private parse(
    s: string,
    base: string,
    media: string[],
    imported: Imported,
    depth: number,
  ): void {
    let i = 0;
    while (i < s.length) {
      while (
        i < s.length &&
        (spaceCode(s.charCodeAt(i)) || s.charCodeAt(i) === 59)
      )
        i++;
      if (i >= s.length) break;
      if (s.startsWith("<!--", i) || s.startsWith("-->", i)) {
        i += s[i] === "<" ? 4 : 3;
        continue;
      }
      const end = scanTo(s, i, "{;");
      const prelude = s.slice(i, end).trim();
      if (s[end] !== "{") {
        // A statement: @import, @charset, @namespace...
        if (/^@import\b/i.test(prelude) && depth < 4) {
          const m =
            /^@import\s+(?:url\(\s*(["']?)(.*?)\1\s*\)|(["'])(.*?)\3)\s*(.*)$/i.exec(
              prelude,
            );
          if (m !== null) {
            const href = m[2] ?? m[4] ?? "";
            const sheet = imported(href, base);
            const q = (m[5] ?? "")
              .replace(/\b(layer|supports)\([^)]*\)|\blayer\b/gi, "")
              .trim();
            if (sheet !== null)
              this.add(
                sheet.text,
                sheet.url,
                q === "" ? media : [...media, q],
                imported,
                depth + 1,
              );
          }
        }
        i = end + 1;
        continue;
      }
      const close = scanTo(s, end + 1, "}");
      const body = s.slice(end + 1, close);
      i = close + 1;
      if (prelude.startsWith("@")) {
        const name = (/^@([-\w]+)/.exec(prelude)?.[1] ?? "").toLowerCase();
        const rest = prelude.slice(name.length + 1).trim();
        if (name === "media")
          this.parse(body, base, [...media, rest], imported, depth);
        else if (name === "supports") {
          if (supportsMatches(rest))
            this.parse(body, base, media, imported, depth);
        } else if (
          name === "layer" ||
          name === "document" ||
          name === "-moz-document" ||
          name === "container" ||
          name === "scope" ||
          name === "starting-style"
        ) {
          if (name !== "starting-style")
            this.parse(body, base, media, imported, depth);
        }
        continue;
      }
      let sels: Complex[];
      try {
        sels = parseList(prelude);
      } catch (e) {
        if (e instanceof Bad) continue;
        throw e;
      }
      const decls = parseDecls(body);
      if (decls.length === 0) continue;
      for (const d of decls) if (d.lower.includes("url(")) d.base = base;
      for (const sel of sels)
        this.rules.push({
          sel,
          decls,
          order: this.rules.length,
          media,
          scope: this.scope,
          host: sel.parts[0].c.pseudos.some((p) => p.k === "host"),
        });
    }
  }

  /** The page's tree changed: what matched its elements is worked out again. */
  touched(): void {
    this.cascade = null;
  }

  /** The cascade at a window `width` (the one made last is kept while the same queries are true). */
  at(media: Media): Cascade {
    const queries = new Set<string>();
    for (const r of this.rules) for (const q of r.media) queries.add(q);
    const key = [...queries]
      .map((q) => (mediaMatches(q, media) ? "1" : "0"))
      .join("");
    if (this.cascade === null || this.cascade.key !== key) {
      const t0 = now();
      const ok = new Map([...queries].map((q) => [q, mediaMatches(q, media)]));
      this.cascade = {
        key,
        c: new Cascade(
          this.rules.filter((r) => r.media.every((q) => ok.get(q))),
        ),
      };
      span("cascade made", t0);
    }
    return this.cascade.c;
  }
}

/** Rules in buckets by the id, class or tag their selector ends in. */
class Buckets {
  private byId = new Map<string, Rule[]>();
  private byClass = new Map<string, Rule[]>();
  private byTag = new Map<string, Rule[]>();
  private rest: Rule[] = [];
  size = 0;

  add(r: Rule): void {
    const put = (m: Map<string, Rule[]>, k: string) => {
      const l = m.get(k);
      if (l === undefined) m.set(k, [r]);
      else l.push(r);
    };
    const c = r.sel.parts[0].c;
    if (c.id !== null) put(this.byId, c.id);
    else if (c.classes.length > 0) put(this.byClass, c.classes[0]);
    else if (c.tag !== null) put(this.byTag, c.tag);
    else this.rest.push(r);
    this.size++;
  }

  /** The declarations of the rules that match `el`, by specificity and order: the normal ones and the !important ones. */
  match(el: Element): Matched {
    const found: Rule[] = [];
    let tried = 0;
    let filtered = 0;
    const me = info(el);
    const bloom = bloomOf(el);
    const scope = scopeOf(el);
    const tryAll = (l: Rule[] | undefined) => {
      if (l === undefined) return;
      for (let k = 0; k < l.length; k++) {
        const r = l[k];
        tried++;
        if (r.scope !== (r.host ? el : scope)) continue;
        if (r.sel.need.length > 0 && !mayMatch(bloom, r.sel)) filtered++;
        else if (matchComplex(el, r.sel)) found.push(r);
      }
    };
    if (me.id !== null) tryAll(this.byId.get(me.id));
    const classes = me.classes;
    for (let k = 0; k < classes.length; k++)
      if (classes.indexOf(classes[k]) === k)
        tryAll(this.byClass.get(classes[k]));
    tryAll(this.byTag.get(el.tagName));
    tryAll(this.rest);
    count("rules tried", tried);
    count("rules filtered out", filtered);
    count("rules matched", found.length);
    found.sort((a, b) => a.sel.spec - b.sel.spec || a.order - b.order);
    const normal: Decl[] = [];
    const important: Decl[] = [];
    for (const r of found)
      for (const d of r.decls) (d.important ? important : normal).push(d);
    return { normal, important };
  }
}

const NOTHING: Matched = { normal: [], important: [] };

/** The rules that hold at one width, in buckets, and what they gave each element (and its ::before and ::after). */
export class Cascade {
  private own = new Buckets();
  private before = new Buckets();
  private after = new Buckets();
  private matched = new WeakMap<Element, Matched>();
  private matchedBefore = new WeakMap<Element, Matched>();
  private matchedAfter = new WeakMap<Element, Matched>();

  constructor(rules: Rule[]) {
    for (const r of rules)
      (r.sel.pe === "before"
        ? this.before
        : r.sel.pe === "after"
          ? this.after
          : this.own
      ).add(r);
  }

  /** Whether any rule is for pseudo-element `pe`. */
  has(pe: PseudoElement): boolean {
    return (
      (pe === "before" ? this.before : pe === "after" ? this.after : this.own)
        .size > 0
    );
  }

  /** The declarations that apply to `el` (or its pseudo-element `pe`), in the order they're to be applied (by specificity and order): the normal ones and the !important ones. */
  declsFor(el: Element, pe: PseudoElement = ""): Matched {
    const buckets =
      pe === "before" ? this.before : pe === "after" ? this.after : this.own;
    if (buckets.size === 0) return NOTHING;
    const cache =
      pe === "before"
        ? this.matchedBefore
        : pe === "after"
          ? this.matchedAfter
          : this.matched;
    const hit = cache.get(el);
    if (hit !== undefined) {
      count("match cached");
      return hit;
    }
    const t0 = now();
    const out = buckets.match(el);
    cache.set(el, out);
    span("match", t0);
    return out;
  }
}
