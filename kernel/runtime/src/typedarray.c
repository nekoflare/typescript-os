// ArrayBuffer and the typed arrays (Int8Array ... Float64Array). Freestanding.
//
// An ArrayBuffer's bytes are at AB_PTR, AB_LENGTH of them: in a BYTES cell
// (AB_DATA) it keeps alive, in a SharedArrayBuffer's block (AB_DATA null;
// see "SharedArrayBuffer" below), or outside the GC heap for one made by
// jsos_typed_array_external (memory C owns, such as the framebuffer's back
// buffer, which C and JS then draw into alike). A typed array
// is a view on one: its buffer (TA_BUFFER), a raw pointer to its first
// element (TA_DATA: buffers never move, the GC doesn't move cells), its
// kind (TA_KIND, jsos_ta_kind) and its byte offset; its length in elements
// is OBJ_LENGTH, where arrays keep theirs, so compiled code reads both the
// same way (compiled.h reads and writes elements inline).
//
// Typed arrays are integer-indexed exotic objects: object.c sends their
// index keys here (jsos_ta_get/jsos_ta_put). A DataView is a view too: its
// buffer, a raw pointer to its first byte, its offset and length in bytes,
// read and written at any alignment in either byte order (its BigInt
// methods too). Not yet: BigInt64Array and BigUint64Array, getFloat16/setFloat16, resizable and detached buffers, subclassing.
#include "bigint.h"
#include "builtins.h"

enum {
  AB_DATA = OBJ_SLOTS,  // BYTES cell holding the bytes, undefined (external) or null (shared)
  AB_PTR,               // raw: the first byte
  AB_LENGTH,            // raw: bytes
  AB_SLOTS,
};

enum {
  DV_BUFFER = OBJ_SLOTS,  // the ArrayBuffer
  DV_DATA,                // raw: pointer to its first byte
  DV_OFFSET,              // raw: byte offset into the buffer
  DV_LENGTH,              // raw: bytes
  DV_SLOTS,
};

static const struct {
  const char *name;
  uint32_t size;
} kinds[JSOS_TA_KINDS] = {
    {"Int8Array", 1},  {"Uint8Array", 1},  {"Uint8ClampedArray", 1}, {"Int16Array", 2},   {"Uint16Array", 2},
    {"Int32Array", 4}, {"Uint32Array", 4}, {"Float32Array", 4},      {"Float64Array", 8},
};

static JSOS_AGENT jsval proto_buffer, proto_shared, proto_view, protos[JSOS_TA_KINDS];
// %TypedArray%.prototype, and the getter it was made with for `length`
// (object.c answers t.length without calling it while it's still there).
JSOS_AGENT jsval jsos_proto_typed, jsos_typed_length_getter;
JSOS_AGENT jsval jsos_global_DataView, jsos_global_ArrayBuffer, jsos_global_Int8Array, jsos_global_Uint8Array, jsos_global_Uint8ClampedArray,
    jsos_global_Int16Array, jsos_global_Uint16Array, jsos_global_Int32Array, jsos_global_Uint32Array,
    jsos_global_Float32Array, jsos_global_Float64Array, jsos_global_SharedArrayBuffer;
// The constructors by kind (the compiler reads each from its own variable).
static jsval *ctor(uint64_t k) {
  jsval *const ctors[JSOS_TA_KINDS] = {
      &jsos_global_Int8Array,  &jsos_global_Uint8Array,  &jsos_global_Uint8ClampedArray, &jsos_global_Int16Array,
      &jsos_global_Uint16Array, &jsos_global_Int32Array, &jsos_global_Uint32Array,       &jsos_global_Float32Array,
      &jsos_global_Float64Array,
  };
  return ctors[k];
}

static inline jsval *slots(jsval o) { return jsos_slots(o); }
static inline int is_buffer(jsval v) { return js_is_object(v) && jsos_class(v) == JSOS_CLASS_ARRAYBUFFER; }
static inline int is_shared(jsval v) { return is_buffer(v) && jsos_slots(v)[AB_DATA] == JS_NULL; }
int jsos_is_typed_array(jsval v) { return js_is_object(v) && jsos_class(v) == JSOS_CLASS_TYPEDARRAY; }
static inline uint64_t ta_kind(jsval t) { return slots(t)[TA_KIND]; }
static inline uint64_t ta_length(jsval t) { return slots(t)[OBJ_LENGTH]; }
static inline uint8_t *ta_data(jsval t) { return (uint8_t *)(uintptr_t)slots(t)[TA_DATA]; }
static inline uint64_t buffer_length(jsval b) { return slots(b)[AB_LENGTH]; }
static inline uint8_t *buffer_data(jsval b) { return (uint8_t *)(uintptr_t)slots(b)[AB_PTR]; }

static size_t append(char *buf, size_t n, const char *s) {
  while (*s && n < 255) buf[n++] = *s++;
  return n;
}
static size_t append_num(char *buf, size_t n, double d) {
  jsval s = jsos_to_string(jsos_num(d));
  for (uint32_t i = 0; i < jsos_string_length(s) && n < 255; i++) buf[n++] = (char)jsos_string_at(s, i);
  return n;
}
_Noreturn static void range_error(const char *a, double num, const char *b, const char *c) {
  static JSOS_AGENT char buf[256];
  size_t n = append(buf, 0, "RangeError: ");
  n = append(buf, n, a);
  if (num == num) n = append_num(buf, n, num);
  n = append(buf, n, b);
  n = append(buf, n, c);
  buf[n] = 0;
  jsos_throw_message(buf);
}
static const double NO_NUM = __builtin_nan("");

// ---------------------------------------------------------------- elements

double jsos_ta_get(jsval t, uint64_t i) {
  uint8_t *p = ta_data(t);
  switch (ta_kind(t)) {
  case JSOS_TA_INT8: return ((int8_t *)p)[i];
  case JSOS_TA_UINT8:
  case JSOS_TA_UINT8_CLAMPED: return p[i];
  case JSOS_TA_INT16: return ((int16_t *)p)[i];
  case JSOS_TA_UINT16: return ((uint16_t *)p)[i];
  case JSOS_TA_INT32: return ((int32_t *)p)[i];
  case JSOS_TA_UINT32: return ((uint32_t *)p)[i];
  case JSOS_TA_FLOAT32: return ((float *)p)[i];
  default: return ((double *)p)[i];
  }
}

// ToUint8Clamp: round half to even, NaN to 0.
static uint8_t clamp(double d) {
  if (!(d > 0)) return 0;
  if (d >= 255) return 255;
  double f = __builtin_floor(d), r = d - f;
  if (r > 0.5 || (r == 0.5 && (uint32_t)f % 2)) f += 1;
  return (uint8_t)f;
}

static void put_number(jsval t, uint64_t i, double d) {
  uint8_t *p = ta_data(t);
  uint32_t u = 0;
  uint64_t kind = ta_kind(t);
  if (kind <= JSOS_TA_UINT32 && kind != JSOS_TA_UINT8_CLAMPED) u = jsos_to_uint32(jsos_num(d));
  switch (kind) {
  case JSOS_TA_INT8:
  case JSOS_TA_UINT8: p[i] = (uint8_t)u; break;
  case JSOS_TA_UINT8_CLAMPED: p[i] = clamp(d); break;
  case JSOS_TA_INT16:
  case JSOS_TA_UINT16: ((uint16_t *)p)[i] = (uint16_t)u; break;
  case JSOS_TA_INT32:
  case JSOS_TA_UINT32: ((uint32_t *)p)[i] = u; break;
  case JSOS_TA_FLOAT32: ((float *)p)[i] = (float)d; break;
  default: ((double *)p)[i] = d;
  }
}

// TypedArraySetElement: ToNumber first (it may run JS), then the bounds
// check; writes out of bounds are ignored.
void jsos_ta_put(jsval t, uint64_t i, jsval v) {
  double d = js_to_number(v);
  if (i < ta_length(t)) put_number(t, i, d);
}

// ---------------------------------------------------------------- creation

static jsval view_new(uint64_t kind, jsval buffer, uint64_t offset, uint64_t length);

static jsval buffer_new(uint64_t bytes) {
  if (bytes > 0xFFFFFFFFull) range_error("Array buffer allocation failed", NO_NUM, "", "");
  jsos_cell *data = jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)bytes);  // zeroed
  jsval b = jsos_new_object(JSOS_CLASS_ARRAYBUFFER, AB_SLOTS, proto_buffer);
  slots(b)[AB_DATA] = js_from_cell(data);
  slots(b)[AB_PTR] = (uint64_t)(uintptr_t)jsos_cell_bytes(data);
  slots(b)[AB_LENGTH] = bytes;
  return b;
}

jsval jsos_typed_array_external(uint64_t kind, void *data, uint64_t length) {
  jsval b = jsos_new_object(JSOS_CLASS_ARRAYBUFFER, AB_SLOTS, proto_buffer);
  slots(b)[AB_DATA] = JS_UNDEFINED;
  slots(b)[AB_PTR] = (uint64_t)(uintptr_t)data;
  slots(b)[AB_LENGTH] = length * kinds[kind].size;
  return view_new(kind, b, 0, length);
}

static jsval view_new(uint64_t kind, jsval buffer, uint64_t offset, uint64_t length) {
  jsval t = jsos_new_object(JSOS_CLASS_TYPEDARRAY, TA_SLOTS, protos[kind]);
  slots(t)[TA_BUFFER] = buffer;
  slots(t)[TA_DATA] = (uint64_t)(uintptr_t)(buffer_data(buffer) + offset);
  slots(t)[TA_KIND] = kind;
  slots(t)[TA_OFFSET] = offset;
  slots(t)[OBJ_LENGTH] = length;
  return t;
}

static jsval typed_new(uint64_t kind, uint64_t length) {
  if (length > 0xFFFFFFFFull / kinds[kind].size) range_error("Invalid typed array length: ", (double)length, "", "");
  return view_new(kind, buffer_new(length * kinds[kind].size), 0, length);
}

jsval jsos_typed_array_new(uint64_t kind, uint64_t length) { return typed_new(kind, length); }

// ToIndex for a length argument; a message ending in a space gets the value.
static uint64_t to_length(jsval v, const char *what) {
  double d = jsos_to_integer(v);
  size_t n = 0;
  while (what[n]) n++;
  if (d < 0 || d > 9007199254740991.0) range_error(what, what[n - 1] == ' ' ? d : NO_NUM, "", "");
  return (uint64_t)d;
}

// The values of an iterable or array-like, as an array.
static jsval values_of(jsval src) {
  jsval iter = jsos_get(src, jsos_well_known_symbol("iterator"));
  jsval out = jsos_array_new(0);
  if (js_is_nullish(iter)) {
    uint64_t len = jsos_length_of(src);
    for (uint64_t i = 0; i < len; i++) jsos_array_push(out, jsos_get(src, jsos_num((double)i)));
    return out;
  }
  jsos_spread_into(out, src, 0);
  return out;
}

static jsval construct(uint64_t kind, uint64_t argc, const jsval *argv) {
  jsval a = ARG(0);
  if (!js_is_object(a)) return typed_new(kind, to_length(a, "Invalid typed array length: "));
  uint32_t size = kinds[kind].size;
  if (is_buffer(a)) {
    double off = jsos_to_integer(ARG(1));
    if (off < 0 || off > 9007199254740991.0) range_error("Start offset ", off, " is outside the bounds of the buffer", "");
    uint64_t offset = (uint64_t)off, blen = buffer_length(a);
    if (offset % size) range_error("start offset of ", NO_NUM, kinds[kind].name, size == 2 ? " should be a multiple of 2" : size == 4 ? " should be a multiple of 4" : " should be a multiple of 8");
    uint64_t length;
    if (ARG(2) == JS_UNDEFINED) {
      if (blen % size) range_error("byte length of ", NO_NUM, kinds[kind].name, size == 2 ? " should be a multiple of 2" : size == 4 ? " should be a multiple of 4" : " should be a multiple of 8");
      if (offset > blen) range_error("Start offset ", (double)offset, " is outside the bounds of the buffer", "");
      length = (blen - offset) / size;
    } else {
      length = to_length(ARG(2), "Invalid typed array length: ");
      if (offset + length * size > blen) range_error("Invalid typed array length: ", (double)length, "", "");
    }
    return view_new(kind, a, offset, length);
  }
  if (jsos_is_typed_array(a)) {
    uint64_t n = ta_length(a);
    jsval t = typed_new(kind, n);
    for (uint64_t i = 0; i < n; i++) put_number(t, i, jsos_ta_get(a, i));
    return t;
  }
  jsval vals = values_of(a);
  uint64_t n = jsos_array_length_raw(vals);
  jsval t = typed_new(kind, n);
  for (uint64_t i = 0; i < n; i++) jsos_ta_put(t, i, jsos_array_at_raw(vals, i));
  return t;
}

#define TA_CTOR(id, name, kind)                                                                  \
  static jsval id##_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) { \
    return construct(kind, argc, argv);                                                          \
  }                                                                                              \
  NATIVE_CTOR(id, name, 3, id##_construct) { jsos_throw_message("TypeError: Constructor " name " requires 'new'"); }
TA_CTOR(int8_call, "Int8Array", JSOS_TA_INT8)
TA_CTOR(uint8_call, "Uint8Array", JSOS_TA_UINT8)
TA_CTOR(uint8c_call, "Uint8ClampedArray", JSOS_TA_UINT8_CLAMPED)
TA_CTOR(int16_call, "Int16Array", JSOS_TA_INT16)
TA_CTOR(uint16_call, "Uint16Array", JSOS_TA_UINT16)
TA_CTOR(int32_call, "Int32Array", JSOS_TA_INT32)
TA_CTOR(uint32_call, "Uint32Array", JSOS_TA_UINT32)
TA_CTOR(float32_call, "Float32Array", JSOS_TA_FLOAT32)
TA_CTOR(float64_call, "Float64Array", JSOS_TA_FLOAT64)
static const jsos_fn_desc *ctor_descs[JSOS_TA_KINDS] = {
    &int8_call_desc,  &uint8_call_desc,  &uint8c_call_desc,   &int16_call_desc,   &uint16_call_desc,
    &int32_call_desc, &uint32_call_desc, &float32_call_desc,  &float64_call_desc,
};

NATIVE_CTOR(typed_array_call, "TypedArray", 0, typed_array_construct) {
  jsos_throw_message("TypeError: Abstract class TypedArray not directly constructable");
}
static jsval typed_array_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, JSOS_UNUSED uint64_t argc,
                                   JSOS_UNUSED const jsval *argv) {
  jsos_throw_message("TypeError: Abstract class TypedArray not directly constructable");
}

static jsval buffer_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  return buffer_new(to_length(ARG(0), "Invalid array buffer length"));
}
NATIVE_CTOR(buffer_call, "ArrayBuffer", 1, buffer_construct) {
  jsos_throw_message("TypeError: Constructor ArrayBuffer requires 'new'");
}

// ---------------------------------------------------------------- ArrayBuffer

static jsval this_buffer_of(jsval self, const char *method, int shared) {
  if (is_buffer(self) && is_shared(self) == shared) return self;
  static JSOS_AGENT char buf[128];
  size_t n = append(buf, 0, shared ? "TypeError: Method SharedArrayBuffer.prototype." : "TypeError: Method ArrayBuffer.prototype.");
  n = append(buf, n, method);
  n = append(buf, n, " called on incompatible receiver");
  buf[n] = 0;
  jsos_throw_message(buf);
}
static jsval this_buffer(jsval self, const char *method) { return this_buffer_of(self, method, 0); }

NATIVE(buffer_byte_length, "get byteLength", 0) { return jsos_num((double)buffer_length(this_buffer(self, "byteLength"))); }
NATIVE(buffer_slice, "slice", 2) {
  jsval b = this_buffer(self, "slice");
  uint64_t len = buffer_length(b);
  uint64_t start = jsos_relative_index(ARG(0), len, 0), end = jsos_relative_index(ARG(1), len, len);
  uint64_t n = end > start ? end - start : 0;
  jsval out = buffer_new(n);
  if (n) __builtin_memcpy(buffer_data(out), buffer_data(b) + start, n);
  return out;
}
NATIVE(buffer_is_view, "isView", 1) {
  jsval v = ARG(0);
  return js_bool(jsos_is_typed_array(v) || (js_is_object(v) && jsos_class(v) == JSOS_CLASS_DATAVIEW));
}

// ---------------------------------------------------------------- SharedArrayBuffer
//
// Memory that agents share: a block from the platform (outside every
// agent's heap), its bytes after a header with a reference count. Each
// SharedArrayBuffer object holds one reference; so does a handle in a
// message on its way to another agent (sharedHandle, then sharedAdopt
// there, which takes the handle's reference over), so postMessage passes
// the memory rather than a copy (kernel/src/clone.ts). An agent's objects
// are in a weak table: when the collector finds one dead
// (jsos_shared_sweep), or the agent ends (jsos_shared_teardown), its
// reference goes; the last one frees the block.

typedef struct shared_block {
  uint64_t refs, bytes;
  uint64_t fixed;   // memory that's never freed (jsos_shared_fixed)
  uint64_t pad[5];  // the bytes start 64-byte aligned
} shared_block;
typedef struct {
  jsos_cell *object;
  shared_block *block;
} shared_ref;
static JSOS_AGENT shared_ref *shared_refs;
static JSOS_AGENT size_t shared_count, shared_cap;

static size_t shared_block_size(uint64_t bytes) { return (sizeof(shared_block) + bytes + 4095) & ~(size_t)4095; }

static void shared_release(shared_block *b) {
  if (__atomic_sub_fetch(&b->refs, 1, __ATOMIC_ACQ_REL) == 0 && !b->fixed) jsos_platform_free(b, shared_block_size(b->bytes));
}

// A SharedArrayBuffer object over b, holding a reference this takes over.
static jsval shared_wrap(shared_block *b) {
  jsval o = jsos_new_object(JSOS_CLASS_ARRAYBUFFER, AB_SLOTS, proto_shared);
  slots(o)[AB_DATA] = JS_NULL;
  slots(o)[AB_PTR] = (uint64_t)(uintptr_t)(b + 1);
  slots(o)[AB_LENGTH] = b->bytes;
  if (shared_count == shared_cap) {
    size_t cap = shared_cap ? shared_cap * 2 : 4096 / sizeof(shared_ref);
    shared_ref *refs = jsos_platform_alloc(cap * sizeof *refs, 4096);
    if (!refs) jsos_out_of_memory("out of memory (shared buffers)");
    if (shared_refs) {
      __builtin_memcpy(refs, shared_refs, shared_count * sizeof *refs);
      jsos_platform_free(shared_refs, shared_cap * sizeof *refs);
    }
    shared_refs = refs;
    shared_cap = cap;
  }
  shared_refs[shared_count++] = (shared_ref){js_as_cell(o), b};
  return o;
}

static shared_block *shared_of(jsval o) { return (shared_block *)(uintptr_t)slots(o)[AB_PTR] - 1; }

void jsos_shared_sweep(void) {
  size_t kept = 0;
  for (size_t i = 0; i < shared_count; i++) {
    if (jsos_gc_marked(shared_refs[i].object)) shared_refs[kept++] = shared_refs[i];
    else shared_release(shared_refs[i].block);
  }
  shared_count = kept;
}

void jsos_shared_teardown(void) {
  for (size_t i = 0; i < shared_count; i++) shared_release(shared_refs[i].block);
  if (shared_refs) jsos_platform_free(shared_refs, shared_cap * sizeof *shared_refs);
  shared_refs = 0;
  shared_count = shared_cap = 0;
}

static jsval shared_new(uint64_t bytes) {
  if (bytes > 0xFFFFFFFFull) range_error("Array buffer allocation failed", NO_NUM, "", "");
  shared_block *b = jsos_platform_alloc(shared_block_size(bytes), 4096);  // zeroed
  if (!b) range_error("Array buffer allocation failed", NO_NUM, "", "");
  b->refs = 1;
  b->bytes = bytes;
  return shared_wrap(b);
}

jsval jsos_shared_fixed(void *data, uint64_t bytes) {
  shared_block *b = (shared_block *)data - 1;
  b->refs = 1;
  b->bytes = bytes;
  b->fixed = 1;
  return shared_wrap(b);
}

static jsval shared_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  return shared_new(to_length(ARG(0), "Invalid array buffer length"));
}
NATIVE_CTOR(shared_call, "SharedArrayBuffer", 1, shared_construct) {
  jsos_throw_message("TypeError: Constructor SharedArrayBuffer requires 'new'");
}
NATIVE(shared_byte_length, "get byteLength", 0) {
  return jsos_num((double)buffer_length(this_buffer_of(self, "byteLength", 1)));
}
NATIVE(shared_slice, "slice", 2) {
  jsval b = this_buffer_of(self, "slice", 1);
  uint64_t len = buffer_length(b);
  uint64_t start = jsos_relative_index(ARG(0), len, 0), end = jsos_relative_index(ARG(1), len, len);
  uint64_t n = end > start ? end - start : 0;
  jsval out = shared_new(n);
  if (n) __builtin_memcpy(buffer_data(out), buffer_data(b) + start, n);
  return out;
}

// sharedHandle(sab): a reference to its memory, for another agent's
// sharedAdopt (a number: the block's address, its low 48 bits).
jsval jsos_intrinsic_sharedHandle(jsval sab) {
  if (!is_shared(sab)) jsos_throw_message("TypeError: sharedHandle: not a SharedArrayBuffer");
  shared_block *b = shared_of(sab);
  __atomic_add_fetch(&b->refs, 1, __ATOMIC_ACQ_REL);
  return jsos_num((double)((uintptr_t)b & 0xFFFFFFFFFFFFull));
}

// sharedAdopt(handle): a SharedArrayBuffer over the memory a sharedHandle
// names, taking its reference over (adopt each handle once).
jsval jsos_intrinsic_sharedAdopt(jsval handle) {
  uint64_t low = (uint64_t)js_to_number(handle);
  shared_block *b = (shared_block *)(uintptr_t)((int64_t)(low << 16) >> 16);
  return shared_wrap(b);
}

// ---------------------------------------------------------------- DataView

static jsval view_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  jsval b = ARG(0);
  if (!is_buffer(b)) jsos_throw_message("TypeError: First argument to DataView constructor must be an ArrayBuffer");
  double off = jsos_to_integer(ARG(1));
  if (off < 0 || off > 9007199254740991.0) range_error("Start offset ", off, " is outside the bounds of the buffer", "");
  uint64_t offset = (uint64_t)off, blen = buffer_length(b), length;
  if (offset > blen) range_error("Start offset ", off, " is outside the bounds of the buffer", "");
  if (ARG(2) == JS_UNDEFINED) length = blen - offset;
  else {
    double l = jsos_to_integer(ARG(2));
    if (l < 0 || l > 9007199254740991.0 || offset + l > (double)blen) range_error("Invalid DataView length ", l, "", "");
    length = (uint64_t)l;
  }
  jsval v = jsos_new_object(JSOS_CLASS_DATAVIEW, DV_SLOTS, proto_view);
  slots(v)[DV_BUFFER] = b;
  slots(v)[DV_DATA] = (uint64_t)(uintptr_t)(buffer_data(b) + offset);
  slots(v)[DV_OFFSET] = offset;
  slots(v)[DV_LENGTH] = length;
  return v;
}
NATIVE_CTOR(view_call, "DataView", 1, view_construct) { jsos_throw_message("TypeError: Constructor DataView requires 'new'"); }

static jsval this_view(jsval self, const char *method) {
  if (js_is_object(self) && jsos_class(self) == JSOS_CLASS_DATAVIEW) return self;
  static JSOS_AGENT char buf[128];
  size_t n = append(buf, 0, "TypeError: Method DataView.prototype.");
  n = append(buf, n, method);
  n = append(buf, n, " called on incompatible receiver");
  buf[n] = 0;
  jsos_throw_message(buf);
}

NATIVE(view_buffer, "get buffer", 0) { return slots(this_view(self, "buffer"))[DV_BUFFER]; }
NATIVE(view_byte_length, "get byteLength", 0) { return jsos_num((double)slots(this_view(self, "byteLength"))[DV_LENGTH]); }
NATIVE(view_byte_offset, "get byteOffset", 0) { return jsos_num((double)slots(this_view(self, "byteOffset"))[DV_OFFSET]); }

// GetViewValue/SetViewValue: ToIndex of the offset, then (set) ToNumber of
// the value, then the byte order, then the bounds. The bytes are read and
// written one at a time: any alignment, either order.
static uint8_t *view_at(jsval v, jsval index, uint32_t size) {
  double d = jsos_to_integer(index);
  if (d < 0 || d > 9007199254740991.0) range_error("Offset is outside the bounds of the DataView", NO_NUM, "", "");
  if (d + size > (double)slots(v)[DV_LENGTH]) range_error("Offset is outside the bounds of the DataView", NO_NUM, "", "");
  return (uint8_t *)(uintptr_t)slots(v)[DV_DATA] + (uint64_t)d;
}

static uint64_t load(const uint8_t *p, uint32_t size, int little) {
  uint64_t x = 0;
  for (uint32_t i = 0; i < size; i++) x |= (uint64_t)p[little ? i : size - 1 - i] << (8 * i);
  return x;
}

static void store(uint8_t *p, uint32_t size, int little, uint64_t x) {
  for (uint32_t i = 0; i < size; i++) p[little ? i : size - 1 - i] = (uint8_t)(x >> (8 * i));
}

static double decode(uint64_t kind, uint64_t x) {
  switch (kind) {
  case JSOS_TA_INT8: return (int8_t)x;
  case JSOS_TA_INT16: return (int16_t)x;
  case JSOS_TA_UINT16: return (uint16_t)x;
  case JSOS_TA_INT32: return (int32_t)x;
  case JSOS_TA_UINT32: return (uint32_t)x;
  case JSOS_TA_FLOAT32: {
    uint32_t u = (uint32_t)x;
    float f;
    __builtin_memcpy(&f, &u, 4);
    return f;
  }
  case JSOS_TA_FLOAT64: {
    double f;
    __builtin_memcpy(&f, &x, 8);
    return f;
  }
  default: return (uint8_t)x;
  }
}

static uint64_t encode(uint64_t kind, double d) {
  if (kind == JSOS_TA_FLOAT32) {
    float f = (float)d;
    uint32_t u;
    __builtin_memcpy(&u, &f, 4);
    return u;
  }
  if (kind == JSOS_TA_FLOAT64) {
    uint64_t u;
    __builtin_memcpy(&u, &d, 8);
    return u;
  }
  return jsos_to_uint32(jsos_num(d));
}

static jsval view_get(jsval self, uint64_t argc, const jsval *argv, uint64_t kind, const char *method) {
  jsval v = this_view(self, method);
  uint32_t size = kinds[kind].size;
  double d = jsos_to_integer(ARG(0));
  int little = jsos_truthy(ARG(1));
  uint8_t *p = view_at(v, jsos_num(d), size);
  return jsos_num(decode(kind, load(p, size, little)));
}

static jsval view_set(jsval self, uint64_t argc, const jsval *argv, uint64_t kind, const char *method) {
  jsval v = this_view(self, method);
  uint32_t size = kinds[kind].size;
  double d = jsos_to_integer(ARG(0));
  if (d < 0 || d > 9007199254740991.0) range_error("Offset is outside the bounds of the DataView", NO_NUM, "", "");
  double x = js_to_number(ARG(1));
  int little = jsos_truthy(ARG(2));
  store(view_at(v, jsos_num(d), size), size, little, encode(kind, x));
  return JS_UNDEFINED;
}

#define VIEW_ACCESSORS(type, kind)                                                                              \
  NATIVE(view_get_##type, "get" #type, 1) { return view_get(self, argc, argv, kind, "get" #type); }            \
  NATIVE(view_set_##type, "set" #type, 2) { return view_set(self, argc, argv, kind, "set" #type); }
VIEW_ACCESSORS(Int8, JSOS_TA_INT8)
VIEW_ACCESSORS(Uint8, JSOS_TA_UINT8)
VIEW_ACCESSORS(Int16, JSOS_TA_INT16)
VIEW_ACCESSORS(Uint16, JSOS_TA_UINT16)
VIEW_ACCESSORS(Int32, JSOS_TA_INT32)
VIEW_ACCESSORS(Uint32, JSOS_TA_UINT32)
VIEW_ACCESSORS(Float32, JSOS_TA_FLOAT32)
VIEW_ACCESSORS(Float64, JSOS_TA_FLOAT64)

// getBigInt64/setBigInt64 and the Uint ones: ToIndex, then (set) ToBigInt
// of the value, then the byte order, then the bounds.
static jsval view_get_big(jsval self, uint64_t argc, const jsval *argv, int is_signed, const char *method) {
  jsval v = this_view(self, method);
  double d = jsos_to_integer(ARG(0));
  int little = jsos_truthy(ARG(1));
  uint64_t x = load(view_at(v, jsos_num(d), 8), 8, little);
  return is_signed ? jsos_bigint_from_int64((int64_t)x) : jsos_bigint_from_uint64(x);
}

static jsval view_set_big(jsval self, uint64_t argc, const jsval *argv, const char *method) {
  jsval v = this_view(self, method);
  double d = jsos_to_integer(ARG(0));
  if (d < 0 || d > 9007199254740991.0) range_error("Offset is outside the bounds of the DataView", NO_NUM, "", "");
  uint64_t x = jsos_bigint_low64(jsos_to_bigint(ARG(1)));
  int little = jsos_truthy(ARG(2));
  store(view_at(v, jsos_num(d), 8), 8, little, x);
  return JS_UNDEFINED;
}

NATIVE(view_get_BigInt64, "getBigInt64", 1) { return view_get_big(self, argc, argv, 1, "getBigInt64"); }
NATIVE(view_set_BigInt64, "setBigInt64", 2) { return view_set_big(self, argc, argv, "setBigInt64"); }
NATIVE(view_get_BigUint64, "getBigUint64", 1) { return view_get_big(self, argc, argv, 0, "getBigUint64"); }
NATIVE(view_set_BigUint64, "setBigUint64", 2) { return view_set_big(self, argc, argv, "setBigUint64"); }

// ---------------------------------------------------------------- BufferSource

// The bytes of an ArrayBuffer, SharedArrayBuffer, typed array or DataView
// (WebIDL's BufferSource, and AllowShared's), or 0 for anything else.
uint8_t *jsos_buffer_source(jsval v, uint64_t *len) {
  if (!js_is_object(v)) return 0;
  switch (jsos_class(v)) {
  case JSOS_CLASS_ARRAYBUFFER: *len = buffer_length(v); return buffer_data(v);
  case JSOS_CLASS_TYPEDARRAY: *len = ta_length(v) * kinds[ta_kind(v)].size; return ta_data(v);
  case JSOS_CLASS_DATAVIEW: *len = slots(v)[DV_LENGTH]; return (uint8_t *)(uintptr_t)slots(v)[DV_DATA];
  default: return 0;
  }
}

// ---------------------------------------------------------------- %TypedArray%.prototype

static jsval this_typed(jsval self, const char *method) {
  if (jsos_is_typed_array(self)) return self;
  static JSOS_AGENT char buf[128];
  size_t n = append(buf, 0, "TypeError: Method %TypedArray%.prototype.");
  n = append(buf, n, method);
  n = append(buf, n, " called on incompatible receiver");
  buf[n] = 0;
  jsos_throw_message(buf);
}

NATIVE(typed_length, "get length", 0) { return jsos_is_typed_array(self) ? jsos_num((double)ta_length(self)) : jsos_num(0); }
NATIVE(typed_byte_length, "get byteLength", 0) {
  jsval t = this_typed(self, "byteLength");
  return jsos_num((double)(ta_length(t) * kinds[ta_kind(t)].size));
}
NATIVE(typed_byte_offset, "get byteOffset", 0) { return jsos_num((double)slots(this_typed(self, "byteOffset"))[TA_OFFSET]); }
NATIVE(typed_buffer, "get buffer", 0) { return slots(this_typed(self, "buffer"))[TA_BUFFER]; }

// %TypedArray%.prototype.set(source, offset): copies through a temporary
// when the source is a view on the same buffer, so overlaps are right.
NATIVE(typed_set, "set", 1) {
  jsval t = this_typed(self, "set");
  double off = jsos_to_integer(ARG(1));
  if (off < 0) range_error("offset is out of bounds", NO_NUM, "", "");
  jsval src = ARG(0);
  uint64_t len = ta_length(t);
  if (jsos_is_typed_array(src)) {
    uint64_t n = ta_length(src);
    if (off + (double)n > (double)len) range_error("offset is out of bounds", NO_NUM, "", "");
    uint64_t o = (uint64_t)off;
    if (ta_kind(src) == ta_kind(t)) {
      uint32_t size = kinds[ta_kind(t)].size;
      __builtin_memmove(ta_data(t) + o * size, ta_data(src), n * size);
      return JS_UNDEFINED;
    }
    if (slots(src)[TA_BUFFER] == slots(t)[TA_BUFFER]) src = construct(ta_kind(src), 1, &src);
    for (uint64_t i = 0; i < n; i++) put_number(t, o + i, jsos_ta_get(src, i));
    return JS_UNDEFINED;
  }
  if (js_is_nullish(src)) jsos_throw_message("TypeError: Cannot convert undefined or null to object");
  uint64_t n = jsos_length_of(src);
  if (off + (double)n > (double)len) range_error("offset is out of bounds", NO_NUM, "", "");
  uint64_t o = (uint64_t)off;
  for (uint64_t i = 0; i < n; i++) jsos_ta_put(t, o + i, jsos_get(src, jsos_num((double)i)));
  return JS_UNDEFINED;
}

NATIVE(typed_subarray, "subarray", 2) {
  jsval t = this_typed(self, "subarray");
  uint64_t len = ta_length(t), kind = ta_kind(t);
  uint64_t start = jsos_relative_index(ARG(0), len, 0), end = jsos_relative_index(ARG(1), len, len);
  uint64_t n = end > start ? end - start : 0;
  return view_new(kind, slots(t)[TA_BUFFER], slots(t)[TA_OFFSET] + start * kinds[kind].size, n);
}

NATIVE(typed_slice, "slice", 2) {
  jsval t = this_typed(self, "slice");
  uint64_t len = ta_length(t), kind = ta_kind(t);
  uint64_t start = jsos_relative_index(ARG(0), len, 0), end = jsos_relative_index(ARG(1), len, len);
  uint64_t n = end > start ? end - start : 0;
  jsval out = typed_new(kind, n);
  if (n) __builtin_memcpy(ta_data(out), ta_data(t) + start * kinds[kind].size, n * kinds[kind].size);
  return out;
}

NATIVE(typed_fill, "fill", 1) {
  jsval t = this_typed(self, "fill");
  double d = js_to_number(ARG(0));
  uint64_t len = ta_length(t);
  uint64_t start = jsos_relative_index(ARG(1), len, 0), end = jsos_relative_index(ARG(2), len, len);
  if (end <= start) return t;
  // One element, then what's there copied onto what follows, doubling.
  uint64_t size = kinds[ta_kind(t)].size, bytes = (end - start) * size;
  uint8_t *p = ta_data(t) + start * size;
  put_number(t, start, d);
  for (uint64_t done = size; done < bytes;) {
    uint64_t n = done < bytes - done ? done : bytes - done;
    __builtin_memcpy(p + done, p, n);
    done += n;
  }
  return t;
}

NATIVE(typed_copy_within, "copyWithin", 2) {
  jsval t = this_typed(self, "copyWithin");
  uint64_t len = ta_length(t), size = kinds[ta_kind(t)].size;
  uint64_t to = jsos_relative_index(ARG(0), len, 0), start = jsos_relative_index(ARG(1), len, 0);
  uint64_t end = jsos_relative_index(ARG(2), len, len);
  if (end <= start) return t;
  uint64_t n = end - start < len - to ? end - start : len - to;
  __builtin_memmove(ta_data(t) + to * size, ta_data(t) + start * size, n * size);
  return t;
}

static void require_callable(jsval f) {
  if (!js_is_function(f)) jsos_throw_with("TypeError: ", f, " is not a function");
}

NATIVE(typed_map, "map", 1) {
  jsval t = this_typed(self, "map"), f = ARG(0);
  require_callable(f);
  uint64_t len = ta_length(t);
  jsval out = typed_new(ta_kind(t), len);
  for (uint64_t i = 0; i < len; i++) {
    jsval args[3] = {jsos_num(jsos_ta_get(t, i)), jsos_num((double)i), t};
    jsos_ta_put(out, i, jsos_call(f, ARG(1), 3, args));
  }
  return out;
}

NATIVE(typed_filter, "filter", 1) {
  jsval t = this_typed(self, "filter"), f = ARG(0);
  require_callable(f);
  uint64_t len = ta_length(t);
  jsval kept = jsos_array_new(0);
  for (uint64_t i = 0; i < len; i++) {
    jsval v = jsos_num(jsos_ta_get(t, i)), args[3] = {v, jsos_num((double)i), t};
    if (jsos_truthy(jsos_call(f, ARG(1), 3, args))) jsos_array_push(kept, v);
  }
  uint64_t n = jsos_array_length_raw(kept);
  jsval out = typed_new(ta_kind(t), n);
  for (uint64_t i = 0; i < n; i++) put_number(out, i, js_as_double(jsos_array_at_raw(kept, i)));
  return out;
}

// The default order: numeric, -0 before +0, NaN last.
static int less_default(double a, double b) {
  if (b != b) return a == a;
  if (a < b) return 1;
  if (a == 0 && b == 0) return __builtin_signbit(a) && !__builtin_signbit(b);
  return 0;
}

static int less(jsval cmp, double a, double b) {
  if (cmp == JS_UNDEFINED) return less_default(a, b);
  jsval args[2] = {jsos_num(a), jsos_num(b)};
  double r = js_to_number(jsos_call(cmp, JS_UNDEFINED, 2, args));
  return r < 0;
}

// A stable merge sort of the elements as doubles, written back at the end.
NATIVE(typed_sort, "sort", 1) {
  jsval cmp = ARG(0);
  if (cmp != JS_UNDEFINED && !js_is_function(cmp))
    jsos_throw_message("TypeError: The comparison function must be either a function or undefined");
  jsval t = this_typed(self, "sort");
  uint64_t n = ta_length(t);
  if (n < 2) return t;
  jsos_cell *buf = jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)(2 * n * sizeof(double)));
  double *a = (double *)jsos_cell_bytes(buf), *tmp = a + n;
  for (uint64_t i = 0; i < n; i++) a[i] = jsos_ta_get(t, i);
  for (uint64_t width = 1; width < n; width *= 2) {
    for (uint64_t lo = 0; lo < n; lo += 2 * width) {
      uint64_t mid = lo + width < n ? lo + width : n, hi = lo + 2 * width < n ? lo + 2 * width : n;
      uint64_t i = lo, j = mid, k = lo;
      while (i < mid && j < hi) tmp[k++] = less(cmp, a[j], a[i]) ? a[j++] : a[i++];
      while (i < mid) tmp[k++] = a[i++];
      while (j < hi) tmp[k++] = a[j++];
    }
    double *s = a;
    a = tmp, tmp = s;
  }
  uint64_t len = ta_length(t);
  for (uint64_t i = 0; i < n && i < len; i++) put_number(t, i, a[i]);
  return t;
}

// %TypedArray%.of(...items) and .from(source, mapFn, thisArg).
static uint64_t kind_of_ctor(jsval c) {
  for (uint64_t k = 0; k < JSOS_TA_KINDS; k++)
    if (c == *ctor(k)) return k;
  jsos_throw_with("TypeError: ", c, " is not a constructor");
}

NATIVE(typed_of, "of", 0) {
  jsval t = typed_new(kind_of_ctor(self), argc);
  for (uint64_t i = 0; i < argc; i++) jsos_ta_put(t, i, argv[i]);
  return t;
}

NATIVE(typed_from, "from", 1) {
  uint64_t kind = kind_of_ctor(self);
  jsval src = ARG(0), f = ARG(1);
  if (f != JS_UNDEFINED) require_callable(f);
  if (js_is_nullish(src)) jsos_throw_message("TypeError: Cannot convert undefined or null to object");
  jsval vals = values_of(src);
  uint64_t n = jsos_array_length_raw(vals);
  jsval t = typed_new(kind, n);
  for (uint64_t i = 0; i < n; i++) {
    jsval v = jsos_array_at_raw(vals, i);
    if (f != JS_UNDEFINED) {
      jsval args[2] = {v, jsos_num((double)i)};
      v = jsos_call(f, ARG(2), 2, args);
    }
    jsos_ta_put(t, i, v);
  }
  return t;
}

// ---------------------------------------------------------------- setup

JSOS_STATIC_STRING(s_bytes_per_element, "BYTES_PER_ELEMENT");
JSOS_STATIC_STRING(s_byte_length, "byteLength");
JSOS_STATIC_STRING(s_byte_offset, "byteOffset");
JSOS_STATIC_STRING(s_buffer, "buffer");
JSOS_STATIC_STRING(s_length, "length");

static void getter(jsval o, jsval name, const jsos_fn_desc *d) {
  jsos_define_getter(o, name, jsos_closure_new(d, JS_UNDEFINED), JSOS_ATTR_CONFIGURABLE);
}

// Array.prototype methods that only Get and Set elements work on typed
// arrays as they are; %TypedArray%.prototype shares them.
static const char *const shared[] = {
    "at",   "every",   "find",   "findIndex",   "findLast", "findLastIndex", "forEach", "includes", "indexOf",
    "join", "lastIndexOf", "reduce", "reduceRight", "reverse", "some",     "toString", "toLocaleString", "keys",
    "values", "entries",
};

// After the iterators (keys/values/entries are Array.prototype's).
void jsos_typed_array_init(void) {
  jsval *roots[] = {&proto_buffer, &jsos_proto_typed, &jsos_typed_length_getter, &jsos_global_ArrayBuffer};
  for (size_t i = 0; i < sizeof roots / sizeof roots[0]; i++) jsos_gc_add_root(roots[i]);

  proto_buffer = jsos_object_new();
  getter(proto_buffer, JSOS_STR(s_byte_length), &buffer_byte_length_desc);
  jsos_method(proto_buffer, &buffer_slice_desc);
  jsos_to_string_tag(proto_buffer, "ArrayBuffer");
  jsos_global_ArrayBuffer = jsos_make_constructor(&buffer_call_desc, proto_buffer);
  jsos_method(jsos_global_ArrayBuffer, &buffer_is_view_desc);

  jsos_gc_add_root(&proto_shared);
  jsos_gc_add_root(&jsos_global_SharedArrayBuffer);
  proto_shared = jsos_object_new();
  getter(proto_shared, JSOS_STR(s_byte_length), &shared_byte_length_desc);
  jsos_method(proto_shared, &shared_slice_desc);
  jsos_to_string_tag(proto_shared, "SharedArrayBuffer");
  jsos_global_SharedArrayBuffer = jsos_make_constructor(&shared_call_desc, proto_shared);

  // DataView.prototype, in V8's order.
  jsos_gc_add_root(&proto_view);
  jsos_gc_add_root(&jsos_global_DataView);
  proto_view = jsos_object_new();
  jsos_global_DataView = jsos_make_constructor(&view_call_desc, proto_view);
  getter(proto_view, JSOS_STR(s_buffer), &view_buffer_desc);
  getter(proto_view, JSOS_STR(s_byte_length), &view_byte_length_desc);
  getter(proto_view, JSOS_STR(s_byte_offset), &view_byte_offset_desc);
  const jsos_fn_desc *view_methods[] = {
      &view_get_Int8_desc,   &view_set_Int8_desc,   &view_get_Uint8_desc,   &view_set_Uint8_desc,
      &view_get_Int16_desc,  &view_set_Int16_desc,  &view_get_Uint16_desc,  &view_set_Uint16_desc,
      &view_get_Int32_desc,  &view_set_Int32_desc,  &view_get_Uint32_desc,  &view_set_Uint32_desc,
      &view_get_Float32_desc, &view_set_Float32_desc, &view_get_Float64_desc, &view_set_Float64_desc,
      &view_get_BigInt64_desc, &view_set_BigInt64_desc, &view_get_BigUint64_desc, &view_set_BigUint64_desc,
  };
  for (size_t i = 0; i < sizeof view_methods / sizeof view_methods[0]; i++) jsos_method(proto_view, view_methods[i]);
  jsos_to_string_tag(proto_view, "DataView");

  jsval tp = jsos_proto_typed = jsos_object_new();
  jsos_typed_length_getter = jsos_closure_new(&typed_length_desc, JS_UNDEFINED);
  jsos_define_getter(tp, JSOS_STR(s_length), jsos_typed_length_getter, JSOS_ATTR_CONFIGURABLE);
  getter(tp, JSOS_STR(s_byte_length), &typed_byte_length_desc);
  getter(tp, JSOS_STR(s_byte_offset), &typed_byte_offset_desc);
  getter(tp, JSOS_STR(s_buffer), &typed_buffer_desc);
  const jsos_fn_desc *methods[] = {&typed_set_desc, &typed_subarray_desc, &typed_slice_desc, &typed_fill_desc, &typed_copy_within_desc,
                                   &typed_map_desc, &typed_filter_desc,   &typed_sort_desc};
  for (size_t i = 0; i < sizeof methods / sizeof methods[0]; i++) jsos_method(tp, methods[i]);
  for (size_t i = 0; i < sizeof shared / sizeof shared[0]; i++) {
    const char *s = shared[i];
    uint32_t n = 0;
    while (s[n]) n++;
    jsval name = jsos_string_latin1((const uint8_t *)s, n);
    jsos_define(tp, name, jsos_get(jsos_proto_array, name), JSOS_ATTR_BUILTIN);
  }
  jsval iter = jsos_well_known_symbol("iterator");
  jsos_define(tp, iter, jsos_array_values, JSOS_ATTR_BUILTIN);
  jsval typed_array = jsos_make_constructor(&typed_array_call_desc, tp);
  jsos_method(typed_array, &typed_of_desc);
  jsos_method(typed_array, &typed_from_desc);

  for (uint64_t k = 0; k < JSOS_TA_KINDS; k++) {
    jsos_gc_add_root(&protos[k]);
    jsos_gc_add_root(ctor(k));
    protos[k] = jsos_object_create(tp);
    jsos_to_string_tag(protos[k], kinds[k].name);
    jsval c = *ctor(k) = jsos_make_constructor(ctor_descs[k], protos[k]);
    jsos_slot_set(c, OBJ_PROTO, typed_array);  // Uint8Array.__proto__ is %TypedArray%
    jsos_define(c, JSOS_STR(s_bytes_per_element), jsos_num(kinds[k].size), 0);
    jsos_define(protos[k], JSOS_STR(s_bytes_per_element), jsos_num(kinds[k].size), 0);
  }
}
