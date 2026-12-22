// A page's tree, in its scripts' world: parse5's nodes, as IE's layout and
// style sheets take them, with the DOM's objects (./nodes) kept on them.
// Every change goes through here, so that IE hears of it: what changed is
// noted, by node, and put together when it's asked for (takePatch). A node
// that leaves the tree is told in full again if it comes back.
import { defaultTreeAdapter } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { treeChanged } from "../html/css";
import { formStateOf } from "../html/form";
import type { Element as Parsed } from "../html/style";
import type { FieldRecord, NodeRecord, Patch } from "./protocol";

/** One of parse5's nodes, whichever it is. */
export type Raw = {
  nodeName: string;
  tagName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: Raw[];
  parentNode?: Raw | null;
  /** Text's. */
  value?: string;
  /** A comment's. */
  data?: string;
  /** A template's. */
  content?: Raw;
  namespaceURI?: string;
  /** The tree attachShadow gave it, shown in place of what's in it; and that one's element. */
  shadow?: Raw;
  host?: Raw;
  /** The document it was made for, if that isn't the page's: a frame's, or a parser's. */
  home?: Raw;
  /** Its number, for IE; and whether IE has it. */
  id?: number;
  told?: boolean;
  /** Its DOM object. */
  dom?: object;
  /** A script that ran, or isn't to. */
  ran?: boolean;
};

export const HTML = "http://www.w3.org/1999/xhtml";

export const isElement = (
  n: Raw | null | undefined,
): n is Raw & { tagName: string } =>
  n !== null && n !== undefined && n.tagName !== undefined;
export const isText = (n: Raw): boolean => n.nodeName === "#text";

export const newElement = (tag: string, namespaceURI = HTML): Raw => {
  const e: Raw = {
    nodeName: tag,
    tagName: tag,
    attrs: [],
    namespaceURI,
    childNodes: [],
    parentNode: null,
  };
  if (tag === "template") e.content = newFragment();
  return e;
};
export const newText = (value: string): Raw => ({
  nodeName: "#text",
  value,
  parentNode: null,
});
export const newComment = (data: string): Raw => ({
  nodeName: "#comment",
  data,
  parentNode: null,
});
export const newFragment = (): Raw => ({
  nodeName: "#document-fragment",
  childNodes: [],
});

/** The page's document. */
export const root = defaultTreeAdapter.createDocument() as unknown as Raw;
export const parsed = (n: Raw): Parsed => n as unknown as Parsed;
export const forms = formStateOf(
  root as unknown as DefaultTreeAdapterTypes.Document,
);

/** Counts changes: what's worked out of the tree holds while it stays. */
export let version = 0;

const byId = new Map<number, WeakRef<Raw>>();
const gone = new FinalizationRegistry<number>((id) => byId.delete(id));
let nextId = 1;
export function idOf(n: Raw): number {
  if (n.id === undefined) {
    n.id = nextId++;
    byId.set(n.id, new WeakRef(n));
    gone.register(n, n.id);
  }
  return n.id;
}
export function nodeOf(id: number | null): Raw | null {
  const n = id === null ? undefined : byId.get(id)?.deref();
  return n !== undefined && connected(n) ? n : null;
}
export function connected(n: Raw): boolean {
  let at: Raw | null | undefined = n;
  while (at !== null && at !== undefined) {
    if (at === root) return true;
    at = at.parentNode ?? at.host;
  }
  return false;
}

/** The document `n` is in, whichever it is (null: it's in none). */
export function documentOf(n: Raw): Raw | null {
  let at = n;
  for (let up = at; up; up = (at.parentNode ?? at.host) as Raw) at = up;
  return at.nodeName === "#document" ? at : null;
}
/** A document beside the page's, empty yet. */
export function newDocument(): Raw {
  const doc: Raw = { nodeName: "#document", childNodes: [], parentNode: null };
  const html = newElement("html");
  insert(doc, html, null);
  insert(html, newElement("head"), null);
  insert(html, newElement("body"), null);
  return doc;
}

/** The element whose shadow tree `n` is in (null: it's in none). */
export function hostOf(n: Raw): Raw | null {
  let at = n;
  while (at.parentNode) at = at.parentNode;
  return at.host ?? null;
}

/** `f` of `n` and all that's in it, shadow trees too, in the tree's order. */
export function walk(n: Raw, f: (n: Raw) => void): void {
  f(n);
  if (n.shadow !== undefined) walk(n.shadow, f);
  if (n.childNodes !== undefined) for (const c of n.childNodes) walk(c, f);
}

// ---- What changed ----

const kids = new Set<Raw>();
const attrs = new Set<Raw>();
const texts = new Set<Raw>();
const fields = new Set<Raw>();
let sheets = true;

export type Change =
  | {
      type: "childList";
      target: Raw;
      added: Raw[];
      removed: Raw[];
      previous: Raw | null;
      next: Raw | null;
    }
  | { type: "attributes"; target: Raw; name: string; old: string | null }
  | { type: "characterData"; target: Raw; old: string };

/** Who else hears of changes: ./nodes (mutation observers), ./window (when to tell IE, scripts and pictures put in). */
export const hears = {
  change: (_c: Change): void => {},
  /** Something is to be told. */
  dirty: (): void => {},
  /** `n` came into the page's tree (not by the parser). */
  entered: (_n: Raw): void => {},
  /** An element has an id or a name (then it's a global). */
  named: (_name: string): void => {},
  /** An attribute was set. */
  attribute: (_n: Raw, _name: string): void => {},
};

const isSheet = (n: Raw): boolean =>
  n.tagName === "style" || n.tagName === "link";
function changed(at: Raw): void {
  version++;
  treeChanged();
  if (isSheet(at) || (at.parentNode && isSheet(at.parentNode))) sheets = true;
  hears.dirty();
}

/** `global`: it's in no shadow tree, whose names are its own. */
function names(n: Raw, global: boolean): void {
  if (n.attrs !== undefined)
    for (const a of n.attrs)
      if (a.name === "id" || a.name === "name") {
        if (global) hears.named(a.value);
      } else if (a.name.startsWith("on")) hears.attribute(n, a.name);
}

function cameIn(parent: Raw, n: Raw, byParser: boolean): void {
  kids.add(parent.host ?? parent);
  forms.touched();
  const host = hostOf(parent);
  walk(n, (x) => {
    if (isSheet(x)) sheets = true;
    if (x.tagName === "slot" && host !== null) reslot(host);
    names(x, host === null);
  });
  if (parent.shadow !== undefined) reslot(parent);
  changed(parent);
  if (!byParser && connected(parent)) hears.entered(n);
}

function wentOut(parent: Raw, n: Raw): void {
  kids.add(parent.host ?? parent);
  forms.touched();
  const host = hostOf(parent);
  if (parent.shadow !== undefined) reslot(parent);
  walk(n, (x) => {
    x.told = false;
    if (x.tagName === "slot" && host !== null) reslot(host);
    if (isSheet(x)) sheets = true;
  });
  changed(parent);
}

// ---- Shadow trees ----

/** Gives element `n` a shadow tree, empty yet. */
export function attachShadow(n: Raw): Raw {
  const s: Raw = { ...newFragment(), host: n, parentNode: null };
  n.shadow = s;
  reslot(n);
  kids.add(n);
  changed(n);
  return s;
}

/** What's in `host` may show in other slots of its shadow tree: told again. */
function reslot(host: Raw): void {
  for (const c of host.childNodes ?? [])
    walk(c, (x) => {
      x.told = false;
    });
  if (host.shadow !== undefined)
    walk(host.shadow, (x) => {
      if (x.tagName === "slot") kids.add(x);
    });
}

/** What of its host's `slot` shows. */
export function assigned(slot: Raw): Raw[] {
  const name = getAttr(slot, "name") ?? "";
  return (hostOf(slot)?.childNodes ?? []).filter(
    (c) => shown(c) && (getAttr(c, "slot") ?? "") === name,
  );
}

// ---- Changing it ----

export function remove(n: Raw): void {
  const p = n.parentNode;
  if (!p?.childNodes) return;
  const at = p.childNodes.indexOf(n);
  p.childNodes.splice(at, 1);
  n.parentNode = null;
  wentOut(p, n);
  hears.change({
    type: "childList",
    target: p,
    added: [],
    removed: [n],
    previous: p.childNodes[at - 1] ?? null,
    next: p.childNodes[at] ?? null,
  });
}

/** Puts `n` (a fragment: what's in it) into `parent`, before `before` (null: last). */
export function insert(parent: Raw, n: Raw, before: Raw | null): void {
  if (n === before) before = nextOf(n);
  const list =
    n.nodeName === "#document-fragment" ? [...(n.childNodes ?? [])] : [n];
  for (const x of list) remove(x);
  const to = (parent.childNodes ??= []);
  const at = before === null ? to.length : to.indexOf(before);
  to.splice(at, 0, ...list);
  for (const x of list) x.parentNode = parent;
  for (const x of list) cameIn(parent, x, false);
  if (list.length > 0)
    hears.change({
      type: "childList",
      target: parent,
      added: list,
      removed: [],
      previous: to[at - 1] ?? null,
      next: before,
    });
}

export function nextOf(n: Raw): Raw | null {
  const l = n.parentNode?.childNodes;
  return l === undefined ? null : (l[l.indexOf(n) + 1] ?? null);
}
export function previousOf(n: Raw): Raw | null {
  const l = n.parentNode?.childNodes;
  return l === undefined ? null : (l[l.indexOf(n) - 1] ?? null);
}

export function empty(n: Raw): void {
  while (n.childNodes !== undefined && n.childNodes.length > 0)
    remove(n.childNodes[n.childNodes.length - 1]);
}

export function getAttr(n: Raw, name: string): string | null {
  for (const a of n.attrs ?? []) if (a.name === name) return a.value;
  return null;
}

/** Sets an attribute, or with null takes it off. */
export function setAttr(n: Raw, name: string, value: string | null): void {
  const list = n.attrs;
  if (list === undefined) return;
  const at = list.findIndex((a) => a.name === name);
  const old = at < 0 ? null : list[at].value;
  if (value === null) {
    if (at < 0) return;
    list.splice(at, 1);
  } else if (at < 0) list.push({ name, value });
  else list[at].value = value;
  attrs.add(n);
  if (name === "type" || name === "name") forms.touched();
  changed(n);
  if (name === "slot" && n.parentNode?.shadow) reslot(n.parentNode);
  if (n.tagName === "slot" && name === "name") {
    const host = hostOf(n);
    if (host !== null) reslot(host);
  }
  if (value !== null && (name === "id" || name === "name"))
    if (hostOf(n) === null) hears.named(value);
  hears.attribute(n, name);
  hears.change({ type: "attributes", target: n, name, old });
}

export function setText(n: Raw, s: string): void {
  const old = (isText(n) ? n.value : n.data) ?? "";
  if (isText(n)) n.value = s;
  else n.data = s;
  texts.add(n);
  changed(n);
  hears.change({ type: "characterData", target: n, old });
}

/** A field's value, tick or choice was changed by a script. */
export function fieldChanged(n: Raw): void {
  fields.add(n);
  hears.dirty();
}

/** A copy of `n`, with what's in it if it's `deep`. */
export function copy(n: Raw, deep: boolean): Raw {
  const c: Raw = { nodeName: n.nodeName, parentNode: null };
  if (n.tagName !== undefined) {
    c.tagName = n.tagName;
    c.namespaceURI = n.namespaceURI;
    c.attrs = (n.attrs ?? []).map((a) => ({ ...a }));
    c.ran = n.ran;
  }
  if (n.value !== undefined) c.value = n.value;
  if (n.data !== undefined) c.data = n.data;
  if (n.childNodes !== undefined) {
    c.childNodes = deep ? n.childNodes.map((k) => copy(k, true)) : [];
    for (const k of c.childNodes) k.parentNode = c;
  }
  if (n.content !== undefined) c.content = copy(n.content, true);
  return c;
}

/** parse5's own way of building the tree, for the page's parser: IE hears of what it does too. */
export const adapter = {
  ...defaultTreeAdapter,
  appendChild(parent: any, n: any): void {
    defaultTreeAdapter.appendChild(parent, n);
    cameIn(parent, n, true);
  },
  insertBefore(parent: any, n: any, before: any): void {
    defaultTreeAdapter.insertBefore(parent, n, before);
    cameIn(parent, n, true);
  },
  detachNode(n: any): void {
    const p = n.parentNode as Raw | null;
    defaultTreeAdapter.detachNode(n);
    if (p !== null) wentOut(p, n);
  },
  insertText(parent: any, text: string): void {
    const had = (parent as Raw).childNodes?.length;
    defaultTreeAdapter.insertText(parent, text);
    textCame(parent, had);
  },
  insertTextBefore(parent: any, text: string, before: any): void {
    const had = (parent as Raw).childNodes?.length;
    defaultTreeAdapter.insertTextBefore(parent, text, before);
    textCame(parent, had);
  },
  adoptAttributes(to: any, list: any): void {
    defaultTreeAdapter.adoptAttributes(to, list);
    attrs.add(to);
    changed(to);
  },
};

/** The parser put text in `parent`: a node of its own, or more of the one there was. */
function textCame(parent: Raw, had: number | undefined): void {
  if (parent.childNodes?.length !== had) kids.add(parent);
  else for (const c of parent.childNodes ?? []) if (isText(c)) texts.add(c);
  changed(parent);
}

// ---- Telling it ----

/** What's no use to IE: comments, the doctype, what <noscript> holds. */
const shown = (n: Raw): boolean => isElement(n) || isText(n);
/** What shows in `n`: its shadow tree if it has one, and in a slot of that what's for it. */
function kidsOf(n: Raw): Raw[] {
  if (n.tagName === "noscript") return [];
  if (n.shadow !== undefined) return (n.shadow.childNodes ?? []).filter(shown);
  if (n.tagName === "slot") {
    const l = assigned(n);
    if (l.length > 0) return l;
  }
  return (n.childNodes ?? []).filter(shown);
}
const attrsOf = (n: Raw): [string, string][] =>
  (n.attrs ?? []).map((a) => [a.name, a.value]);

/** Everything that changed since it was last asked for; null: nothing did. */
export function takePatch(title: string): Patch | null {
  const first = root.told !== true;
  if (!first && !kids.size && !attrs.size && !texts.size && !fields.size)
    return null;
  const patch: Patch = {
    root: first ? idOf(root) : null,
    nodes: [],
    kids: [],
    attrs: [],
    text: [],
    fields: [],
    sheets,
    title,
  };
  const fresh = new Set<Raw>();
  const tell = (n: Raw): number => {
    const id = idOf(n);
    if (n.told === true) return id;
    n.told = true;
    fresh.add(n);
    const host = isText(n) ? null : hostOf(n);
    const record: NodeRecord = isText(n)
      ? [id, n.value ?? ""]
      : [
          id,
          n.tagName ?? "",
          attrsOf(n),
          kidsOf(n).map(tell),
          ...((host === null ? [] : [idOf(host)]) as [number?]),
        ];
    patch.nodes.push(record);
    return id;
  };
  root.told = true;
  if (first) patch.kids.push([idOf(root), kidsOf(root).map(tell)]);
  else
    for (const n of kids)
      if (n.told === true && !fresh.has(n) && connected(n))
        patch.kids.push([idOf(n), kidsOf(n).map(tell)]);
  for (const n of attrs)
    if (n.told === true && !fresh.has(n))
      patch.attrs.push([idOf(n), attrsOf(n)]);
  for (const n of texts)
    if (n.told === true && !fresh.has(n) && isText(n))
      patch.text.push([idOf(n), n.value ?? ""]);
  // A field that came back has what it had.
  for (const n of [...fields, ...fresh]) {
    if (n.told !== true || !isElement(n)) continue;
    const f = fieldRecord(n, fields.has(n));
    if (f !== null) patch.fields.push(f);
  }
  kids.clear();
  attrs.clear();
  texts.clear();
  fields.clear();
  sheets = false;
  return patch;
}

function fieldRecord(n: Raw, said: boolean): FieldRecord | null {
  const el = parsed(n);
  const id = idOf(n);
  if (n.tagName === "select") {
    const c = forms.chosen(el);
    return said || c > 0 ? [id, null, null, c] : null;
  }
  if (n.tagName !== "input" && n.tagName !== "textarea") return null;
  const type = (getAttr(n, "type") ?? "").toLowerCase();
  if (type === "checkbox" || type === "radio") {
    const on = forms.checked(el);
    return said || on !== (getAttr(n, "checked") !== null)
      ? [id, null, on, null]
      : null;
  }
  const v = forms.value(el);
  return said || v !== (getAttr(n, "value") ?? "") ? [id, v, null, null] : null;
}
