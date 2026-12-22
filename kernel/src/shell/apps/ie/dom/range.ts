// Ranges and the selection scripts make of them (what's selected in IE's
// window isn't told here, nor the other way).
import { dress } from "./idl";
import {
  DOMError,
  DocumentFragment,
  Element,
  Node,
  RAW,
  document,
  htmlIn,
  wrap,
} from "./nodes";
import * as tree from "./tree";
import type { Raw } from "./tree";

type At = { n: Raw; i: number };
const rawOf = (n: unknown): Raw => {
  const r = (n as { [RAW]?: Raw } | null)?.[RAW];
  if (r === undefined) throw new TypeError("That's not a node.");
  return r;
};
const isData = (n: Raw): boolean => n.childNodes === undefined;
const textIn = (n: Raw): string => n.value ?? n.data ?? "";
const lengthOf = (n: Raw): number =>
  isData(n) ? textIn(n).length : (n.childNodes?.length ?? 0);
const indexOf = (n: Raw): number => n.parentNode?.childNodes?.indexOf(n) ?? 0;
const pathTo = (n: Raw): Raw[] => {
  const l: Raw[] = [];
  for (let p: Raw | null | undefined = n; p; p = p.parentNode) l.unshift(p);
  return l;
};
const within = (n: Raw, top: Raw): boolean => pathTo(n).includes(top);

/** Whether `a` is before (-1), at (0) or after (1) `b`. */
function compare(a: At, b: At): number {
  if (a.n === b.n) return Math.sign(a.i - b.i);
  const [p, q] = [pathTo(a.n), pathTo(b.n)];
  let k = 0;
  while (k < p.length && k < q.length && p[k] === q[k]) k++;
  // One is in the other: before or after what holds it.
  if (k === p.length) return a.i <= indexOf(q[k]) ? -1 : 1;
  if (k === q.length) return indexOf(p[k]) < b.i ? -1 : 1;
  return Math.sign(indexOf(p[k]) - indexOf(q[k]));
}

export class Range {
  static START_TO_START = 0;
  static START_TO_END = 1;
  static END_TO_END = 2;
  static END_TO_START = 3;
  #start: At = { n: tree.root, i: 0 };
  #end: At = { n: tree.root, i: 0 };

  #at(node: unknown, i: number): At {
    const n = rawOf(node);
    const at = Math.trunc(Number(i)) || 0;
    if (at < 0 || at > lengthOf(n))
      throw new DOMError("IndexSizeError", "There's no such place in it.");
    return { n, i: at };
  }
  get startContainer(): Node {
    return wrap(this.#start.n) as Node;
  }
  get startOffset(): number {
    return Math.min(this.#start.i, lengthOf(this.#start.n));
  }
  get endContainer(): Node {
    return wrap(this.#end.n) as Node;
  }
  get endOffset(): number {
    return Math.min(this.#end.i, lengthOf(this.#end.n));
  }
  get collapsed(): boolean {
    return compare(this.#start, this.#end) === 0;
  }
  get commonAncestorContainer(): Node {
    const q = pathTo(this.#end.n);
    const both = pathTo(this.#start.n).filter((n) => q.includes(n));
    return wrap(both[both.length - 1]) as Node;
  }
  setStart(n: unknown, i: number): void {
    this.#start = this.#at(n, i);
    if (this.#apart() || compare(this.#start, this.#end) > 0)
      this.#end = this.#start;
  }
  setEnd(n: unknown, i: number): void {
    this.#end = this.#at(n, i);
    if (this.#apart() || compare(this.#start, this.#end) > 0)
      this.#start = this.#end;
  }
  #apart(): boolean {
    return pathTo(this.#start.n)[0] !== pathTo(this.#end.n)[0];
  }
  setStartBefore(n: Node): void {
    this.setStart(n.parentNode, indexOf(rawOf(n)));
  }
  setStartAfter(n: Node): void {
    this.setStart(n.parentNode, indexOf(rawOf(n)) + 1);
  }
  setEndBefore(n: Node): void {
    this.setEnd(n.parentNode, indexOf(rawOf(n)));
  }
  setEndAfter(n: Node): void {
    this.setEnd(n.parentNode, indexOf(rawOf(n)) + 1);
  }
  selectNode(n: Node): void {
    this.setStartBefore(n);
    this.setEndAfter(n);
  }
  selectNodeContents(n: Node): void {
    this.setStart(n, 0);
    this.setEnd(n, lengthOf(rawOf(n)));
  }
  collapse(toStart = false): void {
    if (toStart) this.#end = this.#start;
    else this.#start = this.#end;
  }
  cloneRange(): Range {
    const r = new Range();
    r.#start = this.#start;
    r.#end = this.#end;
    return r;
  }
  detach(): void {}
  compareBoundaryPoints(how: number, o: Range): number {
    const mine = how === 0 || how === 3 ? this.#start : this.#end;
    const other = how === 0 || how === 1 ? o.#start : o.#end;
    return compare(mine, other);
  }
  comparePoint(n: unknown, i: number): number {
    const at = this.#at(n, i);
    if (compare(at, this.#start) < 0) return -1;
    return compare(at, this.#end) > 0 ? 1 : 0;
  }
  isPointInRange(n: unknown, i: number): boolean {
    return this.comparePoint(n, i) === 0;
  }
  intersectsNode(node: Node): boolean {
    const n = rawOf(node);
    if (!n.parentNode) return true;
    const i = indexOf(n);
    return (
      compare({ n: n.parentNode, i }, this.#end) < 0 &&
      compare({ n: n.parentNode, i: i + 1 }, this.#start) > 0
    );
  }

  /** A copy of what's in it (or with `take`, that itself, taken out). */
  #contents(take: boolean): Raw {
    const out = tree.newFragment();
    const [start, end] = [this.#start, this.#end];
    const copy = (n: Raw): Raw | null => {
      const from = n === start.n ? start.i : 0;
      const to = n === end.n ? end.i : lengthOf(n);
      if (isData(n)) {
        const c = tree.copy(n, false);
        const text = textIn(n);
        if (n.value !== undefined) c.value = text.slice(from, to);
        else c.data = text.slice(from, to);
        if (take) tree.setText(n, text.slice(0, from) + text.slice(to));
        return c;
      }
      const c = n === top ? out : tree.copy(n, false);
      // What's to be had of it is found out first: taking moves the rest.
      const kids = [...(n.childNodes ?? [])].flatMap((k, i) => {
        const ends = within(start.n, k) || within(end.n, k);
        if (!ends && (i < from || i >= to)) return [];
        if (compare({ n, i: i + 1 }, start) <= 0) return [];
        return compare({ n, i }, end) >= 0 ? [] : [{ k, ends }];
      });
      for (const { k, ends } of kids)
        if (ends) {
          const part = copy(k);
          if (part !== null) tree.insert(c, part, null);
        } else tree.insert(c, take ? k : tree.copy(k, true), null);
      return c;
    };
    const top = rawOf(this.commonAncestorContainer);
    const made = copy(top) as Raw;
    if (made !== out) tree.insert(out, made, null);
    if (take) this.collapse(true);
    return out;
  }
  cloneContents(): DocumentFragment {
    return wrap(this.#contents(false)) as DocumentFragment;
  }
  extractContents(): DocumentFragment {
    return wrap(this.#contents(true)) as DocumentFragment;
  }
  deleteContents(): void {
    this.#contents(true);
  }
  insertNode(node: Node): void {
    const { n, i } = this.#start;
    if (!isData(n))
      return tree.insert(n, rawOf(node), n.childNodes?.[i] ?? null);
    if (!n.parentNode)
      throw new DOMError("HierarchyRequestError", "It can't be put there.");
    const text = textIn(n);
    const rest = tree.newText(text.slice(i));
    tree.setText(n, text.slice(0, i));
    tree.insert(n.parentNode, rest, tree.nextOf(n));
    tree.insert(n.parentNode, rawOf(node), rest);
  }
  surroundContents(node: Node): void {
    const inside = this.extractContents();
    this.insertNode(node);
    node.appendChild(inside);
    this.selectNode(node);
  }
  createContextualFragment(html: string): DocumentFragment {
    const n = this.#start.n;
    const e = n.tagName !== undefined ? n : n.parentNode;
    const context = e?.tagName !== undefined ? e : tree.newElement("body");
    return wrap(htmlIn(context, String(html))) as DocumentFragment;
  }
  getBoundingClientRect(): object {
    const n = this.#start.n;
    const e = wrap(n.tagName !== undefined ? n : n.parentNode);
    return (
      e instanceof Element ? e : (document.documentElement as Element)
    ).getBoundingClientRect();
  }
  getClientRects(): object[] {
    return this.collapsed ? [] : [this.getBoundingClientRect()];
  }
  toString(): string {
    let s = "";
    const look = (n: Raw): void => {
      if (tree.isText(n)) s += n.value ?? "";
      for (const c of n.childNodes ?? []) look(c);
    };
    look(this.#contents(false));
    return s;
  }
}

export class Selection {
  #range: Range | null = null;
  get rangeCount(): number {
    return this.#range === null ? 0 : 1;
  }
  get type(): string {
    if (this.#range === null) return "None";
    return this.#range.collapsed ? "Caret" : "Range";
  }
  get isCollapsed(): boolean {
    return this.#range?.collapsed ?? true;
  }
  get anchorNode(): Node | null {
    return this.#range?.startContainer ?? null;
  }
  get anchorOffset(): number {
    return this.#range?.startOffset ?? 0;
  }
  get focusNode(): Node | null {
    return this.#range?.endContainer ?? null;
  }
  get focusOffset(): number {
    return this.#range?.endOffset ?? 0;
  }
  getRangeAt(i: number): Range {
    if (this.#range === null || Number(i) !== 0)
      throw new DOMError("IndexSizeError", "There's no such range.");
    return this.#range;
  }
  addRange(r: Range): void {
    this.#range ??= r;
  }
  removeRange(r: Range): void {
    if (this.#range === r) this.#range = null;
  }
  removeAllRanges(): void {
    this.#range = null;
  }
  empty(): void {
    this.#range = null;
  }
  collapse(n: Node | null, i = 0): void {
    this.#range = null;
    if (n === null) return;
    this.#range = new Range();
    this.#range.setStart(n, i);
    this.#range.collapse(true);
  }
  selectAllChildren(n: Node): void {
    (this.#range = new Range()).selectNodeContents(n);
  }
  deleteFromDocument(): void {
    this.#range?.deleteContents();
  }
  containsNode(n: Node, partly = false): boolean {
    if (this.#range === null) return false;
    if (partly) return this.#range.intersectsNode(n);
    const all = new Range();
    all.selectNode(n);
    return (
      this.#range.compareBoundaryPoints(0, all) <= 0 &&
      this.#range.compareBoundaryPoints(2, all) >= 0
    );
  }
  toString(): string {
    return this.#range?.toString() ?? "";
  }
}
dress("Range", Range);
dress("Selection", Selection);
export const selection = new Selection();
