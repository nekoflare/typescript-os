// Flexbox layout, for react-fb: Yoga (kernel/platform/layout.cpp) behind the
// layout* intrinsics. A node is a number; its style is set from a react-fb
// style object, sending Yoga only the properties that changed.
import {
  layoutCalculate,
  layoutDirty,
  layoutFree,
  layoutInsert,
  layoutNew,
  layoutRemove,
  layoutResult,
  layoutStyle,
} from "jsos:intrinsics";

/** A length: pixels, a percentage of the parent's ("50%"), or "auto". */
export type Length = number | `${number}%` | "auto";
export type Align =
  | "auto"
  | "start"
  | "flex-start"
  | "center"
  | "end"
  | "flex-end"
  | "stretch"
  | "baseline"
  | "space-between"
  | "space-around"
  | "space-evenly";
export type Justify =
  | "start"
  | "flex-start"
  | "center"
  | "end"
  | "flex-end"
  | "space-between"
  | "space-around"
  | "space-evenly";

/** The style properties layout reads (React Native's, plus react-fb's short forms). */
export type LayoutStyle = {
  width?: Length;
  height?: Length;
  minWidth?: Length;
  minHeight?: Length;
  maxWidth?: Length;
  maxHeight?: Length;
  flexDirection?: "row" | "column" | "row-reverse" | "column-reverse";
  flexGrow?: number;
  flexShrink?: number;
  flexBasis?: Length;
  flexWrap?: "nowrap" | "wrap" | "wrap-reverse";
  alignItems?: Align;
  alignSelf?: Align;
  alignContent?: Align;
  justifyContent?: Justify;
  position?: "relative" | "absolute" | "static";
  display?: "flex" | "none";
  overflow?: "visible" | "hidden" | "scroll";
  aspectRatio?: number;
  left?: Length;
  top?: Length;
  right?: Length;
  bottom?: Length;
  padding?: number;
  paddingX?: number;
  paddingY?: number;
  paddingHorizontal?: number;
  paddingVertical?: number;
  paddingLeft?: number;
  paddingTop?: number;
  paddingRight?: number;
  paddingBottom?: number;
  margin?: Length;
  marginX?: Length;
  marginY?: Length;
  marginHorizontal?: Length;
  marginVertical?: Length;
  marginLeft?: Length;
  marginTop?: Length;
  marginRight?: Length;
  marginBottom?: Length;
  borderWidth?: number;
  gap?: number;
  rowGap?: number;
  columnGap?: number;
};

// layout.cpp's Prop and Unit; YGEdge and YGGutter values.
const enum P {
  Width = 0,
  Height,
  MinWidth,
  MinHeight,
  MaxWidth,
  MaxHeight,
  FlexDirection,
  FlexGrow,
  FlexShrink,
  FlexBasis,
  FlexWrap,
  AlignItems,
  AlignSelf,
  AlignContent,
  JustifyContent,
  PositionType,
  Display,
  Overflow,
  AspectRatio,
  Padding = 20,
  Margin = 30,
  Border = 40,
  Position = 50,
  Gap = 60,
}
const enum U {
  Unset = 0,
  Point,
  Percent,
  Auto,
}
const enum Edge {
  Left = 0,
  Top,
  Right,
  Bottom,
  Start,
  End,
  Horizontal,
  Vertical,
  All,
}
const enum Gutter {
  Column = 0,
  Row,
  All,
}

const DIRECTION = { column: 0, "column-reverse": 1, row: 2, "row-reverse": 3 };
const WRAP = { nowrap: 0, wrap: 1, "wrap-reverse": 2 };
const ALIGN: Record<Align, number> = {
  auto: 0,
  start: 1,
  "flex-start": 1,
  center: 2,
  end: 3,
  "flex-end": 3,
  stretch: 4,
  baseline: 5,
  "space-between": 6,
  "space-around": 7,
  "space-evenly": 8,
};
const JUSTIFY: Record<Justify, number> = {
  start: 0,
  "flex-start": 0,
  center: 1,
  end: 2,
  "flex-end": 2,
  "space-between": 3,
  "space-around": 4,
  "space-evenly": 5,
};
const POSITION = { static: 0, relative: 1, absolute: 2 };
const DISPLAY = { flex: 0, none: 1 };
const OVERFLOW = { visible: 0, hidden: 1, scroll: 2 };

/** Yoga's properties for a style: prop -> [value, unit]. */
type Props = Map<number, [number, number]>;

function length(out: Props, prop: number, v: Length | undefined): void {
  if (v === undefined) return;
  if (typeof v === "number") out.set(prop, [v, U.Point]);
  else if (v === "auto") out.set(prop, [0, U.Auto]);
  else out.set(prop, [+v.slice(0, -1), U.Percent]);
}

function num(out: Props, prop: number, v: number | undefined): void {
  if (v !== undefined) out.set(prop, [v, U.Point]);
}

function choice<K extends string>(
  out: Props,
  prop: number,
  table: Record<K, number>,
  v: K | undefined,
): void {
  if (v !== undefined) out.set(prop, [table[v], U.Point]);
}

/**
 * Yoga's properties for `s`: edges from the general to the specific (Yoga
 * lets a specific edge win), `border` the border width or the bevel's.
 */
function yogaProps(s: LayoutStyle, border: number, hidden: boolean): Props {
  const out: Props = new Map();
  length(out, P.Width, s.width);
  length(out, P.Height, s.height);
  length(out, P.MinWidth, s.minWidth);
  length(out, P.MinHeight, s.minHeight);
  length(out, P.MaxWidth, s.maxWidth);
  length(out, P.MaxHeight, s.maxHeight);
  choice(out, P.FlexDirection, DIRECTION, s.flexDirection);
  num(out, P.FlexGrow, s.flexGrow);
  num(out, P.FlexShrink, s.flexShrink);
  length(out, P.FlexBasis, s.flexBasis);
  choice(out, P.FlexWrap, WRAP, s.flexWrap);
  choice(out, P.AlignItems, ALIGN, s.alignItems);
  choice(out, P.AlignSelf, ALIGN, s.alignSelf);
  choice(out, P.AlignContent, ALIGN, s.alignContent);
  choice(out, P.JustifyContent, JUSTIFY, s.justifyContent);
  choice(out, P.PositionType, POSITION, s.position);
  choice(out, P.Display, DISPLAY, hidden ? "none" : s.display);
  choice(out, P.Overflow, OVERFLOW, s.overflow);
  num(out, P.AspectRatio, s.aspectRatio);
  length(out, P.Position + Edge.Left, s.left);
  length(out, P.Position + Edge.Top, s.top);
  length(out, P.Position + Edge.Right, s.right);
  length(out, P.Position + Edge.Bottom, s.bottom);
  num(out, P.Padding + Edge.All, s.padding);
  num(out, P.Padding + Edge.Horizontal, s.paddingHorizontal ?? s.paddingX);
  num(out, P.Padding + Edge.Vertical, s.paddingVertical ?? s.paddingY);
  num(out, P.Padding + Edge.Left, s.paddingLeft);
  num(out, P.Padding + Edge.Top, s.paddingTop);
  num(out, P.Padding + Edge.Right, s.paddingRight);
  num(out, P.Padding + Edge.Bottom, s.paddingBottom);
  length(out, P.Margin + Edge.All, s.margin);
  length(out, P.Margin + Edge.Horizontal, s.marginHorizontal ?? s.marginX);
  length(out, P.Margin + Edge.Vertical, s.marginVertical ?? s.marginY);
  length(out, P.Margin + Edge.Left, s.marginLeft);
  length(out, P.Margin + Edge.Top, s.marginTop);
  length(out, P.Margin + Edge.Right, s.marginRight);
  length(out, P.Margin + Edge.Bottom, s.marginBottom);
  if (border) out.set(P.Border + Edge.All, [border, U.Point]);
  num(out, P.Gap + Gutter.All, s.gap);
  num(out, P.Gap + Gutter.Row, s.rowGap);
  num(out, P.Gap + Gutter.Column, s.columnGap);
  return out;
}

/** The space border and padding take on each side, in pixels. */
export type Edges = {
  left: number;
  top: number;
  right: number;
  bottom: number;
};

export function edges(s: LayoutStyle, border: number): Edges {
  const x = s.paddingHorizontal ?? s.paddingX ?? s.padding ?? 0;
  const y = s.paddingVertical ?? s.paddingY ?? s.padding ?? 0;
  return {
    left: border + (s.paddingLeft ?? x),
    top: border + (s.paddingTop ?? y),
    right: border + (s.paddingRight ?? x),
    bottom: border + (s.paddingBottom ?? y),
  };
}

const NO_PROPS: Props = new Map();

/** A layout node: Yoga's id for it, and the properties it was last given. */
export type LayoutNode = { id: number; props: Props };

export function newNode(text: boolean): LayoutNode {
  return { id: layoutNew(text), props: NO_PROPS };
}

export function freeNode(n: LayoutNode): void {
  layoutFree(n.id);
}

/** Gives the node the style `s` (with a border `border` wide; hidden: display none). */
export function setStyle(
  n: LayoutNode,
  s: LayoutStyle,
  border: number,
  hidden: boolean,
): void {
  const next = yogaProps(s, border, hidden);
  for (const [prop, [v, unit]] of next) {
    const old = n.props.get(prop);
    if (old === undefined || old[0] !== v || old[1] !== unit)
      layoutStyle(n.id, prop, v, unit);
  }
  for (const prop of n.props.keys())
    if (!next.has(prop)) layoutStyle(n.id, prop, 0, U.Unset);
  n.props = next;
}

export function insertChild(
  parent: LayoutNode,
  child: LayoutNode,
  index: number,
): void {
  layoutInsert(parent.id, child.id, index);
}

export function removeChild(parent: LayoutNode, child: LayoutNode): void {
  layoutRemove(parent.id, child.id);
}

/** A text node's content changed: it is measured again at the next layout. */
export function markDirty(n: LayoutNode): void {
  layoutDirty(n.id);
}

/** How a text node may be sized: Yoga's YGMeasureMode. */
export const enum MeasureMode {
  Undefined = 0,
  Exactly = 1,
  AtMost = 2,
}

export type Measure = (
  id: number,
  width: number,
  widthMode: MeasureMode,
  height: number,
  heightMode: MeasureMode,
) => [number, number];

/** Lays the tree out in a width x height box, sizing text nodes with `measure`. */
export function calculate(
  root: LayoutNode,
  width: number,
  height: number,
  measure: Measure,
): void {
  layoutCalculate(root.id, width, height, measure);
}

/** Where the last calculate put the node, relative to its parent: [x, y, w, h], or undefined if that didn't change. */
export function result(
  n: LayoutNode,
): [number, number, number, number] | undefined {
  return layoutResult(n.id);
}
