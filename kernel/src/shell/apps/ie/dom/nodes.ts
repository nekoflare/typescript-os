// The DOM's objects, over the tree's nodes (./tree): one for each, made when
// a script first asks for it and kept on it. What a page of IE 5.5's time
// uses is there (document.all, innerText, children, forms and fields by
// name), and what today's scripts do of the DOM: selectors, classList,
// dataset, templates, mutation observers.
import { parse, parseFragment, serialize } from "parse5";
import { matcherOf } from "../html/css";
import { fieldType, optionsOf } from "../html/form";
import { textOf } from "../html/style";
import { styleOf } from "./cssom";
import {
  EVENTS,
  Event,
  EventTarget,
  addHandlers,
  dispatch,
  eventHost,
  forgetHandler,
} from "./events";
import { getCookies, setCookie } from "./cookies";
import { dress, interfaceNamed, sameObjects, theOne } from "./idl";
import * as tree from "./tree";
import type { Raw } from "./tree";

const { isElement, isText, getAttr, setAttr, forms, parsed } = tree;

/** What ./window does for the DOM's objects. */
export const host = {
  url: (): string => "about:blank",
  box: (_n: Raw): { x: number; y: number; w: number; h: number } | null => null,
  scroll: (): number => 0,
  view: (): { width: number; height: number; page: number } => ({
    width: 0,
    height: 0,
    page: 0,
  }),
  scrollTo: (_y: number): void => {},
  focus: (_n: Raw | null): void => {},
  submit: (_form: Raw, _submitter: Raw | null): void => {},
  navigate: (_url: string, _target?: string): void => {},
  /** What an <iframe>'s contentWindow is. */
  frame: (_n: Raw): unknown => null,
  /** And its contentDocument. */
  frameDocument: (_n: Raw): unknown => null,
  picture: (_n: Raw): { w: number; h: number } | "error" | null => null,
  write: (_s: string): void => {},
  open: (): void => {},
  close: (): void => {},
  computed: (_n: Raw): Record<string, string> => ({}),
  range: (): object => ({}),
};

export const RAW = Symbol("raw");
type Has = { [RAW]: Raw };
const rawOf = (n: unknown): Raw => {
  const r = (n as Has | null | undefined)?.[RAW];
  if (r === undefined)
    throw new TypeError("parameter 1 is not of type 'Node'.");
  return r;
};
const rawOrNull = (n: unknown): Raw | null =>
  n === null || n === undefined ? null : rawOf(n);

const absolute = (ref: string): string => {
  try {
    return new URL(ref, baseURI()).href;
  } catch {
    return ref;
  }
};
function baseURI(): string {
  let found: string | null = null;
  const look = (n: Raw): void => {
    for (const c of n.childNodes ?? []) {
      if (found !== null || !isElement(c)) continue;
      if (c.tagName === "base") found = getAttr(c, "href");
      else if (c.tagName === "html" || c.tagName === "head") look(c);
    }
  };
  look(tree.root);
  try {
    return found === null ? host.url() : new URL(found, host.url()).href;
  } catch {
    return host.url();
  }
}

export class DOMError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}
const fail = (name: string, message: string): never => {
  const D = (globalThis as { DOMException?: any }).DOMException;
  throw D === undefined ? new DOMError(name, message) : new D(message, name);
};

// ---- Lists ----

/** A list that's as the tree is whenever it's looked at; of elements, by their names and ids too. */
function live(get: () => Raw[], cls: any, named: boolean): any {
  let at = -1;
  let list: Raw[] = [];
  const now = (): Raw[] => {
    if (at !== tree.version) {
      list = get();
      at = tree.version;
    }
    return list;
  };
  const byName = (k: string): Raw | undefined =>
    now().find((n) => getAttr(n, "id") === k || getAttr(n, "name") === k);
  const index = (k: string | symbol): number =>
    typeof k === "string" && /^\d+$/.test(k) ? Number(k) : -1;
  const target = Object.create(cls.prototype);
  target[ITEMS] = now;
  return new Proxy(target, {
    get(t, k, self) {
      const i = index(k);
      if (i >= 0) return wrap(now()[i] ?? null) ?? undefined;
      if (named && typeof k === "string" && !(k in t)) {
        const n = byName(k);
        if (n !== undefined) return wrap(n);
      }
      return Reflect.get(t, k, self);
    },
    has: (t, k) =>
      index(k) >= 0
        ? index(k) < now().length
        : k in t || (named && typeof k === "string" && byName(k) !== undefined),
    ownKeys: (t) => [...now().map((_, i) => String(i)), ...Reflect.ownKeys(t)],
    getOwnPropertyDescriptor(t, k) {
      const i = index(k);
      if (i >= 0 && i < now().length)
        return {
          value: wrap(now()[i]),
          enumerable: true,
          configurable: true,
          writable: false,
        };
      return Reflect.getOwnPropertyDescriptor(t, k);
    },
  });
}
const ITEMS = Symbol("items");

class List {
  declare [ITEMS]: () => Raw[];
  get length(): number {
    return this[ITEMS]().length;
  }
  item(i: number): Node | null {
    return wrap(this[ITEMS]()[Number(i)] ?? null);
  }
  *[Symbol.iterator](): Generator<Node> {
    for (let i = 0; i < this[ITEMS]().length; i++)
      yield wrap(this[ITEMS]()[i]) as Node;
  }
}
export class NodeList extends List {
  forEach(f: (n: Node, i: number, l: unknown) => void, self?: unknown): void {
    this[ITEMS]().forEach((n, i) => f.call(self, wrap(n) as Node, i, this));
  }
  *entries(): Generator<[number, Node]> {
    let i = 0;
    for (const n of this) yield [i++, n];
  }
  *keys(): Generator<number> {
    for (let i = 0; i < this.length; i++) yield i;
  }
  values(): Generator<Node> {
    return this[Symbol.iterator]();
  }
}
export class HTMLCollection extends List {
  namedItem(k: string): Node | null {
    return wrap(
      this[ITEMS]().find(
        (n) => getAttr(n, "id") === k || getAttr(n, "name") === k,
      ) ?? null,
    );
  }
  /** document.all.tags("P"), IE's. */
  tags(t: string): any {
    const get = this[ITEMS];
    return elements(() =>
      get().filter((n) => n.tagName === String(t).toLowerCase()),
    );
  }
}
const elements = (get: () => Raw[]): any => live(get, HTMLCollection, true);
/** A list that stays as it is. */
function fixed(list: Raw[]): any {
  return live(() => list, NodeList, false);
}

/** Every element in `n` that `f` takes, in the tree's order. */
function under(n: Raw, f: (e: Raw) => boolean): Raw[] {
  const out: Raw[] = [];
  const look = (p: Raw): void => {
    for (const c of p.childNodes ?? [])
      if (isElement(c)) {
        if (f(c)) out.push(c);
        look(c);
      }
  };
  look(n);
  return out;
}
function firstUnder(n: Raw, f: (e: Raw) => boolean): Raw | null {
  for (const c of n.childNodes ?? []) {
    if (!isElement(c)) continue;
    if (f(c)) return c;
    const r = firstUnder(c, f);
    if (r !== null) return r;
  }
  return null;
}
const matcher = (s: unknown): ((n: Raw) => boolean) => {
  const m =
    matcherOf(String(s)) ??
    fail("SyntaxError", `'${String(s)}' is not a valid selector.`);
  return (n) => m(parsed(n));
};

const isTag = (t: string) => {
  const tag = String(t).toLowerCase();
  return tag === "*"
    ? () => true
    : (n: Raw) => n.tagName === tag || n.tagName === t;
};
const hasClasses = (s: string) => {
  const want = String(s).split(/\s+/).filter(Boolean);
  return (n: Raw) => {
    const have = (getAttr(n, "class") ?? "").split(/\s+/);
    return want.length > 0 && want.every((c) => have.includes(c));
  };
};

// ---- Nodes ----

export class Node extends EventTarget {
  declare [RAW]: Raw;
  static ELEMENT_NODE = 1;
  static TEXT_NODE = 3;
  static COMMENT_NODE = 8;
  static DOCUMENT_NODE = 9;
  static DOCUMENT_FRAGMENT_NODE = 11;

  get nodeType(): number {
    const n = this[RAW];
    if (isElement(n)) return 1;
    return (
      { "#text": 3, "#comment": 8, "#document": 9, "#documentType": 10 }[
        n.nodeName
      ] ?? 11
    );
  }
  get nodeName(): string {
    const n = this[RAW];
    return isElement(n) ? (this as unknown as Element).tagName : n.nodeName;
  }
  get nodeValue(): string | null {
    const n = this[RAW];
    return n.value ?? n.data ?? null;
  }
  set nodeValue(v: unknown) {
    const n = this[RAW];
    if (isText(n) || n.nodeName === "#comment")
      tree.setText(n, v === null ? "" : String(v));
  }
  get textContent(): string | null {
    const n = this[RAW];
    if (n.childNodes === undefined) return this.nodeValue;
    return n.nodeName === "#document" ? null : textOf(parsed(n));
  }
  set textContent(v: unknown) {
    const n = this[RAW];
    if (n.childNodes === undefined) {
      this.nodeValue = v;
      return;
    }
    const s = v === null || v === undefined ? "" : String(v);
    tree.empty(n);
    if (s !== "") tree.insert(n, tree.newText(s), null);
  }
  get ownerDocument(): Document | null {
    const n = this[RAW];
    if (n.nodeName === "#document") return null;
    return wrap(tree.documentOf(n) ?? n.home ?? tree.root) as Document;
  }
  get baseURI(): string {
    return baseURI();
  }
  get isConnected(): boolean {
    return tree.documentOf(this[RAW]) !== null;
  }
  get parentNode(): Node | null {
    return wrap(this[RAW].parentNode ?? null);
  }
  get parentElement(): Element | null {
    const p = this[RAW].parentNode;
    return isElement(p) ? (wrap(p) as Element) : null;
  }
  get childNodes(): any {
    const n = this[RAW];
    return live(() => n.childNodes ?? [], NodeList, false);
  }
  get firstChild(): Node | null {
    return wrap(this[RAW].childNodes?.[0] ?? null);
  }
  get lastChild(): Node | null {
    return wrap(this[RAW].childNodes?.at(-1) ?? null);
  }
  get nextSibling(): Node | null {
    return wrap(tree.nextOf(this[RAW]));
  }
  get previousSibling(): Node | null {
    return wrap(tree.previousOf(this[RAW]));
  }
  hasChildNodes(): boolean {
    return (this[RAW].childNodes?.length ?? 0) > 0;
  }
  contains(o: unknown): boolean {
    const me = this[RAW];
    for (let n = rawOrNull(o); n; n = n.parentNode ?? null)
      if (n === me) return true;
    return false;
  }
  getRootNode(o?: { composed?: boolean }): Node {
    let n = this[RAW];
    for (;;) {
      const up = n.parentNode ?? (o?.composed ? n.host : null);
      if (!up) return wrap(n) as Node;
      n = up;
    }
  }
  isSameNode(o: unknown): boolean {
    return rawOrNull(o) === this[RAW];
  }
  isEqualNode(o: unknown): boolean {
    const other = rawOrNull(o);
    const text = (n: Raw): string =>
      n.nodeName + serialize({ childNodes: [n] } as any);
    return other !== null && text(other) === text(this[RAW]);
  }
  compareDocumentPosition(o: unknown): number {
    const other = rawOf(o);
    const me = this[RAW];
    if (other === me) return 0;
    const up = (n: Raw): Raw[] => {
      const l = [n];
      while (l[0].parentNode) l.unshift(l[0].parentNode);
      return l;
    };
    const a = up(me);
    const b = up(other);
    if (a[0] !== b[0]) return 1 | 32 | 2;
    let i = 0;
    while (a[i] === b[i] && i < a.length && i < b.length) i++;
    if (i === a.length) return 16 | 4;
    if (i === b.length) return 8 | 2;
    const l = a[i - 1].childNodes as Raw[];
    return l.indexOf(a[i]) < l.indexOf(b[i]) ? 4 : 2;
  }

  insertBefore(o: unknown, before: unknown): Node {
    const n = rawOf(o);
    const me = this[RAW];
    const at = rawOrNull(before);
    if (me.childNodes === undefined)
      fail("HierarchyRequestError", "This node can't have children.");
    for (let p: Raw | null | undefined = me; p; p = p.parentNode)
      if (p === n)
        fail(
          "HierarchyRequestError",
          "The new child element contains the parent.",
        );
    if (at !== null && at.parentNode !== me)
      fail(
        "NotFoundError",
        "The node before which the new node is to be inserted is not a child of this node.",
      );
    tree.insert(me, n, at);
    return o as Node;
  }
  appendChild(o: unknown): Node {
    return this.insertBefore(o, null);
  }
  removeChild(o: unknown): Node {
    const n = rawOf(o);
    if (n.parentNode !== this[RAW])
      fail(
        "NotFoundError",
        "The node to be removed is not a child of this node.",
      );
    tree.remove(n);
    return o as Node;
  }
  replaceChild(o: unknown, old: unknown): Node {
    const was = rawOf(old);
    const next = tree.nextOf(was);
    if (rawOf(o) === was) return old as Node;
    this.removeChild(old);
    this.insertBefore(o, next === rawOf(o) ? tree.nextOf(next) : wrap(next));
    return old as Node;
  }
  cloneNode(deep = false): Node {
    return wrap(tree.copy(this[RAW], Boolean(deep))) as Node;
  }
  normalize(): void {
    for (const c of [...(this[RAW].childNodes ?? [])]) {
      if (!isText(c)) {
        (wrap(c) as Node).normalize();
        continue;
      }
      const before = tree.previousOf(c);
      if (c.value === "") tree.remove(c);
      else if (before !== null && isText(before)) {
        tree.setText(before, `${before.value}${c.value}`);
        tree.remove(c);
      }
    }
  }
}
for (const k of ["ELEMENT_NODE", "TEXT_NODE", "COMMENT_NODE", "DOCUMENT_NODE"])
  Object.defineProperty(Node.prototype, k, { value: (Node as any)[k] });

/** What append(), before() and so on are given: nodes, and strings. */
function given(list: unknown[]): Raw {
  if (list.length === 1 && (list[0] as Has | null)?.[RAW] !== undefined)
    return rawOf(list[0]);
  const f = tree.newFragment();
  for (const x of list)
    tree.insert(f, (x as Has | null)?.[RAW] ?? tree.newText(String(x)), null);
  return f;
}

/** What the document, fragments and elements share. */
class ParentNode extends Node {
  get children(): any {
    const n = this[RAW];
    return elements(() => (n.childNodes ?? []).filter(isElement));
  }
  get childElementCount(): number {
    return (this[RAW].childNodes ?? []).filter(isElement).length;
  }
  get firstElementChild(): Element | null {
    return wrap((this[RAW].childNodes ?? []).find(isElement) ?? null) as any;
  }
  get lastElementChild(): Element | null {
    return wrap(
      (this[RAW].childNodes ?? []).filter(isElement).at(-1) ?? null,
    ) as any;
  }
  append(...list: unknown[]): void {
    this.appendChild(wrap(given(list)));
  }
  prepend(...list: unknown[]): void {
    this.insertBefore(wrap(given(list)), this.firstChild);
  }
  replaceChildren(...list: unknown[]): void {
    const n = given(list);
    tree.empty(this[RAW]);
    this.appendChild(wrap(n));
  }
  querySelector(s: string): Element | null {
    return wrap(firstUnder(this[RAW], matcher(s))) as Element | null;
  }
  querySelectorAll(s: string): any {
    return fixed(under(this[RAW], matcher(s)));
  }
  getElementsByTagName(t: string): any {
    const n = this[RAW];
    const f = isTag(t);
    return elements(() => under(n, f));
  }
  getElementsByTagNameNS(_ns: unknown, t: string): any {
    return this.getElementsByTagName(t);
  }
  getElementsByClassName(s: string): any {
    const n = this[RAW];
    const f = hasClasses(s);
    return elements(() => under(n, f));
  }
}

class CharacterData extends Node {
  get data(): string {
    return this.nodeValue ?? "";
  }
  set data(s: unknown) {
    this.nodeValue = s;
  }
  get length(): number {
    return this.data.length;
  }
  appendData(s: string): void {
    this.data += s;
  }
  substringData(at: number, n: number): string {
    return this.data.slice(at, at + n);
  }
  replaceData(at: number, n: number, s: string): void {
    this.data = this.data.slice(0, at) + s + this.data.slice(at + n);
  }
  insertData(at: number, s: string): void {
    this.replaceData(at, 0, s);
  }
  deleteData(at: number, n: number): void {
    this.replaceData(at, n, "");
  }
}
export class Text extends CharacterData {
  constructor(s = "") {
    super();
    adopt(this, tree.newText(String(s)));
  }
  get wholeText(): string {
    return this.data;
  }
  splitText(at: number): Text {
    const rest = tree.newText(this.data.slice(at));
    this.data = this.data.slice(0, at);
    const p = this[RAW].parentNode;
    if (p) tree.insert(p, rest, tree.nextOf(this[RAW]));
    return wrap(rest) as Text;
  }
}
export class Comment extends CharacterData {
  constructor(s = "") {
    super();
    adopt(this, tree.newComment(String(s)));
  }
}
export class DocumentFragment extends ParentNode {
  constructor() {
    super();
    adopt(this, tree.newFragment());
  }
  getElementById(id: string): Element | null {
    return wrap(
      firstUnder(this[RAW], (n) => getAttr(n, "id") === String(id)),
    ) as any;
  }
}
/** What's beside others: elements, text, comments. */
const beside = {
  remove(this: Node): void {
    tree.remove(this[RAW]);
  },
  before(this: Node, ...list: unknown[]): void {
    const p = this[RAW].parentNode;
    if (p) tree.insert(p, given(list), this[RAW]);
  },
  after(this: Node, ...list: unknown[]): void {
    const p = this[RAW].parentNode;
    if (p) tree.insert(p, given(list), tree.nextOf(this[RAW]));
  },
  replaceWith(this: Node, ...list: unknown[]): void {
    const p = this[RAW].parentNode;
    if (!p) return;
    const n = given(list);
    tree.insert(p, n, this[RAW]);
    if (n !== this[RAW]) tree.remove(this[RAW]);
  },
};

// ---- Elements ----

// ---- Walking the tree ----

export const NodeFilter = {
  FILTER_ACCEPT: 1,
  FILTER_REJECT: 2,
  FILTER_SKIP: 3,
  SHOW_ALL: 0xffffffff,
  SHOW_ELEMENT: 1,
  SHOW_TEXT: 4,
  SHOW_COMMENT: 128,
  SHOW_DOCUMENT: 256,
  SHOW_DOCUMENT_TYPE: 512,
  SHOW_DOCUMENT_FRAGMENT: 1024,
};
type Filter = ((n: Node) => number) | { acceptNode(n: Node): number } | null;

class Walk {
  constructor(
    readonly root: Node,
    readonly whatToShow: number,
    readonly filter: Filter,
  ) {}
  /** What the filter says of `n`. */
  protected says(n: Raw): number {
    const node = wrap(n) as Node;
    if (((this.whatToShow >>> (node.nodeType - 1)) & 1) === 0)
      return NodeFilter.FILTER_SKIP;
    if (this.filter === null) return NodeFilter.FILTER_ACCEPT;
    return Number(
      typeof this.filter === "function"
        ? this.filter(node)
        : this.filter.acceptNode(node),
    );
  }
}

export class TreeWalker extends Walk {
  currentNode: Node = this.root;

  private to(n: Raw): Node {
    return (this.currentNode = wrap(n) as Node);
  }
  parentNode(): Node | null {
    let n: Raw | null | undefined = this.currentNode[RAW];
    while (n && n !== this.root[RAW]) {
      n = n.parentNode;
      if (n && this.says(n) === NodeFilter.FILTER_ACCEPT) return this.to(n);
    }
    return null;
  }
  /** The first (or last) node in the current one the filter takes, through those it skips. */
  private child(last: boolean): Node | null {
    const look = (p: Raw): Raw | null => {
      const l = [...(p.childNodes ?? [])];
      for (const c of last ? l.reverse() : l) {
        const r = this.says(c);
        if (r === NodeFilter.FILTER_ACCEPT) return c;
        const in_ = r === NodeFilter.FILTER_SKIP ? look(c) : null;
        if (in_ !== null) return in_;
      }
      return null;
    };
    const n = look(this.currentNode[RAW]);
    return n === null ? null : this.to(n);
  }
  firstChild(): Node | null {
    return this.child(false);
  }
  lastChild(): Node | null {
    return this.child(true);
  }
  private sibling(back: boolean): Node | null {
    const top = this.root[RAW];
    let n = this.currentNode[RAW];
    if (n === top) return null;
    for (;;) {
      let s = back ? tree.previousOf(n) : tree.nextOf(n);
      while (s !== null) {
        n = s;
        const r = this.says(n);
        if (r === NodeFilter.FILTER_ACCEPT) return this.to(n);
        const l: Raw[] = n.childNodes ?? [];
        s =
          r === NodeFilter.FILTER_REJECT
            ? null
            : ((back ? l.at(-1) : l[0]) ?? null);
        s ??= back ? tree.previousOf(n) : tree.nextOf(n);
      }
      const up = n.parentNode;
      if (!up || up === top || this.says(up) === NodeFilter.FILTER_ACCEPT)
        return null;
      n = up;
    }
  }
  nextSibling(): Node | null {
    return this.sibling(false);
  }
  previousSibling(): Node | null {
    return this.sibling(true);
  }
  nextNode(): Node | null {
    const top = this.root[RAW];
    let n = this.currentNode[RAW];
    let r = NodeFilter.FILTER_ACCEPT;
    for (;;) {
      let next =
        r === NodeFilter.FILTER_REJECT ? null : (n.childNodes?.[0] ?? null);
      for (let at: Raw = n; next === null; at = at.parentNode) {
        if (at === top) return null;
        next = tree.nextOf(at);
        if (!at.parentNode) return null;
      }
      n = next;
      r = this.says(n);
      if (r === NodeFilter.FILTER_ACCEPT) return this.to(n);
    }
  }
  previousNode(): Node | null {
    const top = this.root[RAW];
    let n = this.currentNode[RAW];
    while (n !== top) {
      let s = tree.previousOf(n);
      while (s !== null) {
        n = s;
        let r = this.says(n);
        while (r !== NodeFilter.FILTER_REJECT && n.childNodes?.length) {
          n = n.childNodes[n.childNodes.length - 1];
          r = this.says(n);
        }
        if (r === NodeFilter.FILTER_ACCEPT) return this.to(n);
        s = tree.previousOf(n);
      }
      if (n === top || !n.parentNode) return null;
      n = n.parentNode;
      if (this.says(n) === NodeFilter.FILTER_ACCEPT) return this.to(n);
    }
    return null;
  }
}

export class NodeIterator extends Walk {
  referenceNode: Node = this.root;
  pointerBeforeReferenceNode = true;

  private go(back: boolean): Node | null {
    const all: Raw[] = [];
    const look = (n: Raw): void => {
      all.push(n);
      for (const c of n.childNodes ?? []) look(c);
    };
    look(this.root[RAW]);
    let i = all.indexOf(this.referenceNode[RAW]);
    // (What it was at left the tree: from the start.)
    if (i < 0) i = 0;
    let before = this.pointerBeforeReferenceNode;
    for (;;) {
      if (before === back) i += back ? -1 : 1;
      else before = back;
      if (i < 0 || i >= all.length) return null;
      if (this.says(all[i]) !== NodeFilter.FILTER_ACCEPT) continue;
      this.pointerBeforeReferenceNode = before;
      return (this.referenceNode = wrap(all[i]) as Node);
    }
  }
  nextNode(): Node | null {
    return this.go(false);
  }
  previousNode(): Node | null {
    return this.go(true);
  }
  detach(): void {}
}

const MODES = new WeakMap<object, string>();
/** What attachShadow gives. */
export class ShadowRoot extends DocumentFragment {
  /** (Kept, but not used.) */
  adoptedStyleSheets: unknown[] = [];
  get mode(): string {
    return MODES.get(this) ?? "open";
  }
  get host(): Element {
    return wrap(this[RAW].host) as Element;
  }
  get innerHTML(): string {
    return serialize(this[RAW] as any);
  }
  set innerHTML(v: unknown) {
    const n = this[RAW];
    const f = htmlIn(n.host as Raw, v === null ? "" : String(v));
    tree.empty(n);
    tree.insert(n, f, null);
  }
  get activeElement(): Element | null {
    let n: Raw | null = state.active;
    while (n !== null && tree.connected(n)) {
      const h = tree.hostOf(n);
      if (h === this[RAW].host) return wrap(n) as Element;
      n = h;
    }
    return null;
  }
}

class DOMTokenList {
  constructor(
    private readonly n: Raw,
    private readonly name: string,
  ) {}
  private get all(): string[] {
    return [
      ...new Set(
        (getAttr(this.n, this.name) ?? "").split(/\s+/).filter(Boolean),
      ),
    ];
  }
  private put(l: string[]): void {
    setAttr(this.n, this.name, l.join(" "));
  }
  get length(): number {
    return this.all.length;
  }
  get value(): string {
    return getAttr(this.n, this.name) ?? "";
  }
  set value(s: string) {
    setAttr(this.n, this.name, String(s));
  }
  item(i: number): string | null {
    return this.all[i] ?? null;
  }
  contains(c: string): boolean {
    return this.all.includes(String(c));
  }
  add(...l: string[]): void {
    const had = this.all;
    const now = [...new Set([...had, ...l.map(String)])];
    if (now.length !== had.length) this.put(now);
  }
  remove(...l: string[]): void {
    const had = this.all;
    const out = l.map(String);
    const now = had.filter((c) => !out.includes(c));
    if (now.length !== had.length) this.put(now);
  }
  toggle(c: string, on?: boolean): boolean {
    const want = on ?? !this.contains(c);
    if (want) this.add(c);
    else this.remove(c);
    return want;
  }
  replace(a: string, b: string): boolean {
    if (!this.contains(a)) return false;
    this.put([...new Set(this.all.map((c) => (c === a ? b : c)))]);
    return true;
  }
  forEach(f: (c: string, i: number) => void): void {
    this.all.forEach(f);
  }
  [Symbol.iterator](): Iterator<string> {
    return this.all[Symbol.iterator]();
  }
  toString(): string {
    return this.value;
  }
}

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const camel = (s: string) =>
  s.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/** What a fragment of HTML in `context` comes to: a fragment; its scripts aren't run. */
export function htmlIn(context: Raw, html: string): Raw {
  const f = parseFragment(parsed(context), html, {}) as unknown as Raw;
  f.parentNode = undefined;
  tree.walk(f, (n) => {
    if (n.tagName === "script") n.ran = true;
  });
  return f;
}

const BLOCKS =
  /^(address|article|blockquote|center|dd|div|dl|dt|fieldset|form|h[1-6]|hr|li|ol|p|pre|section|table|tr|ul)$/;
function innerText(n: Raw): string {
  let s = "";
  const look = (p: Raw): void => {
    for (const c of p.childNodes ?? []) {
      if (isText(c)) s += (c.value ?? "").replace(/[ \t\r\n]+/g, " ");
      else if (c.tagName === "br") s += "\n";
      else if (
        isElement(c) &&
        c.tagName !== "script" &&
        c.tagName !== "style"
      ) {
        const block = BLOCKS.test(c.tagName ?? "");
        if (block && s !== "" && !s.endsWith("\n")) s += "\n";
        look(c);
        if (block && !s.endsWith("\n")) s += "\n";
        else if (c.tagName === "td") s += "\t";
      }
    }
  };
  look(n);
  return s.replace(/ *\n */g, "\n").replace(/^\s+|\s+$/g, "");
}

type Rect = { x: number; y: number; w: number; h: number };
const NOWHERE: Rect = { x: 0, y: 0, w: 0, h: 0 };
const boxOf = (n: Raw): Rect => host.box(n) ?? NOWHERE;
const DOMStringMap = interfaceNamed("DOMStringMap");
/** A box on the page, as it's in the window. */
export const rectOf = (b: Rect): object =>
  new DOMRect(b.x, b.y - host.scroll(), b.w, b.h);

/** (Workers have the engine's; where there's none, ours.) */
const DOMRect: new (x: number, y: number, w: number, h: number) => object =
  (globalThis as any).DOMRect ??
  class DOMRect {
    constructor(
      readonly x = 0,
      readonly y = 0,
      readonly width = 0,
      readonly height = 0,
    ) {}
    get left(): number {
      return Math.min(this.x, this.x + this.width);
    }
    get top(): number {
      return Math.min(this.y, this.y + this.height);
    }
    get right(): number {
      return Math.max(this.x, this.x + this.width);
    }
    get bottom(): number {
      return Math.max(this.y, this.y + this.height);
    }
    toJSON(): object {
      const { x, y, width, height, left, top, right, bottom } = this;
      return { x, y, width, height, top, right, bottom, left };
    }
  };

/** An attribute, as an object. */
class Attr {
  readonly #n: Raw;
  readonly name: string;
  constructor(n: Raw, name: string) {
    this.#n = n;
    this.name = name;
  }
  get nodeName(): string {
    return this.name;
  }
  get localName(): string {
    return this.name;
  }
  get nodeType(): number {
    return 2;
  }
  get specified(): boolean {
    return true;
  }
  get ownerElement(): unknown {
    return wrap(this.#n);
  }
  get value(): string {
    return getAttr(this.#n, this.name) ?? "";
  }
  set value(v: unknown) {
    setAttr(this.#n, this.name, String(v));
  }
  get nodeValue(): string {
    return this.value;
  }
  set nodeValue(v: unknown) {
    this.value = v as string;
  }
  get textContent(): string {
    return this.value;
  }
}
dress("Attr", Attr);
class NamedNodeMap {
  readonly #n: Raw;
  readonly #had = new Map<string, Attr>();
  constructor(n: Raw) {
    this.#n = n;
  }
  get length(): number {
    return this.#n.attrs?.length ?? 0;
  }
  item(i: number): Attr | null {
    const a = this.#n.attrs?.[Number(i)];
    return a === undefined ? null : this.getNamedItem(a.name);
  }
  getNamedItem(k: string): Attr | null {
    const name = String(k).toLowerCase();
    if (getAttr(this.#n, name) === null) return null;
    let a = this.#had.get(name);
    if (a === undefined) this.#had.set(name, (a = new Attr(this.#n, name)));
    return a;
  }
  removeNamedItem(k: string): Attr | null {
    const a = this.getNamedItem(k);
    setAttr(this.#n, String(k).toLowerCase(), null);
    return a;
  }
  *[Symbol.iterator](): Generator<Attr> {
    for (let i = 0; i < this.length; i++) yield this.item(i) as Attr;
  }
}
dress("NamedNodeMap", NamedNodeMap);
function attributesOf(e: Element): object {
  const map = new NamedNodeMap(e[RAW]);
  const at = (k: string | symbol): Attr | null | undefined =>
    typeof k !== "string" || k in map
      ? undefined
      : /^\d+$/.test(k)
        ? map.item(Number(k))
        : map.getNamedItem(k);
  return new Proxy(map, {
    get(t, k) {
      const a = at(k);
      if (a !== undefined) return a ?? undefined;
      const v = Reflect.get(t, k, t) as unknown;
      return typeof v === "function" && k !== "constructor" ? v.bind(t) : v;
    },
    has: (t, k) => k in t || Boolean(at(k)),
    ownKeys: (t) => [...Array(t.length).keys()].map(String),
    getOwnPropertyDescriptor(_t, k) {
      const value = at(k);
      return value
        ? { value, enumerable: true, configurable: true, writable: false }
        : undefined;
    },
  });
}

export class Element extends ParentNode {
  get tagName(): string {
    const n = this[RAW];
    return n.namespaceURI === tree.HTML
      ? (n.tagName ?? "").toUpperCase()
      : (n.tagName ?? "");
  }
  get localName(): string {
    return this[RAW].tagName ?? "";
  }
  get namespaceURI(): string {
    return this[RAW].namespaceURI ?? tree.HTML;
  }
  get attributes(): any {
    return attributesOf(this);
  }
  hasAttributes(): boolean {
    return (this[RAW].attrs?.length ?? 0) > 0;
  }
  getAttributeNames(): string[] {
    return (this[RAW].attrs ?? []).map((a) => a.name);
  }
  getAttribute(k: string): string | null {
    return getAttr(this[RAW], String(k).toLowerCase());
  }
  getAttributeNode(k: string): any {
    return this.attributes.getNamedItem(String(k).toLowerCase());
  }
  setAttribute(k: string, v: unknown): void {
    const name = String(k).toLowerCase();
    if (!/^[^\s"'<>/=]+$/.test(name))
      fail("InvalidCharacterError", `'${name}' is not a valid attribute name.`);
    setAttr(this[RAW], name, String(v));
  }
  removeAttribute(k: string): void {
    setAttr(this[RAW], String(k).toLowerCase(), null);
  }
  hasAttribute(k: string): boolean {
    return this.getAttribute(k) !== null;
  }
  toggleAttribute(k: string, on = !this.hasAttribute(k)): boolean {
    if (on) this.setAttribute(k, this.getAttribute(k) ?? "");
    else this.removeAttribute(k);
    return on;
  }
  getAttributeNS(_ns: unknown, k: string): string | null {
    return this.getAttribute(k);
  }
  setAttributeNS(_ns: unknown, k: string, v: unknown): void {
    this.setAttribute(k, v);
  }
  removeAttributeNS(_ns: unknown, k: string): void {
    this.removeAttribute(k);
  }
  get id(): string {
    return this.getAttribute("id") ?? "";
  }
  set id(v: unknown) {
    this.setAttribute("id", v);
  }
  get className(): string {
    return this.getAttribute("class") ?? "";
  }
  set className(v: unknown) {
    this.setAttribute("class", v);
  }
  get classList(): DOMTokenList {
    return new DOMTokenList(this[RAW], "class");
  }
  set classList(v: unknown) {
    this.className = v;
  }
  matches(s: string): boolean {
    return matcher(s)(this[RAW]);
  }
  closest(s: string): Element | null {
    const f = matcher(s);
    let n: Raw | null | undefined = this[RAW];
    while (isElement(n)) {
      if (f(n)) return wrap(n) as Element;
      n = n.parentNode;
    }
    return null;
  }
  get nextElementSibling(): Element | null {
    let n = tree.nextOf(this[RAW]);
    while (n !== null && !isElement(n)) n = tree.nextOf(n);
    return wrap(n) as any;
  }
  get previousElementSibling(): Element | null {
    let n = tree.previousOf(this[RAW]);
    while (n !== null && !isElement(n)) n = tree.previousOf(n);
    return wrap(n) as any;
  }
  attachShadow(o: { mode?: string }): ShadowRoot {
    const n = this[RAW];
    if (o?.mode !== "open" && o?.mode !== "closed")
      throw new TypeError("attachShadow needs a mode: open or closed.");
    if (n.shadow !== undefined)
      fail("NotSupportedError", "The element has a shadow tree already.");
    const s = wrap(tree.attachShadow(n)) as ShadowRoot;
    MODES.set(s, o.mode);
    return s;
  }
  get shadowRoot(): ShadowRoot | null {
    const s = wrap(this[RAW].shadow) as ShadowRoot | null;
    return s?.mode === "open" ? s : null;
  }
  get slot(): string {
    return getAttr(this[RAW], "slot") ?? "";
  }
  set slot(v: unknown) {
    this.setAttribute("slot", v);
  }
  get innerHTML(): string {
    const n = this[RAW];
    return serialize((n.content ?? n) as any);
  }
  set innerHTML(v: unknown) {
    const n = this[RAW];
    const f = htmlIn(n, v === null ? "" : String(v));
    if (n.content !== undefined) {
      tree.empty(n.content);
      tree.insert(n.content, f, null);
      return;
    }
    tree.empty(n);
    tree.insert(n, f, null);
  }
  get outerHTML(): string {
    return serialize({ childNodes: [this[RAW]] } as any);
  }
  set outerHTML(v: unknown) {
    const p = this[RAW].parentNode;
    if (!p) return;
    tree.insert(p, htmlIn(p, String(v)), this[RAW]);
    tree.remove(this[RAW]);
  }
  private place(where: string, n: Raw): void {
    const me = this[RAW];
    const p = me.parentNode;
    switch (String(where).toLowerCase()) {
      case "beforebegin":
        if (p) tree.insert(p, n, me);
        break;
      case "afterbegin":
        tree.insert(me, n, me.childNodes?.[0] ?? null);
        break;
      case "beforeend":
        tree.insert(me, n, null);
        break;
      case "afterend":
        if (p) tree.insert(p, n, tree.nextOf(me));
        break;
      default:
        fail("SyntaxError", `'${where}' is not a place.`);
    }
  }
  insertAdjacentHTML(where: string, html: string): void {
    const out = /^(beforebegin|afterend)$/i.test(where);
    this.place(
      where,
      htmlIn((out ? this[RAW].parentNode : null) ?? this[RAW], String(html)),
    );
  }
  insertAdjacentElement(where: string, e: unknown): unknown {
    this.place(where, rawOf(e));
    return e;
  }
  insertAdjacentText(where: string, s: string): void {
    this.place(where, tree.newText(String(s)));
  }

  // Where it is, as it was last laid out.
  getBoundingClientRect(): any {
    return rectOf(boxOf(this[RAW]));
  }
  getClientRects(): any[] {
    return host.box(this[RAW]) === null ? [] : [this.getBoundingClientRect()];
  }
  get clientWidth(): number {
    const n = this[RAW];
    if (n.tagName === "html" || n.tagName === "body") return host.view().width;
    return Math.round(boxOf(n).w);
  }
  get clientHeight(): number {
    const n = this[RAW];
    if (n.tagName === "html" || n.tagName === "body") return host.view().height;
    return Math.round(boxOf(n).h);
  }
  get clientLeft(): number {
    return 0;
  }
  get clientTop(): number {
    return 0;
  }
  get scrollWidth(): number {
    return this.clientWidth;
  }
  get scrollHeight(): number {
    const n = this[RAW];
    if (n.tagName === "html" || n.tagName === "body") return host.view().page;
    return this.clientHeight;
  }
  get scrollLeft(): number {
    return 0;
  }
  set scrollLeft(_v: number) {}
  get scrollTop(): number {
    const t = this[RAW].tagName;
    return t === "html" || t === "body" ? host.scroll() : 0;
  }
  set scrollTop(v: number) {
    const t = this[RAW].tagName;
    if (t === "html" || t === "body") host.scrollTo(Number(v) || 0);
  }
  scrollIntoView(): void {
    host.scrollTo(boxOf(this[RAW]).y);
  }
  scrollTo(): void {}
  setPointerCapture(): void {}
  releasePointerCapture(): void {}
}
for (const c of [Element, CharacterData])
  for (const [k, f] of Object.entries(beside))
    Object.defineProperty(c.prototype, k, {
      value: f,
      writable: true,
      configurable: true,
    });

export class HTMLElement extends Element {
  get style(): any {
    return styleOf(this[RAW]);
  }
  set style(v: unknown) {
    this.setAttribute("style", v);
  }
  /** IE's getComputedStyle. */
  get currentStyle(): any {
    return host.computed(this[RAW]);
  }
  get dataset(): any {
    const n = this[RAW];
    const name = (k: string | symbol): string => `data-${kebab(String(k))}`;
    return new Proxy(Object.create(DOMStringMap.prototype) as object, {
      get: (t, k) =>
        typeof k === "symbol"
          ? Reflect.get(t, k)
          : (getAttr(n, name(k)) ?? undefined),
      set: (_t, k, v) => (setAttr(n, name(k), String(v)), true),
      has: (_t, k) => getAttr(n, name(k)) !== null,
      deleteProperty: (_t, k) => (setAttr(n, name(k), null), true),
      ownKeys: () =>
        (n.attrs ?? [])
          .filter((a) => a.name.startsWith("data-"))
          .map((a) => camel(a.name.slice(5))),
      getOwnPropertyDescriptor: (_t, k) => {
        const value = getAttr(n, name(k));
        return value === null
          ? undefined
          : { value, enumerable: true, configurable: true, writable: true };
      },
    });
  }
  get innerText(): string {
    return innerText(this[RAW]);
  }
  set innerText(v: unknown) {
    const f = tree.newFragment();
    String(v)
      .split(/\r?\n/)
      .forEach((line, i) => {
        if (i > 0) tree.insert(f, tree.newElement("br"), null);
        if (line !== "") tree.insert(f, tree.newText(line), null);
      });
    tree.empty(this[RAW]);
    tree.insert(this[RAW], f, null);
  }
  get outerText(): string {
    return this.innerText;
  }
  get offsetParent(): Element | null {
    if (host.box(this[RAW]) === null) return null;
    let n = this[RAW].parentNode;
    while (isElement(n)) {
      if (
        n.tagName === "body" ||
        n.tagName === "td" ||
        n.tagName === "table" ||
        (host.computed(n).position ?? "static") !== "static"
      )
        return wrap(n) as Element;
      n = n.parentNode;
    }
    return null;
  }
  private from(k: "x" | "y"): number {
    const p = this.offsetParent;
    const at = boxOf(this[RAW])[k];
    return Math.round(
      p === null || p[RAW].tagName === "body" ? at : at - boxOf(p[RAW])[k],
    );
  }
  get offsetLeft(): number {
    return this.from("x");
  }
  get offsetTop(): number {
    return this.from("y");
  }
  get offsetWidth(): number {
    return Math.round(boxOf(this[RAW]).w);
  }
  get offsetHeight(): number {
    return Math.round(boxOf(this[RAW]).h);
  }
  get sourceIndex(): number {
    return under(tree.root, () => true).indexOf(this[RAW]);
  }
  get isContentEditable(): boolean {
    return false;
  }
  click(): void {
    clickOn(this[RAW], {});
  }
  focus(): void {
    host.focus(this[RAW]);
  }
  blur(): void {
    if (document.activeElement === (this as unknown)) host.focus(null);
  }
}
addHandlers(HTMLElement.prototype);

/** Properties that are attributes: as they are, as addresses, there or not, numbers (with what they are if they aren't there). */
function reflect(
  c: { prototype: object },
  kind: "text" | "address" | "flag" | "number",
  names: string,
  none = 0,
): void {
  for (const pair of names.split(" ")) {
    const [prop, name = prop.toLowerCase()] = pair.split("=");
    Object.defineProperty(c.prototype, prop, {
      get(this: Has) {
        const v = getAttr(this[RAW], name);
        if (kind === "flag") return v !== null;
        if (kind === "address") return v === null ? "" : absolute(v.trim());
        if (kind === "number") {
          const n = parseInt(v ?? "", 10);
          return Number.isNaN(n) ? none : n;
        }
        return v ?? "";
      },
      set(this: Has, v: unknown) {
        if (kind === "flag") setAttr(this[RAW], name, v ? "" : null);
        else setAttr(this[RAW], name, String(v));
      },
      configurable: true,
      enumerable: true,
    });
  }
}
reflect(HTMLElement, "text", "title lang dir accessKey align");
reflect(HTMLElement, "flag", "hidden");
reflect(HTMLElement, "number", "tabIndex", -1);

/** The classes there are, by name, for the global object; and by tag. */
export const classes: Record<string, unknown> = {};
const byTag = new Map<string, typeof HTMLElement>();
function define<T extends typeof HTMLElement>(c: T, tags: string): T {
  classes[c.name] = c;
  for (const t of tags.split(" ")) byTag.set(t, c);
  return c;
}
const plain = (name: string, tags: string): typeof HTMLElement =>
  define({ [name]: class extends HTMLElement {} }[name], tags);

const Body = plain("HTMLBodyElement", "body");
reflect(Body, "text", "bgColor text link vLink aLink background");
plain("HTMLDivElement", "div");
plain("HTMLSpanElement", "span");
plain("HTMLParagraphElement", "p");
plain("HTMLHeadingElement", "h1 h2 h3 h4 h5 h6");
plain("HTMLUListElement", "ul");
plain("HTMLOListElement", "ol");
reflect(plain("HTMLLIElement", "li"), "number", "value");
plain("HTMLBRElement", "br");
reflect(plain("HTMLHRElement", "hr"), "text", "color size width");
plain("HTMLPreElement", "pre");
plain("HTMLHeadElement", "head");
plain("HTMLHtmlElement", "html");
reflect(plain("HTMLFontElement", "font"), "text", "color face size");
reflect(
  plain("HTMLMetaElement", "meta"),
  "text",
  "name content httpEquiv=http-equiv",
);
reflect(plain("HTMLBaseElement", "base"), "text", "target");
const Frame = plain("HTMLIFrameElement", "iframe frame");
reflect(Frame, "address", "src");
reflect(
  Frame,
  "text",
  "name width height srcdoc allow loading scrolling frameBorder referrerPolicy",
);
reflect(Frame, "flag", "allowFullscreen");
Object.defineProperty(Frame.prototype, "contentWindow", {
  get(this: HTMLElement) {
    return tree.documentOf(this[RAW]) !== null ? host.frame(this[RAW]) : null;
  },
  configurable: true,
});
// (That of a page in it is another world's, whoever's it is: as another site's is.)
Object.defineProperty(Frame.prototype, "contentDocument", {
  get(this: HTMLElement) {
    return tree.documentOf(this[RAW]) !== null
      ? host.frameDocument(this[RAW])
      : null;
  },
  configurable: true,
});
Object.defineProperty(Frame.prototype, "sandbox", {
  get(this: HTMLElement) {
    return new DOMTokenList(this[RAW], "sandbox");
  },
  set(this: HTMLElement, v: unknown) {
    this.setAttribute("sandbox", v);
  },
  configurable: true,
});

const Link = plain("HTMLLinkElement", "link");
reflect(Link, "address", "href");
reflect(Link, "text", "rel media type");
reflect(Link, "flag", "disabled");
const Title = plain("HTMLTitleElement", "title");
const Style = plain("HTMLStyleElement", "style");
reflect(Style, "text", "media type");
/** IE's way to a sheet's text. */
Object.defineProperty(Style.prototype, "styleSheet", {
  get(this: HTMLElement) {
    const me = this;
    return {
      get cssText() {
        return me.textContent;
      },
      set cssText(s: string | null) {
        me.textContent = s;
      },
    };
  },
});
const Script = plain("HTMLScriptElement", "script");
reflect(Script, "address", "src");
reflect(Script, "text", "type charset");
reflect(Script, "flag", "defer async noModule=nomodule");
for (const c of [Title, Style, Script])
  Object.defineProperty(c.prototype, "text", {
    get(this: HTMLElement) {
      return this.textContent;
    },
    set(this: HTMLElement, v: unknown) {
      this.textContent = v;
    },
  });

class HTMLAnchorElement extends HTMLElement {
  toString(): string {
    return (this as any).href;
  }
  get text(): string | null {
    return this.textContent;
  }
}
define(HTMLAnchorElement, "a area");
reflect(HTMLAnchorElement, "address", "href");
reflect(HTMLAnchorElement, "text", "target rel name download");
for (const k of [
  "protocol",
  "host",
  "hostname",
  "port",
  "pathname",
  "search",
  "hash",
  "origin",
] as const)
  Object.defineProperty(HTMLAnchorElement.prototype, k, {
    get(this: any) {
      try {
        return new URL(this.href)[k];
      } catch {
        return "";
      }
    },
    set(this: any, v: unknown) {
      try {
        const u = new URL(this.href);
        (u as any)[k] = String(v);
        this.href = u.href;
      } catch {
        // (No address to change.)
      }
    },
  });

export class HTMLImageElement extends HTMLElement {
  get complete(): boolean {
    return (
      getAttr(this[RAW], "src") === null || host.picture(this[RAW]) !== null
    );
  }
  get naturalWidth(): number {
    const p = host.picture(this[RAW]);
    return p === null || p === "error" ? 0 : p.w;
  }
  get naturalHeight(): number {
    const p = host.picture(this[RAW]);
    return p === null || p === "error" ? 0 : p.h;
  }
  get width(): number {
    const w = parseInt(getAttr(this[RAW], "width") ?? "", 10);
    return w || this.offsetWidth || this.naturalWidth;
  }
  set width(v: unknown) {
    this.setAttribute("width", v);
  }
  get height(): number {
    const h = parseInt(getAttr(this[RAW], "height") ?? "", 10);
    return h || this.offsetHeight || this.naturalHeight;
  }
  set height(v: unknown) {
    this.setAttribute("height", v);
  }
}
define(HTMLImageElement, "img");
reflect(HTMLImageElement, "address", "src");
reflect(HTMLImageElement, "text", "alt name border useMap");
reflect(HTMLImageElement, "number", "hspace vspace");

// ---- Forms ----

const FIELDS = new Set(["input", "select", "textarea", "button"]);
export const formOf = (n: Raw): Raw | null => {
  const named = getAttr(n, "form");
  if (named !== null)
    return firstUnder(
      tree.root,
      (f) => f.tagName === "form" && getAttr(f, "id") === named,
    );
  if (tree.connected(n) && FIELDS.has(n.tagName ?? ""))
    return forms.ownerOf(parsed(n)) as unknown as Raw | null;
  let p = n.parentNode;
  while (isElement(p) && p.tagName !== "form") p = p.parentNode;
  return isElement(p) ? p : null;
};

class Field extends HTMLElement {
  get form(): Element | null {
    return wrap(formOf(this[RAW])) as Element | null;
  }
  get willValidate(): boolean {
    return false;
  }
  checkValidity(): boolean {
    return true;
  }
  reportValidity(): boolean {
    return true;
  }
  setCustomValidity(): void {}
}
reflect(Field, "text", "name");
reflect(Field, "flag", "disabled");

const setValue = (n: Raw, v: unknown): void => {
  forms.setValue(parsed(n), v === null ? "" : String(v));
  tree.fieldChanged(n);
};
class TextField extends Field {
  get value(): string {
    return forms.value(parsed(this[RAW]));
  }
  set value(v: unknown) {
    setValue(this[RAW], v);
  }
  select(): void {
    this.focus();
  }
  get selectionStart(): number {
    return this.value.length;
  }
  get selectionEnd(): number {
    return this.value.length;
  }
  setSelectionRange(): void {}
}
reflect(TextField, "text", "placeholder autocomplete");
reflect(TextField, "flag", "readOnly required");
reflect(TextField, "number", "maxLength", -1);

class HTMLInputElement extends TextField {
  get type(): string {
    return (getAttr(this[RAW], "type") ?? "text").toLowerCase();
  }
  set type(v: unknown) {
    this.setAttribute("type", v);
  }
  override get value(): string {
    const n = this[RAW];
    const t = fieldType(parsed(n));
    return (t === "checkbox" || t === "radio") && getAttr(n, "value") === null
      ? "on"
      : forms.value(parsed(n));
  }
  override set value(v: unknown) {
    const n = this[RAW];
    const t = fieldType(parsed(n));
    // What a button or box is called is its attribute.
    if (t !== "text" && t !== "password")
      setAttr(n, "value", v === null ? "" : String(v));
    else setValue(n, v);
  }
  get checked(): boolean {
    return forms.checked(parsed(this[RAW]));
  }
  set checked(v: unknown) {
    tick(this[RAW], Boolean(v));
  }
  get valueAsNumber(): number {
    return this.value === "" ? NaN : Number(this.value);
  }
  get files(): null {
    return null;
  }
}
define(HTMLInputElement, "input");
reflect(HTMLInputElement, "text", "defaultValue=value alt min max step accept");
reflect(HTMLInputElement, "address", "src");
reflect(HTMLInputElement, "flag", "defaultChecked=checked multiple");
reflect(HTMLInputElement, "number", "size", 20);

class HTMLTextAreaElement extends TextField {
  get type(): string {
    return "textarea";
  }
  get defaultValue(): string {
    return this.textContent ?? "";
  }
  set defaultValue(v: string) {
    this.textContent = v;
  }
}
define(HTMLTextAreaElement, "textarea");
reflect(HTMLTextAreaElement, "number", "rows", 2);
reflect(HTMLTextAreaElement, "number", "cols", 20);

class HTMLButtonElement extends Field {
  get type(): string {
    return (getAttr(this[RAW], "type") ?? "submit").toLowerCase();
  }
  set type(v: unknown) {
    this.setAttribute("type", v);
  }
}
define(HTMLButtonElement, "button");
reflect(HTMLButtonElement, "text", "value");

/** A box ticked or not, by a script: the group's others too. */
function tick(n: Raw, on: boolean): void {
  if (fieldType(parsed(n)) === "radio")
    for (const o of group(n)) tree.fieldChanged(o);
  forms.setChecked(parsed(n), on);
  tree.fieldChanged(n);
}
const group = (n: Raw): Raw[] => {
  const name = getAttr(n, "name");
  const form = formOf(n);
  return (forms.fields() as unknown as Raw[]).filter(
    (o) =>
      name !== null &&
      fieldType(parsed(o)) === "radio" &&
      getAttr(o, "name") === name &&
      formOf(o) === form,
  );
};

class HTMLOptionElement extends HTMLElement {
  get text(): string {
    return textOf(parsed(this[RAW])).replace(/\s+/g, " ").trim();
  }
  set text(v: unknown) {
    this.textContent = v;
  }
  get value(): string {
    return getAttr(this[RAW], "value") ?? this.text;
  }
  set value(v: unknown) {
    this.setAttribute("value", v);
  }
  private get list(): Raw | null {
    let p = this[RAW].parentNode;
    if (p?.tagName === "optgroup") p = p.parentNode;
    return p?.tagName === "select" ? p : null;
  }
  get index(): number {
    const l = this.list;
    return l === null
      ? 0
      : (optionsOf(parsed(l)) as unknown as Raw[]).indexOf(this[RAW]);
  }
  get selected(): boolean {
    const l = this.list;
    if (l === null || getAttr(l, "multiple") !== null)
      return getAttr(this[RAW], "selected") !== null;
    return forms.chosen(parsed(l)) === this.index;
  }
  set selected(v: unknown) {
    const l = this.list;
    if (l === null || getAttr(l, "multiple") !== null)
      setAttr(this[RAW], "selected", v ? "" : null);
    else if (v) choose(l, this.index);
    else if (this.selected) choose(l, 0);
  }
}
define(HTMLOptionElement, "option");
reflect(HTMLOptionElement, "flag", "defaultSelected=selected disabled");
reflect(HTMLOptionElement, "text", "label");

function choose(n: Raw, i: number): void {
  forms.choose(parsed(n), i);
  tree.fieldChanged(n);
}
class HTMLSelectElement extends Field {
  get type(): string {
    return (this as any).multiple ? "select-multiple" : "select-one";
  }
  get options(): any {
    const n = this[RAW];
    const me = this;
    const l = elements(() => optionsOf(parsed(n)) as unknown as Raw[]);
    // (options.length = 0 empties it; options[i] = o puts one there.)
    return new Proxy(l, {
      get: (t, k) =>
        k === "selectedIndex"
          ? me.selectedIndex
          : k === "add"
            ? me.add.bind(me)
            : k === "remove"
              ? me.remove.bind(me)
              : Reflect.get(t, k),
      set(_t, k, v) {
        if (k === "length") me.length = Number(v);
        else if (k === "selectedIndex") me.selectedIndex = Number(v);
        else if (typeof k === "string" && /^\d+$/.test(k)) {
          const old = l[Number(k)];
          if (v === null) old?.remove();
          else if (old) old.replaceWith(v);
          else me.appendChild(v);
        }
        return true;
      },
    });
  }
  get length(): number {
    return optionsOf(parsed(this[RAW])).length;
  }
  set length(v: number) {
    const all = optionsOf(parsed(this[RAW])) as unknown as Raw[];
    for (const o of all.slice(Math.max(0, v))) tree.remove(o);
  }
  get selectedIndex(): number {
    return this.length === 0 ? -1 : forms.chosen(parsed(this[RAW]));
  }
  set selectedIndex(v: unknown) {
    choose(this[RAW], Number(v) || 0);
  }
  get selectedOptions(): any {
    const n = this[RAW];
    return elements(() =>
      (optionsOf(parsed(n)) as unknown as Raw[]).filter(
        (o) => (wrap(o) as any).selected,
      ),
    );
  }
  get value(): string {
    return this.options[this.selectedIndex]?.value ?? "";
  }
  set value(v: unknown) {
    const i = [...this.options].findIndex((o: any) => o.value === String(v));
    if (i >= 0) choose(this[RAW], i);
  }
  item(i: number): Node | null {
    return this.options[i] ?? null;
  }
  add(o: unknown, before: unknown = null): void {
    this.insertBefore(
      o,
      typeof before === "number" ? (this.options[before] ?? null) : before,
    );
  }
  remove(i?: number): void {
    if (i === undefined) tree.remove(this[RAW]);
    else this.options[i]?.remove();
  }
}
define(HTMLSelectElement, "select");
reflect(HTMLSelectElement, "flag", "multiple");
reflect(HTMLSelectElement, "number", "size");

class HTMLLabelElement extends HTMLElement {
  get control(): Element | null {
    return wrap(controlOf(this[RAW])) as Element | null;
  }
}
define(HTMLLabelElement, "label");
reflect(HTMLLabelElement, "text", "htmlFor=for");
const controlOf = (label: Raw): Raw | null => {
  const id = getAttr(label, "for");
  return id === null
    ? firstUnder(label, (n) => FIELDS.has(n.tagName ?? ""))
    : byId(id);
};

export class HTMLFormElement extends HTMLElement {
  get elements(): any {
    const n = this[RAW];
    return elements(() =>
      tree.connected(n)
        ? (forms.fields() as unknown as Raw[]).filter((f) => formOf(f) === n)
        : under(n, (f) => FIELDS.has(f.tagName ?? "")),
    );
  }
  get length(): number {
    return this.elements.length;
  }
  submit(): void {
    host.submit(this[RAW], null);
  }
  requestSubmit(by: unknown = null): void {
    submitForm(this[RAW], rawOrNull(by));
  }
  reset(): void {
    if (
      !dispatch(this, new Event("reset", { bubbles: true, cancelable: true }))
    )
      return;
    const all = [...this.elements].map((e: Has) => e[RAW]);
    if (all.length > 0) forms.reset(parsed(all[0]));
    for (const f of all) tree.fieldChanged(f);
  }
  checkValidity(): boolean {
    return true;
  }
  reportValidity(): boolean {
    return true;
  }
}
define(HTMLFormElement, "form");
reflect(HTMLFormElement, "text", "name method target enctype");
Object.defineProperty(HTMLFormElement.prototype, "action", {
  get(this: Has) {
    return absolute(getAttr(this[RAW], "action") ?? "");
  },
  set(this: Has, v: unknown) {
    setAttr(this[RAW], "action", String(v));
  },
});

/** A form being sent: its submit event, and then it goes. */
export function submitForm(form: Raw, by: Raw | null): void {
  const e = new Event("submit", { bubbles: true, cancelable: true });
  (e as any).submitter = wrap(by);
  if (dispatch(wrap(form) as object, e)) host.submit(form, by);
}

// ---- Tables ----

const rowsOf = (n: Raw): Raw[] => under(n, (r) => r.tagName === "tr");
class Section extends HTMLElement {
  get rows(): any {
    const n = this[RAW];
    return elements(() => rowsOf(n));
  }
  insertRow(i = -1): Node {
    const row = tree.newElement("tr");
    const at = i < 0 ? undefined : rowsOf(this[RAW])[i];
    const into = at?.parentNode ?? this.rowsIn();
    tree.insert(into, row, at ?? null);
    return wrap(row) as Node;
  }
  protected rowsIn(): Raw {
    return this[RAW];
  }
  deleteRow(i: number): void {
    const r = rowsOf(this[RAW]).at(i);
    if (r !== undefined) tree.remove(r);
  }
}
define(
  { HTMLTableSectionElement: class extends Section {} }.HTMLTableSectionElement,
  "thead tbody tfoot",
);
class HTMLTableElement extends Section {
  private part(tag: string): Raw | null {
    return (this[RAW].childNodes ?? []).find((c) => c.tagName === tag) ?? null;
  }
  protected override rowsIn(): Raw {
    return this.part("tbody") ?? (this.createTBody() as Has)[RAW];
  }
  get tBodies(): any {
    const n = this[RAW];
    return elements(() =>
      (n.childNodes ?? []).filter((c) => c.tagName === "tbody"),
    );
  }
  get tHead(): Node | null {
    return wrap(this.part("thead"));
  }
  get tFoot(): Node | null {
    return wrap(this.part("tfoot"));
  }
  get caption(): Node | null {
    return wrap(this.part("caption"));
  }
  private made(tag: string, first: boolean): Node {
    const had = tag === "tbody" ? null : this.part(tag);
    if (had !== null) return wrap(had) as Node;
    const n = tree.newElement(tag);
    tree.insert(
      this[RAW],
      n,
      first ? (this[RAW].childNodes?.[0] ?? null) : null,
    );
    return wrap(n) as Node;
  }
  createTBody(): Node {
    return this.made("tbody", false);
  }
  createTHead(): Node {
    return this.made("thead", true);
  }
  createTFoot(): Node {
    return this.made("tfoot", false);
  }
  createCaption(): Node {
    return this.made("caption", true);
  }
}
define(HTMLTableElement, "table");
reflect(
  HTMLTableElement,
  "text",
  "border cellPadding cellSpacing width bgColor summary",
);
class HTMLTableRowElement extends HTMLElement {
  private get all(): Raw[] {
    return (this[RAW].childNodes ?? []).filter(
      (c) => c.tagName === "td" || c.tagName === "th",
    );
  }
  get cells(): any {
    return elements(() => this.all);
  }
  get rowIndex(): number {
    let t = this[RAW].parentNode;
    while (isElement(t) && t.tagName !== "table") t = t.parentNode;
    return isElement(t) ? rowsOf(t).indexOf(this[RAW]) : -1;
  }
  get sectionRowIndex(): number {
    const p = this[RAW].parentNode;
    return p ? rowsOf(p).indexOf(this[RAW]) : -1;
  }
  insertCell(i = -1): Node {
    const c = tree.newElement("td");
    tree.insert(this[RAW], c, i < 0 ? null : (this.all[i] ?? null));
    return wrap(c) as Node;
  }
  deleteCell(i: number): void {
    const c = this.all.at(i);
    if (c !== undefined) tree.remove(c);
  }
}
define(HTMLTableRowElement, "tr");
reflect(HTMLTableRowElement, "text", "bgColor vAlign");
class HTMLTableCellElement extends HTMLElement {
  get cellIndex(): number {
    return (this[RAW].parentNode?.childNodes ?? [])
      .filter((c) => c.tagName === "td" || c.tagName === "th")
      .indexOf(this[RAW]);
  }
}
define(HTMLTableCellElement, "td th");
reflect(HTMLTableCellElement, "number", "colSpan rowSpan", 1);
reflect(HTMLTableCellElement, "text", "width height bgColor vAlign");
reflect(HTMLTableCellElement, "flag", "noWrap");

class HTMLTemplateElement extends HTMLElement {
  get content(): Node | null {
    return wrap(this[RAW].content ?? null);
  }
}
define(HTMLTemplateElement, "template");
/** Not drawn on yet. */
class HTMLSlotElement extends HTMLElement {
  assignedNodes(o?: { flatten?: boolean }): unknown[] {
    const l = tree.assigned(this[RAW]);
    return (
      l.length === 0 && o?.flatten ? (this[RAW].childNodes ?? []) : l
    ).map(wrap);
  }
  assignedElements(o?: { flatten?: boolean }): unknown[] {
    return this.assignedNodes(o).filter((n) => n instanceof Element);
  }
}
define(HTMLSlotElement, "slot");
reflect(HTMLSlotElement, "text", "name");
class HTMLCanvasElement extends HTMLElement {
  getContext(): null {
    return null;
  }
}
define(HTMLCanvasElement, "canvas");
reflect(HTMLCanvasElement, "number", "width", 300);
reflect(HTMLCanvasElement, "number", "height", 150);
plain("HTMLUnknownElement", "");
class SVGElement extends Element {
  get style(): any {
    return styleOf(this[RAW]);
  }
}
addHandlers(SVGElement.prototype);

// ---- The document ----

const childNamed = (n: Raw | null, tag: string): Raw | null =>
  n?.childNodes?.find((c) => c.tagName === tag) ?? null;
const htmlEl = (doc = tree.root): Raw | null => childNamed(doc, "html");
const byId = (id: string, doc = tree.root): Raw | null =>
  firstUnder(doc, (n) => getAttr(n, "id") === id);

/** What the page's state is, which ./window sets. */
export const state = {
  ready: "loading" as "loading" | "interactive" | "complete",
  active: null as Raw | null,
  script: null as Raw | null,
  referrer: "",
};

/** (What's in them isn't told yet: there are none.) */
class StyleSheetList extends List {}
class DocumentType extends Node {
  get name(): string {
    return (this[RAW] as { name?: string }).name ?? "html";
  }
  get publicId(): string {
    return (this[RAW] as { publicId?: string }).publicId ?? "";
  }
  get systemId(): string {
    return (this[RAW] as { systemId?: string }).systemId ?? "";
  }
}
const implementation: unknown = theOne("DOMImplementation", {
  hasFeature: () => true,
  createHTMLDocument: (title?: unknown) => {
    const made = wrap(tree.newDocument()) as Document;
    if (title !== undefined) made.title = title as string;
    return made;
  },
});

/** Documents beside the page's: the windows of those that have one (an empty frame's), and what's been written in them since they were opened. */
export const views = new WeakMap<Raw, object>();
const written = new WeakMap<Raw, string>();
const isPage = (d: Document): boolean => d[RAW] === tree.root;
/** Makes `doc` what `html` comes to (its scripts aren't run). */
function fill(doc: Raw, html: string): void {
  tree.empty(doc);
  const made = parse(html) as unknown as Raw;
  tree.walk(made, (n) => {
    if (n.tagName === "script") n.ran = true;
  });
  for (const n of [...(made.childNodes ?? [])]) {
    n.parentNode = null;
    tree.insert(doc, n, null);
  }
}

export class Document extends ParentNode {
  /** The object for `n`, made for this document. */
  private made(n: Raw): Node {
    if (!isPage(this)) n.home = this[RAW];
    return wrap(n) as Node;
  }
  get documentElement(): Element | null {
    return wrap(htmlEl(this[RAW])) as any;
  }
  get head(): Element | null {
    return wrap(childNamed(htmlEl(this[RAW]), "head")) as any;
  }
  get body(): Element | null {
    return wrap(
      childNamed(htmlEl(this[RAW]), "body") ??
        childNamed(htmlEl(this[RAW]), "frameset"),
    ) as any;
  }
  get title(): string {
    const t = firstUnder(this[RAW], (n) => n.tagName === "title");
    return t === null ? "" : textOf(parsed(t)).replace(/\s+/g, " ").trim();
  }
  set title(v: unknown) {
    let t = firstUnder(this[RAW], (n) => n.tagName === "title");
    const head = childNamed(htmlEl(this[RAW]), "head");
    if (t === null) {
      if (head === null) return;
      tree.insert(head, (t = tree.newElement("title")), null);
    }
    (wrap(t) as Node).textContent = v;
  }
  get URL(): string {
    return isPage(this) ? host.url() : "about:blank";
  }
  get documentURI(): string {
    return this.URL;
  }
  get domain(): string {
    try {
      return new URL(host.url()).hostname;
    } catch {
      return "";
    }
  }
  set domain(_v: string) {}
  get referrer(): string {
    return state.referrer;
  }
  get location(): unknown {
    return (this.defaultView as any)?.location ?? null;
  }
  set location(v: unknown) {
    host.navigate(String(v));
  }
  get defaultView(): unknown {
    return isPage(this) ? globalThis : (views.get(this[RAW]) ?? null);
  }
  get parentWindow(): unknown {
    return this.defaultView;
  }
  get readyState(): string {
    return isPage(this) ? state.ready : "complete";
  }
  createRange(): object {
    return host.range();
  }
  createTreeWalker(n: Node, show = 0xffffffff, f: Filter = null): TreeWalker {
    rawOf(n);
    return new TreeWalker(n, show >>> 0, f);
  }
  createNodeIterator(
    n: Node,
    show = 0xffffffff,
    f: Filter = null,
  ): NodeIterator {
    rawOf(n);
    return new NodeIterator(n, show >>> 0, f);
  }
  get activeElement(): Element | null {
    let n = state.active;
    if (n === null || tree.documentOf(n) !== this[RAW]) return this.body;
    // (In a shadow tree: the element that has it.)
    for (let h = tree.hostOf(n); h !== null; h = tree.hostOf(n)) n = h;
    return wrap(n) as Element;
  }
  hasFocus(): boolean {
    return true;
  }
  get currentScript(): Element | null {
    return isPage(this) ? (wrap(state.script) as any) : null;
  }
  get compatMode(): string {
    return this[RAW].childNodes?.some((n) => n.nodeName === "#documentType")
      ? "CSS1Compat"
      : "BackCompat";
  }
  get characterSet(): string {
    return "UTF-8";
  }
  get contentType(): string {
    return "text/html";
  }
  get hidden(): boolean {
    return false;
  }
  get visibilityState(): string {
    return "visible";
  }
  get lastModified(): string {
    return "";
  }
  get doctype(): Node | null {
    return wrap(
      this[RAW].childNodes?.find((n) => n.nodeName === "#documentType") ?? null,
    );
  }
  get implementation(): unknown {
    return implementation;
  }
  get scrollingElement(): Element | null {
    return this.documentElement;
  }

  getElementById(id: string): Element | null {
    return wrap(byId(String(id), this[RAW])) as Element | null;
  }
  getElementsByName(k: string): any {
    const doc = this[RAW];
    return elements(() => under(doc, (n) => getAttr(n, "name") === k));
  }
  get all(): any {
    return this.getElementsByTagName("*");
  }
  get forms(): any {
    return this.getElementsByTagName("form");
  }
  get images(): any {
    return this.getElementsByTagName("img");
  }
  get scripts(): any {
    return this.getElementsByTagName("script");
  }
  get links(): any {
    const doc = this[RAW];
    return elements(() =>
      under(doc, (n) => n.tagName === "a" && getAttr(n, "href") !== null),
    );
  }
  get anchors(): any {
    const doc = this[RAW];
    return elements(() =>
      under(doc, (n) => n.tagName === "a" && getAttr(n, "name") !== null),
    );
  }
  get styleSheets(): any {
    return live(() => [], StyleSheetList, false);
  }

  createElement(tag: string): Element {
    // IE's takes a tag as it's written: createElement("<input name=a>").
    const written = /^<\s*[a-z]/i.test(String(tag));
    if (written)
      return wrap(
        htmlIn(tree.newElement("body"), String(tag)).childNodes?.[0] ??
          tree.newElement("div"),
      ) as Element;
    const t = String(tag).toLowerCase();
    if (!/^[a-z_][^\s>/]*$/.test(t))
      fail("InvalidCharacterError", `'${t}' is not a valid name.`);
    return this.made(tree.newElement(t)) as Element;
  }
  createElementNS(ns: string | null, tag: string): Element {
    return this.made(
      tree.newElement(
        ns === tree.HTML ? String(tag).toLowerCase() : String(tag),
        ns ?? tree.HTML,
      ),
    ) as Element;
  }
  createTextNode(s: unknown): Text {
    return this.made(tree.newText(String(s))) as Text;
  }
  createComment(s: unknown): Comment {
    return this.made(tree.newComment(String(s))) as Comment;
  }
  createDocumentFragment(): DocumentFragment {
    return this.made(tree.newFragment()) as DocumentFragment;
  }
  createEvent(kind: string): Event {
    const name = String(kind)
      .replace(/s$/, "")
      .replace(/^HTMLEvent$/, "Event");
    const C = (globalThis as any)[name];
    return new (typeof C === "function" ? C : Event)("");
  }
  importNode(n: unknown, deep = false): Node {
    return this.made(tree.copy(rawOf(n), Boolean(deep))) as Node;
  }
  adoptNode(n: unknown): unknown {
    tree.remove(rawOf(n));
    return n;
  }
  elementFromPoint(x: number, y: number): Element | null {
    let best: Raw | null = null;
    for (const n of under(this[RAW], () => true)) {
      const b = host.box(n);
      const py = y + host.scroll();
      if (
        b !== null &&
        x >= b.x &&
        x < b.x + b.w &&
        py >= b.y &&
        py < b.y + b.h
      )
        best = n;
    }
    return wrap(best) as Element | null;
  }
  write(...s: unknown[]): void {
    const text = s.map(String).join("");
    if (isPage(this)) return host.write(text);
    const n = this[RAW];
    const all = (written.get(n) ?? "") + text;
    written.set(n, all);
    fill(n, all);
  }
  writeln(...s: unknown[]): void {
    this.write(...s, "\n");
  }
  open(): this {
    if (isPage(this)) host.open();
    else {
      written.delete(this[RAW]);
      tree.empty(this[RAW]);
    }
    return this;
  }
  close(): void {
    if (isPage(this)) host.close();
    else written.delete(this[RAW]);
  }
  execCommand(): boolean {
    return false;
  }
  queryCommandSupported(): boolean {
    return false;
  }
}
addHandlers(Document.prototype);
class HTMLDocument extends Document {}
Object.defineProperty(Document.prototype, "cookie", {
  get: getCookies,
  set: setCookie,
  configurable: true,
  enumerable: true,
});

/** A document of a DOMParser's: a tree beside the page's. */
export class DOMParser {
  parseFromString(s: string, _type: string): Document {
    const doc = tree.newDocument();
    fill(doc, String(s));
    return wrap(doc) as Document;
  }
}

export class XMLSerializer {
  serializeToString(n: unknown): string {
    return serialize({ childNodes: [rawOf(n)] } as any);
  }
}

// ---- One object a node ----

function adopt(o: object, n: Raw): void {
  Object.defineProperty(o, RAW, { value: n, configurable: true });
  n.dom = o;
}

/** Things by their names: a form's fields (form.user), the document's forms and pictures (document.form1). */
function withNames(o: object, find: (k: string) => Raw[]): object {
  return new Proxy(o, {
    get(t, k, self) {
      if (typeof k === "string" && !(k in t)) {
        const l = find(k);
        if (l.length > 0) return l.length === 1 ? wrap(l[0]) : fixed(l);
      }
      return Reflect.get(t, k, self);
    },
    has: (t, k) => k in t || (typeof k === "string" && find(k).length > 0),
  });
}
const NAMED = new Set(["form", "img", "embed", "object", "applet", "iframe"]);
const called = (n: Raw, k: string) =>
  getAttr(n, "name") === k || getAttr(n, "id") === k;

/** The DOM's object for a node (null: null). */
export function wrap(n: Raw | null | undefined): Node | null {
  if (n === null || n === undefined) return null;
  if (n.dom !== undefined) return n.dom as Node;
  let c: { prototype: object };
  if (isElement(n))
    c =
      n.namespaceURI !== tree.HTML
        ? SVGElement
        : (byTag.get(n.tagName ?? "") ?? HTMLElement);
  else if (isText(n)) c = Text;
  else if (n.nodeName === "#comment") c = Comment;
  else if (n.nodeName === "#document") c = HTMLDocument;
  else if (n.nodeName === "#documentType") c = DocumentType;
  else c = n.host !== undefined ? ShadowRoot : DocumentFragment;
  let o: object = Object.create(c.prototype);
  adopt(o, n);
  if (n.tagName === "form") {
    const form = o as HTMLFormElement;
    o = withNames(o, (k) =>
      k === ""
        ? []
        : [...form.elements]
            .map((e: Has) => e[RAW])
            .filter((f) => called(f, k)),
    );
    n.dom = o;
  } else if (n.nodeName === "#document") {
    o = withNames(o, (k) =>
      k === ""
        ? []
        : under(n, (e) => NAMED.has(e.tagName ?? "") && called(e, k)),
    );
    n.dom = o;
  }
  return o as Node;
}

export const document = wrap(tree.root) as Document;

Object.assign(classes, {
  Node,
  Element,
  HTMLElement,
  SVGElement,
  Text,
  Comment,
  CharacterData,
  DocumentFragment,
  ShadowRoot,
  NodeFilter,
  TreeWalker,
  NodeIterator,
  Document,
  HTMLDocument,
  DocumentType,
  StyleSheetList,
  NodeList,
  HTMLCollection,
  DOMTokenList,
  DOMParser,
  XMLSerializer,
});
sameObjects(Node, "childNodes");
sameObjects(HTMLSelectElement, "options selectedOptions");
sameObjects(HTMLFormElement, "elements");
sameObjects(Section, "rows");
sameObjects(HTMLTableElement, "tBodies");
sameObjects(HTMLElement, "currentStyle");
sameObjects(Frame, "sandbox");
for (const c of [ParentNode, Element, HTMLElement, Document])
  sameObjects(
    c,
    "children attributes classList dataset all forms images scripts links anchors styleSheets",
  );
for (const [name, c] of Object.entries(classes))
  dress(name, c as { prototype: object });

export function newImage(w?: number, h?: number): HTMLImageElement {
  const i = document.createElement("img") as HTMLImageElement;
  if (w !== undefined) i.width = w;
  if (h !== undefined) i.height = h;
  return i;
}
newImage.prototype = HTMLImageElement.prototype;
export function newOption(
  text = "",
  value?: string,
  _default = false,
  selected = false,
): Element {
  const o = document.createElement("option") as any;
  o.text = text;
  if (value !== undefined) o.value = value;
  if (selected) o.defaultSelected = true;
  return o;
}
newOption.prototype = HTMLOptionElement.prototype;

// ---- Events: how they go, and what clicks do ----

/** Events the window doesn't hear of as they go up. */
const NOT_WINDOWS = new Set(["load", "error"]);
/** <body>'s handlers that are the window's. */
const WINDOWS =
  /^(load|unload|beforeunload|resize|scroll|hashchange|popstate|storage|message|online|offline|pageshow|pagehide)$/;

eventHost.parents = (t, type, composed) => {
  const n = (t as Partial<Has>)[RAW];
  if (n === undefined) return [];
  const out: object[] = [];
  let at = n;
  for (;;) {
    const up = at.parentNode ?? (composed ? at.host : null);
    if (!up) break;
    out.push(wrap((at = up)) as object);
  }
  if (!NOT_WINDOWS.has(type)) {
    const view = at === tree.root ? globalThis : views.get(at);
    if (view !== undefined) out.push(view);
  }
  return out;
};
eventHost.shadow = (t) =>
  t instanceof ShadowRoot
    ? { host: t.host, closed: t.mode === "closed" }
    : null;

type Compiled = { code: string; f: unknown };
const compiled = new WeakMap<Raw, Map<string, Compiled>>();
eventHost.attribute = (t, type) => {
  // <body onload> is the window's.
  const n =
    t === globalThis
      ? WINDOWS.test(type)
        ? childNamed(htmlEl(), "body")
        : null
      : ((t as Partial<Has>)[RAW] ?? null);
  if (n === null || !isElement(n)) return null;
  if (t !== globalThis && n.tagName === "body" && WINDOWS.test(type))
    return null;
  const code = getAttr(n, `on${type}`);
  if (code === null) return null;
  let m = compiled.get(n);
  if (m === undefined) compiled.set(n, (m = new Map()));
  const had = m.get(type);
  if (had !== undefined && had.code === code) return had.f;
  let f: unknown = null;
  try {
    // Its names are its element's, its form's, the document's and then the page's.
    f = new Function(
      "document",
      "$form",
      "$element",
      `with(document)with($form||{})with($element){return function on${type}(event){${code}\n}}`,
    )(document, wrap(formOf(n)), wrap(n));
  } catch (e) {
    eventHost.failed(e);
  }
  m.set(type, { code, f });
  return f;
};

/** An attribute was set: on...'s are handlers. */
export function attributeSet(n: Raw, name: string): void {
  if (!name.startsWith("on") || !EVENTS.includes(name.slice(2))) return;
  if (n.dom !== undefined) forgetHandler(n.dom, name.slice(2));
  eventHost.listened(name.slice(2));
}

const FOLLOWED = new Set(["a", "area", "button", "input", "label"]);
/** What a click on `n` is for: the link, button, box or label it's in. */
function clicked(n: Raw): Raw | null {
  let p: Raw | null | undefined = n;
  while (isElement(p)) {
    if (
      FOLLOWED.has(p.tagName ?? "") &&
      ((p.tagName !== "a" && p.tagName !== "area") ||
        getAttr(p, "href") !== null)
    )
      return p;
    p = p.parentNode?.host ?? p.parentNode;
  }
  return null;
}

const told = (n: Raw, type: string): void => {
  dispatch(wrap(n) as object, new Event(type, { bubbles: true }));
};

/** A click on `n`: the event, and unless it's prevented, what it does: boxes are ticked before it, and as they were if it is. */
export function clickOn(n: Raw, init: Record<string, unknown>): void {
  const on = clicked(n);
  const type =
    on !== null && FIELDS.has(on.tagName ?? "") ? fieldType(parsed(on)) : "";
  const disabled = on !== null && getAttr(on, "disabled") !== null;
  if (disabled && type !== "") return;
  const box = type === "checkbox" || type === "radio";
  const before =
    on === null || !box
      ? []
      : (type === "radio" ? [...new Set([on, ...group(on)])] : [on]).map(
          (f): [Raw, boolean] => [f, forms.checked(parsed(f))],
        );
  if (box && on !== null)
    tick(on, type === "radio" ? true : !forms.checked(parsed(on)));
  const Mouse = (globalThis as any).MouseEvent ?? Event;
  const e = new Mouse("click", {
    bubbles: true,
    cancelable: true,
    composed: true,
    detail: 1,
    ...init,
  }) as Event;
  // (The mouse's or the keyboard's; not a script's click().)
  e.isTrusted = init.isTrusted === true;
  const go = dispatch(wrap(n) as object, e);
  if (on === null) return;
  if (box) {
    if (!go) {
      for (const [f, was] of before) {
        forms.setChecked(parsed(f), was);
        tree.fieldChanged(f);
      }
      // (setChecked(false) of a radio button leaves its group's others.)
      return;
    }
    if (
      before.some(([f, was]) => f === on && was !== forms.checked(parsed(f)))
    ) {
      told(on, "input");
      told(on, "change");
    }
    return;
  }
  if (!go) return;
  if (type === "submit" || type === "image" || type === "button-submit") {
    const form = formOf(on);
    if (form !== null) submitForm(form, on);
  } else if (type === "reset" || type === "button-reset")
    (wrap(formOf(on)) as HTMLFormElement | null)?.reset();
  else if (on.tagName === "label") {
    const c = controlOf(on);
    if (c === null) return;
    const t = fieldType(parsed(c));
    if (
      t === "checkbox" ||
      t === "radio" ||
      t.startsWith("button") ||
      t === "submit"
    )
      clickOn(c, {});
    else host.focus(c);
  } else if (on.tagName === "a" || on.tagName === "area")
    host.navigate(getAttr(on, "href") ?? "", getAttr(on, "target") ?? "");
}

// ---- Mutation observers ----

type Watch = {
  observer: MutationObserver;
  target: Raw;
  o: {
    childList?: boolean;
    attributes?: boolean;
    characterData?: boolean;
    subtree?: boolean;
    attributeOldValue?: boolean;
    characterDataOldValue?: boolean;
    attributeFilter?: string[];
  };
};
let watches: Watch[] = [];
let telling = false;

export class MutationObserver {
  private records: any[] = [];
  constructor(private readonly f: (r: any[], o: MutationObserver) => void) {}
  observe(target: unknown, o: Watch["o"] = {}): void {
    const n = rawOf(target);
    watches = watches.filter((w) => !(w.observer === this && w.target === n));
    const attributes =
      o.attributes ??
      (o.attributeFilter !== undefined || o.attributeOldValue !== undefined);
    watches.push({ observer: this, target: n, o: { ...o, attributes } });
  }
  disconnect(): void {
    watches = watches.filter((w) => w.observer !== this);
    this.records = [];
  }
  takeRecords(): any[] {
    return this.records.splice(0);
  }
  /** (A record for it.) */
  _heard(r: any): void {
    this.records.push(r);
  }
  _tell(): void {
    const l = this.takeRecords();
    if (l.length === 0) return;
    try {
      this.f.call(this, l, this);
    } catch (e) {
      eventHost.failed(e);
    }
  }
}
tree.hears.change = (c) => {
  if (watches.length === 0) return;
  const seen = new Set<MutationObserver>();
  for (const w of watches) {
    if (seen.has(w.observer)) continue;
    let within = c.target === w.target;
    if (!within && w.o.subtree)
      for (let p = c.target.parentNode; p && !within; p = p.parentNode)
        within = p === w.target;
    if (!within || !w.o[c.type]) continue;
    if (
      c.type === "attributes" &&
      w.o.attributeFilter?.includes(c.name) === false
    )
      continue;
    seen.add(w.observer);
    w.observer._heard({
      type: c.type,
      target: wrap(c.target),
      addedNodes: fixed(c.type === "childList" ? c.added : []),
      removedNodes: fixed(c.type === "childList" ? c.removed : []),
      previousSibling: c.type === "childList" ? wrap(c.previous) : null,
      nextSibling: c.type === "childList" ? wrap(c.next) : null,
      attributeName: c.type === "attributes" ? c.name : null,
      attributeNamespace: null,
      oldValue:
        (c.type === "attributes" && w.o.attributeOldValue) ||
        (c.type === "characterData" && w.o.characterDataOldValue)
          ? c.old
          : null,
    });
  }
  if (telling || seen.size === 0) return;
  telling = true;
  queueMicrotask(() => {
    telling = false;
    for (const o of new Set(watches.map((w) => w.observer))) o._tell();
  });
};
