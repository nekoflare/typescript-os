// A React renderer for the framebuffer (./fb), on react-reconciler. Host
// components, styled with a `style` prop (colors are 0xRRGGBB, sizes pixels):
//   <View style>children</View>   a box laid out with a flexbox subset
//   <Text style>strings</Text>    text in the kernel font, wrapped at spaces;
//                                 <Text> inside <Text> is a span (only its
//                                 color and backgroundColor count)
// After each commit the tree is laid out again, and only what changed is
// repainted: every box remembers the rectangle it was last drawn at, and a
// box that moved, resized, changed style or text, appeared or went away
// marks its old and new rectangles damaged. Each damaged rectangle is
// repainted by drawing the whole tree clipped to it, so overlapping boxes
// stay right.
import { print } from "jsos:intrinsics";
import type { ReactNode } from "react";
import Reconciler from "react-reconciler";
import { GLYPH_HEIGHT, GLYPH_WIDTH, clip, fill, frame, present, screen, text } from "./fb";
import { baseHostConfig, renderRoot } from "./react-host";

type Align = "start" | "center" | "end" | "stretch";

export type Style = {
  /** Fixed size in pixels; without one a box is as big as its content. */
  width?: number;
  height?: number;
  /** The main axis of the children (default "column"). */
  flexDirection?: "row" | "column";
  /** Share of the main axis space left over that this box takes (default 0). */
  flexGrow?: number;
  /** Cross axis placement of the children (default "stretch"). */
  alignItems?: Align;
  /** Overrides the parent's alignItems for this box. */
  alignSelf?: Align;
  /** Main axis placement of the children (default "start"). */
  justifyContent?: "start" | "center" | "end" | "space-between";
  /** Space between children along the main axis. */
  gap?: number;
  /** Space inside the border; paddingX/paddingY override it per axis. */
  padding?: number;
  paddingX?: number;
  paddingY?: number;
  backgroundColor?: number;
  borderWidth?: number;
  /** Defaults to the text color. */
  borderColor?: number;
  /** Text color, inherited by everything inside. */
  color?: number;
};

export type Props = { style?: Style; children?: ReactNode };

// The host components, as in React Native: JSX's lowercase names are taken
// by @types/react's DOM and SVG elements (SVG has <view> and <text>), so
// these are typed components that are really the host type strings.
export const View = "view" as unknown as (props: Props) => ReactNode;
export const Text = "text" as unknown as (props: Props) => ReactNode;

type Rect = { x: number; y: number; w: number; h: number };
type Segment = { text: string; fg: number; bg: number | undefined };
type Raw = { kind: "raw"; text: string; hidden: boolean; parent: Box | null };
type Box = {
  kind: "view" | "text";
  style: Style;
  children: Node[];
  hidden: boolean;
  parent: Box | null;
  /** Where layout put it (screen coordinates); a span inside <text> has none. */
  rect: Rect;
  /** Where it was last drawn, null if it isn't on screen. */
  drawn: Rect | null;
  /** Its style or text changed since it was last drawn. */
  dirty: boolean;
  /** For <text>: the wrapped lines. */
  lines: Segment[][];
};
type Node = Raw | Box;
type Container = { root: Box; commits: number; onCommit: ((stats: CommitStats) => void) | undefined };

export type CommitStats = { commit: number; rects: number; pixels: number };

const DEFAULT_COLOR = 0xcdd6f4;
const DEFAULT_BACKGROUND = 0x1e1e2e;

function newBox(kind: "view" | "text", style: Style | undefined): Box {
  return {
    kind,
    style: style ?? {},
    children: [],
    hidden: false,
    parent: null,
    rect: { x: 0, y: 0, w: 0, h: 0 },
    drawn: null,
    dirty: true,
    lines: [],
  };
}

// ---- Rectangles ----

function sameRect(a: Rect | null, b: Rect): boolean {
  return a !== null && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  return { x, y, w: Math.max(0, x1 - x), h: Math.max(0, y1 - y) };
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

/** Adds `r` to the damage list, merging it with every rectangle it touches. */
function damage(r: Rect | null): void {
  const list = damaged;
  if (r === null || r.w <= 0 || r.h <= 0) return;
  for (let i = 0; i < list.length; i++) {
    if (overlaps(list[i], r)) {
      r = union(list[i], r);
      list.splice(i, 1);
      i = -1; // the bigger rectangle may touch ones already passed
    }
  }
  list.push(r);
}

/** What needs repainting at the next commit (there is one screen, so one list). */
let damaged: Rect[] = [];

// ---- Tree ----

function detach(child: Node): void {
  const p = child.parent;
  if (p === null) return;
  const i = p.children.indexOf(child);
  if (i >= 0) p.children.splice(i, 1);
  child.parent = null;
}

function append(parent: Box, child: Node): void {
  detach(child);
  parent.children.push(child);
  child.parent = parent;
}

function insertBefore(parent: Box, child: Node, before: Node): void {
  detach(child);
  parent.children.splice(parent.children.indexOf(before), 0, child);
  child.parent = parent;
}

/** The box that is laid out and drawn for `n`: spans and strings belong to their <text>. */
function owner(n: Node): Box | null {
  let b: Box | null = n.kind === "raw" ? n.parent : n;
  while (b !== null && b.kind === "text" && b.parent !== null && b.parent.kind === "text") b = b.parent;
  return b;
}

function changed(n: Node): void {
  const b = owner(n);
  if (b !== null) b.dirty = true;
}

/** Everything `n` drew is gone (removed or hidden): forget where it was. */
function undraw(n: Node): void {
  if (n.kind === "raw") return;
  damage(n.drawn);
  n.drawn = null;
  for (const k of n.children) undraw(k);
}

function remove(parent: Box, child: Node): void {
  if (parent.kind === "text") changed(parent);
  else undraw(child);
  detach(child);
}

function sameStyle(a: Style, b: Style): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if ((a as any)[k] !== (b as any)[k]) return false;
  return true;
}

// ---- Text ----

/** Number of font cells: one per code point. */
function cells(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d < 0xe000) i++;
    }
    n++;
  }
  return n;
}

/** The index just past the first `n` code points of `s`. */
function cellIndex(s: string, n: number): number {
  let i = 0;
  for (; i < s.length && n > 0; i++, n--) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d < 0xe000) i++;
    }
  }
  return i;
}

/** The strings in a <text>, in order, with the colors of their spans. */
function segments(b: Box, fg: number, bg: number | undefined, out: Segment[]): Segment[] {
  for (const k of b.children) {
    if (k.hidden) continue;
    if (k.kind === "raw") out.push({ text: k.text, fg, bg });
    else segments(k, k.style.color ?? fg, k.style.backgroundColor ?? bg, out);
  }
  return out;
}

/**
 * Breaks segments into lines of at most `cols` cells: at "\n", at spaces
 * (which are dropped at the start of a wrapped line), and inside words longer
 * than a line.
 */
function wrap(segs: Segment[], cols: number): Segment[][] {
  cols = Math.max(1, cols);
  const lines: Segment[][] = [[]];
  let col = 0;
  const put = (s: string, seg: Segment) => {
    const line = lines[lines.length - 1];
    const last = line[line.length - 1];
    if (last !== undefined && last.fg === seg.fg && last.bg === seg.bg) last.text += s;
    else line.push({ text: s, fg: seg.fg, bg: seg.bg });
    col += cells(s);
  };
  const newline = () => {
    lines.push([]);
    col = 0;
  };
  for (const seg of segs) {
    const t = seg.text;
    let i = 0;
    while (i < t.length) {
      const c = t[i];
      if (c === "\n") {
        newline();
        i++;
      } else if (c === " ") {
        if (col >= cols) newline();
        else if (col > 0 || lines.length === 1) put(" ", seg);
        i++;
      } else {
        let j = i;
        while (j < t.length && t[j] !== " " && t[j] !== "\n") j++;
        let word = t.slice(i, j);
        let n = cells(word);
        if (col > 0 && col + n > cols) newline();
        while (n > cols) {
          const k = cellIndex(word, cols - col);
          put(word.slice(0, k), seg);
          newline();
          word = word.slice(k);
          n = cells(word);
        }
        put(word, seg);
        i = j;
      }
    }
  }
  return lines;
}

function lineCells(line: Segment[]): number {
  let n = 0;
  for (const s of line) n += cells(s.text);
  return n;
}

// ---- Layout ----

type Inset = { left: number; top: number; x: number; y: number };

function inset(s: Style): Inset {
  const b = s.borderWidth ?? 0;
  const px = s.paddingX ?? s.padding ?? 0;
  const py = s.paddingY ?? s.padding ?? 0;
  return { left: b + px, top: b + py, x: 2 * (b + px), y: 2 * (b + py) };
}

function visible(b: Box): Box[] {
  return b.children.filter((k): k is Box => !k.hidden && k.kind !== "raw");
}

/** The size `b` wants when it may be at most `maxW` wide. */
function measure(b: Box, maxW: number, color: number): { w: number; h: number } {
  const s = b.style;
  const ins = inset(s);
  const inner = (s.width ?? maxW) - ins.x;
  color = s.color ?? color;
  let w = 0;
  let h = 0;
  if (b.kind === "text") {
    const lines = wrap(segments(b, color, undefined, []), Math.floor(inner / GLYPH_WIDTH));
    for (const l of lines) w = Math.max(w, lineCells(l) * GLYPH_WIDTH);
    h = lines.length * GLYPH_HEIGHT;
  } else {
    const kids = visible(b);
    const row = s.flexDirection === "row";
    const gaps = Math.max(0, kids.length - 1) * (s.gap ?? 0);
    for (const k of kids) {
      const m = measure(k, inner, color);
      if (row) (w += m.w), (h = Math.max(h, m.h));
      else (w = Math.max(w, m.w)), (h += m.h);
    }
    if (row) w += gaps;
    else h += gaps;
  }
  return { w: s.width ?? w + ins.x, h: s.height ?? h + ins.y };
}

/** Puts `b` at `r` and lays out what is inside it. */
function place(b: Box, r: Rect, color: number): void {
  b.rect = r;
  const s = b.style;
  const ins = inset(s);
  const cx = r.x + ins.left;
  const cy = r.y + ins.top;
  const cw = Math.max(0, r.w - ins.x);
  const ch = Math.max(0, r.h - ins.y);
  color = s.color ?? color;
  if (b.kind === "text") {
    b.lines = wrap(segments(b, color, undefined, []), Math.floor(cw / GLYPH_WIDTH));
    return;
  }
  const kids = visible(b);
  if (!kids.length) return;
  const row = s.flexDirection === "row";
  const gap = s.gap ?? 0;
  const main = row ? cw : ch;
  const cross = row ? ch : cw;
  const sizes = kids.map((k) => measure(k, cw, color));
  const basis = sizes.map((m) => (row ? m.w : m.h));
  let free = main - gap * (kids.length - 1);
  for (const n of basis) free -= n;
  let grow = 0;
  for (const k of kids) grow += Math.max(0, k.style.flexGrow ?? 0);
  // Grow in whole pixels; the last growing box takes what rounding left.
  if (free > 0 && grow > 0) {
    let left = free;
    let last = -1;
    kids.forEach((k, i) => {
      const g = Math.max(0, k.style.flexGrow ?? 0);
      if (g === 0) return;
      const extra = Math.floor((free * g) / grow);
      basis[i] += extra;
      left -= extra;
      last = i;
    });
    basis[last] += left;
    free = 0;
  }
  let pos = 0;
  let between = gap;
  const justify = s.justifyContent ?? "start";
  if (free > 0) {
    if (justify === "center") pos = Math.floor(free / 2);
    else if (justify === "end") pos = free;
    else if (justify === "space-between" && kids.length > 1) between += free / (kids.length - 1);
  }
  kids.forEach((k, i) => {
    const align = k.style.alignSelf ?? s.alignItems ?? "stretch";
    const fixed = row ? k.style.height : k.style.width;
    let size = row ? sizes[i].h : sizes[i].w;
    if (align === "stretch" && fixed === undefined) size = cross;
    let off = 0;
    if (align === "center") off = Math.floor((cross - size) / 2);
    else if (align === "end") off = cross - size;
    const at = Math.round(pos);
    place(
      k,
      row ? { x: cx + at, y: cy + off, w: basis[i], h: size } : { x: cx + off, y: cy + at, w: size, h: basis[i] },
      color,
    );
    pos += basis[i] + between;
  });
}

// ---- Painting ----

/** Damages what moved or changed since the last commit and records where everything is now. */
function diff(b: Box): void {
  if (b.dirty || !sameRect(b.drawn, b.rect)) {
    damage(b.drawn);
    damage(b.rect);
  }
  b.drawn = b.rect;
  b.dirty = false;
  for (const k of visible(b)) diff(k);
}

/** Draws `b` and what is inside it, clipped to `area` (and to `b`). */
function paint(b: Box, area: Rect, color: number): void {
  const r = b.rect;
  const a = intersect(area, r);
  if (a.w === 0 || a.h === 0) return;
  const s = b.style;
  color = s.color ?? color;
  clip(a.x, a.y, a.w, a.h);
  if (s.backgroundColor !== undefined) fill(r.x, r.y, r.w, r.h, s.backgroundColor);
  if (s.borderWidth) frame(r.x, r.y, r.w, r.h, s.borderWidth, s.borderColor ?? color);
  if (b.kind === "text") {
    const ins = inset(s);
    // Text stays inside the padding.
    const inner = intersect(a, { x: r.x + ins.left, y: r.y + ins.top, w: r.w - ins.x, h: r.h - ins.y });
    if (inner.w === 0 || inner.h === 0) return;
    clip(inner.x, inner.y, inner.w, inner.h);
    b.lines.forEach((line, i) => {
      const y = r.y + ins.top + i * GLYPH_HEIGHT;
      if (y >= inner.y + inner.h || y + GLYPH_HEIGHT <= inner.y) return;
      let x = r.x + ins.left;
      for (const seg of line) x = text(x, y, seg.text, seg.fg, seg.bg);
    });
    return;
  }
  for (const k of visible(b)) paint(k, a, color);
}

function commit(c: Container): void {
  c.commits++;
  const root = c.root;
  place(root, root.rect, DEFAULT_COLOR);
  diff(root);
  let pixels = 0;
  const rects = damaged.length;
  for (const d of damaged) {
    const a = intersect(d, root.rect);
    pixels += a.w * a.h;
    paint(root, a, DEFAULT_COLOR);
  }
  damaged = [];
  clip();
  present();
  if (c.onCommit !== undefined) c.onCommit({ commit: c.commits, rects, pixels });
}

// ---- Host config ----

type HostContext = { inText: boolean };
const IN_VIEW: HostContext = { inText: false };
const IN_TEXT: HostContext = { inText: true };

const hostConfig = {
  ...baseHostConfig("jsos-react-fb", true),

  getRootHostContext: () => IN_VIEW,
  getChildHostContext: (_parent: HostContext, type: string) => (type === "text" ? IN_TEXT : IN_VIEW),
  createInstance: (type: string, props: Props, _c: Container, ctx: HostContext): Box => {
    if (type !== "view" && type !== "text") throw new Error(`<${type}> is not a framebuffer element`);
    if (type === "view" && ctx.inText) throw new Error("<View> cannot be inside <Text>");
    return newBox(type, props.style);
  },
  createTextInstance: (s: string, _c: Container, ctx: HostContext): Raw => {
    if (!ctx.inText) throw new Error(`Text strings must be inside <Text>: "${s}"`);
    return { kind: "raw", text: s, hidden: false, parent: null };
  },
  appendInitialChild: append,
  resetAfterCommit: commit,

  // A <View>'s new children damage their own rectangles (and moved siblings
  // theirs); a <Text> has to rewrap.
  appendChild: (parent: Box, child: Node) => {
    append(parent, child);
    if (parent.kind === "text") changed(parent);
  },
  appendChildToContainer: (c: Container, child: Node) => append(c.root, child),
  insertBefore: (parent: Box, child: Node, before: Node) => {
    insertBefore(parent, child, before);
    if (parent.kind === "text") changed(parent);
  },
  insertInContainerBefore: (c: Container, child: Node, before: Node) => insertBefore(c.root, child, before),
  removeChild: remove,
  removeChildFromContainer: (c: Container, child: Node) => remove(c.root, child),
  clearContainer: (c: Container) => {
    for (const k of c.root.children.slice()) remove(c.root, k);
  },
  commitUpdate: (b: Box, _type: string, _old: Props, props: Props) => {
    const style = props.style ?? {};
    if (sameStyle(b.style, style)) return;
    b.style = style;
    changed(b);
  },
  commitTextUpdate: (raw: Raw, _old: string, s: string) => {
    raw.text = s;
    changed(raw);
  },
  hideInstance: (b: Box) => {
    b.hidden = true;
    changed(b);
  },
  unhideInstance: (b: Box) => {
    b.hidden = false;
    changed(b);
  },
  hideTextInstance: (raw: Raw) => {
    raw.hidden = true;
    changed(raw);
  },
  unhideTextInstance: (raw: Raw) => {
    raw.hidden = false;
    changed(raw);
  },
};

const reconciler = Reconciler(hostConfig as any);

export type RenderOptions = {
  /** The screen's color where no box is drawn. */
  background?: number;
  onUncaughtError?: (error: unknown) => void;
  /** Called after each commit with what it repainted. */
  onCommit?: (stats: CommitStats) => void;
};

/** Renders `element` on the whole screen. Returns false if there is no framebuffer. */
export function render(element: ReactNode, options: RenderOptions = {}): boolean {
  const s = screen();
  if (s === null) return false;
  const root = newBox("view", { width: s.width, height: s.height, backgroundColor: options.background ?? DEFAULT_BACKGROUND });
  root.rect = { x: 0, y: 0, w: s.width, h: s.height };
  const container: Container = { root, commits: 0, onCommit: options.onCommit };
  const onError = options.onUncaughtError ?? ((e: unknown) => print(`React gave up on the tree: ${e}`));
  renderRoot(reconciler, container, element, onError);
  return true;
}
