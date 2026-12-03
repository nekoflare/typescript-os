// Flexbox layout: lays out a tree of ./node's nodes. Yoga's algorithm
// (CalculateLayout, flex lines, absolute layout, baselines, the measurement
// cache, rounding to the pixel grid), step for step, for what ./node keeps:
// left to right, a point scale factor of 1, no errata, no display: contents,
// no baseline functions. Floats as ./node says: `Math.fround` around every
// operation on them, in the order C++ does them (left to right), none fused
// (no multiply and add in one rounding); the pixel grid's rounding is in
// doubles, as it is in Yoga.
import {
  Align,
  C,
  Display,
  FlexDirection,
  FlexNode,
  Justify,
  Overflow,
  PositionType,
  Sizing,
  Unit,
  Wrap,
  resetCachedLayout,
  resetLayout,
} from "./node";

/** Sizes a text node: (its id, the width and height available, and their MeasureModes) -> [width, height]. */
export type MeasureFunc = (
  id: number,
  width: number,
  widthMode: number,
  height: number,
  heightMode: number,
) => [number, number];

const EPSILON = Math.fround(0.0001);
const HUNDREDTH = Math.fround(0.01);
const FLT_MAX = 3.4028234663852886e38;

const enum Edge4 {
  Left = 0,
  Top,
  Right,
  Bottom,
}

const enum Dim {
  Width = 0,
  Height,
}

// ---------------------------------------------------------------- numbers

function maxOrDefined(a: number, b: number): number {
  if (a === a && b === b) return a < b ? b : a;
  return a !== a ? b : a;
}

function minOrDefined(a: number, b: number): number {
  if (a === a && b === b) return b < a ? b : a;
  return a !== a ? b : a;
}

/** Whether floats a and b are within 0.0001 (or both undefined). */
function inexactEquals(a: number, b: number): boolean {
  if (a === a && b === b) return Math.abs(Math.fround(a - b)) < EPSILON;
  return a !== a && b !== b;
}

/** inexactEquals, of doubles. */
function inexactEqualsDouble(a: number, b: number): boolean {
  if (a === a && b === b) return Math.abs(a - b) < 0.0001;
  return a !== a && b !== b;
}

/** C's round(): halves away from zero. */
function roundHalfAway(x: number): number {
  const t = Math.trunc(x);
  if (Math.abs(x - t) >= 0.5) return x < 0 ? t - 1 : t + 1;
  return t;
}

// ---------------------------------------------------------------- axes

function isRow(axis: number): boolean {
  return axis === FlexDirection.Row || axis === FlexDirection.RowReverse;
}

function isColumn(axis: number): boolean {
  return axis === FlexDirection.Column || axis === FlexDirection.ColumnReverse;
}

function crossDirection(axis: number): number {
  return isColumn(axis) ? FlexDirection.Row : FlexDirection.Column;
}

function flexStartEdge(axis: number): number {
  switch (axis) {
    case FlexDirection.Column:
      return Edge4.Top;
    case FlexDirection.ColumnReverse:
      return Edge4.Bottom;
    case FlexDirection.Row:
      return Edge4.Left;
    default:
      return Edge4.Right;
  }
}

function flexEndEdge(axis: number): number {
  switch (axis) {
    case FlexDirection.Column:
      return Edge4.Bottom;
    case FlexDirection.ColumnReverse:
      return Edge4.Top;
    case FlexDirection.Row:
      return Edge4.Right;
    default:
      return Edge4.Left;
  }
}

function inlineStartEdge(axis: number): number {
  return isRow(axis) ? Edge4.Left : Edge4.Top;
}

function inlineEndEdge(axis: number): number {
  return isRow(axis) ? Edge4.Right : Edge4.Bottom;
}

function dimension(axis: number): number {
  return isRow(axis) ? Dim.Width : Dim.Height;
}

function needsTrailingPosition(axis: number): boolean {
  return (
    axis === FlexDirection.RowReverse || axis === FlexDirection.ColumnReverse
  );
}

// ---------------------------------------------------------------- style

/** A length (value, unit) resolved against `ref`: undefined (NaN) unless points or a percentage. */
function lengthOf(v: number, unit: number, ref: number): number {
  if (unit === Unit.Point) return v;
  if (unit === Unit.Percent)
    return Math.fround(Math.fround(v * ref) * HUNDREDTH);
  return NaN;
}

function margin(n: FlexNode, edge: number, widthSize: number): number {
  let v: number;
  switch (edge) {
    case Edge4.Left:
      v = lengthOf(n.edges.marginLeft, n.edges.marginLeftUnit, widthSize);
      break;
    case Edge4.Top:
      v = lengthOf(n.edges.marginTop, n.edges.marginTopUnit, widthSize);
      break;
    case Edge4.Right:
      v = lengthOf(n.edges.marginRight, n.edges.marginRightUnit, widthSize);
      break;
    default:
      v = lengthOf(n.edges.marginBottom, n.edges.marginBottomUnit, widthSize);
  }
  return v !== v ? 0 : v;
}

function marginUnit(n: FlexNode, edge: number): number {
  switch (edge) {
    case Edge4.Left:
      return n.edges.marginLeftUnit;
    case Edge4.Top:
      return n.edges.marginTopUnit;
    case Edge4.Right:
      return n.edges.marginRightUnit;
    default:
      return n.edges.marginBottomUnit;
  }
}

function position(n: FlexNode, edge: number, axisSize: number): number {
  let v: number;
  switch (edge) {
    case Edge4.Left:
      v = lengthOf(n.edges.insetLeft, n.edges.insetLeftUnit, axisSize);
      break;
    case Edge4.Top:
      v = lengthOf(n.edges.insetTop, n.edges.insetTopUnit, axisSize);
      break;
    case Edge4.Right:
      v = lengthOf(n.edges.insetRight, n.edges.insetRightUnit, axisSize);
      break;
    default:
      v = lengthOf(n.edges.insetBottom, n.edges.insetBottomUnit, axisSize);
  }
  return v !== v ? 0 : v;
}

function positionUnit(n: FlexNode, edge: number): number {
  switch (edge) {
    case Edge4.Left:
      return n.edges.insetLeftUnit;
    case Edge4.Top:
      return n.edges.insetTopUnit;
    case Edge4.Right:
      return n.edges.insetRightUnit;
    default:
      return n.edges.insetBottomUnit;
  }
}

function border(n: FlexNode, edge: number): number {
  switch (edge) {
    case Edge4.Left:
      return n.edges.borderLeft;
    case Edge4.Top:
      return n.edges.borderTop;
    case Edge4.Right:
      return n.edges.borderRight;
    default:
      return n.edges.borderBottom;
  }
}

function padding(n: FlexNode, edge: number, widthSize: number): number {
  let v: number;
  switch (edge) {
    case Edge4.Left:
      v = lengthOf(n.edges.paddingLeft, n.edges.paddingLeftUnit, widthSize);
      break;
    case Edge4.Top:
      v = lengthOf(n.edges.paddingTop, n.edges.paddingTopUnit, widthSize);
      break;
    case Edge4.Right:
      v = lengthOf(n.edges.paddingRight, n.edges.paddingRightUnit, widthSize);
      break;
    default:
      v = lengthOf(n.edges.paddingBottom, n.edges.paddingBottomUnit, widthSize);
  }
  return maxOrDefined(v, 0);
}

function marginIsAuto(n: FlexNode, edge: number): boolean {
  return marginUnit(n, edge) === Unit.Auto;
}

function positionDefined(n: FlexNode, edge: number): boolean {
  return positionUnit(n, edge) !== Unit.Undefined;
}

function positionIsAuto(n: FlexNode, edge: number): boolean {
  return positionUnit(n, edge) === Unit.Auto;
}

function paddingAndBorder(
  n: FlexNode,
  edge: number,
  widthSize: number,
): number {
  return Math.fround(padding(n, edge, widthSize) + border(n, edge));
}

function marginForAxis(n: FlexNode, axis: number, widthSize: number): number {
  return Math.fround(
    margin(n, inlineStartEdge(axis), widthSize) +
      margin(n, inlineEndEdge(axis), widthSize),
  );
}

function borderForAxis(n: FlexNode, axis: number): number {
  return Math.fround(
    border(n, inlineStartEdge(axis)) + border(n, inlineEndEdge(axis)),
  );
}

function paddingAndBorderForAxis(
  n: FlexNode,
  axis: number,
  widthSize: number,
): number {
  return Math.fround(
    paddingAndBorder(n, inlineStartEdge(axis), widthSize) +
      paddingAndBorder(n, inlineEndEdge(axis), widthSize),
  );
}

function gapForAxis(n: FlexNode, axis: number, ownerSize: number): number {
  return maxOrDefined(
    isRow(axis)
      ? lengthOf(n.columnGap, n.columnGapUnit, ownerSize)
      : lengthOf(n.rowGap, n.rowGapUnit, ownerSize),
    0,
  );
}

function resolvedMin(n: FlexNode, dim: number, ref: number): number {
  return dim === Dim.Width
    ? lengthOf(n.minWidth, n.minWidthUnit, ref)
    : lengthOf(n.minHeight, n.minHeightUnit, ref);
}

function resolvedMax(n: FlexNode, dim: number, ref: number): number {
  return dim === Dim.Width
    ? lengthOf(n.maxWidth, n.maxWidthUnit, ref)
    : lengthOf(n.maxHeight, n.maxHeightUnit, ref);
}

/** The dimension to lay out with: the maximum where it's the minimum too, else the dimension. */
function processDimensions(n: FlexNode): void {
  if (
    n.maxWidthUnit !== Unit.Undefined &&
    n.maxWidthUnit === n.minWidthUnit &&
    inexactEquals(n.maxWidth, n.minWidth)
  ) {
    n.pwv = n.maxWidth;
    n.pwu = n.maxWidthUnit;
  } else {
    n.pwv = n.styleWidth;
    n.pwu = n.styleWidthUnit;
  }
  if (
    n.maxHeightUnit !== Unit.Undefined &&
    n.maxHeightUnit === n.minHeightUnit &&
    inexactEquals(n.maxHeight, n.minHeight)
  ) {
    n.phv = n.maxHeight;
    n.phu = n.maxHeightUnit;
  } else {
    n.phv = n.styleHeight;
    n.phu = n.styleHeightUnit;
  }
}

/** The processed dimension `dim` resolved against `ref`. */
function resolvedDimension(n: FlexNode, dim: number, ref: number): number {
  const unit = dim === Dim.Width ? n.pwu : n.phu;
  const v = dim === Dim.Width ? n.pwv : n.phv;
  if (unit === Unit.Point) return v;
  if (unit === Unit.Percent)
    return Math.fround(Math.fround(v * ref) * HUNDREDTH);
  return NaN;
}

function hasDefiniteLength(
  n: FlexNode,
  dim: number,
  ownerSize: number,
): boolean {
  const v = resolvedDimension(n, dim, ownerSize);
  return v === v && v >= 0;
}

function resolveFlexGrow(n: FlexNode): number {
  if (n.owner === null) return 0;
  const g = n.flexGrow;
  return g === g ? g : 0;
}

function resolveFlexShrink(n: FlexNode): number {
  if (n.owner === null) return 0;
  const s = n.flexShrink;
  return s === s ? s : 0;
}

function isNodeFlexible(n: FlexNode): boolean {
  return (
    n.positionType !== PositionType.Absolute &&
    (resolveFlexGrow(n) !== 0 || resolveFlexShrink(n) !== 0)
  );
}

function resolveChildAlignment(node: FlexNode, child: FlexNode): number {
  const align =
    child.alignSelf === Align.Auto ? node.alignItems : child.alignSelf;
  if (align === Align.Baseline && isColumn(node.flexDirection))
    return Align.FlexStart;
  return align;
}

function fallbackAlign(align: number): number {
  return align === Align.SpaceBetween ||
    align === Align.Stretch ||
    align === Align.SpaceAround ||
    align === Align.SpaceEvenly
    ? Align.FlexStart
    : align;
}

function fallbackJustify(justify: number): number {
  return justify === Justify.SpaceBetween ||
    justify === Justify.SpaceAround ||
    justify === Justify.SpaceEvenly
    ? Justify.FlexStart
    : justify;
}

// ---------------------------------------------------------------- layout results

function measured(n: FlexNode, dim: number): number {
  return dim === Dim.Width ? n.measuredWidth : n.measuredHeight;
}

function setMeasured(n: FlexNode, dim: number, v: number): void {
  if (dim === Dim.Width) n.measuredWidth = v;
  else n.measuredHeight = v;
}

/** Its position from its parent's edge `edge`. */
function pos(n: FlexNode, edge: number): number {
  switch (edge) {
    case Edge4.Left:
      return n.left;
    case Edge4.Top:
      return n.top;
    case Edge4.Right:
      return n.right;
    default:
      return n.bottom;
  }
}

function setPos(n: FlexNode, edge: number, v: number): void {
  switch (edge) {
    case Edge4.Left:
      n.left = v;
      break;
    case Edge4.Top:
      n.top = v;
      break;
    case Edge4.Right:
      n.right = v;
      break;
    default:
      n.bottom = v;
  }
}

/** The border and padding it was laid out with. */
function layoutBorder(n: FlexNode, edge: number): number {
  switch (edge) {
    case Edge4.Left:
      return n.edges.layoutBorderLeft;
    case Edge4.Top:
      return n.edges.layoutBorderTop;
    case Edge4.Right:
      return n.edges.layoutBorderRight;
    default:
      return n.edges.layoutBorderBottom;
  }
}

function layoutPadding(n: FlexNode, edge: number): number {
  switch (edge) {
    case Edge4.Left:
      return n.edges.layoutPaddingLeft;
    case Edge4.Top:
      return n.edges.layoutPaddingTop;
    case Edge4.Right:
      return n.edges.layoutPaddingRight;
    default:
      return n.edges.layoutPaddingBottom;
  }
}

function isLayoutDimensionDefined(n: FlexNode, axis: number): boolean {
  const v = measured(n, dimension(axis));
  return v === v && v >= 0;
}

function dimensionWithMargin(
  n: FlexNode,
  axis: number,
  widthSize: number,
): number {
  return Math.fround(
    measured(n, dimension(axis)) + marginForAxis(n, axis, widthSize),
  );
}

/** Where `n` (in `containingNode`) is on `axis` from the far edge, if `position` is from the near one. */
function positionOfOppositeEdge(
  position: number,
  axis: number,
  containingNode: FlexNode,
  n: FlexNode,
): number {
  const dim = dimension(axis);
  return Math.fround(
    Math.fround(measured(containingNode, dim) - measured(n, dim)) - position,
  );
}

function setChildTrailingPosition(
  node: FlexNode,
  child: FlexNode,
  axis: number,
): void {
  setPos(
    child,
    flexEndEdge(axis),
    positionOfOppositeEdge(pos(child, flexStartEdge(axis)), axis, node, child),
  );
}

/** Its inset on `axis`: the start one if it's set, else minus the end one; none if it's static. */
function relativePosition(n: FlexNode, axis: number, axisSize: number): number {
  if (n.positionType === PositionType.Static) return 0;
  const start = inlineStartEdge(axis);
  if (positionDefined(n, start) && !positionIsAuto(n, start))
    return position(n, start, axisSize);
  return Math.fround(-1 * position(n, inlineEndEdge(axis), axisSize));
}

/** Its initial position in its owner: its margins and insets. */
function setPosition(
  n: FlexNode,
  ownerWidth: number,
  ownerHeight: number,
): void {
  const mainAxis = n.flexDirection;
  const crossAxis = crossDirection(mainAxis);
  const row = isRow(mainAxis);
  const relativeMain = relativePosition(
    n,
    mainAxis,
    row ? ownerWidth : ownerHeight,
  );
  const relativeCross = relativePosition(
    n,
    crossAxis,
    row ? ownerHeight : ownerWidth,
  );
  setPos(
    n,
    inlineStartEdge(mainAxis),
    Math.fround(
      margin(n, inlineStartEdge(mainAxis), ownerWidth) + relativeMain,
    ),
  );
  setPos(
    n,
    inlineEndEdge(mainAxis),
    Math.fround(margin(n, inlineEndEdge(mainAxis), ownerWidth) + relativeMain),
  );
  setPos(
    n,
    inlineStartEdge(crossAxis),
    Math.fround(
      margin(n, inlineStartEdge(crossAxis), ownerWidth) + relativeCross,
    ),
  );
  setPos(
    n,
    inlineEndEdge(crossAxis),
    Math.fround(
      margin(n, inlineEndEdge(crossAxis), ownerWidth) + relativeCross,
    ),
  );
}

// ---------------------------------------------------------------- bounds

function boundAxisWithinMinAndMax(
  n: FlexNode,
  axis: number,
  value: number,
  axisSize: number,
  widthSize: number,
): number {
  const dim = dimension(axis);
  const min = resolvedMin(n, dim, axisSize);
  const max = resolvedMax(n, dim, axisSize);
  if (max >= 0 && value > max) return max;
  if (min >= 0 && value < min) return min;
  return value;
}

/** `value` within the node's minimum and maximum on `axis`, and no less than its padding and border. */
function boundAxis(
  n: FlexNode,
  axis: number,
  value: number,
  axisSize: number,
  widthSize: number,
): number {
  return maxOrDefined(
    boundAxisWithinMinAndMax(n, axis, value, axisSize, widthSize),
    paddingAndBorderForAxis(n, axis, widthSize),
  );
}

/** What constrainMaxSizeForMode leaves. */
let constrainedSizing = 0;
let constrainedSize = 0;

function constrainMaxSizeForMode(
  n: FlexNode,
  axis: number,
  ownerAxisSize: number,
  ownerWidth: number,
  sizing: number,
  size: number,
): void {
  const maxSize = Math.fround(
    resolvedMax(n, dimension(axis), ownerAxisSize) +
      marginForAxis(n, axis, ownerWidth),
  );
  constrainedSizing = sizing;
  constrainedSize = size;
  if (sizing === Sizing.MaxContent) {
    if (maxSize === maxSize) {
      constrainedSizing = Sizing.FitContent;
      constrainedSize = maxSize;
    }
  } else if (!(maxSize !== maxSize || size < maxSize))
    constrainedSize = maxSize;
}

// ---------------------------------------------------------------- measuring

let measureFunc: MeasureFunc | null = null;
let measureThrew = false;
let measureError: unknown = undefined;
/** What measure leaves. */
let measuredWidth = 0;
let measuredHeight = 0;

/** Sizes a text node with the measure callback; once it throws, the rest of the layout gets zeros. */
function measure(
  n: FlexNode,
  width: number,
  widthMode: number,
  height: number,
  heightMode: number,
): void {
  let w = 0;
  let h = 0;
  if (!measureThrew && measureFunc !== null) {
    try {
      const size = measureFunc(n.id, width, widthMode, height, heightMode);
      w = Math.fround(size[0]);
      h = Math.fround(size[1]);
    } catch (e) {
      measureThrew = true;
      measureError = e;
      w = 0;
      h = 0;
    }
  }
  if (h !== h || h < 0 || w !== w || w < 0) {
    w = maxOrDefined(0, w);
    h = maxOrDefined(0, h);
  }
  measuredWidth = w;
  measuredHeight = h;
}

/** Yoga's MeasureMode for a Sizing. */
function measureMode(sizing: number): number {
  return sizing === Sizing.StretchFit
    ? 1
    : sizing === Sizing.MaxContent
      ? 0
      : 2;
}

function measureNodeWithMeasureFunc(
  node: FlexNode,
  availableWidth: number,
  availableHeight: number,
  widthSizing: number,
  heightSizing: number,
  ownerWidth: number,
  ownerHeight: number,
): void {
  if (widthSizing === Sizing.MaxContent) availableWidth = NaN;
  if (heightSizing === Sizing.MaxContent) availableHeight = NaN;
  const paddingAndBorderAxisRow = Math.fround(
    Math.fround(
      Math.fround(
        layoutPadding(node, Edge4.Left) + layoutPadding(node, Edge4.Right),
      ) + layoutBorder(node, Edge4.Left),
    ) + layoutBorder(node, Edge4.Right),
  );
  const paddingAndBorderAxisColumn = Math.fround(
    Math.fround(
      Math.fround(
        layoutPadding(node, Edge4.Top) + layoutPadding(node, Edge4.Bottom),
      ) + layoutBorder(node, Edge4.Top),
    ) + layoutBorder(node, Edge4.Bottom),
  );
  // Never measured with a negative size.
  const innerWidth =
    availableWidth !== availableWidth
      ? availableWidth
      : maxOrDefined(0, Math.fround(availableWidth - paddingAndBorderAxisRow));
  const innerHeight =
    availableHeight !== availableHeight
      ? availableHeight
      : maxOrDefined(
          0,
          Math.fround(availableHeight - paddingAndBorderAxisColumn),
        );
  if (widthSizing === Sizing.StretchFit && heightSizing === Sizing.StretchFit) {
    // Both are known: no need to measure.
    setMeasured(
      node,
      Dim.Width,
      boundAxis(
        node,
        FlexDirection.Row,
        availableWidth,
        ownerWidth,
        ownerWidth,
      ),
    );
    setMeasured(
      node,
      Dim.Height,
      boundAxis(
        node,
        FlexDirection.Column,
        availableHeight,
        ownerHeight,
        ownerWidth,
      ),
    );
    return;
  }
  measure(
    node,
    innerWidth,
    measureMode(widthSizing),
    innerHeight,
    measureMode(heightSizing),
  );
  setMeasured(
    node,
    Dim.Width,
    boundAxis(
      node,
      FlexDirection.Row,
      widthSizing === Sizing.MaxContent || widthSizing === Sizing.FitContent
        ? Math.fround(measuredWidth + paddingAndBorderAxisRow)
        : availableWidth,
      ownerWidth,
      ownerWidth,
    ),
  );
  setMeasured(
    node,
    Dim.Height,
    boundAxis(
      node,
      FlexDirection.Column,
      heightSizing === Sizing.MaxContent || heightSizing === Sizing.FitContent
        ? Math.fround(measuredHeight + paddingAndBorderAxisColumn)
        : availableHeight,
      ownerHeight,
      ownerWidth,
    ),
  );
}

/** A node without children: the size available, or its padding and border. */
function measureNodeWithoutChildren(
  node: FlexNode,
  availableWidth: number,
  availableHeight: number,
  widthSizing: number,
  heightSizing: number,
  ownerWidth: number,
  ownerHeight: number,
): void {
  let width = availableWidth;
  if (widthSizing === Sizing.MaxContent || widthSizing === Sizing.FitContent)
    width = Math.fround(
      Math.fround(
        Math.fround(
          layoutPadding(node, Edge4.Left) + layoutPadding(node, Edge4.Right),
        ) + layoutBorder(node, Edge4.Left),
      ) + layoutBorder(node, Edge4.Right),
    );
  setMeasured(
    node,
    Dim.Width,
    boundAxis(node, FlexDirection.Row, width, ownerWidth, ownerWidth),
  );
  let height = availableHeight;
  if (heightSizing === Sizing.MaxContent || heightSizing === Sizing.FitContent)
    height = Math.fround(
      Math.fround(
        Math.fround(
          layoutPadding(node, Edge4.Top) + layoutPadding(node, Edge4.Bottom),
        ) + layoutBorder(node, Edge4.Top),
      ) + layoutBorder(node, Edge4.Bottom),
    );
  setMeasured(
    node,
    Dim.Height,
    boundAxis(node, FlexDirection.Column, height, ownerHeight, ownerWidth),
  );
}

/** Measuring a node whose size is known needs no look inside: whether it was. */
function measureNodeWithFixedSize(
  node: FlexNode,
  availableWidth: number,
  availableHeight: number,
  widthSizing: number,
  heightSizing: number,
  ownerWidth: number,
  ownerHeight: number,
): boolean {
  if (
    (availableWidth === availableWidth &&
      widthSizing === Sizing.FitContent &&
      availableWidth <= 0) ||
    (availableHeight === availableHeight &&
      heightSizing === Sizing.FitContent &&
      availableHeight <= 0) ||
    (widthSizing === Sizing.StretchFit && heightSizing === Sizing.StretchFit)
  ) {
    setMeasured(
      node,
      Dim.Width,
      boundAxis(
        node,
        FlexDirection.Row,
        availableWidth !== availableWidth ||
          (widthSizing === Sizing.FitContent && availableWidth < 0)
          ? 0
          : availableWidth,
        ownerWidth,
        ownerWidth,
      ),
    );
    setMeasured(
      node,
      Dim.Height,
      boundAxis(
        node,
        FlexDirection.Column,
        availableHeight !== availableHeight ||
          (heightSizing === Sizing.FitContent && availableHeight < 0)
          ? 0
          : availableHeight,
        ownerHeight,
        ownerWidth,
      ),
    );
    return true;
  }
  return false;
}

function zeroOutLayoutRecursively(node: FlexNode): void {
  resetLayout(node);
  node.width = 0;
  node.height = 0;
  node.hasNewLayout = true;
  for (const child of node.children) zeroOutLayoutRecursively(child);
}

function calculateAvailableInnerDimension(
  node: FlexNode,
  dim: number,
  availableDim: number,
  paddingAndBorder: number,
  ownerDim: number,
): number {
  let availableInnerDim = Math.fround(availableDim - paddingAndBorder);
  // The maximum overrides the dimension, and the minimum both.
  if (availableInnerDim === availableInnerDim) {
    const minDim = resolvedMin(node, dim, ownerDim);
    const minInnerDim =
      minDim !== minDim ? 0 : Math.fround(minDim - paddingAndBorder);
    const maxDim = resolvedMax(node, dim, ownerDim);
    const maxInnerDim =
      maxDim !== maxDim ? FLT_MAX : Math.fround(maxDim - paddingAndBorder);
    availableInnerDim = maxOrDefined(
      minOrDefined(availableInnerDim, maxInnerDim),
      minInnerDim,
    );
  }
  return availableInnerDim;
}

// ---------------------------------------------------------------- flex basis

function computeFlexBasisForChild(
  node: FlexNode,
  child: FlexNode,
  width: number,
  widthSizing: number,
  height: number,
  ownerWidth: number,
  ownerHeight: number,
  heightSizing: number,
  depth: number,
  generation: number,
): void {
  const mainAxis = node.flexDirection;
  const isMainAxisRow = isRow(mainAxis);
  const mainAxisSize = isMainAxisRow ? width : height;
  const mainAxisOwnerSize = isMainAxisRow ? ownerWidth : ownerHeight;

  let childWidth = NaN;
  let childHeight = NaN;
  let childWidthSizing = Sizing.MaxContent;
  let childHeightSizing = Sizing.MaxContent;

  const resolvedFlexBasis = lengthOf(
    child.flexBasis,
    child.flexBasisUnit,
    mainAxisOwnerSize,
  );
  const isRowStyleDimDefined = hasDefiniteLength(child, Dim.Width, ownerWidth);
  const isColumnStyleDimDefined = hasDefiniteLength(
    child,
    Dim.Height,
    ownerHeight,
  );

  if (
    resolvedFlexBasis === resolvedFlexBasis &&
    mainAxisSize === mainAxisSize
  ) {
    if (child.computedFlexBasis !== child.computedFlexBasis)
      child.computedFlexBasis = maxOrDefined(
        resolvedFlexBasis,
        paddingAndBorderForAxis(child, mainAxis, ownerWidth),
      );
  } else if (isMainAxisRow && isRowStyleDimDefined) {
    // The width is definite: it's the flex basis.
    child.computedFlexBasis = maxOrDefined(
      resolvedDimension(child, Dim.Width, ownerWidth),
      paddingAndBorderForAxis(child, FlexDirection.Row, ownerWidth),
    );
  } else if (!isMainAxisRow && isColumnStyleDimDefined) {
    // The height is definite: it's the flex basis.
    child.computedFlexBasis = maxOrDefined(
      resolvedDimension(child, Dim.Height, ownerHeight),
      paddingAndBorderForAxis(child, FlexDirection.Column, ownerWidth),
    );
  } else {
    // The flex basis and hypothetical main size (the flex basis, clamped).
    const marginRow = marginForAxis(child, FlexDirection.Row, ownerWidth);
    const marginColumn = marginForAxis(child, FlexDirection.Column, ownerWidth);

    if (isRowStyleDimDefined) {
      childWidth = Math.fround(
        resolvedDimension(child, Dim.Width, ownerWidth) + marginRow,
      );
      childWidthSizing = Sizing.StretchFit;
    }
    if (isColumnStyleDimDefined) {
      childHeight = Math.fround(
        resolvedDimension(child, Dim.Height, ownerHeight) + marginColumn,
      );
      childHeightSizing = Sizing.StretchFit;
    }

    // Not in the spec, but what browsers do with overflow.
    if (
      (!isMainAxisRow && node.overflow === Overflow.Scroll) ||
      node.overflow !== Overflow.Scroll
    ) {
      if (childWidth !== childWidth && width === width) {
        childWidth = width;
        childWidthSizing = Sizing.FitContent;
      }
    }
    if (
      (isMainAxisRow && node.overflow === Overflow.Scroll) ||
      node.overflow !== Overflow.Scroll
    ) {
      if (childHeight !== childHeight && height === height) {
        childHeight = height;
        childHeightSizing = Sizing.FitContent;
      }
    }

    const aspectRatio = child.aspectRatio;
    if (aspectRatio === aspectRatio) {
      if (!isMainAxisRow && childWidthSizing === Sizing.StretchFit) {
        childHeight = Math.fround(
          marginColumn +
            Math.fround(Math.fround(childWidth - marginRow) / aspectRatio),
        );
        childHeightSizing = Sizing.StretchFit;
      } else if (isMainAxisRow && childHeightSizing === Sizing.StretchFit) {
        childWidth = Math.fround(
          marginRow +
            Math.fround(Math.fround(childHeight - marginColumn) * aspectRatio),
        );
        childWidthSizing = Sizing.StretchFit;
      }
    }

    // Stretched across with no size of its own: measured at the inner width.
    const hasExactWidth = width === width && widthSizing === Sizing.StretchFit;
    const childWidthStretch =
      resolveChildAlignment(node, child) === Align.Stretch &&
      childWidthSizing !== Sizing.StretchFit;
    if (
      !isMainAxisRow &&
      !isRowStyleDimDefined &&
      hasExactWidth &&
      childWidthStretch
    ) {
      childWidth = width;
      childWidthSizing = Sizing.StretchFit;
      if (aspectRatio === aspectRatio) {
        childHeight = Math.fround(
          Math.fround(childWidth - marginRow) / aspectRatio,
        );
        childHeightSizing = Sizing.StretchFit;
      }
    }

    const hasExactHeight =
      height === height && heightSizing === Sizing.StretchFit;
    const childHeightStretch =
      resolveChildAlignment(node, child) === Align.Stretch &&
      childHeightSizing !== Sizing.StretchFit;
    if (
      isMainAxisRow &&
      !isColumnStyleDimDefined &&
      hasExactHeight &&
      childHeightStretch
    ) {
      childHeight = height;
      childHeightSizing = Sizing.StretchFit;
      if (aspectRatio === aspectRatio) {
        childWidth = Math.fround(
          Math.fround(childHeight - marginColumn) * aspectRatio,
        );
        childWidthSizing = Sizing.StretchFit;
      }
    }

    constrainMaxSizeForMode(
      child,
      FlexDirection.Row,
      ownerWidth,
      ownerWidth,
      childWidthSizing,
      childWidth,
    );
    childWidthSizing = constrainedSizing;
    childWidth = constrainedSize;
    constrainMaxSizeForMode(
      child,
      FlexDirection.Column,
      ownerHeight,
      ownerWidth,
      childHeightSizing,
      childHeight,
    );
    childHeightSizing = constrainedSizing;
    childHeight = constrainedSize;

    calculateLayoutInternal(
      child,
      childWidth,
      childHeight,
      childWidthSizing,
      childHeightSizing,
      ownerWidth,
      ownerHeight,
      false,
      depth,
      generation,
    );

    child.computedFlexBasis = maxOrDefined(
      measured(child, dimension(mainAxis)),
      paddingAndBorderForAxis(child, mainAxis, ownerWidth),
    );
  }
}

/** Every child's flex basis, and their sum with their margins. */
function computeFlexBasisForChildren(
  node: FlexNode,
  availableInnerWidth: number,
  availableInnerHeight: number,
  widthSizing: number,
  heightSizing: number,
  mainAxis: number,
  performLayout: boolean,
  depth: number,
  generation: number,
): number {
  let totalOuterFlexBasis = 0;
  let singleFlexChild: FlexNode | null = null;
  const children = node.children;
  const sizingMainDim = isRow(mainAxis) ? widthSizing : heightSizing;
  // A single child that grows and shrinks gets a flex basis of 0 rather
  // than being measured and then flexed to fit exactly.
  if (sizingMainDim === Sizing.StretchFit) {
    for (const child of children) {
      if (isNodeFlexible(child)) {
        if (
          singleFlexChild !== null ||
          inexactEquals(resolveFlexGrow(child), 0) ||
          inexactEquals(resolveFlexShrink(child), 0)
        ) {
          singleFlexChild = null;
          break;
        }
        singleFlexChild = child;
      }
    }
  }

  for (const child of children) {
    processDimensions(child);
    if (child.display === Display.None) {
      zeroOutLayoutRecursively(child);
      child.hasNewLayout = true;
      child.isDirty = false;
      continue;
    }
    if (performLayout)
      setPosition(child, availableInnerWidth, availableInnerHeight);
    if (child.positionType === PositionType.Absolute) continue;
    if (child === singleFlexChild) child.computedFlexBasis = 0;
    else
      computeFlexBasisForChild(
        node,
        child,
        availableInnerWidth,
        widthSizing,
        availableInnerHeight,
        availableInnerWidth,
        availableInnerHeight,
        heightSizing,
        depth,
        generation,
      );
    totalOuterFlexBasis = Math.fround(
      totalOuterFlexBasis +
        Math.fround(
          child.computedFlexBasis +
            marginForAxis(child, mainAxis, availableInnerWidth),
        ),
    );
  }
  return totalOuterFlexBasis;
}

// ---------------------------------------------------------------- flex lines

/** A flex line: its children from `start` to `end` that are in the flow (neither hidden nor absolute). */
class FlexLine {
  start = 0;
  end = 0;
  /** How many children are in the flow, and the last of them. */
  count = 0;
  last = -1;
  sizeConsumed = 0;
  numberOfAutoMargins = 0;
  totalFlexGrowFactors = 0;
  totalFlexShrinkScaledFactors = 0;
  remainingFreeSpace = 0;
  mainDim = 0;
  crossDim = 0;
}

function inFlow(child: FlexNode): boolean {
  return (
    child.display !== Display.None &&
    child.positionType !== PositionType.Absolute
  );
}

/** The flex line that starts at child `start` (its end is where the next starts). */
function calculateFlexLine(
  line: FlexLine,
  node: FlexNode,
  ownerWidth: number,
  mainAxisOwnerSize: number,
  availableInnerWidth: number,
  availableInnerMainDim: number,
  start: number,
  lineCount: number,
): void {
  const children = node.children;
  let sizeConsumed = 0;
  let totalFlexGrowFactors = 0;
  let totalFlexShrinkScaledFactors = 0;
  let numberOfAutoMargins = 0;
  let first = -1;
  let count = 0;
  let last = -1;
  let sizeConsumedIncludingMinConstraint = 0;
  const mainAxis = node.flexDirection;
  const isNodeFlexWrap = node.flexWrap !== Wrap.NoWrap;
  const gap = gapForAxis(node, mainAxis, availableInnerMainDim);

  // Children until the line is full.
  let i = start;
  for (; i < children.length; i++) {
    const child = children[i];
    if (!inFlow(child)) continue;
    if (first < 0) first = i;
    if (marginIsAuto(child, flexStartEdge(mainAxis))) numberOfAutoMargins++;
    if (marginIsAuto(child, flexEndEdge(mainAxis))) numberOfAutoMargins++;
    child.lineIndex = lineCount;
    const childMarginMainAxis = marginForAxis(
      child,
      mainAxis,
      availableInnerWidth,
    );
    const childLeadingGapMainAxis = i === first ? 0 : gap;
    const flexBasisWithMinAndMaxConstraints = boundAxisWithinMinAndMax(
      child,
      mainAxis,
      child.computedFlexBasis,
      mainAxisOwnerSize,
      ownerWidth,
    );
    // Wrapping, and this one doesn't fit: the line ends before it.
    if (
      Math.fround(
        Math.fround(
          Math.fround(
            sizeConsumedIncludingMinConstraint +
              flexBasisWithMinAndMaxConstraints,
          ) + childMarginMainAxis,
        ) + childLeadingGapMainAxis,
      ) > availableInnerMainDim &&
      isNodeFlexWrap &&
      count > 0
    )
      break;
    const outer = Math.fround(
      Math.fround(flexBasisWithMinAndMaxConstraints + childMarginMainAxis) +
        childLeadingGapMainAxis,
    );
    sizeConsumedIncludingMinConstraint = Math.fround(
      sizeConsumedIncludingMinConstraint + outer,
    );
    sizeConsumed = Math.fround(sizeConsumed + outer);
    if (isNodeFlexible(child)) {
      totalFlexGrowFactors = Math.fround(
        totalFlexGrowFactors + resolveFlexGrow(child),
      );
      // The shrink factor is scaled by the child's size.
      totalFlexShrinkScaledFactors = Math.fround(
        totalFlexShrinkScaledFactors +
          Math.fround(-resolveFlexShrink(child) * child.computedFlexBasis),
      );
    }
    count++;
    last = i;
  }
  // Totals are at least 1.
  if (totalFlexGrowFactors > 0 && totalFlexGrowFactors < 1)
    totalFlexGrowFactors = 1;
  if (totalFlexShrinkScaledFactors > 0 && totalFlexShrinkScaledFactors < 1)
    totalFlexShrinkScaledFactors = 1;

  line.start = start;
  line.end = i;
  line.count = count;
  line.last = last;
  line.sizeConsumed = sizeConsumed;
  line.numberOfAutoMargins = numberOfAutoMargins;
  line.totalFlexGrowFactors = totalFlexGrowFactors;
  line.totalFlexShrinkScaledFactors = totalFlexShrinkScaledFactors;
  line.remainingFreeSpace = 0;
  line.mainDim = 0;
  line.crossDim = 0;
}

/**
 * The second pass of resolving flexible lengths: the free space shared out
 * among the flexible children, within their minimums and maximums, and
 * each laid out at its size. Returns how much of it was used.
 */
function distributeFreeSpaceSecondPass(
  line: FlexLine,
  node: FlexNode,
  mainAxis: number,
  crossAxis: number,
  ownerWidth: number,
  mainAxisOwnerSize: number,
  availableInnerMainDim: number,
  availableInnerCrossDim: number,
  availableInnerWidth: number,
  availableInnerHeight: number,
  mainAxisOverflows: boolean,
  sizingCrossDim: number,
  performLayout: boolean,
  depth: number,
  generation: number,
): number {
  let childFlexBasis = 0;
  let flexShrinkScaledFactor = 0;
  let flexGrowFactor = 0;
  let deltaFreeSpace = 0;
  const isMainAxisRow = isRow(mainAxis);
  const isNodeFlexWrap = node.flexWrap !== Wrap.NoWrap;
  const children = node.children;

  for (let i = line.start; i < line.end; i++) {
    const child = children[i];
    if (!inFlow(child)) continue;
    childFlexBasis = boundAxisWithinMinAndMax(
      child,
      mainAxis,
      child.computedFlexBasis,
      mainAxisOwnerSize,
      ownerWidth,
    );
    let updatedMainSize = childFlexBasis;
    const remainingFreeSpace = line.remainingFreeSpace;

    if (remainingFreeSpace === remainingFreeSpace && remainingFreeSpace < 0) {
      flexShrinkScaledFactor = Math.fround(
        -resolveFlexShrink(child) * childFlexBasis,
      );
      // Can it shrink?
      if (flexShrinkScaledFactor !== 0) {
        let childSize: number;
        const total = line.totalFlexShrinkScaledFactors;
        if (total === total && total === 0)
          childSize = Math.fround(childFlexBasis + flexShrinkScaledFactor);
        else
          childSize = Math.fround(
            childFlexBasis +
              Math.fround(
                Math.fround(remainingFreeSpace / total) *
                  flexShrinkScaledFactor,
              ),
          );
        updatedMainSize = boundAxis(
          child,
          mainAxis,
          childSize,
          availableInnerMainDim,
          availableInnerWidth,
        );
      }
    } else if (
      remainingFreeSpace === remainingFreeSpace &&
      remainingFreeSpace > 0
    ) {
      flexGrowFactor = resolveFlexGrow(child);
      // Can it grow?
      if (flexGrowFactor === flexGrowFactor && flexGrowFactor !== 0)
        updatedMainSize = boundAxis(
          child,
          mainAxis,
          Math.fround(
            childFlexBasis +
              Math.fround(
                Math.fround(remainingFreeSpace / line.totalFlexGrowFactors) *
                  flexGrowFactor,
              ),
          ),
          availableInnerMainDim,
          availableInnerWidth,
        );
    }

    deltaFreeSpace = Math.fround(
      deltaFreeSpace + Math.fround(updatedMainSize - childFlexBasis),
    );

    const marginMain = marginForAxis(child, mainAxis, availableInnerWidth);
    const marginCross = marginForAxis(child, crossAxis, availableInnerWidth);

    let childCrossSize = NaN;
    let childMainSize = Math.fround(updatedMainSize + marginMain);
    let childCrossSizing: number;
    let childMainSizing = Sizing.StretchFit;

    const aspectRatio = child.aspectRatio;
    const crossDim = dimension(crossAxis);
    if (aspectRatio === aspectRatio) {
      childCrossSize = isMainAxisRow
        ? Math.fround(Math.fround(childMainSize - marginMain) / aspectRatio)
        : Math.fround(Math.fround(childMainSize - marginMain) * aspectRatio);
      childCrossSizing = Sizing.StretchFit;
      childCrossSize = Math.fround(childCrossSize + marginCross);
    } else if (
      availableInnerCrossDim === availableInnerCrossDim &&
      !hasDefiniteLength(child, crossDim, availableInnerCrossDim) &&
      sizingCrossDim === Sizing.StretchFit &&
      !(isNodeFlexWrap && mainAxisOverflows) &&
      resolveChildAlignment(node, child) === Align.Stretch &&
      !marginIsAuto(child, flexStartEdge(crossAxis)) &&
      !marginIsAuto(child, flexEndEdge(crossAxis))
    ) {
      childCrossSize = availableInnerCrossDim;
      childCrossSizing = Sizing.StretchFit;
    } else if (!hasDefiniteLength(child, crossDim, availableInnerCrossDim)) {
      childCrossSize = availableInnerCrossDim;
      childCrossSizing =
        childCrossSize !== childCrossSize
          ? Sizing.MaxContent
          : Sizing.FitContent;
    } else {
      childCrossSize = Math.fround(
        resolvedDimension(child, crossDim, availableInnerCrossDim) +
          marginCross,
      );
      const isLoosePercentageMeasurement =
        (crossDim === Dim.Width ? child.pwu : child.phu) === Unit.Percent &&
        sizingCrossDim !== Sizing.StretchFit;
      childCrossSizing =
        childCrossSize !== childCrossSize || isLoosePercentageMeasurement
          ? Sizing.MaxContent
          : Sizing.StretchFit;
    }

    constrainMaxSizeForMode(
      child,
      mainAxis,
      availableInnerMainDim,
      availableInnerWidth,
      childMainSizing,
      childMainSize,
    );
    childMainSizing = constrainedSizing;
    childMainSize = constrainedSize;
    constrainMaxSizeForMode(
      child,
      crossAxis,
      availableInnerCrossDim,
      availableInnerWidth,
      childCrossSizing,
      childCrossSize,
    );
    childCrossSizing = constrainedSizing;
    childCrossSize = constrainedSize;

    const requiresStretchLayout =
      !hasDefiniteLength(child, crossDim, availableInnerCrossDim) &&
      resolveChildAlignment(node, child) === Align.Stretch &&
      !marginIsAuto(child, flexStartEdge(crossAxis)) &&
      !marginIsAuto(child, flexEndEdge(crossAxis));

    const childWidth = isMainAxisRow ? childMainSize : childCrossSize;
    const childHeight = !isMainAxisRow ? childMainSize : childCrossSize;
    const childWidthSizing = isMainAxisRow ? childMainSizing : childCrossSizing;
    const childHeightSizing = !isMainAxisRow
      ? childMainSizing
      : childCrossSizing;

    // Laid out again at its new main size.
    calculateLayoutInternal(
      child,
      childWidth,
      childHeight,
      childWidthSizing,
      childHeightSizing,
      availableInnerWidth,
      availableInnerHeight,
      performLayout && !requiresStretchLayout,
      depth,
      generation,
    );
  }
  return deltaFreeSpace;
}

/**
 * The first pass of resolving flexible lengths: the flexible children whose
 * minimums or maximums the free space would cross are frozen at them, and
 * the space and factors they take out of what the others share.
 */
function distributeFreeSpaceFirstPass(
  line: FlexLine,
  node: FlexNode,
  mainAxis: number,
  ownerWidth: number,
  mainAxisOwnerSize: number,
  availableInnerMainDim: number,
  availableInnerWidth: number,
): void {
  let flexShrinkScaledFactor = 0;
  let flexGrowFactor = 0;
  let baseMainSize = 0;
  let boundMainSize = 0;
  let deltaFreeSpace = 0;
  const children = node.children;

  for (let i = line.start; i < line.end; i++) {
    const child = children[i];
    if (!inFlow(child)) continue;
    const childFlexBasis = boundAxisWithinMinAndMax(
      child,
      mainAxis,
      child.computedFlexBasis,
      mainAxisOwnerSize,
      ownerWidth,
    );
    const remainingFreeSpace = line.remainingFreeSpace;

    if (remainingFreeSpace < 0) {
      flexShrinkScaledFactor = Math.fround(
        -resolveFlexShrink(child) * childFlexBasis,
      );
      // Can it shrink?
      if (
        flexShrinkScaledFactor === flexShrinkScaledFactor &&
        flexShrinkScaledFactor !== 0
      ) {
        baseMainSize = Math.fround(
          childFlexBasis +
            Math.fround(
              Math.fround(
                remainingFreeSpace / line.totalFlexShrinkScaledFactors,
              ) * flexShrinkScaledFactor,
            ),
        );
        boundMainSize = boundAxis(
          child,
          mainAxis,
          baseMainSize,
          availableInnerMainDim,
          availableInnerWidth,
        );
        if (
          baseMainSize === baseMainSize &&
          boundMainSize === boundMainSize &&
          baseMainSize !== boundMainSize
        ) {
          // Frozen: the second pass bounds it the same way.
          deltaFreeSpace = Math.fround(
            deltaFreeSpace + Math.fround(boundMainSize - childFlexBasis),
          );
          line.totalFlexShrinkScaledFactors = Math.fround(
            line.totalFlexShrinkScaledFactors -
              Math.fround(-resolveFlexShrink(child) * child.computedFlexBasis),
          );
        }
      }
    } else if (
      remainingFreeSpace === remainingFreeSpace &&
      remainingFreeSpace > 0
    ) {
      flexGrowFactor = resolveFlexGrow(child);
      // Can it grow?
      if (flexGrowFactor === flexGrowFactor && flexGrowFactor !== 0) {
        baseMainSize = Math.fround(
          childFlexBasis +
            Math.fround(
              Math.fround(remainingFreeSpace / line.totalFlexGrowFactors) *
                flexGrowFactor,
            ),
        );
        boundMainSize = boundAxis(
          child,
          mainAxis,
          baseMainSize,
          availableInnerMainDim,
          availableInnerWidth,
        );
        if (
          baseMainSize === baseMainSize &&
          boundMainSize === boundMainSize &&
          baseMainSize !== boundMainSize
        ) {
          // Frozen: the second pass bounds it the same way.
          deltaFreeSpace = Math.fround(
            deltaFreeSpace + Math.fround(boundMainSize - childFlexBasis),
          );
          line.totalFlexGrowFactors = Math.fround(
            line.totalFlexGrowFactors - flexGrowFactor,
          );
        }
      }
    }
  }
  line.remainingFreeSpace = Math.fround(
    line.remainingFreeSpace - deltaFreeSpace,
  );
}

/**
 * Shares out the line's free space among its flexible children: two
 * passes, the first freezing those its minimums or maximums stop (Yoga's
 * simplification of the spec's loop), the second sizing and laying out the
 * rest. Each child ends up laid out at its size.
 */
function resolveFlexibleLength(
  node: FlexNode,
  line: FlexLine,
  mainAxis: number,
  crossAxis: number,
  ownerWidth: number,
  mainAxisOwnerSize: number,
  availableInnerMainDim: number,
  availableInnerCrossDim: number,
  availableInnerWidth: number,
  availableInnerHeight: number,
  mainAxisOverflows: boolean,
  sizingCrossDim: number,
  performLayout: boolean,
  depth: number,
  generation: number,
): void {
  const originalFreeSpace = line.remainingFreeSpace;
  distributeFreeSpaceFirstPass(
    line,
    node,
    mainAxis,
    ownerWidth,
    mainAxisOwnerSize,
    availableInnerMainDim,
    availableInnerWidth,
  );
  const distributedFreeSpace = distributeFreeSpaceSecondPass(
    line,
    node,
    mainAxis,
    crossAxis,
    ownerWidth,
    mainAxisOwnerSize,
    availableInnerMainDim,
    availableInnerCrossDim,
    availableInnerWidth,
    availableInnerHeight,
    mainAxisOverflows,
    sizingCrossDim,
    performLayout,
    depth,
    generation,
  );
  line.remainingFreeSpace = Math.fround(
    originalFreeSpace - distributedFreeSpace,
  );
}

/** Places the line's children along the main axis, and finds the line's main and cross sizes. */
function justifyMainAxis(
  node: FlexNode,
  line: FlexLine,
  mainAxis: number,
  crossAxis: number,
  sizingMainDim: number,
  sizingCrossDim: number,
  mainAxisOwnerSize: number,
  ownerWidth: number,
  availableInnerMainDim: number,
  availableInnerCrossDim: number,
  availableInnerWidth: number,
  performLayout: boolean,
): void {
  const leadingPaddingAndBorderMain = paddingAndBorder(
    node,
    flexStartEdge(mainAxis),
    ownerWidth,
  );
  const trailingPaddingAndBorderMain = paddingAndBorder(
    node,
    flexEndEdge(mainAxis),
    ownerWidth,
  );
  const gap = gapForAxis(node, mainAxis, availableInnerMainDim);
  const mainDim = dimension(mainAxis);
  // Sized to fit, it has no free space but what its minimum leaves.
  if (sizingMainDim === Sizing.FitContent && line.remainingFreeSpace > 0) {
    const minDim = resolvedMin(node, mainDim, mainAxisOwnerSize);
    const minUnit =
      mainDim === Dim.Width ? node.minWidthUnit : node.minHeightUnit;
    if (minUnit !== Unit.Undefined && minDim === minDim) {
      // The space the minimum leaves the children, without padding and border.
      const minAvailableMainDim = Math.fround(
        Math.fround(minDim - leadingPaddingAndBorderMain) -
          trailingPaddingAndBorderMain,
      );
      const occupiedSpaceByChildNodes = Math.fround(
        availableInnerMainDim - line.remainingFreeSpace,
      );
      line.remainingFreeSpace = maxOrDefined(
        0,
        Math.fround(minAvailableMainDim - occupiedSpaceByChildNodes),
      );
    } else line.remainingFreeSpace = 0;
  }

  // The space before the first child, and between each two.
  let leadingMainDim = 0;
  let betweenMainDim = gap;
  const remainingFreeSpace = line.remainingFreeSpace;
  const justifyContent =
    remainingFreeSpace >= 0
      ? node.justifyContent
      : fallbackJustify(node.justifyContent);

  if (line.numberOfAutoMargins === 0) {
    switch (justifyContent) {
      case Justify.Center:
        leadingMainDim = Math.fround(remainingFreeSpace / 2);
        break;
      case Justify.FlexEnd:
        leadingMainDim = remainingFreeSpace;
        break;
      case Justify.SpaceBetween:
        if (line.count > 1)
          betweenMainDim = Math.fround(
            betweenMainDim + Math.fround(remainingFreeSpace / (line.count - 1)),
          );
        break;
      case Justify.SpaceEvenly:
        leadingMainDim = Math.fround(remainingFreeSpace / (line.count + 1));
        betweenMainDim = Math.fround(betweenMainDim + leadingMainDim);
        break;
      case Justify.SpaceAround:
        leadingMainDim = Math.fround(
          Math.fround(0.5 * remainingFreeSpace) / line.count,
        );
        betweenMainDim = Math.fround(
          betweenMainDim + Math.fround(leadingMainDim * 2),
        );
        break;
    }
  }

  line.mainDim = Math.fround(leadingPaddingAndBorderMain + leadingMainDim);
  line.crossDim = 0;

  let maxAscentForCurrentLine = 0;
  let maxDescentForCurrentLine = 0;
  const isNodeBaselineLayout = isBaselineLayout(node);
  const startEdge = flexStartEdge(mainAxis);
  const endEdge = flexEndEdge(mainAxis);
  const children = node.children;
  for (let i = line.start; i < line.end; i++) {
    const child = children[i];
    if (!inFlow(child)) continue;
    if (marginIsAuto(child, startEdge) && line.remainingFreeSpace > 0)
      line.mainDim = Math.fround(
        line.mainDim +
          Math.fround(line.remainingFreeSpace / line.numberOfAutoMargins),
      );
    if (performLayout)
      setPos(
        child,
        startEdge,
        Math.fround(pos(child, startEdge) + line.mainDim),
      );
    if (i !== line.last)
      line.mainDim = Math.fround(line.mainDim + betweenMainDim);
    if (marginIsAuto(child, endEdge) && line.remainingFreeSpace > 0)
      line.mainDim = Math.fround(
        line.mainDim +
          Math.fround(line.remainingFreeSpace / line.numberOfAutoMargins),
      );
    if (!performLayout && sizingCrossDim === Sizing.StretchFit) {
      // The flex step was skipped, so its measured size isn't to be had.
      line.mainDim = Math.fround(
        line.mainDim +
          Math.fround(
            marginForAxis(child, mainAxis, availableInnerWidth) +
              child.computedFlexBasis,
          ),
      );
      line.crossDim = availableInnerCrossDim;
    } else {
      // The main size: the children's sizes and the spaces between them.
      line.mainDim = Math.fround(
        line.mainDim +
          dimensionWithMargin(child, mainAxis, availableInnerWidth),
      );
      if (isNodeBaselineLayout) {
        // Aligned by baselines, the line is as high as the most above its
        // baseline and the most below.
        const ascent = Math.fround(
          calculateBaseline(child) +
            margin(child, Edge4.Top, availableInnerWidth),
        );
        const descent = Math.fround(
          Math.fround(
            measured(child, Dim.Height) +
              marginForAxis(child, FlexDirection.Column, availableInnerWidth),
          ) - ascent,
        );
        maxAscentForCurrentLine = maxOrDefined(maxAscentForCurrentLine, ascent);
        maxDescentForCurrentLine = maxOrDefined(
          maxDescentForCurrentLine,
          descent,
        );
      } else {
        // Otherwise it's as thick as its thickest child.
        line.crossDim = maxOrDefined(
          line.crossDim,
          dimensionWithMargin(child, crossAxis, availableInnerWidth),
        );
      }
    }
  }
  line.mainDim = Math.fround(line.mainDim + trailingPaddingAndBorderMain);
  if (isNodeBaselineLayout)
    line.crossDim = Math.fround(
      maxAscentForCurrentLine + maxDescentForCurrentLine,
    );
}

// ---------------------------------------------------------------- baselines

function calculateBaseline(node: FlexNode): number {
  let baselineChild: FlexNode | null = null;
  for (const child of node.children) {
    if (child.lineIndex > 0) break;
    if (child.positionType === PositionType.Absolute) continue;
    if (resolveChildAlignment(node, child) === Align.Baseline) {
      baselineChild = child;
      break;
    }
    if (baselineChild === null) baselineChild = child;
  }
  if (baselineChild === null) return measured(node, Dim.Height);
  return Math.fround(calculateBaseline(baselineChild) + baselineChild.top);
}

function isBaselineLayout(node: FlexNode): boolean {
  if (isColumn(node.flexDirection)) return false;
  if (node.alignItems === Align.Baseline) return true;
  for (const child of node.children)
    if (
      child.positionType !== PositionType.Absolute &&
      child.alignSelf === Align.Baseline
    )
      return true;
  return false;
}

// ---------------------------------------------------------------- absolute children

function setFlexStartLayoutPosition(
  parent: FlexNode,
  child: FlexNode,
  axis: number,
  containingBlockWidth: number,
): void {
  const edge = flexStartEdge(axis);
  let position = Math.fround(
    margin(child, edge, containingBlockWidth) + layoutBorder(parent, edge),
  );
  position = Math.fround(position + layoutPadding(parent, edge));
  setPos(child, edge, position);
}

function setFlexEndLayoutPosition(
  parent: FlexNode,
  child: FlexNode,
  axis: number,
  containingBlockWidth: number,
): void {
  const edge = flexEndEdge(axis);
  let flexEndPosition = Math.fround(
    layoutBorder(parent, edge) + margin(child, edge, containingBlockWidth),
  );
  flexEndPosition = Math.fround(flexEndPosition + layoutPadding(parent, edge));
  setPos(
    child,
    flexStartEdge(axis),
    positionOfOppositeEdge(flexEndPosition, axis, parent, child),
  );
}

function setCenterLayoutPosition(
  parent: FlexNode,
  child: FlexNode,
  axis: number,
  containingBlockWidth: number,
): void {
  const start = flexStartEdge(axis);
  const end = flexEndEdge(axis);
  let parentContentBoxSize = Math.fround(
    Math.fround(
      measured(parent, dimension(axis)) - layoutBorder(parent, start),
    ) - layoutBorder(parent, end),
  );
  parentContentBoxSize = Math.fround(
    parentContentBoxSize - layoutPadding(parent, start),
  );
  parentContentBoxSize = Math.fround(
    parentContentBoxSize - layoutPadding(parent, end),
  );
  const childOuterSize = Math.fround(
    measured(child, dimension(axis)) +
      marginForAxis(child, axis, containingBlockWidth),
  );
  let position = Math.fround(
    Math.fround(
      Math.fround(Math.fround(parentContentBoxSize - childOuterSize) / 2) +
        layoutBorder(parent, start),
    ) + margin(child, start, containingBlockWidth),
  );
  position = Math.fround(position + layoutPadding(parent, start));
  setPos(child, start, position);
}

function justifyAbsoluteChild(
  parent: FlexNode,
  child: FlexNode,
  mainAxis: number,
  containingBlockWidth: number,
): void {
  switch (parent.justifyContent) {
    case Justify.FlexStart:
    case Justify.SpaceBetween:
      setFlexStartLayoutPosition(parent, child, mainAxis, containingBlockWidth);
      break;
    case Justify.FlexEnd:
      setFlexEndLayoutPosition(parent, child, mainAxis, containingBlockWidth);
      break;
    case Justify.Center:
    case Justify.SpaceAround:
    case Justify.SpaceEvenly:
      setCenterLayoutPosition(parent, child, mainAxis, containingBlockWidth);
      break;
  }
}

function alignAbsoluteChild(
  parent: FlexNode,
  child: FlexNode,
  crossAxis: number,
  containingBlockWidth: number,
): void {
  let itemAlign = resolveChildAlignment(parent, child);
  if (parent.flexWrap === Wrap.WrapReverse) {
    if (itemAlign === Align.FlexEnd) itemAlign = Align.FlexStart;
    else if (itemAlign !== Align.Center) itemAlign = Align.FlexEnd;
  }
  switch (itemAlign) {
    case Align.FlexEnd:
      setFlexEndLayoutPosition(parent, child, crossAxis, containingBlockWidth);
      break;
    case Align.Center:
      setCenterLayoutPosition(parent, child, crossAxis, containingBlockWidth);
      break;
    default:
      setFlexStartLayoutPosition(
        parent,
        child,
        crossAxis,
        containingBlockWidth,
      );
  }
}

/**
 * Places an absolute child on `axis`: by its insets (the start one first)
 * in the containing block, or else as its parent's justification (main
 * axis) or alignment (cross axis) would. The position is on the axis'
 * flex-start edge.
 */
function positionAbsoluteChild(
  containingNode: FlexNode,
  parent: FlexNode,
  child: FlexNode,
  axis: number,
  isMainAxis: boolean,
  containingBlockWidth: number,
  containingBlockHeight: number,
): void {
  const containingBlockSize = isRow(axis)
    ? containingBlockWidth
    : containingBlockHeight;
  const start = inlineStartEdge(axis);
  const end = inlineEndEdge(axis);
  const flexStart = flexStartEdge(axis);
  if (positionDefined(child, start) && !positionIsAuto(child, start)) {
    const positionRelativeToInlineStart = Math.fround(
      Math.fround(
        position(child, start, containingBlockSize) +
          border(containingNode, start),
      ) + margin(child, start, containingBlockSize),
    );
    setPos(
      child,
      flexStart,
      start !== flexStart
        ? positionOfOppositeEdge(
            positionRelativeToInlineStart,
            axis,
            containingNode,
            child,
          )
        : positionRelativeToInlineStart,
    );
  } else if (positionDefined(child, end) && !positionIsAuto(child, end)) {
    const dim = dimension(axis);
    const positionRelativeToInlineStart = Math.fround(
      Math.fround(
        Math.fround(
          Math.fround(measured(containingNode, dim) - measured(child, dim)) -
            border(containingNode, end),
        ) - margin(child, end, containingBlockSize),
      ) - position(child, end, containingBlockSize),
    );
    setPos(
      child,
      flexStart,
      start !== flexStart
        ? positionOfOppositeEdge(
            positionRelativeToInlineStart,
            axis,
            containingNode,
            child,
          )
        : positionRelativeToInlineStart,
    );
  } else if (isMainAxis)
    justifyAbsoluteChild(parent, child, axis, containingBlockWidth);
  else alignAbsoluteChild(parent, child, axis, containingBlockWidth);
}

function layoutAbsoluteChild(
  containingNode: FlexNode,
  node: FlexNode,
  child: FlexNode,
  containingBlockWidth: number,
  containingBlockHeight: number,
  widthSizing: number,
  depth: number,
  generation: number,
): void {
  const mainAxis = node.flexDirection;
  const crossAxis = crossDirection(mainAxis);
  const isMainAxisRow = isRow(mainAxis);

  let childWidth = NaN;
  let childHeight = NaN;
  let childWidthSizing = Sizing.MaxContent;
  let childHeightSizing = Sizing.MaxContent;

  const marginRow = marginForAxis(
    child,
    FlexDirection.Row,
    containingBlockWidth,
  );
  const marginColumn = marginForAxis(
    child,
    FlexDirection.Column,
    containingBlockWidth,
  );

  if (hasDefiniteLength(child, Dim.Width, containingBlockWidth))
    childWidth = Math.fround(
      resolvedDimension(child, Dim.Width, containingBlockWidth) + marginRow,
    );
  else if (
    // No width: the left and right insets make one, if both are set.
    positionDefined(child, Edge4.Left) &&
    positionDefined(child, Edge4.Right) &&
    !positionIsAuto(child, Edge4.Left) &&
    !positionIsAuto(child, Edge4.Right)
  ) {
    childWidth = Math.fround(
      Math.fround(
        measured(containingNode, Dim.Width) -
          Math.fround(
            border(containingNode, Edge4.Left) +
              border(containingNode, Edge4.Right),
          ),
      ) -
        Math.fround(
          position(child, Edge4.Left, containingBlockWidth) +
            position(child, Edge4.Right, containingBlockWidth),
        ),
    );
    childWidth = boundAxis(
      child,
      FlexDirection.Row,
      childWidth,
      containingBlockWidth,
      containingBlockWidth,
    );
  }

  if (hasDefiniteLength(child, Dim.Height, containingBlockHeight))
    childHeight = Math.fround(
      resolvedDimension(child, Dim.Height, containingBlockHeight) +
        marginColumn,
    );
  else if (
    // No height: the top and bottom insets make one, if both are set.
    positionDefined(child, Edge4.Top) &&
    positionDefined(child, Edge4.Bottom) &&
    !positionIsAuto(child, Edge4.Top) &&
    !positionIsAuto(child, Edge4.Bottom)
  ) {
    childHeight = Math.fround(
      Math.fround(
        measured(containingNode, Dim.Height) -
          Math.fround(
            border(containingNode, Edge4.Top) +
              border(containingNode, Edge4.Bottom),
          ),
      ) -
        Math.fround(
          position(child, Edge4.Top, containingBlockHeight) +
            position(child, Edge4.Bottom, containingBlockHeight),
        ),
    );
    childHeight = boundAxis(
      child,
      FlexDirection.Column,
      childHeight,
      containingBlockHeight,
      containingBlockWidth,
    );
  }

  // With one dimension, the aspect ratio gives the other.
  const aspectRatio = child.aspectRatio;
  if (
    (childWidth !== childWidth) !== (childHeight !== childHeight) &&
    aspectRatio === aspectRatio
  ) {
    if (childWidth !== childWidth)
      childWidth = Math.fround(
        marginRow +
          Math.fround(Math.fround(childHeight - marginColumn) * aspectRatio),
      );
    else if (childHeight !== childHeight)
      childHeight = Math.fround(
        marginColumn +
          Math.fround(Math.fround(childWidth - marginRow) / aspectRatio),
      );
  }

  // Still missing one: measure the content.
  if (childWidth !== childWidth || childHeight !== childHeight) {
    childWidthSizing =
      childWidth !== childWidth ? Sizing.MaxContent : Sizing.StretchFit;
    childHeightSizing =
      childHeight !== childHeight ? Sizing.MaxContent : Sizing.StretchFit;
    // Within the containing block's width, if it has one, as browsers do
    // (so text in it wraps).
    if (
      !isMainAxisRow &&
      childWidth !== childWidth &&
      widthSizing !== Sizing.MaxContent &&
      containingBlockWidth === containingBlockWidth &&
      containingBlockWidth > 0
    ) {
      childWidth = containingBlockWidth;
      childWidthSizing = Sizing.FitContent;
    }
    calculateLayoutInternal(
      child,
      childWidth,
      childHeight,
      childWidthSizing,
      childHeightSizing,
      containingBlockWidth,
      containingBlockHeight,
      false,
      depth,
      generation,
    );
    childWidth = Math.fround(
      measured(child, Dim.Width) +
        marginForAxis(child, FlexDirection.Row, containingBlockWidth),
    );
    childHeight = Math.fround(
      measured(child, Dim.Height) +
        marginForAxis(child, FlexDirection.Column, containingBlockWidth),
    );
  }

  calculateLayoutInternal(
    child,
    childWidth,
    childHeight,
    Sizing.StretchFit,
    Sizing.StretchFit,
    containingBlockWidth,
    containingBlockHeight,
    true,
    depth,
    generation,
  );

  positionAbsoluteChild(
    containingNode,
    node,
    child,
    mainAxis,
    true,
    containingBlockWidth,
    containingBlockHeight,
  );
  positionAbsoluteChild(
    containingNode,
    node,
    child,
    crossAxis,
    false,
    containingBlockWidth,
    containingBlockHeight,
  );
}

/**
 * Lays out the absolute children of `currentNode` and of the static
 * descendants between it and them, in `containingNode` (their containing
 * block), whose content box `currentNode` is at an offset from. Returns
 * whether any was laid out.
 */
function layoutAbsoluteDescendants(
  containingNode: FlexNode,
  currentNode: FlexNode,
  widthSizing: number,
  depth: number,
  generation: number,
  currentNodeLeftOffsetFromContainingBlock: number,
  currentNodeTopOffsetFromContainingBlock: number,
): boolean {
  let hasNewLayout = false;
  for (const child of currentNode.children) {
    if (child.display === Display.None) continue;
    if (child.positionType === PositionType.Absolute) {
      const containingBlockWidth = Math.fround(
        measured(containingNode, Dim.Width) -
          borderForAxis(containingNode, FlexDirection.Row),
      );
      const containingBlockHeight = Math.fround(
        measured(containingNode, Dim.Height) -
          borderForAxis(containingNode, FlexDirection.Column),
      );
      layoutAbsoluteChild(
        containingNode,
        currentNode,
        child,
        containingBlockWidth,
        containingBlockHeight,
        widthSizing,
        depth,
        generation,
      );
      hasNewLayout = hasNewLayout || child.hasNewLayout;

      // Its position is on its parent's flex-start edges, and from the
      // containing block if it has insets: from its parent's (the far
      // edge on a reversed axis) it becomes.
      const parentMainAxis = currentNode.flexDirection;
      if (needsTrailingPosition(parentMainAxis)) {
        const mainInsetsDefined = isRow(parentMainAxis)
          ? child.edges.horizontalInsets
          : child.edges.verticalInsets;
        setChildTrailingPosition(
          mainInsetsDefined ? containingNode : currentNode,
          child,
          parentMainAxis,
        );
      }
      // (The cross axis is never reversed, left to right.)
      const childLeftPosition = child.left;
      const childTopPosition = child.top;
      setPos(
        child,
        Edge4.Left,
        child.edges.horizontalInsets
          ? Math.fround(
              childLeftPosition - currentNodeLeftOffsetFromContainingBlock,
            )
          : childLeftPosition,
      );
      setPos(
        child,
        Edge4.Top,
        child.edges.verticalInsets
          ? Math.fround(
              childTopPosition - currentNodeTopOffsetFromContainingBlock,
            )
          : childTopPosition,
      );
    } else if (child.positionType === PositionType.Static) {
      // Not a containing block: its absolute descendants are this one's.
      const childLeftOffsetFromContainingBlock = Math.fround(
        currentNodeLeftOffsetFromContainingBlock + child.left,
      );
      const childTopOffsetFromContainingBlock = Math.fround(
        currentNodeTopOffsetFromContainingBlock + child.top,
      );
      hasNewLayout =
        layoutAbsoluteDescendants(
          containingNode,
          child,
          widthSizing,
          depth + 1,
          generation,
          childLeftOffsetFromContainingBlock,
          childTopOffsetFromContainingBlock,
        ) || hasNewLayout;
      if (hasNewLayout) child.hasNewLayout = true;
    }
  }
  return hasNewLayout;
}

// ---------------------------------------------------------------- the algorithm

/**
 * Lays out `node` (and, if `performLayout`, what's in it) in the space
 * available, Yoga's calculateLayoutImpl: sets its measured size, and its
 * children's positions. Each available size is undefined (NaN) exactly
 * when its sizing is MaxContent.
 */
function calculateLayoutImpl(
  node: FlexNode,
  availableWidth: number,
  availableHeight: number,
  widthSizing: number,
  heightSizing: number,
  ownerWidth: number,
  ownerHeight: number,
  performLayout: boolean,
  depth: number,
  generation: number,
): void {
  // (Yoga keeps the margins in the layout too; nothing here reads them.)
  const marginRowLeading = margin(node, Edge4.Left, ownerWidth);
  const marginRowTrailing = margin(node, Edge4.Right, ownerWidth);
  const marginColumnLeading = margin(node, Edge4.Top, ownerWidth);
  const marginColumnTrailing = margin(node, Edge4.Bottom, ownerWidth);
  const marginAxisRow = Math.fround(marginRowLeading + marginRowTrailing);
  const marginAxisColumn = Math.fround(
    marginColumnLeading + marginColumnTrailing,
  );
  const edges = node.edges;
  edges.layoutBorderLeft = edges.borderLeft;
  edges.layoutBorderTop = edges.borderTop;
  edges.layoutBorderRight = edges.borderRight;
  edges.layoutBorderBottom = edges.borderBottom;
  edges.layoutPaddingLeft = padding(node, Edge4.Left, ownerWidth);
  edges.layoutPaddingTop = padding(node, Edge4.Top, ownerWidth);
  edges.layoutPaddingRight = padding(node, Edge4.Right, ownerWidth);
  edges.layoutPaddingBottom = padding(node, Edge4.Bottom, ownerWidth);

  if (node.text) {
    measureNodeWithMeasureFunc(
      node,
      Math.fround(availableWidth - marginAxisRow),
      Math.fround(availableHeight - marginAxisColumn),
      widthSizing,
      heightSizing,
      ownerWidth,
      ownerHeight,
    );
    return;
  }
  const children = node.children;
  const childCount = children.length;
  if (childCount === 0) {
    measureNodeWithoutChildren(
      node,
      Math.fround(availableWidth - marginAxisRow),
      Math.fround(availableHeight - marginAxisColumn),
      widthSizing,
      heightSizing,
      ownerWidth,
      ownerHeight,
    );
    return;
  }
  // Just measuring, and the size is known: nothing more to do.
  if (
    !performLayout &&
    measureNodeWithFixedSize(
      node,
      Math.fround(availableWidth - marginAxisRow),
      Math.fround(availableHeight - marginAxisColumn),
      widthSizing,
      heightSizing,
      ownerWidth,
      ownerHeight,
    )
  )
    return;

  // STEP 1: what the rest of the algorithm uses
  const mainAxis = node.flexDirection;
  const crossAxis = crossDirection(mainAxis);
  const isMainAxisRow = isRow(mainAxis);
  const isNodeFlexWrap = node.flexWrap !== Wrap.NoWrap;
  const mainDim = dimension(mainAxis);
  const crossDim = dimension(crossAxis);

  const mainAxisOwnerSize = isMainAxisRow ? ownerWidth : ownerHeight;
  const crossAxisOwnerSize = isMainAxisRow ? ownerHeight : ownerWidth;

  const paddingAndBorderAxisMain = paddingAndBorderForAxis(
    node,
    mainAxis,
    ownerWidth,
  );
  const paddingAndBorderAxisCross = paddingAndBorderForAxis(
    node,
    crossAxis,
    ownerWidth,
  );
  const leadingPaddingAndBorderCross = paddingAndBorder(
    node,
    flexStartEdge(crossAxis),
    ownerWidth,
  );

  let sizingMainDim = isMainAxisRow ? widthSizing : heightSizing;
  const sizingCrossDim = isMainAxisRow ? heightSizing : widthSizing;

  const paddingAndBorderAxisRow = isMainAxisRow
    ? paddingAndBorderAxisMain
    : paddingAndBorderAxisCross;
  const paddingAndBorderAxisColumn = isMainAxisRow
    ? paddingAndBorderAxisCross
    : paddingAndBorderAxisMain;

  // STEP 2: the space available on the main and cross axes
  const availableInnerWidth = calculateAvailableInnerDimension(
    node,
    Dim.Width,
    Math.fround(availableWidth - marginAxisRow),
    paddingAndBorderAxisRow,
    ownerWidth,
  );
  const availableInnerHeight = calculateAvailableInnerDimension(
    node,
    Dim.Height,
    Math.fround(availableHeight - marginAxisColumn),
    paddingAndBorderAxisColumn,
    ownerHeight,
  );
  let availableInnerMainDim = isMainAxisRow
    ? availableInnerWidth
    : availableInnerHeight;
  const availableInnerCrossDim = isMainAxisRow
    ? availableInnerHeight
    : availableInnerWidth;

  // STEP 3: each child's flex basis; their sum, with margins and gaps
  let totalMainDim = 0;
  totalMainDim = Math.fround(
    totalMainDim +
      computeFlexBasisForChildren(
        node,
        availableInnerWidth,
        availableInnerHeight,
        widthSizing,
        heightSizing,
        mainAxis,
        performLayout,
        depth,
        generation,
      ),
  );
  if (childCount > 1)
    totalMainDim = Math.fround(
      totalMainDim +
        Math.fround(
          gapForAxis(node, mainAxis, availableInnerMainDim) * (childCount - 1),
        ),
    );

  const mainAxisOverflows =
    sizingMainDim !== Sizing.MaxContent && totalMainDim > availableInnerMainDim;
  if (
    isNodeFlexWrap &&
    mainAxisOverflows &&
    sizingMainDim === Sizing.FitContent
  )
    sizingMainDim = Sizing.StretchFit;

  // STEP 4: the children, in flex lines
  let lineCount = 0;
  let totalLineCrossDim = 0;
  const crossAxisGap = gapForAxis(node, crossAxis, availableInnerCrossDim);
  let maxLineMainDim = 0;
  const line = new FlexLine();
  for (let start = 0; start !== childCount; lineCount++) {
    calculateFlexLine(
      line,
      node,
      ownerWidth,
      mainAxisOwnerSize,
      availableInnerWidth,
      availableInnerMainDim,
      start,
      lineCount,
    );
    start = line.end;

    // Nothing on the cross axis to find out: the flex step can be skipped.
    const canSkipFlex = !performLayout && sizingCrossDim === Sizing.StretchFit;

    // STEP 5: flexible lengths on the main axis. Without a definite main
    // size, the line's is its content's, which leaves no space to share.
    let sizeBasedOnContent = false;
    // Not sized exactly: within the minimum and maximum.
    if (sizingMainDim !== Sizing.StretchFit) {
      const minInnerWidth = Math.fround(
        resolvedMin(node, Dim.Width, ownerWidth) - paddingAndBorderAxisRow,
      );
      const maxInnerWidth = Math.fround(
        resolvedMax(node, Dim.Width, ownerWidth) - paddingAndBorderAxisRow,
      );
      const minInnerHeight = Math.fround(
        resolvedMin(node, Dim.Height, ownerHeight) - paddingAndBorderAxisColumn,
      );
      const maxInnerHeight = Math.fround(
        resolvedMax(node, Dim.Height, ownerHeight) - paddingAndBorderAxisColumn,
      );
      const minInnerMainDim = isMainAxisRow ? minInnerWidth : minInnerHeight;
      const maxInnerMainDim = isMainAxisRow ? maxInnerWidth : maxInnerHeight;
      if (
        minInnerMainDim === minInnerMainDim &&
        line.sizeConsumed < minInnerMainDim
      )
        availableInnerMainDim = minInnerMainDim;
      else if (
        maxInnerMainDim === maxInnerMainDim &&
        line.sizeConsumed > maxInnerMainDim
      )
        availableInnerMainDim = maxInnerMainDim;
      else {
        const grow = line.totalFlexGrowFactors;
        const nodeGrow = resolveFlexGrow(node);
        // Nothing to flex, in it or of it: the space used is all it needs.
        if (
          (grow === grow && grow === 0) ||
          (nodeGrow === nodeGrow && nodeGrow === 0)
        )
          availableInnerMainDim = line.sizeConsumed;
        sizeBasedOnContent = true;
      }
    }
    if (!sizeBasedOnContent && availableInnerMainDim === availableInnerMainDim)
      line.remainingFreeSpace = Math.fround(
        availableInnerMainDim - line.sizeConsumed,
      );
    else if (line.sizeConsumed < 0)
      // Sized by content that takes less than nothing: it gets nothing.
      line.remainingFreeSpace = -line.sizeConsumed;

    if (!canSkipFlex)
      resolveFlexibleLength(
        node,
        line,
        mainAxis,
        crossAxis,
        ownerWidth,
        mainAxisOwnerSize,
        availableInnerMainDim,
        availableInnerCrossDim,
        availableInnerWidth,
        availableInnerHeight,
        mainAxisOverflows,
        sizingCrossDim,
        performLayout,
        depth,
        generation,
      );

    // STEP 6: justification on the main axis, and the line's cross size.
    // Every child is sized on the main axis now, and on the cross axis but
    // those to be stretched.
    justifyMainAxis(
      node,
      line,
      mainAxis,
      crossAxis,
      sizingMainDim,
      sizingCrossDim,
      mainAxisOwnerSize,
      ownerWidth,
      availableInnerMainDim,
      availableInnerCrossDim,
      availableInnerWidth,
      performLayout,
    );

    let containerCrossAxis = availableInnerCrossDim;
    if (
      sizingCrossDim === Sizing.MaxContent ||
      sizingCrossDim === Sizing.FitContent
    )
      // The cross size from the children's.
      containerCrossAxis = Math.fround(
        boundAxis(
          node,
          crossAxis,
          Math.fround(line.crossDim + paddingAndBorderAxisCross),
          crossAxisOwnerSize,
          ownerWidth,
        ) - paddingAndBorderAxisCross,
      );
    // Not wrapping, the container's cross size is the line's.
    if (!isNodeFlexWrap && sizingCrossDim === Sizing.StretchFit)
      line.crossDim = availableInnerCrossDim;
    // A single line is within the minimum and maximum before alignment.
    if (!isNodeFlexWrap)
      line.crossDim = Math.fround(
        boundAxis(
          node,
          crossAxis,
          Math.fround(line.crossDim + paddingAndBorderAxisCross),
          crossAxisOwnerSize,
          ownerWidth,
        ) - paddingAndBorderAxisCross,
      );

    // STEP 7: alignment on the cross axis (not needed to measure)
    if (performLayout) {
      for (let i = line.start; i < line.end; i++) {
        const child = children[i];
        if (!inFlow(child)) continue;
        let leadingCrossDim = leadingPaddingAndBorderCross;
        const alignItem = resolveChildAlignment(node, child);
        const startAuto = marginIsAuto(child, flexStartEdge(crossAxis));
        const endAuto = marginIsAuto(child, flexEndEdge(crossAxis));
        if (alignItem === Align.Stretch && !startAuto && !endAuto) {
          // Stretched: laid out again at the line's cross size, unless it
          // has a definite one of its own.
          if (!hasDefiniteLength(child, crossDim, availableInnerCrossDim)) {
            let childMainSize = measured(child, mainDim);
            const aspectRatio = child.aspectRatio;
            let childCrossSize =
              aspectRatio === aspectRatio
                ? Math.fround(
                    marginForAxis(child, crossAxis, availableInnerWidth) +
                      (isMainAxisRow
                        ? Math.fround(childMainSize / aspectRatio)
                        : Math.fround(childMainSize * aspectRatio)),
                  )
                : line.crossDim;
            childMainSize = Math.fround(
              childMainSize +
                marginForAxis(child, mainAxis, availableInnerWidth),
            );
            constrainMaxSizeForMode(
              child,
              mainAxis,
              availableInnerMainDim,
              availableInnerWidth,
              Sizing.StretchFit,
              childMainSize,
            );
            childMainSize = constrainedSize;
            constrainMaxSizeForMode(
              child,
              crossAxis,
              availableInnerCrossDim,
              availableInnerWidth,
              Sizing.StretchFit,
              childCrossSize,
            );
            childCrossSize = constrainedSize;
            const childWidth = isMainAxisRow ? childMainSize : childCrossSize;
            const childHeight = !isMainAxisRow ? childMainSize : childCrossSize;
            const crossAxisDoesNotGrow =
              node.alignContent !== Align.Stretch && isNodeFlexWrap;
            const childWidthSizing =
              childWidth !== childWidth ||
              (!isMainAxisRow && crossAxisDoesNotGrow)
                ? Sizing.MaxContent
                : Sizing.StretchFit;
            const childHeightSizing =
              childHeight !== childHeight ||
              (isMainAxisRow && crossAxisDoesNotGrow)
                ? Sizing.MaxContent
                : Sizing.StretchFit;
            calculateLayoutInternal(
              child,
              childWidth,
              childHeight,
              childWidthSizing,
              childHeightSizing,
              availableInnerWidth,
              availableInnerHeight,
              true,
              depth,
              generation,
            );
          }
        } else {
          const remainingCrossDim = Math.fround(
            containerCrossAxis -
              dimensionWithMargin(child, crossAxis, availableInnerWidth),
          );
          if (startAuto && endAuto)
            leadingCrossDim = Math.fround(
              leadingCrossDim +
                maxOrDefined(0, Math.fround(remainingCrossDim / 2)),
            );
          else if (endAuto) {
            // At the start.
          } else if (startAuto)
            leadingCrossDim = Math.fround(
              leadingCrossDim + maxOrDefined(0, remainingCrossDim),
            );
          else if (alignItem === Align.FlexStart) {
            // At the start.
          } else if (alignItem === Align.Center)
            leadingCrossDim = Math.fround(
              leadingCrossDim + Math.fround(remainingCrossDim / 2),
            );
          else
            leadingCrossDim = Math.fround(leadingCrossDim + remainingCrossDim);
        }
        const edge = flexStartEdge(crossAxis);
        setPos(
          child,
          edge,
          Math.fround(
            Math.fround(pos(child, edge) + totalLineCrossDim) + leadingCrossDim,
          ),
        );
      }
    }

    const appliedCrossGap = lineCount !== 0 ? crossAxisGap : 0;
    totalLineCrossDim = Math.fround(
      totalLineCrossDim + Math.fround(line.crossDim + appliedCrossGap),
    );
    maxLineMainDim = maxOrDefined(maxLineMainDim, line.mainDim);
  }

  // STEP 8: the lines aligned on the cross axis
  if (performLayout && (isNodeFlexWrap || isBaselineLayout(node))) {
    let leadPerLine = 0;
    let currentLead = leadingPaddingAndBorderCross;
    let extraSpacePerLine = 0;

    const unclampedCrossDim =
      sizingCrossDim === Sizing.StretchFit
        ? Math.fround(availableInnerCrossDim + paddingAndBorderAxisCross)
        : hasDefiniteLength(node, crossDim, crossAxisOwnerSize)
          ? resolvedDimension(node, crossDim, crossAxisOwnerSize)
          : Math.fround(totalLineCrossDim + paddingAndBorderAxisCross);
    const innerCrossDim = Math.fround(
      boundAxis(node, crossAxis, unclampedCrossDim, ownerHeight, ownerWidth) -
        paddingAndBorderAxisCross,
    );
    const remainingAlignContentDim = Math.fround(
      innerCrossDim - totalLineCrossDim,
    );
    const alignContent =
      remainingAlignContentDim >= 0
        ? node.alignContent
        : fallbackAlign(node.alignContent);
    switch (alignContent) {
      case Align.FlexEnd:
        currentLead = Math.fround(currentLead + remainingAlignContentDim);
        break;
      case Align.Center:
        currentLead = Math.fround(
          currentLead + Math.fround(remainingAlignContentDim / 2),
        );
        break;
      case Align.Stretch:
        extraSpacePerLine = Math.fround(remainingAlignContentDim / lineCount);
        break;
      case Align.SpaceAround:
        currentLead = Math.fround(
          currentLead + Math.fround(remainingAlignContentDim / (2 * lineCount)),
        );
        leadPerLine = Math.fround(remainingAlignContentDim / lineCount);
        break;
      case Align.SpaceEvenly:
        currentLead = Math.fround(
          currentLead + Math.fround(remainingAlignContentDim / (lineCount + 1)),
        );
        leadPerLine = Math.fround(remainingAlignContentDim / (lineCount + 1));
        break;
      case Align.SpaceBetween:
        if (lineCount > 1)
          leadPerLine = Math.fround(remainingAlignContentDim / (lineCount - 1));
        break;
    }
    const crossStart = flexStartEdge(crossAxis);
    let end = 0;
    for (let i = 0; i < lineCount; i++) {
      const start = end;
      let ii = start;

      // The line's height, and where it ends.
      let lineHeight = 0;
      let maxAscentForCurrentLine = 0;
      let maxDescentForCurrentLine = 0;
      for (; ii < childCount; ii++) {
        const child = children[ii];
        if (child.display === Display.None) continue;
        if (child.positionType !== PositionType.Absolute) {
          if (child.lineIndex !== i) break;
          if (isLayoutDimensionDefined(child, crossAxis))
            lineHeight = maxOrDefined(
              lineHeight,
              Math.fround(
                measured(child, crossDim) +
                  marginForAxis(child, crossAxis, availableInnerWidth),
              ),
            );
          if (resolveChildAlignment(node, child) === Align.Baseline) {
            const ascent = Math.fround(
              calculateBaseline(child) +
                margin(child, Edge4.Top, availableInnerWidth),
            );
            const descent = Math.fround(
              Math.fround(
                measured(child, Dim.Height) +
                  marginForAxis(
                    child,
                    FlexDirection.Column,
                    availableInnerWidth,
                  ),
              ) - ascent,
            );
            maxAscentForCurrentLine = maxOrDefined(
              maxAscentForCurrentLine,
              ascent,
            );
            maxDescentForCurrentLine = maxOrDefined(
              maxDescentForCurrentLine,
              descent,
            );
            lineHeight = maxOrDefined(
              lineHeight,
              Math.fround(maxAscentForCurrentLine + maxDescentForCurrentLine),
            );
          }
        }
      }
      end = ii;
      currentLead = Math.fround(currentLead + (i !== 0 ? crossAxisGap : 0));
      lineHeight = Math.fround(lineHeight + extraSpacePerLine);

      for (ii = start; ii !== end; ii++) {
        const child = children[ii];
        if (child.display === Display.None) continue;
        if (child.positionType === PositionType.Absolute) continue;
        switch (resolveChildAlignment(node, child)) {
          case Align.FlexStart:
            setPos(
              child,
              crossStart,
              Math.fround(
                currentLead +
                  position(
                    child,
                    flexStartEdge(crossAxis),
                    availableInnerWidth,
                  ),
              ),
            );
            break;
          case Align.FlexEnd:
            setPos(
              child,
              crossStart,
              Math.fround(
                Math.fround(
                  Math.fround(currentLead + lineHeight) -
                    margin(child, flexEndEdge(crossAxis), availableInnerWidth),
                ) - measured(child, crossDim),
              ),
            );
            break;
          case Align.Center: {
            const childHeight = measured(child, crossDim);
            setPos(
              child,
              crossStart,
              Math.fround(
                currentLead +
                  Math.fround(Math.fround(lineHeight - childHeight) / 2),
              ),
            );
            break;
          }
          case Align.Stretch:
            setPos(
              child,
              crossStart,
              Math.fround(
                currentLead +
                  margin(child, flexStartEdge(crossAxis), availableInnerWidth),
              ),
            );
            // Measured with the owner's height so far: again with the line's.
            if (!hasDefiniteLength(child, crossDim, availableInnerCrossDim)) {
              const childWidth = isMainAxisRow
                ? Math.fround(
                    measured(child, Dim.Width) +
                      marginForAxis(child, mainAxis, availableInnerWidth),
                  )
                : Math.fround(leadPerLine + lineHeight);
              const childHeight = !isMainAxisRow
                ? Math.fround(
                    measured(child, Dim.Height) +
                      marginForAxis(child, crossAxis, availableInnerWidth),
                  )
                : Math.fround(leadPerLine + lineHeight);
              if (!(
                inexactEquals(childWidth, measured(child, Dim.Width)) &&
                inexactEquals(childHeight, measured(child, Dim.Height))
              ))
                calculateLayoutInternal(
                  child,
                  childWidth,
                  childHeight,
                  Sizing.StretchFit,
                  Sizing.StretchFit,
                  availableInnerWidth,
                  availableInnerHeight,
                  true,
                  depth,
                  generation,
                );
            }
            break;
          case Align.Baseline:
            setPos(
              child,
              Edge4.Top,
              Math.fround(
                Math.fround(
                  Math.fround(currentLead + maxAscentForCurrentLine) -
                    calculateBaseline(child),
                ) + position(child, Edge4.Top, availableInnerCrossDim),
              ),
            );
            break;
        }
      }
      currentLead = Math.fround(
        Math.fround(currentLead + leadPerLine) + lineHeight,
      );
    }
  }

  // STEP 9: the final dimensions
  setMeasured(
    node,
    Dim.Width,
    boundAxis(
      node,
      FlexDirection.Row,
      Math.fround(availableWidth - marginAxisRow),
      ownerWidth,
      ownerWidth,
    ),
  );
  setMeasured(
    node,
    Dim.Height,
    boundAxis(
      node,
      FlexDirection.Column,
      Math.fround(availableHeight - marginAxisColumn),
      ownerHeight,
      ownerWidth,
    ),
  );

  // Not given a size: the children's, within the minimum and maximum, and
  // at least the padding and border.
  if (
    sizingMainDim === Sizing.MaxContent ||
    (node.overflow !== Overflow.Scroll && sizingMainDim === Sizing.FitContent)
  )
    setMeasured(
      node,
      mainDim,
      boundAxis(node, mainAxis, maxLineMainDim, mainAxisOwnerSize, ownerWidth),
    );
  else if (
    sizingMainDim === Sizing.FitContent &&
    node.overflow === Overflow.Scroll
  )
    setMeasured(
      node,
      mainDim,
      maxOrDefined(
        minOrDefined(
          Math.fround(availableInnerMainDim + paddingAndBorderAxisMain),
          boundAxisWithinMinAndMax(
            node,
            mainAxis,
            maxLineMainDim,
            mainAxisOwnerSize,
            ownerWidth,
          ),
        ),
        paddingAndBorderAxisMain,
      ),
    );

  if (
    sizingCrossDim === Sizing.MaxContent ||
    (node.overflow !== Overflow.Scroll && sizingCrossDim === Sizing.FitContent)
  )
    setMeasured(
      node,
      crossDim,
      boundAxis(
        node,
        crossAxis,
        Math.fround(totalLineCrossDim + paddingAndBorderAxisCross),
        crossAxisOwnerSize,
        ownerWidth,
      ),
    );
  else if (
    sizingCrossDim === Sizing.FitContent &&
    node.overflow === Overflow.Scroll
  )
    setMeasured(
      node,
      crossDim,
      maxOrDefined(
        minOrDefined(
          Math.fround(availableInnerCrossDim + paddingAndBorderAxisCross),
          boundAxisWithinMinAndMax(
            node,
            crossAxis,
            Math.fround(totalLineCrossDim + paddingAndBorderAxisCross),
            crossAxisOwnerSize,
            ownerWidth,
          ),
        ),
        paddingAndBorderAxisCross,
      ),
    );

  // Lines were placed as for wrap; wrap-reverse turns them around.
  if (performLayout && node.flexWrap === Wrap.WrapReverse) {
    const edge = flexStartEdge(crossAxis);
    for (const child of children)
      if (child.positionType !== PositionType.Absolute)
        setPos(
          child,
          edge,
          Math.fround(
            Math.fround(measured(node, crossDim) - pos(child, edge)) -
              measured(child, crossDim),
          ),
        );
  }

  if (performLayout) {
    // STEP 10: the children's far edges (absolute ones are their
    // containing block's to place). The cross axis is never reversed.
    if (needsTrailingPosition(mainAxis))
      for (const child of children)
        if (inFlow(child)) setChildTrailingPosition(node, child, mainAxis);

    // STEP 11: absolute descendants, laid out by their containing block.
    if (node.positionType !== PositionType.Static || depth === 1)
      layoutAbsoluteDescendants(
        node,
        node,
        isMainAxisRow ? sizingMainDim : sizingCrossDim,
        depth,
        generation,
        0,
        0,
      );
  }
}

/**
 * calculateLayoutImpl unless what it would do is cached: a measurement of
 * the same constraints, or the last layout. Returns whether it did the
 * work.
 */
function calculateLayoutInternal(
  node: FlexNode,
  availableWidth: number,
  availableHeight: number,
  widthSizing: number,
  heightSizing: number,
  ownerWidth: number,
  ownerHeight: number,
  performLayout: boolean,
  depth: number,
  generation: number,
): boolean {
  const cache = node.measurements;
  depth++;
  const needToVisitNode =
    (node.isDirty && node.generationCount !== generation) || !node.laidOut;
  if (needToVisitNode) {
    node.nextCachedMeasurement = 0;
    resetCachedLayout(node);
  }

  // A layout changes the subtree's positions and sizes, and happens once
  // per node and pass; measurements can be many, and are cached apart.
  // Text nodes' are the dearest, so theirs are reused wherever they can be.
  // `cached`: the measurement's index in `cache`, or Layout (the layout's).
  let cached = -1;
  if (node.text) {
    const marginAxisRow = marginForAxis(node, FlexDirection.Row, ownerWidth);
    const marginAxisColumn = marginForAxis(
      node,
      FlexDirection.Column,
      ownerWidth,
    );
    if (
      canUseCachedMeasurement(
        widthSizing,
        availableWidth,
        heightSizing,
        availableHeight,
        node.cachedWidthSizing,
        node.cachedAvailableWidth,
        node.cachedHeightSizing,
        node.cachedAvailableHeight,
        node.cachedWidth,
        node.cachedHeight,
        marginAxisRow,
        marginAxisColumn,
      )
    )
      cached = C.Layout;
    else
      for (let i = 0; i < node.nextCachedMeasurement; i++) {
        const c = i * C.Size;
        if (
          canUseCachedMeasurement(
            widthSizing,
            availableWidth,
            heightSizing,
            availableHeight,
            cache[c + C.WidthSizing],
            cache[c + C.AvailableWidth],
            cache[c + C.HeightSizing],
            cache[c + C.AvailableHeight],
            cache[c + C.ComputedWidth],
            cache[c + C.ComputedHeight],
            marginAxisRow,
            marginAxisColumn,
          )
        ) {
          cached = c;
          break;
        }
      }
  } else if (performLayout) {
    if (
      inexactEquals(node.cachedAvailableWidth, availableWidth) &&
      inexactEquals(node.cachedAvailableHeight, availableHeight) &&
      node.cachedWidthSizing === widthSizing &&
      node.cachedHeightSizing === heightSizing
    )
      cached = C.Layout;
  } else {
    for (let i = 0; i < node.nextCachedMeasurement; i++) {
      const c = i * C.Size;
      if (
        inexactEquals(cache[c + C.AvailableWidth], availableWidth) &&
        inexactEquals(cache[c + C.AvailableHeight], availableHeight) &&
        cache[c + C.WidthSizing] === widthSizing &&
        cache[c + C.HeightSizing] === heightSizing
      ) {
        cached = c;
        break;
      }
    }
  }

  if (!needToVisitNode && cached >= 0) {
    if (cached === C.Layout) {
      node.measuredWidth = node.cachedWidth;
      node.measuredHeight = node.cachedHeight;
    } else {
      node.measuredWidth = cache[cached + C.ComputedWidth];
      node.measuredHeight = cache[cached + C.ComputedHeight];
    }
  } else {
    calculateLayoutImpl(
      node,
      availableWidth,
      availableHeight,
      widthSizing,
      heightSizing,
      ownerWidth,
      ownerHeight,
      performLayout,
      depth,
      generation,
    );
    node.laidOut = true;
    if (cached < 0) {
      if (node.nextCachedMeasurement === C.Measurements)
        node.nextCachedMeasurement = 0;
      if (performLayout) {
        node.cachedAvailableWidth = availableWidth;
        node.cachedAvailableHeight = availableHeight;
        node.cachedWidthSizing = widthSizing;
        node.cachedHeightSizing = heightSizing;
        node.cachedWidth = node.measuredWidth;
        node.cachedHeight = node.measuredHeight;
      } else {
        const c = node.nextCachedMeasurement++ * C.Size;
        cache[c + C.AvailableWidth] = availableWidth;
        cache[c + C.AvailableHeight] = availableHeight;
        cache[c + C.WidthSizing] = widthSizing;
        cache[c + C.HeightSizing] = heightSizing;
        cache[c + C.ComputedWidth] = node.measuredWidth;
        cache[c + C.ComputedHeight] = node.measuredHeight;
      }
    }
  }

  if (performLayout) {
    node.width = node.measuredWidth;
    node.height = node.measuredHeight;
    node.hasNewLayout = true;
    node.isDirty = false;
  }
  node.generationCount = generation;
  return needToVisitNode || cached < 0;
}

// ---------------------------------------------------------------- the measurement cache

function sizeIsExactAndMatchesOldMeasuredSize(
  sizing: number,
  size: number,
  lastComputedSize: number,
): boolean {
  return sizing === Sizing.StretchFit && inexactEquals(size, lastComputedSize);
}

function oldSizeIsMaxContentAndStillFits(
  sizing: number,
  size: number,
  lastSizing: number,
  lastComputedSize: number,
): boolean {
  return (
    sizing === Sizing.FitContent &&
    lastSizing === Sizing.MaxContent &&
    (size >= lastComputedSize || inexactEquals(size, lastComputedSize))
  );
}

function newSizeIsStricterAndStillValid(
  sizing: number,
  size: number,
  lastSizing: number,
  lastSize: number,
  lastComputedSize: number,
): boolean {
  return (
    lastSizing === Sizing.FitContent &&
    sizing === Sizing.FitContent &&
    lastSize === lastSize &&
    size === size &&
    lastComputedSize === lastComputedSize &&
    lastSize > size &&
    (lastComputedSize <= size || inexactEquals(size, lastComputedSize))
  );
}

/** Whether a text node's measurement (the last*) holds for these constraints. */
function canUseCachedMeasurement(
  widthSizing: number,
  availableWidth: number,
  heightSizing: number,
  availableHeight: number,
  lastWidthSizing: number,
  lastAvailableWidth: number,
  lastHeightSizing: number,
  lastAvailableHeight: number,
  lastComputedWidth: number,
  lastComputedHeight: number,
  marginRow: number,
  marginColumn: number,
): boolean {
  if (
    (lastComputedHeight === lastComputedHeight && lastComputedHeight < 0) ||
    (lastComputedWidth === lastComputedWidth && lastComputedWidth < 0)
  )
    return false;
  const effectiveWidth = roundValueToPixelGrid(availableWidth, false, false);
  const effectiveHeight = roundValueToPixelGrid(availableHeight, false, false);
  const effectiveLastWidth = roundValueToPixelGrid(
    lastAvailableWidth,
    false,
    false,
  );
  const effectiveLastHeight = roundValueToPixelGrid(
    lastAvailableHeight,
    false,
    false,
  );
  const hasSameWidthSpec =
    lastWidthSizing === widthSizing &&
    inexactEquals(effectiveLastWidth, effectiveWidth);
  const hasSameHeightSpec =
    lastHeightSizing === heightSizing &&
    inexactEquals(effectiveLastHeight, effectiveHeight);
  const width = Math.fround(availableWidth - marginRow);
  const height = Math.fround(availableHeight - marginColumn);
  const widthIsCompatible =
    hasSameWidthSpec ||
    sizeIsExactAndMatchesOldMeasuredSize(
      widthSizing,
      width,
      lastComputedWidth,
    ) ||
    oldSizeIsMaxContentAndStillFits(
      widthSizing,
      width,
      lastWidthSizing,
      lastComputedWidth,
    ) ||
    newSizeIsStricterAndStillValid(
      widthSizing,
      width,
      lastWidthSizing,
      lastAvailableWidth,
      lastComputedWidth,
    );
  const heightIsCompatible =
    hasSameHeightSpec ||
    sizeIsExactAndMatchesOldMeasuredSize(
      heightSizing,
      height,
      lastComputedHeight,
    ) ||
    oldSizeIsMaxContentAndStillFits(
      heightSizing,
      height,
      lastHeightSizing,
      lastComputedHeight,
    ) ||
    newSizeIsStricterAndStillValid(
      heightSizing,
      height,
      lastHeightSizing,
      lastAvailableHeight,
      lastComputedHeight,
    );
  return widthIsCompatible && heightIsCompatible;
}

// ---------------------------------------------------------------- the pixel grid

/** `value` on the pixel grid (a float), rounded to the nearest pixel, or up or down. In doubles. */
function roundValueToPixelGrid(
  value: number,
  forceCeil: boolean,
  forceFloor: boolean,
): number {
  let scaledValue = value;
  // floor(scaledValue) is scaledValue - fractional, negative numbers too.
  let fractional = scaledValue % 1;
  if (fractional < 0) ++fractional;
  if (inexactEqualsDouble(fractional, 0))
    // Already on the grid.
    scaledValue = scaledValue - fractional;
  else if (inexactEqualsDouble(fractional, 1))
    scaledValue = scaledValue - fractional + 1;
  else if (forceCeil) scaledValue = scaledValue - fractional + 1;
  else if (forceFloor) scaledValue = scaledValue - fractional;
  else
    scaledValue =
      scaledValue -
      fractional +
      (fractional === fractional &&
      (fractional > 0.5 || inexactEqualsDouble(fractional, 0.5))
        ? 1
        : 0);
  return scaledValue !== scaledValue ? NaN : Math.fround(scaledValue);
}

/**
 * Snaps the tree's edges to whole pixels, where they are on the screen
 * (`absoluteLeft`, `absoluteTop`: the parent's, unrounded). A text node is
 * never made smaller, so its text isn't cut off.
 */
function roundLayoutResultsToPixelGrid(
  node: FlexNode,
  absoluteLeft: number,
  absoluteTop: number,
): void {
  const nodeLeft = node.left;
  const nodeTop = node.top;
  const nodeWidth = node.width;
  const nodeHeight = node.height;
  const absoluteNodeLeft = absoluteLeft + nodeLeft;
  const absoluteNodeTop = absoluteTop + nodeTop;
  const absoluteNodeRight = absoluteNodeLeft + nodeWidth;
  const absoluteNodeBottom = absoluteNodeTop + nodeHeight;
  const textRounding = node.text;

  setPos(
    node,
    Edge4.Left,
    roundValueToPixelGrid(nodeLeft, false, textRounding),
  );
  setPos(node, Edge4.Top, roundValueToPixelGrid(nodeTop, false, textRounding));

  // Close enough to a whole number, either way, it has no fraction.
  const hasFractionalWidth =
    !inexactEqualsDouble(nodeWidth % 1, 0) &&
    !inexactEqualsDouble(nodeWidth % 1, 1);
  const hasFractionalHeight =
    !inexactEqualsDouble(nodeHeight % 1, 0) &&
    !inexactEqualsDouble(nodeHeight % 1, 1);

  node.width =
    textRounding && !hasFractionalWidth
      ? Math.fround(roundHalfAway(nodeWidth))
      : Math.fround(
          roundValueToPixelGrid(absoluteNodeRight, textRounding, false) -
            roundValueToPixelGrid(absoluteNodeLeft, false, textRounding),
        );
  node.height =
    textRounding && !hasFractionalHeight
      ? Math.fround(roundHalfAway(nodeHeight))
      : Math.fround(
          roundValueToPixelGrid(absoluteNodeBottom, textRounding, false) -
            roundValueToPixelGrid(absoluteNodeTop, false, textRounding),
        );

  for (const child of node.children)
    roundLayoutResultsToPixelGrid(child, absoluteNodeLeft, absoluteNodeTop);
}

// ---------------------------------------------------------------- the entry

/** The layout passes so far: a pass visits a dirty node once. */
let generation = 0;

/**
 * Lays out the tree under `root` in an `ownerWidth` x `ownerHeight` box
 * (NaN: as big as its content), sizing text nodes with `measure`. If
 * `measure` throws, the layout is finished with zeros for what it would
 * have measured since, and then the exception is thrown.
 */
export function calculateLayout(
  root: FlexNode,
  ownerWidth: number,
  ownerHeight: number,
  measure: MeasureFunc,
): void {
  ownerWidth = Math.fround(ownerWidth);
  ownerHeight = Math.fround(ownerHeight);
  measureFunc = measure;
  measureThrew = false;
  measureError = undefined;
  generation++;
  processDimensions(root);

  let width: number;
  let widthSizing: number;
  const maxWidth = resolvedMax(root, Dim.Width, ownerWidth);
  if (hasDefiniteLength(root, Dim.Width, ownerWidth)) {
    width = Math.fround(
      resolvedDimension(root, Dim.Width, ownerWidth) +
        marginForAxis(root, FlexDirection.Row, ownerWidth),
    );
    widthSizing = Sizing.StretchFit;
  } else if (maxWidth === maxWidth) {
    width = maxWidth;
    widthSizing = Sizing.FitContent;
  } else {
    width = ownerWidth;
    widthSizing = width !== width ? Sizing.MaxContent : Sizing.StretchFit;
  }

  let height: number;
  let heightSizing: number;
  const maxHeight = resolvedMax(root, Dim.Height, ownerHeight);
  if (hasDefiniteLength(root, Dim.Height, ownerHeight)) {
    height = Math.fround(
      resolvedDimension(root, Dim.Height, ownerHeight) +
        marginForAxis(root, FlexDirection.Column, ownerWidth),
    );
    heightSizing = Sizing.StretchFit;
  } else if (maxHeight === maxHeight) {
    height = maxHeight;
    heightSizing = Sizing.FitContent;
  } else {
    height = ownerHeight;
    heightSizing = height !== height ? Sizing.MaxContent : Sizing.StretchFit;
  }

  if (
    calculateLayoutInternal(
      root,
      width,
      height,
      widthSizing,
      heightSizing,
      ownerWidth,
      ownerHeight,
      true,
      0,
      generation,
    )
  ) {
    setPosition(root, ownerWidth, ownerHeight);
    roundLayoutResultsToPixelGrid(root, 0, 0);
  }

  measureFunc = null;
  if (measureThrew) {
    const e = measureError;
    measureError = undefined;
    throw e;
  }
}
