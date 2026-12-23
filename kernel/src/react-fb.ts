// A React renderer for the framebuffer (./fb), on react-reconciler. Host
// components, styled with a `style` prop (colors are 0xRRGGBB, sizes pixels):
//   <View style>children</View>   a box, laid out with flexbox
//   <Text style>strings</Text>    text in the kernel's TrueType fonts, shaped
//                                 (any script, bidi) and wrapped at spaces;
//                                 <Text> inside <Text> is a span (only its
//                                 colors and font family, weight and style
//                                 count)
// Layout is flexbox (./layout): every <View> and outermost <Text> is a
// layout node, styled from its style prop, and a <Text> is measured by
// wrapping its text. Commits don't draw: they schedule a frame (at most as
// many a second as the display shows), in which what changed is laid out again, and only what changed is
// repainted: every box remembers the rectangle it was last drawn at, and a
// box that moved, resized, changed style or text, appeared or went away
// marks its old and new rectangles damaged. Each damaged rectangle is
// repainted by drawing the whole tree clipped to it, so overlapping boxes
// stay right.
//
// A box with the `layer` prop (a window) is composited: it and what is inside
// it are painted into a surface of their own, with their own damage, and the
// screen blends that surface in where the box is drawn. Moving or raising it
// repaints nothing inside it. It may have glass under it: what's behind it
// then shows blurred through what isn't opaque of it (./glass).
//
// With a compositor (setCompositor: the machine's GPU; ./scene) the
// framebuffer's root isn't composited here. Its boxes are painted as ever,
// but the screen's own pixels have only what's under every layer, and what's
// drawn after a layer and isn't in one gets a layer too: the taskbar, a
// menu, a veil. A frame then ends with the scene, all layers in the order
// they're over each other and what changed in each.
//
// Boxes take mouse and keyboard handlers as props (onClick, onMouseDown,
// onKeyDown, ...): `dispatchPointer` and `dispatchKey` deliver input to the
// box under the pointer (or the one a button went down on, while it is held:
// implicit capture) and to the focused box, and the event bubbles up through
// the ancestors, as in the DOM. A box takes focus when clicked.
//
// An agent may render several roots (an app's windows: its main window,
// menus, dialogs), each on a screen of its own (fb's newScreen), with its
// own damage, frames, focus, hover and capture; the Root render() returns
// takes its input. The first root is the one dispatchPointer and dispatchKey
// (the framebuffer's input) reach. A screen portal is such a root for part
// of another tree (createPortal into it): an app's dialog, in the same React
// tree as its main window (its context and state), drawn on its own screen.
import { print } from "jsos:intrinsics";
import type { ReactNode, Ref } from "react";
import Reconciler from "react-reconciler";
import {
  DEFAULT_FONT,
  DEFAULT_FONT_SIZE,
  backdrop,
  clip,
  compare,
  copyFrom,
  cutOut,
  discard,
  fill,
  font,
  frame,
  glow,
  isFramebuffer,
  isRtl,
  lineHeight,
  panel,
  premultiplied,
  present,
  roundRect,
  currentScreen,
  resizeScreen,
  setScreen,
  snapshot,
  textGlow,
  textLine,
  textWidth,
} from "./fb";
import type {
  Cursor,
  FontFamily,
  FrameTile,
  GlassArea,
  GradientStop,
  IconName,
  Radii,
  Screen,
  Surface,
} from "./fb";
import {
  wash,
  clear,
  compose,
  dither,
  invertDots,
  frameApply,
  frameSave,
  icon,
  image,
  freeSurface,
  gradient,
  newSurface,
  setCursor,
  shadow,
  target,
} from "./fb";
import { frameDue, frameTime } from "./framerate";
import { glassReach } from "./glass";
import { performance, queueMicrotask, setTimeout } from "./globals";
import { clock, span } from "./profile";
import { baseHostConfig, renderRoot } from "./react-host";
import {
  MeasureMode,
  calculate,
  edges,
  freeNode,
  insertChild,
  markDirty,
  newNode,
  removeChild,
  result,
  setStyle,
} from "./layout";
import type { Edges, LayoutNode, LayoutStyle } from "./layout";
import type { Compositor, Glass, Motion, Scene, SceneLayer } from "./scene";

/**
 * A box's style. Layout (sizes, flex, padding, margins, positions: see
 * ./layout's LayoutStyle) works as in React Native: a column by default, and
 * boxes don't shrink unless given flexShrink. Then how it looks:
 */
export type Style = LayoutStyle & {
  backgroundColor?: number;
  /** How opaque backgroundColor is, 0-255 (default 255): below 255 it washes over what is behind (a veil over a window). */
  backgroundAlpha?: number;
  /** Defaults to the text color. */
  borderColor?: number;
  /** How opaque the border is, 0-255 (default 255): below 255 what is behind the box shows through it (the background ends where the border begins). */
  borderAlpha?: number;
  /** A line one pixel wide just inside the border, over the background, following its corners: the light edge of a glass button. alpha: 0-255. */
  innerBorder?: { color: number; alpha: number };
  /** Rounds the corners of the background and border (radius in pixels): all alike, or [top left, top right, bottom right, bottom left]. */
  borderRadius?: number | Radii;
  /**
   * A classic 3D edge instead of a border, light from the top left: "raised"
   * (a button), "window" (a window's frame), "pressed" (a pushed button),
   * "sunken" (a text field, a list) take 2 pixels; "status" (a shallow
   * well) and "thin" (a shallow bump) take 1. Square corners only.
   */
  bevel?: Bevel;
  /** Text color, inherited by everything inside. */
  color?: number;
  /** A vertical gradient instead of backgroundColor: [top, bottom] (corners rounded by borderRadius). */
  backgroundGradient?: [number, number];
  /**
   * A vertical gradient with any number of stops instead of backgroundColor
   * (and of backgroundGradient): `at` goes from 0 (the top) to 1 (the
   * bottom), in order, `alpha` from 0 to 255. Two stops at the same place are
   * an edge (glass's shine, that ends halfway down). Corners rounded by
   * borderRadius.
   */
  gradient?: readonly GradientStop[];
  /**
   * A soft light in the box, over its background and inside its border: an
   * ellipse as high as `radius` says (pixels) and as much wider as the box is
   * wider than high, its middle at (x, y) from the box's top left (default:
   * the middle of the bottom edge), brightest there (`alpha`, 0-255). `flat`:
   * it stays nearly as bright for half of the way.
   */
  glow?: {
    color: number;
    alpha: number;
    radius: number;
    x?: number;
    y?: number;
    flat?: boolean;
  };
  /** A checkerboard of two colors instead of backgroundColor, as Windows 95 paints a scroll bar's track. Square corners only. */
  dither?: [number, number];
  /** Inverts every other pixel under the box, after its background (Windows' dotted focus and rubber-band rectangles, as 1-pixel-thin boxes). */
  invertDots?: boolean;
  /** A soft shadow this many pixels deep below and around the box (which should be opaque: the shadow skips what it covers). */
  shadow?: number;
  /** What the shadow is like, if not as they usually are: it fades out over `depth` pixels, falls `y` down (and `x` to the right) and has that much black (0-255) where it's darkest. `shadow` is how far it may reach, so it's at least `depth`, and `depth` + `y` - 2. */
  shadowLook?: { depth: number; x?: number; y: number; alpha: number };
  /**
   * A window's edge from a measured corner (./fb's frameApply): what is
   * inside is cut to the corners, and a translucent border drawn over the
   * outermost pixels, which the box's padding should keep clear.
   */
  frame?: FrameTile;
  /** An icon (./fb's ICONS) centered in the box, as big as its shorter side allows: give it 16 or 32 pixels (or 48, 64) to see its pixels as they are. */
  icon?: IconName;
  /** Draws the icon selected: dithered with this color. */
  iconSelect?: number;
  /** Font size in pixels per em (default 16), inherited by everything inside. */
  fontSize?: number;
  /** These three are inherited too: DejaVu Sans, Sans Mono or Serif (default sans-serif), the pixel fonts or Segoe UI... */
  fontFamily?: FontFamily;
  /** ...regular or bold (a number is bold from 600 on)... */
  fontWeight?: "normal" | "bold" | number;
  /** ...upright or italic. */
  fontStyle?: "normal" | "italic";
  /** A soft cloud of this color behind a <Text>'s letters, reaching `radius` pixels from them, so that they can be read on glass (not inherited; it stays inside the box: give it padding). alpha: 0-255. */
  textGlow?: { color: number; alpha: number; radius: number };
  /** How opaque a <Text>'s letters are, 0-255 (default 255; not inherited). */
  textAlpha?: number;
  /** Glass under a box with the `layer` prop (nothing on any other): what's behind it shows, blurred, where the box and what's in it aren't opaque. */
  glass?: Glass;
  /** How opaque a box with the `layer` prop is, 0 to 1 (default 1), with all that's in it, its shadow and its glass. Changing it repaints nothing in it. */
  opacity?: number;
  /** How a box with the `layer` prop is shown for now, on its way somewhere: a compositor does it, else it's as if it weren't there. Changing it repaints nothing. */
  motion?: Motion;
};

/** What handlers get. Coordinates are screen pixels; `local*` are relative to the box handling it. */
export type PointerEvent = {
  type:
    | "mousedown"
    | "mouseup"
    | "click"
    | "dblclick"
    | "mousemove"
    | "mouseenter"
    | "mouseleave"
    | "wheel";
  x: number;
  y: number;
  localX: number;
  localY: number;
  /** For mousedown/mouseup/click: 0 left, 1 middle, 2 right (as in the DOM). */
  button: number;
  /** Held buttons: 1 left, 2 right, 4 middle. */
  buttons: number;
  /** Wheel: positive scrolls down. */
  deltaY: number;
  /** The modifier keys held (as the last key event left them). */
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  /** The box handling the event, where layout put it. */
  rect: Rect;
  stopPropagation(): void;
};
export type KeyEvent = {
  type: "keydown" | "keyup";
  /** KeyboardEvent.code: the physical key ("KeyA", "Enter", "ArrowUp"). */
  code: string;
  /** KeyboardEvent.key: what it types ("a", "A", "Enter", "ArrowUp"). */
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  /** AltGr (the right Alt, where the layout has it: ./keyboard.ts) is held: it isn't Alt then. */
  altGraph: boolean;
  /**
   * The accent of a dead key pressed before, typed by itself because the
   * key after it (the event after this one) isn't one it goes on. It's what
   * it types that counts: no key went down for it.
   */
  extra?: boolean;
  /** Caps Lock and Num Lock are on. */
  capsLock: boolean;
  numLock: boolean;
  /** KeyboardEvent.repeat: a keydown from the key being held. */
  repeat: boolean;
  stopPropagation(): void;
};

type PointerHandler = (e: PointerEvent) => void;
type KeyHandler = (e: KeyEvent) => void;

export type Props = {
  style?: Style;
  children?: ReactNode;
  onMouseDown?: PointerHandler;
  /** A press anywhere inside it, before the boxes inside hear of it (the DOM's capture phase: from the root in). */
  onMouseDownCapture?: PointerHandler;
  onMouseUp?: PointerHandler;
  onClick?: PointerHandler;
  onDoubleClick?: PointerHandler;
  onMouseMove?: PointerHandler;
  onMouseEnter?: PointerHandler;
  onMouseLeave?: PointerHandler;
  onWheel?: PointerHandler;
  onKeyDown?: KeyHandler;
  onKeyUp?: KeyHandler;
  /** A key on its way to the box in it that has the focus (the DOM's capture phase): stopping it there keeps it from that. */
  onKeyDownCapture?: KeyHandler;
  onKeyUpCapture?: KeyHandler;
  /**
   * Paint it and what is inside it into a surface of its own, composited
   * onto the screen (for something that moves over other things, like a
   * window). Only outside other layers.
   */
  layer?: boolean;
  /**
   * An image drawn over the box's background, its top left at the box's
   * (pixels with alpha blend). Change what is in it with redraw().
   */
  image?: Surface;
  /** Each pixel of the image as an n x n square (a whole number). */
  imageScale?: number;
  /** Repeat the image to fill the box. */
  imageTile?: boolean;
  /** The mouse pointer over this box (and what is inside it, unless they have their own). */
  cursor?: Cursor;
  /** For a <Text>: at most this many lines, the last cut short with "…" if the text goes on. */
  numberOfLines?: number;
  /** Gets the box itself, for nudge(). */
  ref?: Ref<unknown>;
  /** Finds the box for scripted input (findByTestId). */
  testID?: string;
  /** Not shown and not laid out, but kept (with its state): a minimized window. */
  hidden?: boolean;
  /** Called (after the commit) with the box's place in its parent, when its size or that place changes. */
  onLayout?: (rect: Rect) => void;
  /** Takes the keyboard focus when it appears, or when this turns true. */
  autoFocus?: boolean;
  /**
   * A press inside it on nothing that takes keys (no onKeyDown on the way up)
   * focuses the one inside it that asks for them (autoFocus), or the first
   * that does take them: a window passes the keyboard to its app when its
   * frame or title bar is clicked, or it comes to the front. While its own
   * autoFocus is false, nothing inside it takes the focus by itself.
   */
  focusScope?: boolean;
  /** A press inside it (but in a focusScope in it) leaves the focus where it was (a menu: the keys still go to the window it's for). */
  keepFocus?: boolean;
};

// The host components, as in React Native: JSX's lowercase names are taken
// by @types/react's DOM and SVG elements (SVG has <view> and <text>), so
// these are typed components that are really the host type strings.
export const View = "view" as unknown as (props: Props) => ReactNode;
export const Text = "text" as unknown as (props: Props) => ReactNode;

export type Rect = { x: number; y: number; w: number; h: number };
type Segment = {
  text: string;
  fg: number;
  bg: number | undefined;
  font: number;
};
type Raw = { kind: "raw"; text: string; hidden: boolean; parent: Box | null };
type Box = {
  kind: "view" | "text";
  /** Its layout node; null for a span (a <Text> inside a <Text>). */
  node: LayoutNode | null;
  style: Style;
  props: Props;
  children: Node[];
  hidden: boolean;
  parent: Box | null;
  /** Where layout put it (screen coordinates), and relative to its parent; a span has neither. */
  rect: Rect;
  rel: Rect;
  /**
   * Where it was last drawn, null if it isn't on screen; and how deep its
   * shadow was. In the coordinates of the layer it is in (the screen's, if
   * none), so a layer that moves doesn't move what is inside it.
   */
  drawn: Rect | null;
  drawnShadow: number;
  /** Its surface, if it has the layer prop (and was drawn). */
  layer: Layer | null;
  /** Its place in its parent when onLayout was last called. */
  reported: Rect | null;
  /** How far nudge() moved it from where layout puts it. */
  nudged: { x: number; y: number } | null;
  /** Something inside it (or it) changed since the last frame, so the frame looks inside it. */
  subtreeDirty: boolean;
  /** This frame moved or changed it or something inside it (readLayout's answer, for diff). */
  pending: boolean;
  /** Its style or text changed since it was last drawn. */
  dirty: boolean;
  /** Its glass, opacity or motion did, which repaint nothing in it. */
  recompose: boolean;
  /** Its opacity and motion until pose() lets go of it, instead of its style's. */
  posed: Pose | null;
  /** Its style has what's drawn with soft light: see paintSoft. */
  soft: boolean;
  /** What it's painted into for a compositor: see Role. */
  role: Role;
  /** For <text>: the wrapped lines (wrapped at width `wrapped`), their font size and font (of the line box), and direction. */
  lines: Segment[][];
  wrapped: number;
  fontSize: number;
  font: number;
  rtl: boolean;
  /** A root's container (null on every other box). */
  container: Container | null;
};
type Node = Raw | Box;

/**
 * Where a box that's in no other's layer is painted, for a compositor:
 * SCREEN into the screen's own pixels, under every layer; LAYER into one of
 * its own, with all that's in it; ALONE into one of its own without what's
 * in it, as there are layers there. Without a compositor all are SCREEN,
 * and only the `layer` prop counts.
 */
type Role = 0 | 1 | 2;
const SCREEN = 0;
const LAYER = 1;
const ALONE = 2;

type Layer = {
  surface: Surface;
  /** Where the surface is on the screen: the box and its shadow. */
  bounds: Rect;
  /** What needs repainting in it, relative to its top left. */
  damaged: Rect[];
  /** The root whose screen it is composited onto. */
  owner: Container;
  /** What changed of what it shows on the screen in this frame, where that's asked (glass, a compositor). */
  shown: Rect[];
  /** How opaque it's composited (0-255), and its glass. */
  opacity: number;
  glass: Glass | null;
  /** Of a layer with glass, the biggest part that's known to be opaque, relative to its top left. */
  core: Rect | null;
  /** How much of it the rectangle being repainted takes (paintGlassy). */
  need: Rect;
};
type Container = {
  root: Box;
  frames: number;
  /** A frame is scheduled; when the last one was due (frameDue). */
  scheduled: boolean;
  lastFrame: number;
  onFrame: ((stats: FrameStats) => void) | undefined;
  verify: ((problem: Problem) => void) | undefined;
  /** The screen it draws on, and what needs repainting there at the next frame. */
  screen: Screen;
  damaged: Rect[];
  // Input.
  focused: Box | null;
  /** The box under the pointer and its ancestors, innermost first. */
  hovered: Box[];
  /** Where the buttons went down, while any is held. */
  captured: Box | null;
  heldButtons: number;
  pointerX: number;
  pointerY: number;
  /** Where the pointer was when they did, and the last click. */
  pressX: number;
  pressY: number;
  lastClick: { at: number; x: number; y: number; box: Box | null };
  /** A screen portal's (its commits are the tree's it is in). */
  portal: boolean;
  /** Laid out at its content's size, not its screen's, which this hears of when it changes (a menu's window). */
  fit: ((w: number, h: number) => void) | null;
  /** The next frame draws everything anew: nothing drawn before counts. */
  anew: boolean;
  /** Its layers, the lowest first (with a compositor, or with glass). */
  order: Box[];
  /** The scene the compositor was last given. */
  scene: Scene | null;
};

export type FrameStats = {
  frame: number;
  rects: number;
  pixels: number;
  /** layout + paint time */ ms: number;
};

/**
 * What `verify` finds: pixels a commit left wrong (their bounding box and how
 * many there are), or a box in the flex flow that sticks out of its parent's
 * content box (and is cut off where the parent clips it), by how many pixels
 * on each side; `where` is the nearest testID around it.
 */
export type Problem =
  | (Rect & { kind: "stale"; frame: number; pixels: number })
  | {
      kind: "overflow";
      frame: number;
      where: string;
      box: Rect;
      left: number;
      top: number;
      right: number;
      bottom: number;
    };

const DEFAULT_COLOR = 0xcdd6f4;
const DEFAULT_BACKGROUND = 0x1e1e2e;

function newBox(
  kind: "view" | "text",
  props: Props,
  node: LayoutNode | null,
): Box {
  const style = props.style ?? {};
  if (node !== null) setStyle(node, style, borderOf(style), false);
  return {
    kind,
    node,
    style,
    props,
    children: [],
    hidden: false,
    parent: null,
    rect: { x: 0, y: 0, w: 0, h: 0 },
    rel: { x: 0, y: 0, w: 0, h: 0 },
    drawn: null,
    drawnShadow: 0,
    layer: null,
    reported: null,
    nudged: null,
    subtreeDirty: true,
    pending: true,
    dirty: true,
    recompose: false,
    posed: null,
    soft: isSoft(style),
    role: SCREEN,
    lines: [],
    wrapped: -1,
    fontSize: DEFAULT_FONT_SIZE,
    font: DEFAULT_FONT,
    rtl: false,
    container: null,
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
  return (
    a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h
  );
}

function contains(r: Rect, x: number, y: number): boolean {
  return x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h;
}

/** `r` grown by a shadow `s` deep (it falls down and to the right a little). */
function withShadow(r: Rect, s: number): Rect {
  if (s <= 0) return r;
  // (A shadow a pixel deep doesn't come out above the box: the box's top is where it begins.)
  const up = Math.max(0, s - 2);
  return { x: r.x - s, y: r.y - up, w: r.w + 2 * s, h: r.h + s + 2 + up };
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  };
}

/** Adds `r` to a damage list, merging it with every rectangle it touches. */
function damage(r: Rect | null, list: Rect[]): void {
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

// ---- Tree ----

// A <View>'s children are all boxes with layout nodes, in the same order as
// its node's children; a <Text>'s are strings and spans, which layout doesn't see.

function detach(child: Node): void {
  const p = child.parent;
  if (p === null) return;
  const i = p.children.indexOf(child);
  if (i >= 0) p.children.splice(i, 1);
  if (child.kind !== "raw" && p.node !== null && child.node !== null)
    removeChild(p.node, child.node);
  child.parent = null;
  markUp(p);
}

function attach(parent: Box, child: Node, i: number): void {
  parent.children.splice(i, 0, child);
  child.parent = parent;
  markUp(parent);
  if (
    child.kind !== "raw" &&
    parent.kind === "view" &&
    parent.node !== null &&
    child.node !== null
  )
    insertChild(parent.node, child.node, i);
}

function append(parent: Box, child: Node): void {
  detach(child);
  attach(parent, child, parent.children.length);
}

function insertBefore(parent: Box, child: Node, before: Node): void {
  detach(child);
  attach(parent, child, parent.children.indexOf(before));
}

/** The box that is laid out and drawn for `n`: spans and strings belong to their <text>. */
function owner(n: Node): Box | null {
  let b: Box | null = n.kind === "raw" ? n.parent : n;
  while (
    b !== null &&
    b.kind === "text" &&
    b.parent !== null &&
    b.parent.kind === "text"
  )
    b = b.parent;
  return b;
}

/** Has b and all that's in it drawn again, where it's drawn now. */
function drawAgain(b: Box): void {
  b.dirty = true;
  markUp(b);
  for (const k of b.children) if (k.kind !== "raw") drawAgain(k);
}

/** What `n` draws changed: its box repaints, and a <Text> is measured and wrapped again. */
function changed(n: Node): void {
  const b = owner(n);
  if (b === null) return;
  b.dirty = true;
  markUp(b);
  if (b.kind === "text" && b.node !== null) markDirty(b.node);
}

/** The next frame looks inside `b` and its ancestors. (All the way up: a hidden box keeps its mark while its parent's goes.) */
function markUp(b: Box | null): void {
  for (let p = b; p !== null; p = p.parent) p.subtreeDirty = true;
}

/**
 * Styles inherited by text (color and font) changed on `b`: the text inside
 * it is wrapped again (and, for a font, measured again).
 */
function inheritedChanged(b: Box): void {
  for (const k of b.children) {
    if (k.kind === "raw") continue;
    if (k.kind === "text") changed(k);
    else inheritedChanged(k);
  }
}

const INHERITED = [
  "color",
  "fontSize",
  "fontFamily",
  "fontWeight",
  "fontStyle",
] as const;

/** The root `n` is in (null if it is in none: not attached yet, or removed). */
function containerOf(n: Node): Container | null {
  let b: Box | null = n.kind === "raw" ? n.parent : n;
  if (b === null) return null;
  while (b.parent !== null) b = b.parent;
  return b.container;
}

/** Damage nothing will repaint: of boxes in no root. */
const nowhere = (): Rect[] => [];

/** The damage list of the screen `n` is on. */
function screenDamage(n: Node): Rect[] {
  return containerOf(n)?.damaged ?? nowhere();
}

/** The damage list of what `n` draws: its layer's, or the screen's. */
function damageListOf(n: Node): Rect[] {
  for (let p = n.parent; p !== null; p = p.parent)
    if (p.layer !== null && p.role !== ALONE) return p.layer.damaged;
  return screenDamage(n);
}

/** Forgets that `n` and what is inside it were drawn. */
function forget(n: Node): void {
  if (n.kind === "raw") return;
  n.drawn = null;
  for (const k of n.children) forget(k);
}

/** Everything `n` drew is gone (removed or hidden): forget where it was. */
function undraw(n: Node, list = damageListOf(n)): void {
  if (n.kind === "raw") return;
  if (n.layer !== null) {
    // The screen under it repaints (a compositor has what's there); its surface goes.
    if (!isComposited(n.layer.owner)) damage(n.layer.bounds, screenDamage(n));
    dropLayer(n);
    if (n.role === ALONE) {
      n.drawn = null;
      for (const k of n.children) undraw(k, list);
    } else forget(n);
    return;
  }
  if (n.drawn !== null) damage(withShadow(n.drawn, n.drawnShadow), list);
  n.drawn = null;
  for (const k of n.children) undraw(k, list);
}

function dropLayer(b: Box): void {
  if (b.layer === null) return;
  freeSurface(b.layer.surface);
  b.layer = null;
  layers.delete(b);
}

/**
 * `child` moved among its siblings: where they overlap, what is drawn on top
 * changed, so whatever it drew is repainted (its new place, if it has one, is
 * damaged by diff).
 */
function restacked(child: Node): void {
  if (
    child.kind !== "raw" &&
    child.drawn !== null &&
    (child.layer === null || !isComposited(child.layer.owner))
  )
    damage(withShadow(child.drawn, child.drawnShadow), damageListOf(child));
}

function remove(parent: Box, child: Node): void {
  if (parent.kind === "text") changed(parent);
  else undraw(child);
  detach(child);
}

/** Styles that are objects components make anew each time: they're the same if what's in them is. */
const COMPARED = new Set([
  "borderRadius",
  "innerBorder",
  "gradient",
  "glow",
  "textGlow",
  "glass",
  "motion",
]);

function sameValue(a: any, b: any): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (!sameValue(a[k], b[k])) return false;
  return true;
}

function sameStyle(a: Style, b: Style): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    const x = (a as any)[k];
    const y = (b as any)[k];
    if (x !== y && !(COMPARED.has(k) && sameValue(x, y))) return false;
  }
  return true;
}

/** What's in a style that only says how a layer is composited, and where it is. */
const COMPOSITED = ["glass", "opacity", "motion"] as const;
const PLACED = [...COMPOSITED, "left", "top", "right", "bottom"] as const;

/** Whether styles that differ do so only in `keys`. (With glass or without, a layer is painted otherwise.) */
function sameBut(a: Style, b: Style, keys: readonly (keyof Style)[]): boolean {
  if (!keys.some((k) => a[k] !== b[k])) return false;
  if ((a.glass === undefined) !== (b.glass === undefined)) return false;
  const inA = { ...a };
  const inB = { ...b };
  for (const k of keys) {
    delete inA[k];
    delete inB[k];
  }
  return sameStyle(inA, inB);
}

// ---- Text ----

/** The font `s` sets inside one in font `f`. */
function fontOf(s: Style, f: number): number {
  if (
    s.fontFamily === undefined &&
    s.fontWeight === undefined &&
    s.fontStyle === undefined
  )
    return f;
  const families: FontFamily[] = [
    "sans-serif",
    "monospace",
    "serif",
    "pixel",
    "pixel-mono",
    "segoe",
  ];
  const w = s.fontWeight;
  const bold =
    w === undefined
      ? (f & 1) === 1
      : w === "bold" || (typeof w === "number" && w >= 600);
  const italic =
    s.fontStyle === undefined ? (f & 2) === 2 : s.fontStyle === "italic";
  return font(s.fontFamily ?? families[f >> 2] ?? "sans-serif", bold, italic);
}

/** The index just past the first `n` code points of `s`. */
function codePointIndex(s: string, n: number): number {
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

/** The longest start of `word` (at least one code point) that fits in `room` pixels. */
function fit(word: string, room: number, size: number, f: number): number {
  let lo = 1;
  let hi = word.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(word.slice(0, codePointIndex(word, mid)), size, f) <= room)
      lo = mid;
    else hi = mid - 1;
  }
  return codePointIndex(word, lo);
}

/** The strings in a <text>, in order, with the colors and fonts of their spans. */
function segments(
  b: Box,
  fg: number,
  bg: number | undefined,
  f: number,
  out: Segment[],
): Segment[] {
  for (const k of b.children) {
    if (k.hidden) continue;
    if (k.kind === "raw") out.push({ text: k.text, fg, bg, font: f });
    else
      segments(
        k,
        k.style.color ?? fg,
        k.style.backgroundColor ?? bg,
        fontOf(k.style, f),
        out,
      );
  }
  return out;
}

/**
 * Breaks segments into lines at most `maxW` pixels wide: at "\n", at spaces
 * (which are dropped at the start of a wrapped line), and inside words longer
 * than a line. Each word (or piece of one) is a segment of its own; a
 * line is painted shaped as a whole, which comes out as wide as the sum of
 * its words measured here (shaping doesn't cross spaces). `width` is the
 * widest line.
 */
function wrap(
  segs: Segment[],
  maxW: number,
  size: number,
): { lines: Segment[][]; width: number } {
  maxW = Math.max(1, maxW);
  const lines: Segment[][] = [[]];
  let x = 0;
  let width = 0;
  const put = (s: string, seg: Segment, w: number) => {
    lines[lines.length - 1].push({
      text: s,
      fg: seg.fg,
      bg: seg.bg,
      font: seg.font,
    });
    x += w;
    width = Math.max(width, x);
  };
  const newline = () => {
    lines.push([]);
    x = 0;
  };
  for (const seg of segs) {
    const t = seg.text;
    const space = textWidth(" ", size, seg.font);
    let i = 0;
    while (i < t.length) {
      const c = t[i];
      if (c === "\n") {
        newline();
        i++;
      } else if (c === " ") {
        if (x + space > maxW) newline();
        else if (x > 0 || lines.length === 1) put(" ", seg, space);
        i++;
      } else {
        let j = i;
        while (j < t.length && t[j] !== " " && t[j] !== "\n") j++;
        let word = t.slice(i, j);
        let w = textWidth(word, size, seg.font);
        if (x > 0 && x + w > maxW) newline();
        while (w > maxW - x) {
          const k = fit(word, maxW - x, size, seg.font);
          put(
            word.slice(0, k),
            seg,
            textWidth(word.slice(0, k), size, seg.font),
          );
          newline();
          word = word.slice(k);
          w = textWidth(word, size, seg.font);
        }
        put(word, seg, w);
        i = j;
      }
    }
  }
  return { lines, width: Math.ceil(width) };
}

/** `s` without its last code point. */
function dropLast(s: string): string {
  const c = s.charCodeAt(s.length - 1);
  return s.slice(0, s.length >= 2 && c >= 0xdc00 && c < 0xe000 ? -2 : -1);
}

/**
 * The first `n` lines; if there were more, the last of them ends in "…",
 * shortened to fit in `maxW` with it.
 */
function clampLines(
  lines: Segment[][],
  n: number | undefined,
  maxW: number,
  size: number,
): Segment[][] {
  if (n === undefined || lines.length <= n) return lines;
  const kept = lines.slice(0, Math.max(1, n));
  const last = kept[kept.length - 1].map((seg) => ({ ...seg }));
  const end = last.length
    ? last[last.length - 1]
    : { text: "", fg: DEFAULT_COLOR, bg: undefined, font: DEFAULT_FONT };
  const ellipsis = { text: "…", fg: end.fg, bg: end.bg, font: end.font };
  const width = () =>
    last.reduce(
      (w, seg) => w + textWidth(seg.text, size, seg.font),
      textWidth(ellipsis.text, size, ellipsis.font),
    );
  while (last.length && width() > maxW) {
    const seg = last[last.length - 1];
    seg.text = dropLast(seg.text);
    if (!seg.text.length) last.pop();
  }
  while (last.length && last[last.length - 1].text.endsWith(" ")) {
    const seg = last[last.length - 1];
    seg.text = seg.text.slice(0, -1);
    if (!seg.text.length) last.pop();
  }
  last.push(ellipsis);
  kept[kept.length - 1] = last;
  return kept;
}

// ---- Bevels ----

export type Bevel =
  "raised" | "window" | "pressed" | "sunken" | "status" | "thin";

const WHITE = 0xffffff;
const LIGHT = 0xdfdfdf;
const SHADOW = 0x808080;
const DARK = 0x0a0a0a;

/** Each ring, outside in: [top and left, bottom and right]. */
const BEVELS: Record<Bevel, [number, number][]> = {
  raised: [
    [WHITE, DARK],
    [LIGHT, SHADOW],
  ],
  window: [
    [LIGHT, DARK],
    [WHITE, SHADOW],
  ],
  pressed: [
    [DARK, WHITE],
    [SHADOW, LIGHT],
  ],
  sunken: [
    [SHADOW, WHITE],
    [DARK, LIGHT],
  ],
  status: [[SHADOW, WHITE]],
  thin: [[WHITE, SHADOW]],
};

const bevelWidth = (s: Style): number => (s.bevel ? BEVELS[s.bevel].length : 0);

/** How wide a box's border is: borderWidth, or its bevel's. */
function borderOf(s: Style): number {
  return s.borderWidth ?? bevelWidth(s);
}

function paintBevel(r: Rect, bevel: Bevel): void {
  BEVELS[bevel].forEach(([tl, br], i) => {
    const x = r.x + i;
    const y = r.y + i;
    const w = r.w - 2 * i;
    const h = r.h - 2 * i;
    if (w <= 0 || h <= 0) return;
    fill(x, y, w - 1, 1, tl);
    fill(x, y, 1, h - 1, tl);
    fill(x, y + h - 1, w, 1, br);
    fill(x + w - 1, y, 1, h, br);
  });
}

// ---- Layout ----

function inset(s: Style): Edges {
  return edges(s, borderOf(s));
}

const isAbsolute = (b: Box): boolean => b.style.position === "absolute";

/** The visible child boxes in paint order: the flex flow, then the absolutely positioned. */
function visible(b: Box): Box[] {
  const kids = b.children.filter(
    (k): k is Box => !k.hidden && k.kind !== "raw",
  );
  if (!kids.some(isAbsolute)) return kids;
  return kids.filter((k) => !isAbsolute(k)).concat(kids.filter(isAbsolute));
}

/** Boxes by their layout node's id, for measuring. */
const byNode: (Box | undefined)[] = [];

/** The color, font size and font text inside `b` gets (b's own style included). */
function inherited(b: Box): { color: number; size: number; font: number } {
  const chain: Box[] = [];
  for (let p: Box | null = b; p !== null; p = p.parent) chain.push(p);
  let color = DEFAULT_COLOR;
  let size = DEFAULT_FONT_SIZE;
  let f = DEFAULT_FONT;
  for (let i = chain.length - 1; i >= 0; i--) {
    const s = chain[i].style;
    color = s.color ?? color;
    size = s.fontSize ?? size;
    f = fontOf(s, f);
  }
  return { color, size, font: f };
}

/** Layout's measure callback: the size of a <Text>'s text, wrapped to fit. */
function measureText(
  id: number,
  width: number,
  widthMode: MeasureMode,
  height: number,
  heightMode: MeasureMode,
): [number, number] {
  const b = byNode[id];
  if (b === undefined) return [0, 0];
  const { color, size, font: f } = inherited(b);
  const max = widthMode === MeasureMode.Undefined ? Infinity : width;
  const t = wrap(segments(b, color, undefined, f, []), max, size);
  const lines = clampLines(t.lines, b.props.numberOfLines, max, size).length;
  const w = widthMode === MeasureMode.Exactly ? width : Math.min(t.width, max);
  let h = lines * lineHeight(size, f);
  if (heightMode === MeasureMode.Exactly) h = height;
  else if (heightMode === MeasureMode.AtMost) h = Math.min(h, height);
  return [w, h];
}

/**
 * Reads where layout put `b` and what is inside it (x, y: its parent's
 * screen position), and wraps text whose width or content changed. Returns
 * whether anything there moved or changed (and leaves that in `pending` for
 * diff). It looks inside a box only if layout laid it out again (it never
 * lays out what is inside a box it didn't), it moved, or something inside
 * changed.
 */
function readLayout(
  b: Box,
  x: number,
  y: number,
  color: number,
  size: number,
  f: number,
): boolean {
  const s = b.style;
  color = s.color ?? color;
  size = s.fontSize ?? size;
  f = fontOf(s, f);
  let relaid = false;
  if (b.node !== null) {
    const r = result(b.node);
    if (r !== undefined) {
      relaid = true;
      const rel = b.rel;
      if (rel.x !== r[0] || rel.y !== r[1] || rel.w !== r[2] || rel.h !== r[3])
        b.rel = { x: r[0], y: r[1], w: r[2], h: r[3] };
    }
  }
  const rel = b.rel;
  const r = b.rect;
  const nx = x + rel.x + (b.nudged !== null ? b.nudged.x : 0);
  const ny = y + rel.y + (b.nudged !== null ? b.nudged.y : 0);
  const moved = r.x !== nx || r.y !== ny || r.w !== rel.w || r.h !== rel.h;
  if (moved) b.rect = { x: nx, y: ny, w: rel.w, h: rel.h };
  let changed =
    moved ||
    b.dirty ||
    b.recompose ||
    (b.props.onLayout !== undefined && b.reported !== b.rel);
  const look = relaid || moved || b.subtreeDirty;
  b.subtreeDirty = false;
  if (b.kind === "text") {
    const ins = inset(s);
    const inner = Math.max(0, b.rect.w - ins.left - ins.right);
    if (b.dirty || inner !== b.wrapped || size !== b.fontSize || f !== b.font) {
      const segs = segments(b, color, undefined, f, []);
      b.lines = clampLines(
        wrap(segs, inner, size).lines,
        b.props.numberOfLines,
        inner,
        size,
      );
      b.wrapped = inner;
      b.fontSize = size;
      b.font = f;
      b.rtl = isRtl(segs.map((seg) => seg.text).join(""));
    }
    b.pending = changed;
    return changed;
  }
  if (look)
    for (const k of b.children)
      if (
        k.kind !== "raw" &&
        !k.hidden &&
        readLayout(k, b.rect.x, b.rect.y, color, size, f)
      )
        changed = true;
  b.pending = changed;
  return changed;
}

// ---- Painting ----

/** onLayout calls for the boxes the commit moved, made once it is over. */
let layouts: (() => void)[] = [];

/** The boxes with surfaces (of every root: each layer knows its own). */
const layers = new Set<Box>();

/** The root drawFrame is drawing. */
let framing: Container = null as unknown as Container;

/** `r` relative to the top left of layer L. */
function local(r: Rect, L: Layer): Rect {
  return { x: r.x - L.bounds.x, y: r.y - L.bounds.y, w: r.w, h: r.h };
}

/**
 * Damages what moved or changed since the last frame (in the layer L it is
 * in, or on the screen) and records where everything is now. Skips what
 * readLayout found unchanged, unless `all` (a new surface: everything in it
 * is drawn anew).
 */
function diff(b: Box, L: Layer | null, all = false): void {
  if (!b.pending && !all) return;
  b.pending = false;
  const sh = b.style.shadow ?? 0;
  reportLayout(b);
  if (L === null && b.props.layer) {
    diffLayer(b, sh);
    return;
  }
  const r = L === null ? b.rect : local(b.rect, L);
  const list = L === null ? framing.damaged : L.damaged;
  if (b.dirty || !sameRect(b.drawn, r) || sh !== b.drawnShadow) {
    if (b.drawn !== null) damage(withShadow(b.drawn, b.drawnShadow), list);
    damage(withShadow(r, sh), list);
  }
  b.drawn = r;
  b.drawnShadow = sh;
  b.dirty = false;
  b.recompose = false;
  for (const k of b.children)
    if (k.kind !== "raw" && !k.hidden) diff(k, L, all);
}

/** onLayout hears of b's place, if it's another. */
function reportLayout(b: Box): void {
  const onLayout = b.props.onLayout;
  if (onLayout === undefined || sameRect(b.reported, b.rel)) return;
  const r = b.rel;
  b.reported = r;
  layouts.push(() => onLayout(r));
}

/** How opaque b's layer is composited, 0 to 255. */
function opacityOf(b: Box): number {
  const o = b.posed?.opacity ?? b.style.opacity;
  return o === undefined ? 255 : Math.round(Math.min(1, Math.max(0, o)) * 255);
}

/**
 * diff for a box with a surface: moving it damages the screen, not what is
 * inside it. For a compositor nothing of the screen is damaged, and `within`
 * is what the boxes around it let show (null: all of it).
 */
function diffLayer(b: Box, sh: number, within: Rect | null = null): void {
  const composited = isComposited(framing);
  let bounds = withShadow(b.rect, sh);
  if (within !== null) bounds = intersect(bounds, within);
  if (!composited && (!sameRect(b.drawn, b.rect) || sh !== b.drawnShadow)) {
    if (b.drawn !== null)
      damage(withShadow(b.drawn, b.drawnShadow), framing.damaged);
    damage(bounds, framing.damaged);
  }
  let L = b.layer;
  const fresh =
    L === null ||
    L.bounds.w !== bounds.w ||
    L.bounds.h !== bounds.h ||
    // Cut elsewhere by what's around it: its pixels are others'.
    (composited &&
      b.drawn !== null &&
      (L.bounds.x - b.drawn.x !== bounds.x - b.rect.x ||
        L.bounds.y - b.drawn.y !== bounds.y - b.rect.y));
  if (L === null || fresh) {
    // A new surface (or one of a new size): everything in it is painted anew.
    // The old surface stays if the new bounds fit and it isn't much too big:
    // compositing clips to the bounds, so the rest of it never shows. Focus
    // changes resize a window's shadow, and so its bounds, every time.
    const s = L === null ? null : L.surface;
    const fits =
      s !== null &&
      s.width >= bounds.w &&
      s.height >= bounds.h &&
      s.width * s.height <= 1.5 * bounds.w * bounds.h;
    if (L === null || !fits) {
      dropLayer(b);
      L = {
        surface: newSurface(bounds.w, bounds.h),
        bounds,
        damaged: [],
        owner: framing,
        shown: [],
        opacity: 255,
        glass: null,
        core: null,
        need: bounds,
      };
      b.layer = L;
      layers.add(b);
    } else L.damaged = [];
    if (b.role === ALONE) b.drawn = null;
    else forget(b);
  }
  L.bounds = bounds;
  const opacity = opacityOf(b);
  const glass = b.style.glass ?? null;
  if (opacity < 255 || glass !== null) translucent = true;
  if (
    !composited &&
    (opacity !== L.opacity || (glass !== L.glass && !sameValue(glass, L.glass)))
  )
    damage(bounds, framing.damaged);
  L.opacity = opacity;
  L.glass = glass;
  if (glass !== null) {
    const core = coreOf(b, b.rect);
    L.core = core === null ? null : local(core, L);
  }
  // Its own background, border and shadow are in the surface too.
  if (b.dirty || b.drawn === null)
    damage({ x: 0, y: 0, w: bounds.w, h: bounds.h }, L.damaged);
  b.drawn = b.rect;
  b.drawnShadow = sh;
  b.dirty = false;
  b.recompose = false;
  if (b.role === ALONE) return;
  for (const k of b.children)
    if (k.kind !== "raw" && !k.hidden) diff(k, L, fresh);
}

/** Repaints what is damaged in b's surface, and damages where that is on the screen. */
function paintLayer(b: Box): void {
  const L = b.layer;
  if (L === null || !L.damaged.length) return;
  const { x, y } = L.bounds;
  target(L.surface, x, y);
  const color = b.parent === null ? DEFAULT_COLOR : inherited(b.parent).color;
  for (const d of L.damaged) {
    const a = intersect({ x: d.x + x, y: d.y + y, w: d.w, h: d.h }, L.bounds);
    if (a.w === 0 || a.h === 0) continue;
    clip(a.x, a.y, a.w, a.h);
    paintInto(b, a, color);
    damage(a, listing ? L.shown : L.owner.damaged);
  }
  L.damaged = [];
  target();
}

/** Whether what paintLayer repaints is kept by layer (Layer.shown), not as the screen's damage. */
let listing = false;

/** Paints what's in b's layer anew in `a`, into the target, which is clipped to that. */
function paintInto(b: Box, a: Rect, color: number): void {
  if (b.role === ALONE) {
    clear(a.x, a.y, a.w, a.h);
    paintSelf(b, a, color);
    return;
  }
  if (!hides(b, a)) clear(a.x, a.y, a.w, a.h);
  paint(b, a, color, true);
}

/** Draws b and its shadow without what's in it. */
function paintSelf(b: Box, area: Rect, color: number): void {
  const s = b.style;
  if (s.shadow) paintShadow(b.rect, s.shadow, radiusOf(s), area, s.shadowLook);
  const a = intersect(area, b.rect);
  if (a.w === 0 || a.h === 0) return;
  clip(a.x, a.y, a.w, a.h);
  paintOwn(b, a, s.color ?? color);
}

let squareCorners = false;

/**
 * Draws every corner square, whatever borderRadius says (for looks without
 * rounding), and repaints the screen.
 */
export function setSquareCorners(on: boolean): void {
  if (on === squareCorners) return;
  squareCorners = on;
  for (const c of containers) damage(c.root.rect, c.damaged);
  for (const b of layers)
    if (b.layer !== null)
      damage(
        { x: 0, y: 0, w: b.layer.bounds.w, h: b.layer.bounds.h },
        b.layer.damaged,
      );
}

/** The radius of s's roundest corner. */
const radiusOf = (s: Style): number => {
  const r = s.borderRadius;
  if (squareCorners || r === undefined) return 0;
  return typeof r === "number" ? r : Math.max(r[0], r[1], r[2], r[3]);
};

const SQUARE: Radii = [0, 0, 0, 0];

/** The radii of s's corners. */
function radiiOf(s: Style): Radii {
  const r = s.borderRadius;
  if (squareCorners || r === undefined) return SQUARE;
  return typeof r === "number" ? [r, r, r, r] : r;
}

/** An area with fewer pixels than this is drawn sooner than it's found what's hidden there. */
const HIDEABLE = 4096;

/**
 * Whether nothing below b shows in `a`: b, or something in it, has an opaque
 * background all over it. (What else is drawn on that leaves it opaque.) No
 * is always a safe answer: more is drawn than has to be.
 */
function hides(b: Box, a: Rect): boolean {
  if (a.w * a.h < HIDEABLE) return false;
  if (underLayers && b.role !== SCREEN) return false;
  // (Only in the memory's compositing: painting into it, no is as good.)
  if (b.layer !== null && b.layer.opacity < 255) return false;
  const r = b.rect;
  const s = b.style;
  const edge = edgeOf(s);
  if (
    a.x < r.x + edge ||
    a.y < r.y + edge ||
    a.x + a.w > r.x + r.w - edge ||
    a.y + a.h > r.y + r.h - edge
  )
    return false;
  if (isOpaque(s)) return true;
  return b.kind !== "text" && visible(b).some((k) => hides(k, a));
}

/** How far into a box what's under it may show at its edges: its corners may be round, and what's under a frame's edge shows through it, or through a translucent border. */
const edgeOf = (s: Style): number =>
  Math.max(
    radiusOf(s),
    s.frame?.size ?? 0,
    s.borderAlpha === undefined ? 0 : borderOf(s),
  );

/** Whether s's background is opaque (inside edgeOf). */
const isOpaque = (s: Style): boolean =>
  s.backgroundColor !== undefined &&
  s.backgroundGradient === undefined &&
  s.dither === undefined &&
  s.gradient === undefined &&
  (s.backgroundAlpha === undefined || s.backgroundAlpha >= 255);

/** The biggest rectangle in `a` that b, or a box in it, has an opaque background all over; null: there's none. */
function coreOf(b: Box, a: Rect): Rect | null {
  const s = b.style;
  const edge = edgeOf(s);
  const r = b.rect;
  const seen = intersect(a, r);
  if (seen.w === 0 || seen.h === 0) return null;
  if (isOpaque(s)) {
    const core = intersect(a, {
      x: r.x + edge,
      y: r.y + edge,
      w: r.w - 2 * edge,
      h: r.h - 2 * edge,
    });
    return core.w === 0 || core.h === 0 ? null : core;
  }
  // (What a frame's edge is drawn over isn't opaque there.)
  const inside =
    s.frame === undefined
      ? seen
      : intersect(seen, {
          x: r.x + edge,
          y: r.y + edge,
          w: r.w - 2 * edge,
          h: r.h - 2 * edge,
        });
  let best: Rect | null = null;
  if (b.kind === "view")
    for (const k of b.children) {
      if (k.kind === "raw" || k.hidden) continue;
      const c = coreOf(k, inside);
      if (c !== null && (best === null || c.w * c.h > best.w * best.h))
        best = c;
    }
  return best;
}

/**
 * Draws `b` and what is inside it, clipped to `area` (and to `b`). A box with
 * a surface is composited from it, unless `direct` (painting into the
 * surface, or verifying).
 */
function paint(b: Box, area: Rect, color: number, direct: boolean): void {
  if (underLayers && b.role !== SCREEN) return;
  if (b.layer !== null && !direct) {
    const L = b.layer;
    let a = intersect(area, L.bounds);
    if (glassy) a = intersect(a, L.need);
    if (a.w === 0 || a.h === 0) return;
    if (L.glass !== null && L.opacity > 0) {
      const at = glassAreas(b, L, a);
      const r = b.rect;
      const { w, h } = L.owner.root.rect;
      if (at.length) backdrop(L.glass, r.x, r.y, r.w, r.h, L.opacity, at, w, h);
    }
    clip(a.x, a.y, a.w, a.h);
    compose(L.surface, L.bounds.x, L.bounds.y, L.opacity);
    return;
  }
  const r = b.rect;
  const s = b.style;
  const radius = radiusOf(s);
  if (s.shadow) {
    paintShadow(r, s.shadow, radius, area, s.shadowLook);
    // Through glass its own shadow would show.
    if (s.glass !== undefined && b.layer !== null)
      cutOut(r.x, r.y, r.w, r.h, radiiOf(s));
  }
  const a = intersect(area, r);
  if (a.w === 0 || a.h === 0) return;
  color = s.color ?? color;
  clip(a.x, a.y, a.w, a.h);
  if (s.frame) frameSave(s.frame, r.x, r.y, r.w, r.h);
  // What's below the topmost box in it that hides the rest isn't drawn: of a
  // window that shows a frame, that's all but the window.
  const kids = b.kind === "text" ? [] : visible(b);
  let first = kids.length - 1;
  while (first >= 0 && !hides(kids[first], a)) first--;
  if (first < 0) paintOwn(b, a, color);
  if (b.kind === "text") return;
  for (let i = Math.max(0, first); i < kids.length; i++)
    paint(kids[i], a, color, direct);
  if (s.frame) {
    clip(a.x, a.y, a.w, a.h);
    frameApply(s.frame, r.x, r.y, r.w, r.h);
  }
}

/** Draws what b is itself, without what's in it, in `a` (which is within it, and the clip). */
function paintOwn(b: Box, a: Rect, color: number): void {
  const r = b.rect;
  const s = b.style;
  const radius = radiusOf(s);
  if (b.soft) paintSoft(r, s, color);
  else if (s.backgroundGradient)
    gradient(
      r.x,
      r.y,
      r.w,
      r.h,
      s.backgroundGradient[0],
      s.backgroundGradient[1],
      radius,
    );
  else if (s.dither) dither(r.x, r.y, r.w, r.h, s.dither[0], s.dither[1]);
  else if (radius)
    roundRect(
      r.x,
      r.y,
      r.w,
      r.h,
      radius,
      s.backgroundColor,
      s.borderWidth ?? 0,
      s.borderColor ?? color,
    );
  else if (s.backgroundColor !== undefined) {
    if (s.backgroundAlpha !== undefined && s.backgroundAlpha < 255)
      wash(r.x, r.y, r.w, r.h, s.backgroundColor, s.backgroundAlpha);
    else fill(r.x, r.y, r.w, r.h, s.backgroundColor);
  }
  if (s.invertDots) invertDots(r.x, r.y, r.w, r.h, isComposited(framing));
  if (s.borderWidth && !radius && !b.soft)
    frame(r.x, r.y, r.w, r.h, s.borderWidth, s.borderColor ?? color);
  if (s.bevel) paintBevel(r, s.bevel);
  const img = b.props.image;
  if (img !== undefined)
    image(
      img,
      r.x,
      r.y,
      r.w,
      r.h,
      b.props.imageScale ?? 1,
      b.props.imageTile ?? false,
    );
  if (s.icon !== undefined) {
    const side = Math.min(r.w, r.h);
    icon(
      s.icon,
      r.x + Math.floor((r.w - side) / 2),
      r.y + Math.floor((r.h - side) / 2),
      side,
      s.iconSelect,
    );
  }
  if (b.kind === "text") {
    const ins = inset(s);
    // Text stays inside the padding.
    const inner = intersect(a, {
      x: r.x + ins.left,
      y: r.y + ins.top,
      w: r.w - ins.left - ins.right,
      h: r.h - ins.top - ins.bottom,
    });
    if (inner.w === 0 || inner.h === 0) return;
    const lh = lineHeight(b.fontSize, b.font);
    // The letters' clouds are under all of them, and go into the padding.
    if (s.textGlow !== undefined) paintClouds(b, s.textGlow, ins, lh);
    if (s.textGlow !== undefined || s.textAlpha !== undefined)
      translucent = true;
    clip(inner.x, inner.y, inner.w, inner.h);
    b.lines.forEach((line, i) => {
      const y = r.y + ins.top + i * lh;
      if (y >= inner.y + inner.h || y + lh <= inner.y || !line.length) return;
      const parts: unknown[] = [];
      for (const seg of line) parts.push(seg.text, seg.fg, seg.bg, seg.font);
      textLine(
        r.x + ins.left,
        y,
        r.w - ins.left - ins.right,
        parts,
        b.fontSize,
        b.font,
        b.rtl,
        s.textAlpha,
      );
    });
  }
}

/** Draws the clouds behind the letters of b, a <Text>. */
function paintClouds(
  b: Box,
  cloud: { color: number; alpha: number; radius: number },
  ins: Edges,
  lh: number,
): void {
  const r = b.rect;
  b.lines.forEach((line, i) => {
    if (!line.length) return;
    const parts: unknown[] = [];
    for (const seg of line) parts.push(seg.text, seg.fg, seg.bg, seg.font);
    textGlow(
      r.x + ins.left,
      r.y + ins.top + i * lh,
      r.w - ins.left - ins.right,
      parts,
      b.fontSize,
      b.font,
      b.rtl,
      cloud.color,
      cloud.alpha,
      cloud.radius,
    );
  });
}

/** Whether a style has something the plain shapes can't draw. */
function isSoft(s: Style): boolean {
  return (
    s.gradient !== undefined ||
    s.glow !== undefined ||
    s.innerBorder !== undefined ||
    s.borderAlpha !== undefined ||
    typeof s.borderRadius === "object" ||
    (s.backgroundAlpha !== undefined &&
      s.backgroundAlpha < 255 &&
      s.borderRadius !== undefined &&
      s.borderRadius !== 0)
  );
}

/** Draws a box's background and border as glass has them: what's under them shows through, each corner is as round as it says, and there's light in it. */
function paintSoft(r: Rect, s: Style, color: number): void {
  translucent = true;
  const radii = radiiOf(s);
  const t = s.borderWidth ?? 0;
  let background: number | readonly GradientStop[] = 0;
  if (s.gradient !== undefined) background = s.gradient;
  else if (s.backgroundGradient !== undefined) {
    const alpha = s.backgroundAlpha ?? 255;
    background = [
      { at: 0, color: s.backgroundGradient[0], alpha },
      { at: 1, color: s.backgroundGradient[1], alpha },
    ];
  } else if (s.dither !== undefined)
    dither(r.x, r.y, r.w, r.h, s.dither[0], s.dither[1]);
  else if (s.backgroundColor !== undefined)
    background = premultiplied(s.backgroundColor, s.backgroundAlpha ?? 255);
  const line =
    t > 0 ? premultiplied(s.borderColor ?? color, s.borderAlpha ?? 255) : 0;
  const lit = s.innerBorder;
  const inner = lit === undefined ? 0 : premultiplied(lit.color, lit.alpha);
  panel(r.x, r.y, r.w, r.h, radii, background, t, line, inner);
  const g = s.glow;
  if (g !== undefined)
    glow(
      r.x,
      r.y,
      r.w,
      r.h,
      radii,
      t,
      r.x + (g.x ?? r.w / 2),
      r.y + (g.y ?? r.h),
      g.radius * Math.max(1, r.w / Math.max(1, r.h)),
      g.radius,
      g.color,
      g.alpha,
      g.flat,
    );
}

/** A soft shadow, which reaches `reach` pixels at most, under `r` (whose corners have radius `radius`). */
function paintShadow(
  r: Rect,
  reach: number,
  radius: number,
  area: Rect,
  look: Style["shadowLook"],
): void {
  const outer = intersect(area, withShadow(r, reach));
  if (outer.w === 0 || outer.h === 0) return;
  clip(outer.x, outer.y, outer.w, outer.h);
  if (look === undefined) shadow(r.x, r.y, r.w, r.h, radius, reach, 2, 130);
  else {
    // (Its corners are round where it shows beside the box, for shadow()
    // leaves out what's inside of them.)
    const { depth, x = 0, y, alpha } = look;
    const round = Math.max(radius, x, y);
    shadow(r.x + x, r.y, r.w, r.h, round, depth, y, alpha);
  }
}

// ---- Glass, composited in memory ----

/** The screen being composited has layers with glass. */
let glassy = false;

/** The parts of b's glass in `a` that show: all of its box, but for what's opaque in it (Layer.core). */
function glassAreas(b: Box, L: Layer, a: Rect): GlassArea[] {
  const r = intersect(a, b.rect);
  if (r.w === 0 || r.h === 0) return [];
  const x1 = r.x + r.w;
  const y1 = r.y + r.h;
  const core = L.core;
  if (core !== null) {
    const k = intersect(r, {
      x: core.x + L.bounds.x,
      y: core.y + L.bounds.y,
      w: core.w,
      h: core.h,
    });
    if (k.w > 0 && k.h > 0) {
      const kx1 = k.x + k.w;
      const ky1 = k.y + k.h;
      return [
        { x0: r.x, y0: r.y, x1, y1: k.y },
        { x0: r.x, y0: k.y, x1: k.x, y1: ky1 },
        { x0: kx1, y0: k.y, x1, y1: ky1 },
        { x0: r.x, y0: ky1, x1, y1 },
      ].filter((p) => p.x0 < p.x1 && p.y0 < p.y1);
    }
  }
  return [{ x0: r.x, y0: r.y, x1, y1 }];
}

/** `r` with n pixels more on each side. */
const grown = (r: Rect, n: number): Rect => ({
  x: r.x - n,
  y: r.y - n,
  w: r.w + 2 * n,
  h: r.h + 2 * n,
});

const rectOf = (a: GlassArea): Rect => ({
  x: a.x0,
  y: a.y0,
  w: a.x1 - a.x0,
  h: a.y1 - a.y0,
});

/** The layers in b, a box that isn't in one, the lowest first. */
function layersIn(b: Box, out: Box[]): Box[] {
  if (b.layer !== null) out.push(b);
  else if (b.kind === "view") for (const k of visible(b)) layersIn(k, out);
  return out;
}

/**
 * Adds to what's damaged of c's screen what its layers changed there
 * (Layer.shown), and what those changes change of the glass over them, as
 * far as it's blurred. (What isn't in a layer counts as under them all.)
 */
function spreadDamage(c: Container): void {
  const list = c.damaged;
  for (const b of c.order) {
    const L = b.layer!;
    if (L.glass !== null && L.opacity > 0) {
      const reach = glassReach(L.glass);
      for (const area of glassAreas(b, L, c.root.rect).map(rectOf))
        for (const d of list.slice())
          damage(intersect(grown(d, reach), area), list);
    }
    for (const d of L.shown) damage(d, list);
    L.shown = [];
  }
}

/** Something was drawn that lets what's under it through, or a layer was: verify paints as frames do then, as drawing straight onto the screen comes out too differently rounded. */
let translucent = false;

/** What's drawn aside: pixels for the biggest part of the screen that was. */
let aside = new Uint32Array(0);

/**
 * Repaints `a` of c's screen, which has glass: what the glass blurs from
 * around `a` has to be there without what's over it, so it's painted too,
 * but aside, and only `a` is copied from there.
 */
function paintGlassy(c: Container, a: Rect): void {
  const root = c.root;
  let need = a;
  for (let i = c.order.length - 1; i >= 0; i--) {
    const b = c.order[i];
    const L = b.layer!;
    L.need = need;
    if (L.glass === null || L.opacity === 0) continue;
    const reach = glassReach(L.glass);
    for (const area of glassAreas(b, L, need))
      need = union(need, intersect(grown(rectOf(area), reach), root.rect));
  }
  if (sameRect(need, a)) {
    paint(root, a, DEFAULT_COLOR, false);
    return;
  }
  if (aside.length < need.w * need.h) aside = new Uint32Array(need.w * need.h);
  const s = { pixels: aside, width: need.w, height: need.h };
  target(s, need.x, need.y);
  paint(root, need, DEFAULT_COLOR, false);
  target();
  copyFrom(s, need.x, need.y, a.x, a.y, a.w, a.h);
}

/** Composites everything in c's tree anew, each layer painted whole into a surface that's new: what the frames before should have come to. */
function paintWhole(c: Container): void {
  if (!glassy) c.order = layersIn(c.root, []);
  const kept = c.order.map((b) => b.layer!.surface);
  for (const b of c.order) {
    const L = b.layer!;
    L.surface = paintedAnew(b, L);
    L.need = c.root.rect;
  }
  paint(c.root, c.root.rect, DEFAULT_COLOR, false);
  c.order.forEach((b, i) => (b.layer!.surface = kept[i]));
}

/** What b's layer L should have in it. */
function paintedAnew(b: Box, L: Layer): Surface {
  const s = newSurface(L.bounds.w, L.bounds.h);
  const { x, y, w, h } = L.bounds;
  target(s, x, y);
  clip(x, y, w, h);
  paintInto(
    b,
    L.bounds,
    b.parent === null ? DEFAULT_COLOR : inherited(b.parent).color,
  );
  target();
  return s;
}

// ---- The scene, for a compositor ----

let compositor: Compositor | null = null;
const compositorListeners = new Set<() => void>();

/** Whether the framebuffer's screen is shown by a compositor, which can move, fade and turn layers. */
export function hasCompositor(): boolean {
  return compositor !== null;
}

/** Calls `f` whenever hasCompositor changes its answer, until what it returns is called. */
export function onCompositor(f: () => void): () => void {
  compositorListeners.add(f);
  return () => compositorListeners.delete(f);
}

/** Whether c's screen is the compositor's. */
function isComposited(c: Container): boolean {
  return compositor !== null && isFramebuffer(c.screen);
}

/**
 * Has `c` show the framebuffer's root from the next frame on; null: it's
 * composited in memory again. The one before is told to let go (release).
 */
export function setCompositor(c: Compositor | null): void {
  const before = compositor;
  if (before === c) return;
  compositor = c;
  if (before !== null) before.release();
  // (Letting go may have set another.)
  if (compositor !== c) return;
  for (const k of containers) if (isFramebuffer(k.screen)) drawAnew(k);
  if ((before === null) !== (c === null))
    for (const f of [...compositorListeners]) f();
}

/** Has everything on c's screen drawn anew at the next frame, whoever composites it. */
function drawAnew(c: Container): void {
  const reset = (b: Box): void => {
    dropLayer(b);
    b.role = SCREEN;
    b.drawn = null;
    for (const k of b.children) if (k.kind !== "raw") reset(k);
  };
  reset(c.root);
  c.anew = true;
  c.scene = null;
  c.order = [];
  c.damaged = [{ ...c.root.rect }];
  requestFrame(c);
}

/** What's painted is only what's under every layer: the screen's own pixels, for a compositor. */
let underLayers = false;

/** Whether there's a layer in b (which isn't one). */
function holdsLayer(b: Box): boolean {
  return (
    b.kind === "view" &&
    b.children.some(
      (k) =>
        k.kind !== "raw" && !k.hidden && (!!k.props.layer || holdsLayer(k)),
    )
  );
}

/** Whether b draws anything itself. */
function drawsItself(b: Box): boolean {
  const s = b.style;
  return (
    b.soft ||
    s.backgroundColor !== undefined ||
    s.backgroundGradient !== undefined ||
    s.dither !== undefined ||
    !!s.borderWidth ||
    s.bevel !== undefined ||
    s.invertDots === true ||
    s.icon !== undefined ||
    !!s.shadow ||
    b.props.image !== undefined
  );
}

/**
 * Gives b and what's in it the layers they're painted into for a
 * compositor, in the order they're drawn (`above`: one was before b), and
 * diffs them. `within` is what the boxes around b let show, null if that's
 * the whole screen. Whether there's a layer before what comes after b.
 */
function arrange(b: Box, above: boolean, within: Rect | null): boolean {
  const c = framing;
  const role =
    b.props.layer || (above && !holdsLayer(b))
      ? LAYER
      : above && drawsItself(b)
        ? ALONE
        : SCREEN;
  let look = b.pending || c.anew || b.drawn === null;
  if (role !== b.role) {
    // What it drew where it was goes from there.
    undraw(b, c.damaged);
    b.role = role;
    look = true;
  }
  if (role === LAYER) {
    if (look || b.layer === null) {
      b.pending = false;
      reportLayout(b);
      diffLayer(b, b.style.shadow ?? 0, within);
    }
    if (b.layer!.bounds.w > 0 && b.layer!.bounds.h > 0) c.order.push(b);
    return true;
  }
  const sh = b.style.shadow ?? 0;
  if (look || (role === ALONE && b.layer === null)) {
    b.pending = false;
    reportLayout(b);
    if (role === ALONE) diffLayer(b, sh, within);
    else {
      if (b.dirty || !sameRect(b.drawn, b.rect) || sh !== b.drawnShadow) {
        if (b.drawn !== null)
          damage(withShadow(b.drawn, b.drawnShadow), c.damaged);
        damage(withShadow(b.rect, sh), c.damaged);
      }
      b.drawn = b.rect;
      b.drawnShadow = sh;
      b.dirty = false;
      b.recompose = false;
    }
  }
  if (role === ALONE) {
    if (b.layer!.bounds.w > 0 && b.layer!.bounds.h > 0) c.order.push(b);
  }
  if (b.kind === "text") return above;
  const inside = intersect(b.rect, c.root.rect);
  if (!sameRect(inside, c.root.rect))
    within = within === null ? b.rect : intersect(within, b.rect);
  for (const k of visible(b)) above = arrange(k, above, within);
  return above;
}

/** The scene c's tree makes: the screen's own pixels, and the layers over them. */
function sceneOf(c: Container): Scene {
  const { width, height, pixels } = c.screen;
  const whole = { x: 0, y: 0, w: width, h: height };
  const out: SceneLayer[] = [
    {
      key: c,
      surface: { pixels, width, height },
      rect: whole,
      box: whole,
      damage: c.damaged.map((d) => intersect(d, whole)),
      opaque: true,
      glass: null,
      opacity: 1,
      motion: null,
    },
  ];
  for (const b of c.order) {
    const L = b.layer!;
    const r = b.rect;
    out.push({
      key: b,
      surface: L.surface,
      rect: L.bounds,
      box: intersect(r, L.bounds),
      // (After invalidate() a compositor may know nothing of its layers.)
      damage:
        c.scene === null
          ? [{ x: 0, y: 0, w: L.bounds.w, h: L.bounds.h }]
          : L.shown.map((d) => local(d, L)),
      opaque: false,
      glass: L.glass,
      opacity: L.opacity / 255,
      motion: (b.posed?.motion ?? b.style.motion) || null,
    });
    L.shown = [];
  }
  return { width, height, layers: out };
}

/** Whether `b` looks as `a` did. */
function sameScene(a: Scene, b: Scene): boolean {
  if (
    a.width !== b.width ||
    a.height !== b.height ||
    a.layers.length !== b.layers.length
  )
    return false;
  return b.layers.every((l, i) => {
    const was = a.layers[i];
    return (
      l.damage.length === 0 &&
      l.key === was.key &&
      l.surface.pixels === was.surface.pixels &&
      sameRect(l.rect, was.rect) &&
      sameRect(l.box, was.box) &&
      l.opacity === was.opacity &&
      sameValue(l.glass, was.glass) &&
      sameValue(l.motion, was.motion)
    );
  });
}

/** What a compositor's frame left stale: a layer's pixels (relative to it), or the screen's, that aren't what painting them anew gives. */
function checkScene(c: Container, report: (p: Problem) => void): void {
  for (const b of c.order) {
    const L = b.layer!;
    const now = L.surface;
    const s = paintedAnew(b, L);
    let pixels = 0;
    let r: Rect | null = null;
    for (let y = 0; y < s.height; y++)
      for (let x = 0; x < s.width; x++)
        if (s.pixels[y * s.width + x] !== now.pixels[y * now.width + x]) {
          pixels++;
          const at = { x: L.bounds.x + x, y: L.bounds.y + y, w: 1, h: 1 };
          r = r === null ? at : union(r, at);
        }
    if (r !== null) report({ kind: "stale", ...r, pixels, frame: c.frames });
  }
  snapshot();
  underLayers = true;
  paint(c.root, c.root.rect, DEFAULT_COLOR, false);
  underLayers = false;
  clip();
  const stale = compare();
  if (stale !== undefined) report({ kind: "stale", ...stale, frame: c.frames });
}

/** How a layer is shown for now, instead of as its style says. */
export type Pose = { opacity?: number; motion?: Motion };

/**
 * Has a box with the `layer` prop shown so from the next frame on, without
 * rendering, laying out or repainting anything: for animating it. What isn't
 * given is its style's; null: all of it is again. `box` is what a ref to it
 * gets.
 */
export function pose(box: unknown, p: Pose | null): void {
  const b = box as Box;
  if (b.posed === p || sameValue(b.posed, p)) return;
  b.posed = p;
  b.recompose = true;
  markUp(b);
  const c = containerOf(b);
  if (c !== null) requestFrame(c);
}

/** Boxes already reported as sticking out (verify reports each once). */
const overflowing = new WeakSet<Box>();

/** Reports the boxes in the flex flow that stick out of their parent's content box. */
function checkOverflow(
  b: Box,
  where: string,
  frame: number,
  report: (p: Problem) => void,
): void {
  if (b.kind !== "view") return;
  if (b.props.testID !== undefined) where = b.props.testID;
  const r = b.rect;
  const ins = inset(b.style);
  const cx = r.x + ins.left;
  const cy = r.y + ins.top;
  const cx1 = r.x + r.w - ins.right;
  const cy1 = r.y + r.h - ins.bottom;
  for (const k of visible(b)) {
    const kr = k.rect;
    if (!isAbsolute(k) && !overflowing.has(k)) {
      const out = {
        left: Math.max(0, cx - kr.x),
        top: Math.max(0, cy - kr.y),
        right: Math.max(0, kr.x + kr.w - cx1),
        bottom: Math.max(0, kr.y + kr.h - cy1),
      };
      // Layout rounds a text box's fractional size up (so its text doesn't wrap
      // early), after snapping its parent's edges to pixels: a shrunk one
      // can stick out by up to 2 pixels.
      const slack = k.kind === "text" ? 2 : 0;
      if (
        out.left > slack ||
        out.top > slack ||
        out.right > slack ||
        out.bottom > slack
      ) {
        overflowing.add(k);
        report({ kind: "overflow", frame, where, box: kr, ...out });
      }
    }
    checkOverflow(k, where, frame, report);
  }
}

/**
 * After a commit: focus moves, and a frame is scheduled to show it, on the
 * root and on the screen portals whose part of the tree the commit changed.
 */
function commit(c: Container): void {
  for (const k of containers) {
    if (
      k !== c &&
      (!k.portal ||
        (!k.root.subtreeDirty &&
          !k.damaged.length &&
          (pendingFocus === null || !attached(pendingFocus, k.root))))
    )
      continue;
    const root = k.root;
    // Focus moves once the boxes are in the tree (focusFor looks inside them).
    if (pendingFocus !== null && attached(pendingFocus, root)) {
      if (mayFocus(pendingFocus)) k.focused = focusFor(pendingFocus);
      pendingFocus = null;
    }
    if (k.focused !== null && !attached(k.focused, root)) k.focused = null;
    updateCursor(k);
    requestFrame(k);
  }
  pendingFocus = null;
}

function requestFrame(c: Container): void {
  if (c.scheduled) return;
  c.scheduled = true;
  setTimeout(
    () => drawFrame(c),
    Math.max(0, c.lastFrame + frameTime() - performance.now()),
  );
}

/**
 * Shows a box (and what is inside it) moved by (dx, dy) from where layout
 * puts it, at the next frame, without rendering or laying anything out: for
 * following the pointer (a window being dragged; one with a surface moves
 * without a repaint). `box` is what a ref to a <View> or <Text> gets;
 * nudge(box, 0, 0) puts it back.
 */
export function nudge(box: unknown, dx: number, dy: number): void {
  const b = box as Box;
  const now = b.nudged;
  if ((now !== null ? now.x : 0) === dx && (now !== null ? now.y : 0) === dy)
    return;
  b.nudged = dx || dy ? { x: dx, y: dy } : null;
  markUp(b);
  const c = containerOf(b);
  if (c !== null) requestFrame(c);
}

/**
 * What a box's image shows changed: repaints the box, or the part of it at
 * (x, y), w x h from its top left, at the next frame, without rendering.
 */
export function redraw(
  box: unknown,
  x?: number,
  y?: number,
  w?: number,
  h?: number,
): void {
  const b = box as Box;
  const at = b.drawn;
  if (at === null) return;
  const r =
    x === undefined
      ? at
      : intersect(at, {
          x: at.x + Math.floor(x),
          y: at.y + Math.floor(y as number),
          w: Math.ceil(w as number) + 1,
          h: Math.ceil(h as number) + 1,
        });
  if (b.layer !== null) damage(local(r, b.layer), b.layer.damaged);
  else damage(r, damageListOf(b));
  const c = containerOf(b);
  if (c !== null) requestFrame(c);
}

/** Lays out what the commits since the last frame changed, and repaints it. */
function drawFrame(c: Container): void {
  if (!containers.has(c)) return; // unmounted
  withScreen(c, () => drawOn(c));
}

function drawOn(c: Container): void {
  framing = c;
  const start = performance.now();
  c.scheduled = false;
  c.lastFrame = frameDue(c.lastFrame, start);
  c.frames++;
  const root = c.root;
  const t0 = clock();
  if (root.node !== null)
    calculate(
      root.node,
      c.fit !== null ? NaN : root.rect.w,
      c.fit !== null ? NaN : root.rect.h,
      measureText,
    );
  let t = span("frame: layout", t0);
  readLayout(root, 0, 0, DEFAULT_COLOR, DEFAULT_FONT_SIZE, DEFAULT_FONT);
  t = span("frame: read layout", t);
  const fit = c.fit;
  if (
    fit !== null &&
    (root.rect.w !== c.screen.width || root.rect.h !== c.screen.height)
  ) {
    const { w, h } = root.rect;
    queueMicrotask(() => fit(w, h));
  }
  const scene = isComposited(c);
  c.order = [];
  if (scene) arrange(root, false, null);
  else diff(root, null, c.anew);
  c.anew = false;
  t = span("frame: diff", t);
  // Whether some layer has glass.
  glassy = false;
  if (!scene)
    for (const b of layers)
      if (b.layer !== null && b.layer.owner === c && b.layer.glass !== null)
        glassy = true;
  if (glassy) c.order = layersIn(root, []);
  listing = scene || glassy;
  for (const b of layers)
    if (b.layer !== null && b.layer.owner === c) paintLayer(b);
  listing = false;
  t = span("frame: paint layers", t);
  if (glassy) spreadDamage(c);
  let pixels = 0;
  const rects = c.damaged.length;
  underLayers = scene;
  for (const d of c.damaged) {
    const a = intersect(d, root.rect);
    pixels += a.w * a.h;
    if (glassy) {
      if (a.w > 0 && a.h > 0) paintGlassy(c, a);
    } else paint(root, a, DEFAULT_COLOR, false);
  }
  underLayers = false;
  clip();
  if (scene) {
    const now = sceneOf(c);
    c.damaged = [];
    t = span("frame: paint screen", t);
    // The compositor has the screen: what's in the framebuffer's memory isn't shown.
    discard();
    const was = c.scene;
    c.scene = now;
    if (was === null || !sameScene(was, now)) compositor!.present(now);
  } else {
    c.damaged = [];
    t = span("frame: paint screen", t);
    present();
  }
  t = span("frame: present", t);
  span("frame", t0);
  const ms = performance.now() - start;
  if (c.verify !== undefined) {
    // Repaint everything over a copy, straight onto the screen, and compare:
    // what differs, the damage missed or compositing got wrong (blending into
    // a transparent surface rounds twice, so channels may be off by 2).
    if (scene) checkScene(c, c.verify);
    else {
      snapshot();
      if (translucent) paintWhole(c);
      else paint(root, root.rect, DEFAULT_COLOR, true);
      clip();
      const stale = compare(2);
      if (stale !== undefined)
        c.verify({ kind: "stale", ...stale, frame: c.frames });
    }
    checkOverflow(root, "screen", c.frames, c.verify);
  }
  if (c.onFrame !== undefined)
    c.onFrame({ frame: c.frames, rects, pixels, ms });
  if (layouts.length) {
    const calls = layouts;
    layouts = [];
    queueMicrotask(() => calls.forEach((f) => f()));
  }
}

/** Runs `f` with c's screen the one drawn on (and the cursor set on), then goes back to the screen before. */
function withScreen(c: Container, f: () => void): void {
  const before = currentScreen();
  if (before === c.screen) {
    f();
    return;
  }
  setScreen(c.screen);
  try {
    f();
  } finally {
    setScreen(before);
  }
}

// ---- Input ----

/** Every root render() made and hasn't unmounted, in order: the first is the one the framebuffer's input reaches. */
const containers = new Set<Container>();
let pendingFocus: Box | null = null; // an autoFocus box, focused at the end of the commit
let modifiers = { shiftKey: false, ctrlKey: false, altKey: false };

function attached(b: Box, root: Box): boolean {
  let p: Box | null = b;
  while (p !== null && p !== root) p = p.parent;
  return p === root;
}

/** The innermost box at (x, y): painted last, and inside every ancestor (they clip). */
function hit(b: Box, x: number, y: number): Box | null {
  if (b.hidden || !contains(b.rect, x, y)) return null;
  if (b.kind === "view") {
    const kids = visible(b);
    for (let i = kids.length - 1; i >= 0; i--) {
      const h = hit(kids[i], x, y);
      if (h !== null) return h;
    }
  }
  return b;
}

function ancestors(b: Box | null): Box[] {
  const out: Box[] = [];
  for (let p = b; p !== null; p = p.parent) out.push(p);
  return out;
}

// React gives updates from discrete events (clicks, keys) a higher priority
// than continuous ones (moves, wheel), as react-dom does.
const DiscreteEventPriority = 2;
const ContinuousEventPriority = 8;

function withPriority(p: number, f: () => void): void {
  const prev = hostConfig.getCurrentUpdatePriority();
  hostConfig.setCurrentUpdatePriority(p);
  try {
    f();
  } finally {
    hostConfig.setCurrentUpdatePriority(prev);
  }
}

type Handlers = Omit<
  Props,
  | "style"
  | "children"
  | "testID"
  | "autoFocus"
  | "focusScope"
  | "keepFocus"
  | "onLayout"
  | "image"
  | "imageScale"
  | "imageTile"
  | "cursor"
>;

/** The first box inside `n` (or `n`) with an onKeyDown, in tree order. */
function firstKeyTaker(n: Box): Box | null {
  if (n.props.onKeyDown !== undefined) return n;
  for (const k of visible(n)) {
    const f = firstKeyTaker(k);
    if (f !== null) return f;
  }
  return null;
}

/** The first box in `n` that takes keys and asks for them, with none in it that does. */
function autoFocused(n: Box): Box | null {
  for (const k of visible(n)) {
    const f =
      autoFocused(k) ??
      (k.props.autoFocus && k.props.onKeyDown !== undefined ? k : null);
    if (f !== null) return f;
  }
  return null;
}

/** What a press on `b` focuses: b, or (inside a focusScope) the box there that asks for keys, or the first that takes them. */
function focusFor(b: Box | null): Box | null {
  // The box that takes the keys, not the one pressed: keys reach the same
  // handlers either way, and a press on something that then goes away (a
  // menu item) leaves the keyboard where it was.
  for (let p = b; p !== null; p = p.parent) {
    if (p.props.focusScope) return autoFocused(p) ?? firstKeyTaker(p) ?? b;
    if (p.props.onKeyDown !== undefined) return p;
  }
  return b;
}

/** Moves the focus as a press on `b` does: to what focusFor says, or nowhere (a keepFocus nearer than any focusScope). */
function pressed(c: Container, b: Box | null): void {
  for (let p = b; p !== null && !p.props.focusScope; p = p.parent)
    if (p.props.keepFocus) return;
  c.focused = focusFor(b);
}

/** Whether `b` is in the tree, and shows. */
function shows(b: Box, root: Box): boolean {
  let p: Box | null = b;
  while (p !== null && p !== root && !p.hidden) p = p.parent;
  return p === root;
}

/** Whether `b` may take the focus by itself: it isn't in a focusScope that hasn't got it. */
function mayFocus(b: Box): boolean {
  for (let p: Box | null = b; p !== null; p = p.parent)
    if (p.props.focusScope && p.props.autoFocus === false) return false;
  return true;
}

/** The last focusScope (the one in front) that may have the focus. */
function activeScope(n: Box): Box | null {
  if (n.props.focusScope) return n.props.autoFocus !== false ? n : null;
  const kids = visible(n);
  for (let i = kids.length - 1; i >= 0; i--) {
    const f = activeScope(kids[i]);
    if (f !== null) return f;
  }
  return null;
}

function pointerEvent(
  c: Container,
  type: PointerEvent["type"],
  button: number,
  deltaY: number,
) {
  return (b: Box, stop: () => void): PointerEvent => ({
    type,
    x: c.pointerX,
    y: c.pointerY,
    localX: c.pointerX - b.rect.x,
    localY: c.pointerY - b.rect.y,
    button,
    buttons: c.heldButtons,
    deltaY,
    shiftKey: modifiers.shiftKey,
    ctrlKey: modifiers.ctrlKey,
    altKey: modifiers.altKey,
    rect: b.rect,
    stopPropagation: stop,
  });
}

/** Calls `name` on `from` and its ancestors until one stops propagation. */
function bubble<E>(
  from: Box | null,
  name: keyof Handlers,
  make: (b: Box, stop: () => void) => E,
): void {
  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  for (let b = from; b !== null && !stopped; b = b.parent) {
    const h = b.props[name] as ((e: E) => void) | undefined;
    if (h !== undefined) h(make(b, stop));
  }
}

const DOM_BUTTON = [0, 2, 1]; // our bits left, right, middle -> MouseEvent.button

/** The first root: the one the framebuffer's input reaches. */
function first(): Container | null {
  for (const c of containers) if (!c.portal) return c;
  return null;
}

/**
 * Delivers the pointer's state to the first root: where it is, which
 * buttons are held (1 left, 2 right, 4 middle) and how far the wheel turned.
 * Fires mouseenter/leave, mousemove, wheel, mousedown/up, click and dblclick
 * as needed.
 */
export function dispatchPointer(
  x: number,
  y: number,
  buttons: number,
  wheel = 0,
): void {
  const c = first();
  if (c !== null) pointerTo(c, x, y, buttons, wheel);
}

/** The pointer is over `over`: it has left the boxes it was in but that isn't, and entered those it wasn't in. */
function hover(c: Container, over: Box | null): void {
  const now = ancestors(over);
  for (const b of c.hovered)
    if (!now.includes(b) && b.props.onMouseLeave)
      b.props.onMouseLeave(pointerEvent(c, "mouseleave", 0, 0)(b, () => {}));
  for (let i = now.length - 1; i >= 0; i--) {
    const b = now[i];
    if (!c.hovered.includes(b) && b.props.onMouseEnter)
      b.props.onMouseEnter(pointerEvent(c, "mouseenter", 0, 0)(b, () => {}));
  }
  c.hovered = now;
}

function pointerTo(
  c: Container,
  x: number,
  y: number,
  buttons: number,
  wheel: number,
): void {
  const root = c.root;
  const moved = x !== c.pointerX || y !== c.pointerY;
  c.pointerX = x;
  c.pointerY = y;
  const over = hit(root, x, y);
  const down = buttons & ~c.heldButtons;
  const released = c.heldButtons & ~buttons;
  withPriority(ContinuousEventPriority, () => {
    if (c.captured === null) hover(c, over);
    if (moved)
      bubble(
        c.captured ?? over,
        "onMouseMove",
        pointerEvent(c, "mousemove", 0, 0),
      );
    if (wheel) bubble(over, "onWheel", pointerEvent(c, "wheel", 0, wheel * 40));
  });
  withPriority(DiscreteEventPriority, () => {
    for (let bit = 0; bit < 3; bit++) {
      const mask = 1 << bit;
      if (down & mask) {
        c.heldButtons |= mask;
        if (c.captured === null) {
          c.captured = over;
          c.pressX = x;
          c.pressY = y;
          pressed(c, over);
        }
        const press = pointerEvent(c, "mousedown", DOM_BUTTON[bit], 0);
        const path = ancestors(over);
        for (let i = path.length - 1; i >= 0; i--)
          path[i].props.onMouseDownCapture?.(press(path[i], () => {}));
        bubble(over, "onMouseDown", press);
      }
      if (released & mask) {
        c.heldButtons &= ~mask;
        const target = c.captured ?? over;
        bubble(
          target,
          "onMouseUp",
          pointerEvent(c, "mouseup", DOM_BUTTON[bit], 0),
        );
        // A click is on the innermost box that both the press and the release were in, as in the DOM: what's in a
        // button may move a little under the pointer as it's pushed in, or the pointer from its label to its edge.
        const from = ancestors(c.captured);
        const on =
          bit === 0
            ? (ancestors(over).find((b) => from.includes(b)) ?? null)
            : null;
        if (on !== null) {
          bubble(on, "onClick", pointerEvent(c, "click", 0, 0));
          const t = performance.now();
          const last = c.lastClick;
          // (A drag is no half of a double click.)
          const dragged =
            Math.abs(x - c.pressX) >= 5 || Math.abs(y - c.pressY) >= 5;
          const again =
            !dragged &&
            last.box === on &&
            t - last.at < 400 &&
            Math.abs(x - last.x) < 5 &&
            Math.abs(y - last.y) < 5;
          if (again)
            bubble(on, "onDoubleClick", pointerEvent(c, "dblclick", 0, 0));
          c.lastClick = { at: again || dragged ? -1e9 : t, x, y, box: on };
        }
        if (c.heldButtons === 0) c.captured = null;
      }
    }
  });
  // (While a button was held the pointer was the pressed box's, wherever it went.)
  if (released !== 0 && c.captured === null)
    withPriority(ContinuousEventPriority, () => hover(c, over));
  updateCursor(c);
}

let forcedCursor: Cursor | null = null;

/** Makes the pointer `c` wherever it is, over every box's own (null: back to theirs). */
export function forceCursor(c: Cursor | null): void {
  forcedCursor = c;
  for (const k of containers) updateCursor(k);
}

/** The pointer over c's screen is the cursor of the box under it (or the one holding it) or its nearest ancestor with one. */
function updateCursor(c: Container): void {
  let cur: Cursor | undefined = undefined;
  if (forcedCursor !== null) cur = forcedCursor;
  else
    for (
      let b: Box | null =
        c.captured ?? (c.hovered.length ? c.hovered[0] : null);
      b !== null;
      b = b.parent
    ) {
      if (b.props.cursor !== undefined) {
        cur = b.props.cursor;
        break;
      }
    }
  withScreen(c, () => setCursor(cur));
}

export type KeyInfo = Omit<KeyEvent, "type" | "stopPropagation">;

/** Delivers a key going down (or up) to the first root's focused box, bubbling to its ancestors. */
export function dispatchKey(down: boolean, info: KeyInfo): void {
  const c = first();
  if (c !== null) keyTo(c, down, info);
}

function keyTo(c: Container, down: boolean, info: KeyInfo): void {
  modifiers = {
    shiftKey: info.shiftKey,
    ctrlKey: info.ctrlKey,
    altKey: info.altKey,
  };
  const root = c.root;
  // With nothing focused (before the first click; or what was is gone, or hidden), it's whoever asks for the focus, else
  // the screen is a focus scope.
  const target =
    c.focused !== null && shows(c.focused, root)
      ? c.focused
      : focusFor(activeScope(root) ?? firstKeyTaker(root) ?? root);
  withPriority(DiscreteEventPriority, () => {
    let stopped = false;
    const key = (_b: Box | null, stop: () => void): KeyEvent => ({
      type: down ? "keydown" : "keyup",
      ...info,
      stopPropagation: stop,
    });
    const path = ancestors(target);
    const stop = () => {
      stopped = true;
    };
    for (let i = path.length - 1; i >= 0 && !stopped; i--)
      path[i].props[down ? "onKeyDownCapture" : "onKeyUpCapture"]?.(
        key(path[i], stop),
      );
    if (!stopped) bubble(target, down ? "onKeyDown" : "onKeyUp", key);
  });
}

function byTestId(id: string): Box | null {
  const find = (b: Box): Box | null => {
    if (b.props.testID === id) return b;
    for (const k of b.children) {
      if (k.kind === "raw" || k.hidden) continue;
      const f = find(k);
      if (f !== null) return f;
    }
    return null;
  };
  // Screens' roots: a screen portal's boxes are where its window shows them (its app's remote testIDs).
  for (const c of containers) {
    if (c.portal) continue;
    const b = find(c.root);
    if (b !== null) return b;
  }
  return null;
}

/** What another agent's tree has under a testID: where (on this screen) and its text. */
export type RemoteTestId = { rect: Rect; text: string };
/** Trees in other agents (apps whose windows show their surfaces), searched after this one's. */
const remoteTrees = new Set<(id: string) => RemoteTestId | null>();

/** Lets findByTestId and textByTestId see into another agent's tree (the script drives apps in agents of their own); returns the way to stop. */
export function addRemoteTestIds(
  find: (id: string) => RemoteTestId | null,
): () => void {
  remoteTrees.add(find);
  return () => remoteTrees.delete(find);
}

function remoteTestId(id: string): RemoteTestId | null {
  for (const find of remoteTrees) {
    const r = find(id);
    if (r !== null) return r;
  }
  return null;
}

/** Where the box with this testID is, if it is on screen. */
export function findByTestId(id: string): Rect | null {
  const b = byTestId(id);
  if (b === null) return remoteTestId(id)?.rect ?? null;
  return b.drawn === null ? null : b.rect;
}

/** Every box on c's screen with a testID: where it is and its text (textByTestId's), for the agent showing that screen. */
function testIds(c: Container): Record<string, RemoteTestId> {
  const out: Record<string, RemoteTestId> = {};
  const walk = (b: Box): void => {
    if (typeof b.props.testID === "string" && b.drawn !== null)
      out[b.props.testID] = { rect: b.rect, text: textOf(b) };
    for (const k of b.children) if (k.kind !== "raw" && !k.hidden) walk(k);
  };
  walk(c.root);
  return out;
}

/** The text inside the box with this testID (null if there is no such box); separate <Text>s are joined with " | ". */
export function textByTestId(id: string): string | null {
  const b = byTestId(id);
  if (b === null) return remoteTestId(id)?.text ?? null;
  return textOf(b);
}

/** The text inside a box, separate <Text>s joined with " | ". */
function textOf(b: Box): string {
  const inline = (n: Node): string =>
    n.hidden ? "" : n.kind === "raw" ? n.text : n.children.map(inline).join("");
  const blocks = (n: Node): string[] => {
    if (n.hidden || n.kind === "raw") return [];
    if (n.kind === "text") return [inline(n)];
    const out: string[] = [];
    for (const k of n.children) out.push(...blocks(k));
    return out;
  };
  return blocks(b).join(" | ");
}

// ---- Host config ----

type HostContext = { inText: boolean };
const IN_VIEW: HostContext = { inText: false };
const IN_TEXT: HostContext = { inText: true };

const hostConfig = {
  ...baseHostConfig("jsos-react-fb", true),

  getRootHostContext: () => IN_VIEW,
  getChildHostContext: (_parent: HostContext, type: string) =>
    type === "text" ? IN_TEXT : IN_VIEW,
  createInstance: (
    type: string,
    props: Props,
    _c: Container,
    ctx: HostContext,
  ): Box => {
    if (type !== "view" && type !== "text")
      throw new Error(`<${type}> is not a framebuffer element`);
    if (type === "view" && ctx.inText)
      throw new Error("<View> cannot be inside <Text>");
    // A span is part of its <Text>'s layout; everything else is a layout node.
    const node =
      type === "text" && ctx.inText ? null : newNode(type === "text");
    const b = newBox(type, props, node);
    if (node !== null) byNode[node.id] = b;
    if (props.hidden) {
      b.hidden = true;
      if (node !== null) setStyle(node, b.style, borderOf(b.style), true);
    }
    if (props.autoFocus) pendingFocus = b;
    return b;
  },
  createTextInstance: (s: string, _c: Container, ctx: HostContext): Raw => {
    if (!ctx.inText)
      throw new Error(`Text strings must be inside <Text>: "${s}"`);
    return { kind: "raw", text: s, hidden: false, parent: null };
  },
  appendInitialChild: append,
  resetAfterCommit: commit,

  // A <View>'s new children damage their own rectangles when diff first
  // sees them, and siblings that move theirs; a child moved to another place
  // among its siblings (a window raised) repaints where it is. A <Text> has
  // to rewrap.
  appendChild: (parent: Box, child: Node) => {
    restacked(child);
    append(parent, child);
    if (parent.kind === "text") changed(parent);
  },
  appendChildToContainer: (c: Container, child: Node) => {
    restacked(child);
    append(c.root, child);
  },
  insertBefore: (parent: Box, child: Node, before: Node) => {
    restacked(child);
    insertBefore(parent, child, before);
    if (parent.kind === "text") changed(parent);
  },
  insertInContainerBefore: (c: Container, child: Node, before: Node) => {
    restacked(child);
    insertBefore(c.root, child, before);
  },
  removeChild: remove,
  removeChildFromContainer: (c: Container, child: Node) =>
    remove(c.root, child),
  clearContainer: (c: Container) => {
    for (const k of c.root.children.slice()) remove(c.root, k);
  },
  commitUpdate: (b: Box, _type: string, old: Props, props: Props) => {
    b.props = props; // new handlers
    if (!!props.hidden !== !!old.hidden) {
      if (props.hidden) hostConfig.hideInstance(b);
      else hostConfig.unhideInstance(b);
    }
    if (!!props.layer !== !!old.layer && !b.hidden) {
      undraw(b);
      drawAgain(b);
    }
    if (props.numberOfLines !== old.numberOfLines) changed(b);
    if (
      props.image !== old.image ||
      props.imageScale !== old.imageScale ||
      props.imageTile !== old.imageTile
    )
      changed(b);
    if (props.autoFocus && !old.autoFocus) pendingFocus = b;
    const style = props.style ?? {};
    if (sameStyle(b.style, style)) return;
    const was = b.style;
    b.style = style;
    if (sameBut(was, style, COMPOSITED)) {
      b.recompose = true;
      markUp(b);
      return;
    }
    b.soft = isSoft(style);
    if (b.node !== null) setStyle(b.node, style, borderOf(style), b.hidden);
    // A compositor moves a layer without its being painted again.
    if (
      b.layer !== null &&
      isComposited(b.layer.owner) &&
      sameBut(was, style, PLACED)
    ) {
      b.recompose = true;
      markUp(b);
      return;
    }
    if (INHERITED.some((k) => was[k] !== style[k])) {
      if (b.kind === "text" && b.node === null)
        changed(b); // a span: its <Text> wraps again
      else inheritedChanged(b);
    }
    changed(b);
  },
  commitTextUpdate: (raw: Raw, _old: string, s: string) => {
    raw.text = s;
    changed(raw);
  },
  // diff skips hidden boxes, so what a hidden box drew is damaged here.
  hideInstance: (b: Box) => {
    b.hidden = true;
    if (b.node !== null) setStyle(b.node, b.style, borderOf(b.style), true);
    changed(b);
    undraw(b);
  },
  unhideInstance: (b: Box) => {
    b.hidden = false;
    if (b.node !== null) setStyle(b.node, b.style, borderOf(b.style), false);
    changed(b);
  },
  // After a deleted subtree is gone (React calls it for each of its boxes).
  detachDeletedInstance: (b: Node) => {
    if (b.kind === "raw") return;
    dropLayer(b);
    if (b.node === null) return;
    byNode[b.node.id] = undefined;
    freeNode(b.node);
    b.node = null;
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
  /** Called after each frame with what it repainted. */
  onFrame?: (stats: FrameStats) => void;
  /**
   * Checks every frame (slow: it repaints the whole screen): called when the
   * incremental repaint left pixels different from a full one, and once for
   * each box that sticks out of its parent.
   */
  verify?: (problem: Problem) => void;
  /** The screen it goes on (fb's newScreen); the one drawn on now if not given. */
  screen?: Screen;
};

/** A rendered tree, on its screen. */
export type Root = {
  unmount(): void;
  /** The pointer over its screen: where, which buttons are held, how far the wheel turned (as dispatchPointer). */
  pointer(x: number, y: number, buttons: number, wheel?: number): void;
  /** A key for its focused box (as dispatchKey). */
  key(down: boolean, info: KeyInfo): void;
  /** Its screen (an offscreen one) now draws into surface `s`: the tree is laid out again for it and repainted whole. */
  resize(s: Surface): void;
  /** Every box on its screen with a testID: where it is and its text. */
  testIds(): Record<string, RemoteTestId>;
};

function resized(c: Container, s: Surface): void {
  resizeScreen(c.screen, s);
  if (isComposited(c)) {
    compositor!.invalidate();
    c.scene = null;
  }
  const root = c.root;
  if (c.fit !== null) {
    // Its size is its content's: only the screen changed.
    root.drawn = null;
    damage({ x: 0, y: 0, w: s.width, h: s.height }, c.damaged);
    requestFrame(c);
    return;
  }
  const style = { ...root.style, width: s.width, height: s.height };
  root.style = style;
  root.props = { ...root.props, style };
  if (root.node !== null) setStyle(root.node, style, borderOf(style), false);
  root.rect = { x: 0, y: 0, w: s.width, h: s.height };
  root.drawn = null;
  damage(root.rect, c.damaged);
  requestFrame(c);
}

function newContainer(
  s: Screen,
  options: RenderOptions,
  portal: boolean,
  fit: ((w: number, h: number) => void) | null = null,
): Container {
  const size = fit !== null ? {} : { width: s.width, height: s.height };
  const root = newBox(
    "view",
    {
      style: {
        ...size,
        backgroundColor: options.background ?? DEFAULT_BACKGROUND,
      },
    },
    newNode(false),
  );
  root.rect = { x: 0, y: 0, w: s.width, h: s.height };
  const c: Container = {
    root,
    frames: 0,
    scheduled: false,
    lastFrame: -frameTime(),
    onFrame: options.onFrame,
    verify: options.verify,
    screen: s,
    damaged: [],
    focused: null,
    hovered: [],
    captured: null,
    heldButtons: 0,
    pointerX: 0,
    pointerY: 0,
    pressX: 0,
    pressY: 0,
    lastClick: { at: -1e9, x: 0, y: 0, box: null },
    portal,
    fit,
    anew: false,
    order: [],
    scene: null,
  };
  root.container = c;
  containers.add(c);
  return c;
}

function controls(c: Container, unmount: () => void): Root {
  return {
    unmount,
    pointer: (x, y, buttons, wheel = 0) => pointerTo(c, x, y, buttons, wheel),
    key: (down, info) => keyTo(c, down, info),
    resize: (surface) => resized(c, surface),
    testIds: () => testIds(c),
  };
}

/**
 * Renders `element` on a whole screen: `options.screen`, or the one drawn on
 * now (the framebuffer). Returns null if it is 0 x 0 (there is no
 * framebuffer).
 */
export function render(
  element: ReactNode,
  options: RenderOptions = {},
): Root | null {
  const s = options.screen ?? currentScreen();
  if (s.width === 0) return null;
  const c = newContainer(s, options, false);
  const onError =
    options.onUncaughtError ??
    ((e: unknown) => print(`React gave up on the tree: ${e}`));
  const fiberRoot = renderRoot(reconciler, c, element, onError);
  return controls(c, () => {
    reconciler.updateContainer(null, fiberRoot, null, null);
    containers.delete(c);
  });
}

/** A root for part of another tree, on a screen of its own: what `portal(children)` renders goes there. unmount() lets it go, once the portal is gone. */
export type ScreenPortal = Root & { portal(children: ReactNode): ReactNode };

/**
 * A screen portal on screen `s` (fb's newScreen): an app's dialog or menu,
 * drawn by the tree its main window is in. With `fit`, it's laid out at its
 * content's size, whatever its screen's, and `fit` hears of that size
 * whenever it differs from the screen's (give it a screen that size).
 */
export function screenPortal(
  s: Screen,
  options: Omit<RenderOptions, "screen" | "onUncaughtError"> & {
    fit?: (w: number, h: number) => void;
  } = {},
): ScreenPortal {
  const c = newContainer(s, options, true, options.fit ?? null);
  return {
    ...controls(c, () => {
      for (const k of c.root.children.slice()) remove(c.root, k);
      containers.delete(c);
    }),
    portal: (children) => reconciler.createPortal(children, c, null),
  };
}
