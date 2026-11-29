// Flexbox layout: Yoga (third_party/yoga, MIT), behind kernel-internal
// intrinsics for react-fb (kernel/src/layout.ts wraps them). Nodes are small
// integers, handles into a table here; their styles are set one property at
// a time, as numbers. A text node gets its size from a JS function that
// layoutCalculate is given, called back while Yoga lays the tree out.
//
// A JS exception mustn't cross Yoga's C++ frames (jsos_throw longjmps, which
// would skip their destructors): the callback catches it, the rest of the
// pass gets no more callbacks (sizes of 0), and layoutCalculate rethrows it
// once Yoga has returned.
//
// Every agent lays out its own trees: the node table, the config and the
// callback are thread-local (per agent, runtime/src/value.h), and the
// agent's nodes go when it ends (jsos_layout_teardown, from agent.c).
// Yoga's own globals are atomics.
#include <yoga/Yoga.h>

extern "C" {
#include "../../runtime/src/exception.h"
#include "../../runtime/src/object.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/value.h"
#include "libc.h"
}

namespace {

thread_local YGConfigRef config;

// The node table: nodes[id], and the free ids chained through `next_free`.
const uint32_t NONE = 0xFFFFFFFF;
thread_local YGNodeRef *nodes;
thread_local uint32_t *next_free;
thread_local uint32_t capacity, used, free_head = NONE;

YGNodeRef node_of(jsval v) {
  double d = js_to_number(v);
  if (!(d >= 0 && d < used)) jsos_trap("layout: bad node");
  YGNodeRef n = nodes[(uint32_t)d];
  if (!n) jsos_trap("layout: freed node");
  return n;
}

uint32_t id_of(YGNodeConstRef n) { return (uint32_t)(uintptr_t)YGNodeGetContext(n); }

// The measure callback of the layoutCalculate running now, and what it threw.
thread_local jsval measure_fn;
thread_local bool measure_threw;
thread_local jsval measure_exception;

YGSize measure(YGNodeConstRef node, float width, YGMeasureMode wmode, float height, YGMeasureMode hmode) {
  if (measure_threw) return {0, 0};
  jsval argv[5] = {js_from_double(id_of(node)), js_from_double(width), js_from_double(wmode), js_from_double(height),
                   js_from_double(hmode)};
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    measure_threw = true;
    measure_exception = jsos_caught();
    return {0, 0};
  }
  jsval size = jsos_call(measure_fn, JS_UNDEFINED, 5, argv);
  float w = (float)js_to_number(jsos_get(size, js_from_double(0)));
  float hgt = (float)js_to_number(jsos_get(size, js_from_double(1)));
  JSOS_TRY_END(&h);
  return {w, hgt};
}

// Style properties, as layoutStyle numbers them (keep in sync with Prop in
// kernel/src/layout.ts). Edges are YGEdge values added to the base.
enum Prop {
  WIDTH = 0, HEIGHT, MIN_WIDTH, MIN_HEIGHT, MAX_WIDTH, MAX_HEIGHT,
  FLEX_DIRECTION, FLEX_GROW, FLEX_SHRINK, FLEX_BASIS, FLEX_WRAP,
  ALIGN_ITEMS, ALIGN_SELF, ALIGN_CONTENT, JUSTIFY_CONTENT,
  POSITION_TYPE, DISPLAY, OVERFLOW, ASPECT_RATIO,
  PADDING = 20, MARGIN = 30, BORDER = 40, POSITION = 50,
  GAP = 60,  // + YGGutter
};

// Units, as layoutStyle takes them.
enum Unit { UNSET = 0, POINT, PERCENT, AUTO };

}  // namespace

extern "C" {

// An agent that's done: all its nodes, the table and the config go.
void jsos_layout_teardown(void) {
  for (uint32_t i = 0; i < used; i++)
    if (nodes[i]) YGNodeFree(nodes[i]);
  free(nodes);
  free(next_free);
  nodes = nullptr, next_free = nullptr;
  capacity = used = 0, free_head = NONE;
  if (config) YGConfigFree(config);
  config = nullptr;
}

// layoutNew(text): a new node, a text node (measured by the callback) if
// `text` is true. Returns its id.
jsval jsos_intrinsic_layoutNew(jsval text) {
  if (!config) {
    config = YGConfigNew();
    YGConfigSetPointScaleFactor(config, 1);  // whole pixels
  }
  uint32_t id;
  if (free_head != NONE) {
    id = free_head;
    free_head = next_free[id];
  } else {
    if (used == capacity) {
      uint32_t cap = capacity ? capacity * 2 : 1024;
      YGNodeRef *n = (YGNodeRef *)malloc(cap * sizeof *n);
      uint32_t *f = (uint32_t *)malloc(cap * sizeof *f);
      if (!n || !f) jsos_trap("out of memory (layout nodes)");
      if (capacity) {
        __builtin_memcpy(n, nodes, capacity * sizeof *n);
        __builtin_memcpy(f, next_free, capacity * sizeof *f);
      }
      free(nodes);
      free(next_free);
      nodes = n, next_free = f, capacity = cap;
    }
    id = used++;
  }
  YGNodeRef n = YGNodeNewWithConfig(config);
  YGNodeSetContext(n, (void *)(uintptr_t)id);
  if (jsos_truthy(text)) {
    YGNodeSetNodeType(n, YGNodeTypeText);
    YGNodeSetMeasureFunc(n, measure);
  }
  nodes[id] = n;
  return js_from_double(id);
}

// layoutFree(id): frees the node (its children are left without a parent).
jsval jsos_intrinsic_layoutFree(jsval vid) {
  YGNodeRef n = node_of(vid);
  uint32_t id = id_of(n);
  YGNodeFree(n);
  nodes[id] = nullptr;
  next_free[id] = free_head;
  free_head = id;
  return JS_UNDEFINED;
}

// layoutInsert(parent, child, index): makes `child` the index'th child of
// `parent` (taking it from any parent it had).
jsval jsos_intrinsic_layoutInsert(jsval vparent, jsval vchild, jsval vindex) {
  YGNodeRef parent = node_of(vparent), child = node_of(vchild);
  YGNodeRef owner = YGNodeGetOwner(child);
  if (owner) YGNodeRemoveChild(owner, child);
  size_t count = YGNodeGetChildCount(parent);
  double i = js_to_number(vindex);
  YGNodeInsertChild(parent, child, i >= 0 && i < count ? (size_t)i : count);
  return JS_UNDEFINED;
}

// layoutRemove(parent, child)
jsval jsos_intrinsic_layoutRemove(jsval vparent, jsval vchild) {
  YGNodeRemoveChild(node_of(vparent), node_of(vchild));
  return JS_UNDEFINED;
}

// layoutDirty(id): a text node's content changed, so it is measured again.
jsval jsos_intrinsic_layoutDirty(jsval vid) {
  YGNodeRef n = node_of(vid);
  if (YGNodeHasMeasureFunc(n)) YGNodeMarkDirty(n);
  return JS_UNDEFINED;
}

// layoutStyle(id, prop, value, unit): sets a style property (Prop above) in
// a unit (Unit above; enums are POINT); UNSET puts back the default.
jsval jsos_intrinsic_layoutStyle(jsval vid, jsval vprop, jsval vvalue, jsval vunit) {
  YGNodeRef n = node_of(vid);
  int prop = (int)js_to_number(vprop);
  int unit = (int)js_to_number(vunit);
  float v = unit == UNSET ? YGUndefined : (float)js_to_number(vvalue);
  bool pct = unit == PERCENT, aut = unit == AUTO;
  int e = (int)js_to_number(vvalue);  // an enum's value
#define LENGTH(set)                    \
  if (aut) set##Auto(n);               \
  else if (pct) set##Percent(n, v);    \
  else set(n, v);                      \
  break
#define LENGTH_NO_AUTO(set)            \
  if (pct) set##Percent(n, v);         \
  else set(n, v);                      \
  break
  switch (prop) {
    case WIDTH: LENGTH(YGNodeStyleSetWidth);
    case HEIGHT: LENGTH(YGNodeStyleSetHeight);
    case MIN_WIDTH: LENGTH_NO_AUTO(YGNodeStyleSetMinWidth);
    case MIN_HEIGHT: LENGTH_NO_AUTO(YGNodeStyleSetMinHeight);
    case MAX_WIDTH: LENGTH_NO_AUTO(YGNodeStyleSetMaxWidth);
    case MAX_HEIGHT: LENGTH_NO_AUTO(YGNodeStyleSetMaxHeight);
    case FLEX_DIRECTION: YGNodeStyleSetFlexDirection(n, unit == UNSET ? YGFlexDirectionColumn : (YGFlexDirection)e); break;
    case FLEX_GROW: YGNodeStyleSetFlexGrow(n, v); break;
    case FLEX_SHRINK: YGNodeStyleSetFlexShrink(n, v); break;
    case FLEX_BASIS: LENGTH(YGNodeStyleSetFlexBasis);
    case FLEX_WRAP: YGNodeStyleSetFlexWrap(n, unit == UNSET ? YGWrapNoWrap : (YGWrap)e); break;
    case ALIGN_ITEMS: YGNodeStyleSetAlignItems(n, unit == UNSET ? YGAlignStretch : (YGAlign)e); break;
    case ALIGN_SELF: YGNodeStyleSetAlignSelf(n, unit == UNSET ? YGAlignAuto : (YGAlign)e); break;
    case ALIGN_CONTENT: YGNodeStyleSetAlignContent(n, unit == UNSET ? YGAlignFlexStart : (YGAlign)e); break;
    case JUSTIFY_CONTENT: YGNodeStyleSetJustifyContent(n, unit == UNSET ? YGJustifyFlexStart : (YGJustify)e); break;
    case POSITION_TYPE: YGNodeStyleSetPositionType(n, unit == UNSET ? YGPositionTypeRelative : (YGPositionType)e); break;
    case DISPLAY: YGNodeStyleSetDisplay(n, unit == UNSET ? YGDisplayFlex : (YGDisplay)e); break;
    case OVERFLOW: YGNodeStyleSetOverflow(n, unit == UNSET ? YGOverflowVisible : (YGOverflow)e); break;
    case ASPECT_RATIO: YGNodeStyleSetAspectRatio(n, v); break;
    default: {
      int base = prop / 10 * 10, sub = prop - base;
      YGEdge edge = (YGEdge)sub;
      if (base == PADDING && sub <= YGEdgeAll) {
        if (pct) YGNodeStyleSetPaddingPercent(n, edge, v);
        else YGNodeStyleSetPadding(n, edge, v);
      } else if (base == MARGIN && sub <= YGEdgeAll) {
        if (aut) YGNodeStyleSetMarginAuto(n, edge);
        else if (pct) YGNodeStyleSetMarginPercent(n, edge, v);
        else YGNodeStyleSetMargin(n, edge, v);
      } else if (base == BORDER && sub <= YGEdgeAll) {
        YGNodeStyleSetBorder(n, edge, v);
      } else if (base == POSITION && sub <= YGEdgeAll) {
        if (aut) YGNodeStyleSetPositionAuto(n, edge);
        else if (pct) YGNodeStyleSetPositionPercent(n, edge, v);
        else YGNodeStyleSetPosition(n, edge, v);
      } else if (base == GAP && sub <= YGGutterAll) {
        if (pct) YGNodeStyleSetGapPercent(n, (YGGutter)sub, v);
        else YGNodeStyleSetGap(n, (YGGutter)sub, v);
      } else {
        jsos_trap("layout: bad style property");
      }
    }
  }
#undef LENGTH
#undef LENGTH_NO_AUTO
  return JS_UNDEFINED;
}

// layoutCalculate(root, width, height, measure): lays the tree out in a
// width x height box. `measure(id, width, widthMode, height, heightMode)`
// returns a text node's [width, height] (modes are YGMeasureMode: 0 none,
// 1 exactly, 2 at most).
jsval jsos_intrinsic_layoutCalculate(jsval vroot, jsval vw, jsval vh, jsval vmeasure) {
  YGNodeRef root = node_of(vroot);
  // In this frame too, so the collector (which scans the stack) keeps it.
  volatile jsval keep = vmeasure;
  measure_fn = vmeasure;
  measure_threw = false;
  YGNodeCalculateLayout(root, (float)js_to_number(vw), (float)js_to_number(vh), YGDirectionLTR);
  measure_fn = JS_UNDEFINED;
  (void)keep;
  // Nothing ran JS since the exception was caught, so it can't have been collected.
  if (measure_threw) jsos_throw(measure_exception);
  return JS_UNDEFINED;
}

// layoutResult(id): [x, y, width, height] (x and y relative to the parent)
// if the last layoutCalculate changed the node's layout, else undefined.
// Clears the flag.
jsval jsos_intrinsic_layoutResult(jsval vid) {
  YGNodeRef n = node_of(vid);
  if (!YGNodeGetHasNewLayout(n)) return JS_UNDEFINED;
  YGNodeSetHasNewLayout(n, false);
  jsval a = jsos_array_new(0);
  jsos_array_push(a, js_from_double(YGNodeLayoutGetLeft(n)));
  jsos_array_push(a, js_from_double(YGNodeLayoutGetTop(n)));
  jsos_array_push(a, js_from_double(YGNodeLayoutGetWidth(n)));
  jsos_array_push(a, js_from_double(YGNodeLayoutGetHeight(n)));
  return a;
}

}  // extern "C"
