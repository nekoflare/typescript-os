// Flexbox layout's nodes: their styles, the tree, and what a layout leaves
// in them (./calculate lays them out). A port of Yoga's (Meta's, MIT:
// ./LICENSE), of what ../layout.ts uses: every style property it sets, in
// points, percentages or auto; left to right; whole pixels (a point scale
// factor of 1); Yoga's own defaults (a column, nothing shrinks), not the
// web's, and no errata. Nothing here knows of react-fb.
//
// Yoga computes in float, and so does this: what Yoga keeps in a float is
// kept rounded to one (Math.fround, or a Float32Array), and so is the result
// of every operation on floats, so that layouts come out bit for bit as
// Yoga's (tools/flextest.mjs checks them against fixtures Yoga made).

/** A style property, as setNodeStyle numbers them. Edges and gutters are added to the base. */
export const enum Prop {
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

/** A length's unit; Undefined puts back the property's default. */
export const enum Unit {
  Undefined = 0,
  Point,
  Percent,
  Auto,
}

export const enum Edge {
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

export const enum Gutter {
  Column = 0,
  Row,
  All,
}

export const enum FlexDirection {
  Column = 0,
  ColumnReverse,
  Row,
  RowReverse,
}

export const enum Align {
  Auto = 0,
  FlexStart,
  Center,
  FlexEnd,
  Stretch,
  Baseline,
  SpaceBetween,
  SpaceAround,
  SpaceEvenly,
}

export const enum Justify {
  FlexStart = 0,
  Center,
  FlexEnd,
  SpaceBetween,
  SpaceAround,
  SpaceEvenly,
}

export const enum PositionType {
  Static = 0,
  Relative,
  Absolute,
}

export const enum Wrap {
  NoWrap = 0,
  Wrap,
  WrapReverse,
}

export const enum Overflow {
  Visible = 0,
  Hidden,
  Scroll,
}

export const enum Display {
  Flex = 0,
  None,
}

/** Where a node's lengths are in its Lengths: dimensions by Dimension (width 0, height 1), edges by Edge, gaps by Gutter. */
export const enum S {
  Width = 0,
  MinWidth = 2,
  MaxWidth = 4,
  FlexBasis = 6,
  Margin = 7,
  Position = 16,
  Padding = 25,
  Border = 34,
  Gap = 43,
  Count = 46,
}

/** Yoga's SizingMode: what calculate's available sizes mean. */
export const enum Sizing {
  StretchFit = 0,
  MaxContent,
  FitContent,
}

/** Cached measurements: 8 of them, each C.Size numbers (Layout: the layout's, which has fields of its own). */
export const enum C {
  AvailableWidth = 0,
  AvailableHeight,
  WidthSizing,
  HeightSizing,
  ComputedWidth,
  ComputedHeight,
  Size,
  Measurements = 8,
  Count = 48,
  Layout = 48,
}

/**
 * The lengths as set (S): values (NaN unless points or a percentage) and
 * units, and which values are kept exactly, -0 too (see packable).
 */
export class Lengths {
  readonly values = new Float32Array(S.Count);
  readonly units = new Uint8Array(S.Count);
  readonly exact = new Uint8Array(S.Count);
  growExact = false;
  shrinkExact = false;

  constructor() {
    this.values.fill(NaN);
    this.units[S.Width] = Unit.Auto;
    this.units[S.Width + 1] = Unit.Auto;
    this.units[S.FlexBasis] = Unit.Auto;
  }
}

/**
 * A node's edges: the margins, insets and padding layout reads (a value
 * and a unit each, for the physical edge they come to, left to right), its
 * borders, and the border and padding it was laid out with.
 */
export class Edges {
  marginLeft = NaN;
  marginLeftUnit: number = Unit.Undefined;
  marginTop = NaN;
  marginTopUnit: number = Unit.Undefined;
  marginRight = NaN;
  marginRightUnit: number = Unit.Undefined;
  marginBottom = NaN;
  marginBottomUnit: number = Unit.Undefined;
  insetLeft = NaN;
  insetLeftUnit: number = Unit.Undefined;
  insetTop = NaN;
  insetTopUnit: number = Unit.Undefined;
  insetRight = NaN;
  insetRightUnit: number = Unit.Undefined;
  insetBottom = NaN;
  insetBottomUnit: number = Unit.Undefined;
  paddingLeft = NaN;
  paddingLeftUnit: number = Unit.Undefined;
  paddingTop = NaN;
  paddingTopUnit: number = Unit.Undefined;
  paddingRight = NaN;
  paddingRightUnit: number = Unit.Undefined;
  paddingBottom = NaN;
  paddingBottomUnit: number = Unit.Undefined;
  /** Borders, as wide as they are laid out (never negative). */
  borderLeft = 0;
  borderTop = 0;
  borderRight = 0;
  borderBottom = 0;
  /** Insets on a side: left or right (or start or end), top or bottom. */
  horizontalInsets = false;
  verticalInsets = false;
  /** The border and padding the last layout had. */
  layoutBorderLeft = 0;
  layoutBorderTop = 0;
  layoutBorderRight = 0;
  layoutBorderBottom = 0;
  layoutPaddingLeft = 0;
  layoutPaddingTop = 0;
  layoutPaddingRight = 0;
  layoutPaddingBottom = 0;
}

// At most 64 fields each: an object with more has no shape in the
// runtime, and compiled code's caches never hit.
export class FlexNode {
  /** The node it's a child of. */
  owner: FlexNode | null = null;
  children: FlexNode[] = [];
  /** The caller's number for it, which the measure callback gets. */
  readonly id: number;
  /** A text node: no children, sized by the measure callback, and never rounded smaller. */
  readonly text: boolean;
  hasNewLayout = true;
  isDirty = true;

  flexDirection: number = FlexDirection.Column;
  justifyContent: number = Justify.FlexStart;
  alignContent: number = Align.FlexStart;
  alignItems: number = Align.Stretch;
  alignSelf: number = Align.Auto;
  positionType: number = PositionType.Relative;
  flexWrap: number = Wrap.NoWrap;
  overflow: number = Overflow.Visible;
  display: number = Display.Flex;
  /** NaN when unset. */
  flexGrow = NaN;
  flexShrink = NaN;
  aspectRatio = NaN;
  readonly lengths = new Lengths();

  // What layout reads of the lengths (mirror keeps them): a value and a
  // unit each.
  styleWidth = NaN;
  styleWidthUnit: number = Unit.Auto;
  styleHeight = NaN;
  styleHeightUnit: number = Unit.Auto;
  minWidth = NaN;
  minWidthUnit: number = Unit.Undefined;
  minHeight = NaN;
  minHeightUnit: number = Unit.Undefined;
  maxWidth = NaN;
  maxWidthUnit: number = Unit.Undefined;
  maxHeight = NaN;
  maxHeightUnit: number = Unit.Undefined;
  flexBasis = NaN;
  flexBasisUnit: number = Unit.Auto;
  /** The gaps between columns and between rows (each gutter's own, or All's). */
  columnGap = NaN;
  columnGapUnit: number = Unit.Undefined;
  rowGap = NaN;
  rowGapUnit: number = Unit.Undefined;
  readonly edges = new Edges();

  /** The width and height laid out with (the maximum where it's the minimum too), as of the last layout that looked. */
  pwv = NaN;
  pwu: number = Unit.Undefined;
  phv = NaN;
  phu: number = Unit.Undefined;
  /** Which flex line of its parent's it's on. */
  lineIndex = 0;

  // The layout: where it is from its parent's edges, its size, and its
  // size as measured.
  left = 0;
  top = 0;
  right = 0;
  bottom = 0;
  width = NaN;
  height = NaN;
  measuredWidth = NaN;
  measuredHeight = NaN;
  computedFlexBasis = NaN;
  /** The layout pass that last visited it. */
  generationCount = 0;
  /** It was laid out since its layout was last reset. */
  laidOut = false;
  /** The last layout's constraints and size. */
  cachedAvailableWidth = -1;
  cachedAvailableHeight = -1;
  cachedWidthSizing: number = Sizing.MaxContent;
  cachedHeightSizing: number = Sizing.MaxContent;
  cachedWidth = -1;
  cachedHeight = -1;
  /** Measurements (C), the first nextCachedMeasurement of them. */
  readonly measurements: number[] = new Array<number>(C.Count).fill(0);
  nextCachedMeasurement = 0;

  constructor(id: number, text: boolean) {
    this.id = id;
    this.text = text;
  }
}

/** Puts the node's layout back as a new node's. */
export function resetLayout(n: FlexNode): void {
  n.left = 0;
  n.top = 0;
  n.right = 0;
  n.bottom = 0;
  n.width = NaN;
  n.height = NaN;
  n.measuredWidth = NaN;
  n.measuredHeight = NaN;
  const e = n.edges;
  e.layoutBorderLeft = 0;
  e.layoutBorderTop = 0;
  e.layoutBorderRight = 0;
  e.layoutBorderBottom = 0;
  e.layoutPaddingLeft = 0;
  e.layoutPaddingTop = 0;
  e.layoutPaddingRight = 0;
  e.layoutPaddingBottom = 0;
  n.computedFlexBasis = NaN;
  n.generationCount = 0;
  n.laidOut = false;
  n.nextCachedMeasurement = 0;
  resetCachedLayout(n);
}

export function resetCachedLayout(n: FlexNode): void {
  n.cachedAvailableWidth = -1;
  n.cachedAvailableHeight = -1;
  n.cachedWidthSizing = Sizing.MaxContent;
  n.cachedHeightSizing = Sizing.MaxContent;
  n.cachedWidth = -1;
  n.cachedHeight = -1;
}

/** The slot of the edge of `base` (S) that comes to physical edge `edge` (left, top, right, bottom), left to right. */
function edgeSlot(su: Uint8Array, base: number, edge: number): number {
  let s: number;
  switch (edge) {
    case 0:
      if (su[(s = base + Edge.Start)] !== Unit.Undefined) return s;
      if (su[(s = base + Edge.Left)] !== Unit.Undefined) return s;
      if (su[(s = base + Edge.Horizontal)] !== Unit.Undefined) return s;
      break;
    case 1:
      if (su[(s = base + Edge.Top)] !== Unit.Undefined) return s;
      if (su[(s = base + Edge.Vertical)] !== Unit.Undefined) return s;
      break;
    case 2:
      if (su[(s = base + Edge.End)] !== Unit.Undefined) return s;
      if (su[(s = base + Edge.Right)] !== Unit.Undefined) return s;
      if (su[(s = base + Edge.Horizontal)] !== Unit.Undefined) return s;
      break;
    default:
      if (su[(s = base + Edge.Bottom)] !== Unit.Undefined) return s;
      if (su[(s = base + Edge.Vertical)] !== Unit.Undefined) return s;
  }
  return base + Edge.All;
}

/** A border as laid out: resolved against 0, and never negative (as C++'s max has it: -0 stays). */
function borderWidth(sv: Float32Array, su: Uint8Array, slot: number): number {
  const unit = su[slot];
  let v = NaN;
  if (unit === Unit.Point) v = sv[slot];
  else if (unit === Unit.Percent)
    v = Math.fround(Math.fround(sv[slot] * 0) * Math.fround(0.01));
  return v !== v ? 0 : v < 0 ? 0 : v;
}

/** Brings what layout reads of the lengths up to date after length `slot` changed. */
function mirror(n: FlexNode, slot: number): void {
  const sv = n.lengths.values;
  const su = n.lengths.units;
  const e = n.edges;
  let s: number;
  if (slot < S.Margin)
    switch (slot) {
      case S.Width:
        n.styleWidth = sv[slot];
        n.styleWidthUnit = su[slot];
        return;
      case S.Width + 1:
        n.styleHeight = sv[slot];
        n.styleHeightUnit = su[slot];
        return;
      case S.MinWidth:
        n.minWidth = sv[slot];
        n.minWidthUnit = su[slot];
        return;
      case S.MinWidth + 1:
        n.minHeight = sv[slot];
        n.minHeightUnit = su[slot];
        return;
      case S.MaxWidth:
        n.maxWidth = sv[slot];
        n.maxWidthUnit = su[slot];
        return;
      case S.MaxWidth + 1:
        n.maxHeight = sv[slot];
        n.maxHeightUnit = su[slot];
        return;
      default:
        n.flexBasis = sv[slot];
        n.flexBasisUnit = su[slot];
        return;
    }
  if (slot < S.Position) {
    s = edgeSlot(su, S.Margin, 0);
    e.marginLeft = sv[s];
    e.marginLeftUnit = su[s];
    s = edgeSlot(su, S.Margin, 1);
    e.marginTop = sv[s];
    e.marginTopUnit = su[s];
    s = edgeSlot(su, S.Margin, 2);
    e.marginRight = sv[s];
    e.marginRightUnit = su[s];
    s = edgeSlot(su, S.Margin, 3);
    e.marginBottom = sv[s];
    e.marginBottomUnit = su[s];
  } else if (slot < S.Padding) {
    s = edgeSlot(su, S.Position, 0);
    e.insetLeft = sv[s];
    e.insetLeftUnit = su[s];
    s = edgeSlot(su, S.Position, 1);
    e.insetTop = sv[s];
    e.insetTopUnit = su[s];
    s = edgeSlot(su, S.Position, 2);
    e.insetRight = sv[s];
    e.insetRightUnit = su[s];
    s = edgeSlot(su, S.Position, 3);
    e.insetBottom = sv[s];
    e.insetBottomUnit = su[s];
    e.horizontalInsets =
      su[S.Position + Edge.Left] !== Unit.Undefined ||
      su[S.Position + Edge.Right] !== Unit.Undefined ||
      su[S.Position + Edge.All] !== Unit.Undefined ||
      su[S.Position + Edge.Horizontal] !== Unit.Undefined ||
      su[S.Position + Edge.Start] !== Unit.Undefined ||
      su[S.Position + Edge.End] !== Unit.Undefined;
    e.verticalInsets =
      su[S.Position + Edge.Top] !== Unit.Undefined ||
      su[S.Position + Edge.Bottom] !== Unit.Undefined ||
      su[S.Position + Edge.All] !== Unit.Undefined ||
      su[S.Position + Edge.Vertical] !== Unit.Undefined;
  } else if (slot < S.Border) {
    s = edgeSlot(su, S.Padding, 0);
    e.paddingLeft = sv[s];
    e.paddingLeftUnit = su[s];
    s = edgeSlot(su, S.Padding, 1);
    e.paddingTop = sv[s];
    e.paddingTopUnit = su[s];
    s = edgeSlot(su, S.Padding, 2);
    e.paddingRight = sv[s];
    e.paddingRightUnit = su[s];
    s = edgeSlot(su, S.Padding, 3);
    e.paddingBottom = sv[s];
    e.paddingBottomUnit = su[s];
  } else if (slot < S.Gap) {
    e.borderLeft = borderWidth(sv, su, edgeSlot(su, S.Border, 0));
    e.borderTop = borderWidth(sv, su, edgeSlot(su, S.Border, 1));
    e.borderRight = borderWidth(sv, su, edgeSlot(su, S.Border, 2));
    e.borderBottom = borderWidth(sv, su, edgeSlot(su, S.Border, 3));
  } else {
    s =
      su[S.Gap + Gutter.Column] !== Unit.Undefined
        ? S.Gap + Gutter.Column
        : S.Gap + Gutter.All;
    n.columnGap = sv[s];
    n.columnGapUnit = su[s];
    s =
      su[S.Gap + Gutter.Row] !== Unit.Undefined
        ? S.Gap + Gutter.Row
        : S.Gap + Gutter.All;
    n.rowGap = sv[s];
    n.rowGapUnit = su[s];
  }
}

/** Marks the node and those above it as needing layout. */
export function markDirtyAndPropagate(node: FlexNode): void {
  for (let n: FlexNode | null = node; n !== null && !n.isDirty; n = n.owner) {
    n.isDirty = true;
    n.computedFlexBasis = NaN;
  }
}

/**
 * Whether `v` is stored as Yoga stores it inline: a whole number of at most
 * 2047, which turns -0 into 0. Others are stored apart, exactly, and so is
 * whatever replaces them in the same property, -0 too.
 */
function packable(v: number): boolean {
  return v >= -2047 && v <= 2047 && Math.trunc(v) === v;
}

/** Sets length `slot` (S) to `value` in `unit`, marking the node dirty if that changes it. */
function setLength(
  n: FlexNode,
  slot: number,
  value: number,
  unit: number,
): void {
  if (unit === Unit.Point || unit === Unit.Percent) {
    if (value !== value || value === Infinity || value === -Infinity) {
      unit = Unit.Undefined;
      value = NaN;
    }
  } else value = NaN;
  const l = n.lengths;
  const old = l.values[slot];
  if (
    l.units[slot] === unit &&
    (old === value || (old !== old && value !== value))
  )
    return;
  if (value === value && l.exact[slot] === 0) {
    if (packable(value)) value = value === 0 ? 0 : value;
    else l.exact[slot] = 1;
  }
  l.values[slot] = value;
  l.units[slot] = unit;
  mirror(n, slot);
  markDirtyAndPropagate(n);
}

/** Whether an enum property's value `old` differs from `v`, marking the node dirty if it does. */
function changed(n: FlexNode, old: number, v: number): boolean {
  if (old === v) return false;
  markDirtyAndPropagate(n);
  return true;
}

/** Whether a number-valued property `old` (NaN: unset) differs from `v`. */
function numberChanged(old: number, v: number): boolean {
  return !(old === v || (old !== old && v !== v));
}

/**
 * Sets style property `prop` (Prop) to `value` in `unit` (Unit): enums are
 * Points, with Yoga's values, and Undefined puts back the default. As
 * Yoga's setters have it, minimums, maximums, padding and gaps take Auto as
 * points, and borders take anything as points.
 */
export function setNodeStyle(
  n: FlexNode,
  prop: number,
  value: number,
  unit: number,
): void {
  const unset = unit === Unit.Undefined;
  const v = unset ? NaN : Math.fround(value);
  const length =
    unit === Unit.Auto
      ? Unit.Auto
      : unit === Unit.Percent
        ? Unit.Percent
        : Unit.Point;
  const noAuto = unit === Unit.Percent ? Unit.Percent : Unit.Point;
  switch (prop) {
    case Prop.Width:
    case Prop.Height:
      setLength(n, S.Width + prop, v, length);
      return;
    case Prop.MinWidth:
    case Prop.MinHeight:
      setLength(n, S.MinWidth + prop - Prop.MinWidth, v, noAuto);
      return;
    case Prop.MaxWidth:
    case Prop.MaxHeight:
      setLength(n, S.MaxWidth + prop - Prop.MaxWidth, v, noAuto);
      return;
    case Prop.FlexBasis:
      setLength(n, S.FlexBasis, v, length);
      return;
    case Prop.FlexDirection: {
      const e = unset ? FlexDirection.Column : value | 0;
      if (changed(n, n.flexDirection, e)) n.flexDirection = e;
      return;
    }
    case Prop.FlexWrap: {
      const e = unset ? Wrap.NoWrap : value | 0;
      if (changed(n, n.flexWrap, e)) n.flexWrap = e;
      return;
    }
    case Prop.AlignItems: {
      const e = unset ? Align.Stretch : value | 0;
      if (changed(n, n.alignItems, e)) n.alignItems = e;
      return;
    }
    case Prop.AlignSelf: {
      const e = unset ? Align.Auto : value | 0;
      if (changed(n, n.alignSelf, e)) n.alignSelf = e;
      return;
    }
    case Prop.AlignContent: {
      const e = unset ? Align.FlexStart : value | 0;
      if (changed(n, n.alignContent, e)) n.alignContent = e;
      return;
    }
    case Prop.JustifyContent: {
      const e = unset ? Justify.FlexStart : value | 0;
      if (changed(n, n.justifyContent, e)) n.justifyContent = e;
      return;
    }
    case Prop.PositionType: {
      const e = unset ? PositionType.Relative : value | 0;
      if (changed(n, n.positionType, e)) n.positionType = e;
      return;
    }
    case Prop.Display: {
      const e = unset ? Display.Flex : value | 0;
      if (changed(n, n.display, e)) n.display = e;
      return;
    }
    case Prop.Overflow: {
      const e = unset ? Overflow.Visible : value | 0;
      if (changed(n, n.overflow, e)) n.overflow = e;
      return;
    }
    case Prop.FlexGrow:
      if (numberChanged(n.flexGrow, v)) {
        let g = v;
        if (g === g && !n.lengths.growExact) {
          if (packable(g)) g = g === 0 ? 0 : g;
          else n.lengths.growExact = true;
        }
        n.flexGrow = g;
        markDirtyAndPropagate(n);
      }
      return;
    case Prop.FlexShrink:
      if (numberChanged(n.flexShrink, v)) {
        let s = v;
        if (s === s && !n.lengths.shrinkExact) {
          if (packable(s)) s = s === 0 ? 0 : s;
          else n.lengths.shrinkExact = true;
        }
        n.flexShrink = s;
        markDirtyAndPropagate(n);
      }
      return;
    case Prop.AspectRatio:
      // Compared before a degenerate ratio (0, infinite) becomes unset.
      if (numberChanged(n.aspectRatio, v)) {
        n.aspectRatio = v === 0 || v === Infinity || v === -Infinity ? NaN : v;
        markDirtyAndPropagate(n);
      }
      return;
  }
  const base = prop - (prop % 10);
  const sub = prop - base;
  if (base === Prop.Padding && sub <= Edge.All)
    setLength(n, S.Padding + sub, v, noAuto);
  else if (base === Prop.Margin && sub <= Edge.All)
    setLength(n, S.Margin + sub, v, length);
  else if (base === Prop.Border && sub <= Edge.All)
    setLength(n, S.Border + sub, v, Unit.Point);
  else if (base === Prop.Position && sub <= Edge.All)
    setLength(n, S.Position + sub, v, length);
  else if (base === Prop.Gap && sub <= Gutter.All)
    setLength(n, S.Gap + sub, v, noAuto);
  else throw new Error("layout: bad style property");
}

/** Removes `child` from `parent`'s children (if it's there): its layout goes, and the parent is laid out again. */
export function removeChildNode(parent: FlexNode, child: FlexNode): void {
  const kids = parent.children;
  if (kids.length === 0) return;
  const owner = child.owner;
  const i = kids.indexOf(child);
  if (i < 0) return;
  kids.splice(i, 1);
  if (owner === parent) {
    resetLayout(child);
    child.owner = null;
  }
  markDirtyAndPropagate(parent);
}

/** Makes `child` the index'th child of `parent` (the last if out of range), taking it from any parent it had. */
export function insertChildNode(
  parent: FlexNode,
  child: FlexNode,
  index: number,
): void {
  if (child.owner !== null) removeChildNode(child.owner, child);
  if (parent.text) throw new Error("layout: a text node can't have children");
  const kids = parent.children;
  const count = kids.length;
  kids.splice(
    index >= 0 && index < count ? Math.trunc(index) : count,
    0,
    child,
  );
  child.owner = parent;
  markDirtyAndPropagate(parent);
}

/** Takes the node out of the tree: out of its parent's children (which isn't laid out again for it), and its children out of it. */
export function detachNode(n: FlexNode): void {
  const owner = n.owner;
  if (owner !== null) {
    const i = owner.children.indexOf(n);
    if (i >= 0) owner.children.splice(i, 1);
    n.owner = null;
  }
  for (const k of n.children) k.owner = null;
  n.children = [];
}

/** A text node's content changed: it's measured again. */
export function markNodeDirty(n: FlexNode): void {
  if (n.text) markDirtyAndPropagate(n);
}
