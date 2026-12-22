// IE's copy of the tree a page's scripts have (../dom): made of the patches
// their world sends. They're a stranger's, so nothing in them is taken for
// granted: what isn't as ../dom/protocol says is left out, no node is in
// two places or in itself, and there's an end to how many there are and how
// deep they go. A node keeps its object as long as it's in the tree, so
// that what's typed in a field stays its.
import type { DefaultTreeAdapterTypes } from "parse5";
import { treeChanged } from "./css";
import { formStateOf } from "./form";
import type { Element, Node } from "./style";

const NODES_MAX = 200_000;
/** As deep as Chrome's parser lets a tree be. */
const DEPTH_MAX = 512;

type Any = {
  nodeName: string;
  tagName?: string;
  attrs?: { name: string; value: string }[];
  namespaceURI?: string;
  childNodes?: Any[];
  parentNode: Any | null;
  value?: string;
  /** The element whose shadow tree it's in: the style sheets for it are that tree's. */
  scope?: Any;
  /** Its number in the world. */
  worldId?: number;
  /** The last sweep that found it in the tree. */
  sweep?: number;
};

const HTML = "http://www.w3.org/1999/xhtml";
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const isId = (x: unknown): x is number =>
  typeof x === "number" && Number.isSafeInteger(x) && x > 0;

/** An element's number in its world. */
export const worldId = (el: Element | null): number | null =>
  el === null ? null : ((el as unknown as Any).worldId ?? null);

export class Mirror {
  private readonly nodes = new Map<number, Any>();
  private readonly root: Any;
  private rootId = 0;
  private sweeps = 0;

  constructor(private readonly document: DefaultTreeAdapterTypes.Document) {
    this.root = document as unknown as Any;
  }

  element(id: unknown): Element | null {
    const n = isId(id) ? this.nodes.get(id) : undefined;
    return n?.tagName === undefined ? null : (n as unknown as Element);
  }

  /** Takes a patch. */
  apply(p: unknown): void {
    const patch = (typeof p === "object" && p !== null ? p : {}) as Record<
      string,
      unknown
    >;
    if (isId(patch.root) && this.rootId === 0) {
      this.rootId = patch.root;
      this.root.childNodes = [];
      this.nodes.set(patch.root, this.root);
    }
    if (this.rootId === 0) return;
    // First the nodes, then what's in them.
    const within: [Any, unknown][] = [];
    const inShadow: [Any, number][] = [];
    for (const r of list(patch.nodes)) {
      const [id, what, attrs, kids, host] = list(r);
      if (!isId(id) || id === this.rootId || typeof what !== "string") continue;
      if (this.nodes.size >= NODES_MAX && !this.nodes.has(id)) continue;
      const text = attrs === undefined;
      let n = this.nodes.get(id);
      if (n === undefined || (n.tagName === undefined) !== text) {
        n = text
          ? { nodeName: "#text", parentNode: null }
          : {
              nodeName: "",
              tagName: "",
              namespaceURI: HTML,
              childNodes: [],
              parentNode: null,
            };
        n.worldId = id;
        this.nodes.set(id, n);
      }
      if (text) n.value = what;
      else {
        // (An element doesn't change its tag.)
        if (n.tagName === "")
          n.nodeName = n.tagName = /^[a-z][^\s<>/]{0,60}$/i.test(what)
            ? what
            : "span";
        n.attrs = attributes(attrs);
        within.push([n, kids]);
        n.scope = undefined;
        if (isId(host)) inShadow.push([n, host]);
      }
    }
    for (const [n, host] of inShadow) n.scope = this.nodes.get(host);
    for (const r of list(patch.kids)) {
      const [id, kids] = list(r);
      const n = isId(id) ? this.nodes.get(id) : undefined;
      if (n?.childNodes !== undefined) within.push([n, kids]);
    }
    for (const [n, kids] of within)
      n.childNodes = list(kids).flatMap((id) => {
        const c = isId(id) ? this.nodes.get(id) : undefined;
        return c === undefined || c === this.root ? [] : [c];
      });
    for (const r of list(patch.attrs)) {
      const [id, attrs] = list(r);
      const n = isId(id) ? this.nodes.get(id) : undefined;
      if (n?.attrs !== undefined) n.attrs = attributes(attrs);
    }
    for (const r of list(patch.text)) {
      const [id, text] = list(r);
      const n = isId(id) ? this.nodes.get(id) : undefined;
      if (
        n !== undefined &&
        n.tagName === undefined &&
        typeof text === "string"
      )
        n.value = text;
    }
    this.sweep();
    treeChanged();
    this.fields(patch.fields);
  }

  /** Goes over the tree: a node is where it's first found and nowhere else, and those not in it are let go of. */
  private sweep(): void {
    const now = ++this.sweeps;
    const look = (n: Any, depth: number): void => {
      n.sweep = now;
      if (n.childNodes === undefined) return;
      const kids =
        depth >= DEPTH_MAX ? [] : n.childNodes.filter((c) => c.sweep !== now);
      // (Its children are taken before what's in them, which may claim them.)
      for (const c of kids) c.sweep = now;
      n.childNodes = [...new Set(kids)];
      for (const c of n.childNodes) {
        c.parentNode = n;
        look(c, depth + 1);
      }
    };
    look(this.root, 0);
    for (const [id, n] of this.nodes)
      if (n.sweep !== now) this.nodes.delete(id);
  }

  private fields(records: unknown): void {
    const form = formStateOf(this.document);
    form.touched();
    for (const r of list(records)) {
      const [id, value, checked, chosen] = list(r);
      const el = this.element(id);
      if (el === null) continue;
      if (typeof value === "string") {
        const at = form.focus === el ? form.caret : 0;
        const end = form.value(el).length;
        form.setValue(el, value);
        // The caret stays at the end if it was there.
        if (form.focus === el)
          form.caret = at === end ? value.length : Math.min(at, value.length);
      }
      if (typeof checked === "boolean") form.setChecked(el, checked);
      if (typeof chosen === "number") form.choose(el, Math.trunc(chosen) || 0);
    }
    const focus = form.focus as Node | null;
    if (
      focus !== null &&
      (focus as unknown as Any).worldId !== undefined &&
      !this.nodes.has((focus as unknown as Any).worldId as number)
    )
      form.focus = null;
  }
}

function attributes(x: unknown): { name: string; value: string }[] {
  return list(x).flatMap((a) => {
    const [name, value] = list(a);
    return typeof name === "string" && typeof value === "string"
      ? [{ name, value }]
      : [];
  });
}
