// JS objects: plain objects, arrays, arguments objects, functions, Maps.
// See object.c (properties), function.c (calls), map.c, builtins.c.
#ifndef JSOS_OBJECT_H
#define JSOS_OBJECT_H

#include <stdint.h>
#include "exception.h"
#include "gc.h"

enum jsos_object_class {
  JSOS_CLASS_OBJECT = 0,
  JSOS_CLASS_ARRAY = 1,
  JSOS_CLASS_ARGUMENTS = 2,
  JSOS_CLASS_FUNCTION = 3,
  JSOS_CLASS_MAP = 4,
  // A getter/setter pair stored as a property's value; never a JS value.
  JSOS_CLASS_ACCESSOR = 5,
  JSOS_CLASS_ERROR = 6,  // made by the Error constructors (exception.c)
  JSOS_CLASS_SET = 7,
  JSOS_CLASS_REGEXP = 8,
  JSOS_CLASS_ITERATOR = 9,  // built-in iterators (iterator.c, map.c)
  JSOS_CLASS_WEAKMAP = 10,
  JSOS_CLASS_WEAKSET = 11,
  JSOS_CLASS_ARRAYBUFFER = 12,  // typedarray.c
  JSOS_CLASS_TYPEDARRAY = 13,   // typedarray.c; OBJ_LENGTH is its length in elements
  JSOS_CLASS_PROMISE = 14,      // promise.c
  JSOS_CLASS_GENERATOR = 15,    // generator.c
  JSOS_CLASS_ASYNC_GENERATOR = 16,  // asyncgen.c
  JSOS_CLASS_ASYNC_FROM_SYNC = 17,  // asyncgen.c: a sync iterator made async
  JSOS_CLASS_DATAVIEW = 18,     // typedarray.c
  JSOS_CLASS_DATE = 19,         // date.c: DATE_VALUE is its time value
  JSOS_CLASS_TEXT_ENCODER = 20, // encoding.c
  JSOS_CLASS_TEXT_DECODER = 21, // encoding.c
  JSOS_CLASS_NAMESPACE = 22,    // a module's namespace object (object.c)
};

// Slots of an object cell. Raw slots hold small integers or pointers outside
// the heap, which are never cell-tagged, so the GC can trace every slot.
enum {
#ifdef JSOS_SCRAMBLE
  // Another order, for a test that what's compiled with the driver SDK knows
  // nothing of this one (compiler/tests/run.ts, sdk-scrambled).
  OBJ_SCRAMBLED, OBJ_SHAPE, OBJ_PROPS, OBJ_PROTO, OBJ_CLASS,
#else
  OBJ_CLASS,   // raw jsos_object_class
  OBJ_PROTO,   // [[Prototype]]: an object or null
  OBJ_PROPS,   // named properties (see object.c) or undefined
  OBJ_SHAPE,   // its shape (a cell), or raw: a dictionary object's property count
#endif
  OBJ_ELEMS,   // arrays and arguments objects: VALUES cell of elements
  OBJ_LENGTH,  // raw: arrays and arguments objects: `length`
  OBJ_SLOTS,
  // Class-specific slots follow.
  FN_DESC = OBJ_SLOTS,  // functions: raw const jsos_fn_desc *
  FN_ENV,               // functions: captured variables (VALUES cell of boxes) or undefined
  FN_SLOTS,
  CLS_FIELDS = FN_SLOTS,  // class constructors: function defining instance fields, or undefined
  CLS_PROTO,              // ...and their `prototype` (read-only, non-configurable), once read; undefined before
  CLS_PROPS,              // ...and raw: the most named properties an instance had once constructed
  CLS_SLOTS,
  ACC_GET = OBJ_SLOTS,  // accessors: getter function or undefined
  ACC_SET,              // accessors: setter function or undefined
  ACC_SLOTS,
  IT_TARGET = OBJ_SLOTS,  // iterators: what they walk, undefined once done
  IT_INDEX,               // iterators: raw position
  IT_KIND,                // iterators: raw JSOS_ITER_*
  IT_SLOTS,
  // Typed arrays (typedarray.c), which compiled code reads too (compiled.h).
  TA_BUFFER = OBJ_SLOTS,  // the ArrayBuffer
  TA_DATA,                // raw: pointer to element 0 (inside the buffer's BYTES cell)
  TA_KIND,                // raw: jsos_ta_kind
  TA_OFFSET,              // raw: byte offset into the buffer
  TA_SLOTS,
  DATE_VALUE = OBJ_SLOTS,  // dates (date.c): the time value, a number (NaN when invalid)
  DATE_SLOTS,
};

// Element types of typed arrays, which compiled code reads too (compiled.h).
enum jsos_ta_kind {
  JSOS_TA_INT8,
  JSOS_TA_UINT8,
  JSOS_TA_UINT8_CLAMPED,
  JSOS_TA_INT16,
  JSOS_TA_UINT16,
  JSOS_TA_INT32,
  JSOS_TA_UINT32,
  JSOS_TA_FLOAT32,
  JSOS_TA_FLOAT64,
  JSOS_TA_KINDS,
};
// Shapes (object.c): the shape of objects without properties; making an
// object a dictionary (no shape: compiled code's caches never match it); and
// for the collector, after marking, dropping transitions to dead shapes.
jsval jsos_root_shape(void);
void jsos_make_dictionary(jsval o);
void jsos_shape_sweep(void);
void jsos_shape_teardown(void);  // jsos_runtime_teardown
// SharedArrayBuffers (typedarray.c): after marking, the references of the
// ones nothing reached go; at an agent's end, all of its.
void jsos_shared_sweep(void);
void jsos_shared_teardown(void);
// A SharedArrayBuffer over `bytes` at `data` (page aligned), which is
// never freed (DMA memory): the 64 bytes before it are its header.
jsval jsos_shared_fixed(void *data, uint64_t bytes);
// A [[Get]] of o.key answered from shapes alone (key a string or symbol
// that isn't an array index): 1 and *out, or 0 when it needs jsos_get.
int jsos_quick_get(jsval o, jsval key, jsval *out);
// An existing object's prototype changed (cached additions may be wrong).
void jsos_protos_changed(void);

int jsos_is_typed_array(jsval v);
// A typed array of `length` elements of `kind` over memory outside the GC
// heap, which must outlive it (the GC never frees it).
jsval jsos_typed_array_external(uint64_t kind, void *data, uint64_t length);
// A new typed array of `length` zeroed elements, in its own buffer.
jsval jsos_typed_array_new(uint64_t kind, uint64_t length);
// Element i (below the length) of typed array t.
double jsos_ta_get(jsval t, uint64_t i);
// TypedArraySetElement: ToNumber(v), then a write if i is below the length.
void jsos_ta_put(jsval t, uint64_t i, jsval v);

// Property attributes (writable, enumerable, configurable). Accessors ignore
// JSOS_ATTR_WRITABLE.
enum {
  JSOS_ATTR_WRITABLE = 1,
  JSOS_ATTR_ENUMERABLE = 2,
  JSOS_ATTR_CONFIGURABLE = 4,
  JSOS_ATTR_DEFAULT = 7,  // what assignment creates
  JSOS_ATTR_BUILTIN = 5,  // built-in methods: not enumerable
};

static inline jsval *jsos_slots(jsval o) { return jsos_cell_values(js_as_cell(o)); }
// A store into slot i of object o, with the write barrier (gc.h).
static inline void jsos_slot_set(jsval o, uint32_t i, jsval v) { jsos_cell_set(js_as_cell(o), i, v); }
static inline int js_is_object(jsval v) { return js_is_cell(v) && js_as_cell(v)->kind == JSOS_CELL_OBJECT; }
static inline uint64_t jsos_class(jsval o) { return jsos_slots(o)[OBJ_CLASS]; }
static inline int js_is_function(jsval v) { return js_is_object(v) && jsos_class(v) == JSOS_CLASS_FUNCTION; }
static inline int js_is_symbol(jsval v) { return js_is_cell(v) && js_as_cell(v)->kind == JSOS_CELL_SYMBOL; }
// A typed array's first element and its length in elements.
static inline void *jsos_ta_data(jsval t) { return (void *)(uintptr_t)jsos_slots(t)[TA_DATA]; }
static inline uint64_t jsos_ta_length(jsval t) { return jsos_slots(t)[OBJ_LENGTH]; }

// Prototypes and constructors, set up by jsos_runtime_init (builtins.c).
extern JSOS_AGENT jsval jsos_proto_object, jsos_proto_array, jsos_proto_function, jsos_proto_map,
    jsos_proto_string, jsos_proto_number, jsos_proto_boolean, jsos_proto_symbol, jsos_proto_bigint;
// %TypedArray%.prototype and its own `length` getter (typedarray.c).
extern JSOS_AGENT jsval jsos_proto_typed, jsos_typed_length_getter;
// Whether %TypedArray%.prototype's `length` is still its own getter, as
// found since it last changed (object.c: typed_length_intact).
extern JSOS_AGENT uint8_t jsos_typed_length_known;
void jsos_runtime_init(void);
// An agent that's done: gives back everything its runtime got from the
// platform (the heap, the intern and transition tables). Nothing of the
// agent's may be used after.
void jsos_runtime_teardown(void);

// A new object of class `cls` with `nslots` slots (OBJ_SLOTS or more) and
// the given prototype (an object, or null).
jsval jsos_new_object(uint64_t cls, uint32_t nslots, jsval proto);
jsval jsos_object_new(void);
jsval jsos_object_create(jsval proto);
// A module's namespace object: names (library.h: struct jsos_namespace) and
// where the current agent has the binding of each.
jsval jsos_namespace_new(const uint64_t *names, jsval *(*binding)(uint32_t i));
// An object inheriting from proto with room for n named properties
// (jsos_object_create's grows to it).
jsval jsos_object_create_sized(jsval proto, uint64_t n);
// How many named properties o (an object) has.
uint64_t jsos_prop_count(jsval o);
jsval jsos_array_new(uint64_t len);  // `len` holes
// An arguments object holding argv[0..argc).
jsval jsos_arguments_new(uint64_t argc, const jsval *argv);
// An array of argv[start..argc) (rest parameters).
jsval jsos_rest_array(uint64_t argc, const jsval *argv, uint64_t start);
void jsos_array_init(jsval a, uint64_t i, jsval v);
int jsos_array_append(jsval o, uint64_t argc, const jsval *argv);
extern JSOS_AGENT jsval jsos_array_push_fn;  // Array.prototype.push as it was made (builtins.c)
jsval jsos_array_from(const jsval *table, uint64_t n);  // jsosc's constant elements
// A tagged template's strings array (builtins.c, GetTemplateObject).
jsval jsos_template_object(jsval *site, struct jsos_cell *const *cooked, struct jsos_cell *const *raw, uint64_t n);
jsval jsos_object_literal(struct jsos_cell *const *keys, const jsval *vals, uint64_t n, jsval *ics);  // jsosc's tables

// o[key] and o[key] = v, with ToPropertyKey(key) and the prototype chain.
// TypeError on null/undefined.
jsval jsos_get(jsval o, jsval key);
// [[Get]] on object `o` with getters called on `receiver` (super.x).
jsval jsos_get_with_receiver(jsval o, jsval key, jsval receiver);
void jsos_set(jsval o, jsval key, jsval v);
// Define (or replace) an own data property / accessor half.
void jsos_define(jsval o, jsval key, jsval v, uint64_t attrs);
// `attrs` (enumerable, configurable) apply when the accessor is new.
void jsos_define_getter(jsval o, jsval key, jsval getter, uint64_t attrs);
void jsos_define_setter(jsval o, jsval key, jsval setter, uint64_t attrs);
int jsos_has_property(jsval o, jsval key);  // HasProperty: own or inherited
int jsos_has_own(jsval o, jsval key);
// `delete o[key]`: true, or a TypeError (strict mode) if it can't be deleted.
jsval jsos_delete(jsval o, jsval key);
jsval jsos_in(jsval key, jsval o);  // `key in o`

// `{__proto__: proto}`: o's prototype, if proto is an object or null.
void jsos_object_literal_proto(jsval o, jsval proto);
// {...src}: copies src's own enumerable properties into target.
void jsos_object_spread(jsval target, jsval src);
// The rest of a destructuring pattern `{a, ...rest}`: a new object with
// src's own enumerable properties, except those in the array `excluded`.
jsval jsos_object_rest(jsval src, jsval excluded);
// RequireObjectCoercible for an object pattern: TypeError on null/undefined.
void jsos_destructure_check(jsval v);
// Whether `[a, b] = v` may read v's elements by index (iterator.c).
int jsos_array_pattern_fast(jsval v);
// A new array of a's elements from `start` on (`[a, ...rest]`).
jsval jsos_array_rest_from(jsval a, uint64_t start);
// The keys `for (k in v)` visits, as an array of strings.
jsval jsos_for_in_keys(jsval v);
// Own enumerable string keys (Object.keys), as an array of strings.
jsval jsos_own_keys(jsval v);
uint64_t jsos_array_length_raw(jsval a);
jsval jsos_array_at_raw(jsval a, uint64_t i);  // hole -> undefined
jsval jsos_array_elem_raw(jsval a, uint64_t i);  // JS_HOLE for a hole (or past the elements)
// ToLength(Get(o, "length")), with a fast path for arrays.
uint64_t jsos_length_of(jsval o);

// ---------------------------------------------------------------- iterators (iterator.c)

enum { JSOS_ITER_KEYS, JSOS_ITER_VALUES, JSOS_ITER_ENTRIES };
extern JSOS_AGENT jsval jsos_proto_iterator, jsos_array_values;
jsval jsos_iterator_new(jsval proto, jsval target, uint64_t kind);
jsval jsos_iter_result(jsval value, int done);
// GetIterator(v, sync); `what` names v in the TypeError ("x is not iterable"),
// or is 0 for a spread argument.
jsval jsos_get_iterator(jsval v, const char *what);
jsval jsos_iterator_next_method(jsval it);
// The next value, or JS_HOLE when the iterator is done.
jsval jsos_iterator_next(jsval it, jsval next);
void jsos_iterator_close(jsval it);
void jsos_iterator_close_quietly(jsval it);
// for...of: GetIterator and the iterator's `next` (*next), but for an array
// iterator nothing can observe (the built-in Array.prototype.values and
// %ArrayIteratorPrototype%.next) no iterator object: it returns the array
// and keeps the position in *pos, which the loop owns. Otherwise *pos is
// JSOS_FOR_OF_SLOW and it returns the iterator. The others take the same
// three; closing an array whose iterator would have a `return` makes the
// iterator object then.
#define JSOS_FOR_OF_SLOW UINT64_MAX
jsval jsos_for_of_start(jsval v, const char *what, uint64_t *pos, jsval *next);
jsval jsos_for_of_next(jsval it, jsval next, uint64_t *pos);
void jsos_for_of_close(jsval it, uint64_t *pos);
void jsos_for_of_close_quietly(jsval it, uint64_t *pos);
void jsos_spread_into(jsval a, jsval iterable, const char *what);
void jsos_array_push(jsval a, jsval v);
void jsos_array_push_hole(jsval a);
jsval jsos_call_spread(jsval f, jsval self, jsval args, const char *what);
jsval jsos_construct_spread(jsval f, jsval args, const char *what);

// ---------------------------------------------------------------- symbols (symbol.c)

// A new symbol; `description` is a string or undefined.
jsval jsos_symbol_new(jsval description);
// "Symbol(description)" (SymbolDescriptiveString).
jsval jsos_symbol_string(jsval sym);
// Symbol.keyFor without the type check.
jsval jsos_symbol_registered(jsval sym);
// Private names (object.c, "private names"), with V8's TypeErrors.
jsval jsos_private_name(jsval description);
jsval jsos_private_get(jsval o, jsval name);
void jsos_private_set(jsval o, jsval name, jsval v);
void jsos_private_define(jsval o, jsval name, jsval v);
void jsos_private_brand_add(jsval o, jsval brand);
void jsos_private_brand_check(jsval o, jsval brand);
void jsos_private_static_check(jsval o, jsval cls, jsval class_name);
jsval jsos_private_in(jsval name, jsval o, jsval what);
// Own property keys: OrdinaryOwnPropertyKeys, as an array.
enum { JSOS_KEYS_STRINGS = 1, JSOS_KEYS_SYMBOLS = 2, JSOS_KEYS_ENUMERABLE_ONLY = 4 };
jsval jsos_own_property_keys(jsval v, int which);
// [[GetOwnProperty]] as a descriptor object, or undefined.
jsval jsos_own_property_descriptor(jsval o, jsval key);
// Integrity levels (object.c): [[PreventExtensions]], [[IsExtensible]],
// SetIntegrityLevel (sealed, or frozen when `freeze`) and
// TestIntegrityLevel. Objects only.
void jsos_prevent_extensions(jsval o);
int jsos_is_extensible(jsval o);
void jsos_set_integrity(jsval o, int freeze);
int jsos_test_integrity(jsval o, int frozen);
// [[DefineOwnProperty]] from a descriptor object (Object.defineProperty).
void jsos_define_from_descriptor(jsval o, jsval key, jsval desc);
// Reflect's, which return 0 where those throw: defineProperty refused,
// delete of what can't be deleted, OrdinarySet(o, key, v, receiver) failing.
int jsos_define_property(jsval o, jsval key, jsval desc);
int jsos_delete_property(jsval o, jsval key);
int jsos_set_receiver(jsval o, jsval key, jsval v, jsval receiver);

// A string for messages: strings and numbers as themselves, objects as
// "#<Object>", "[object Array]", functions as their source.
jsval jsos_describe(jsval v);
// Throw an error from a message: before + jsos_describe(v) + after, where
// `before` starts with the error's name ("TypeError: ").
_Noreturn void jsos_throw_with(const char *before, jsval v, const char *after);

// ---------------------------------------------------------------- functions (function.c)

// Native and compiled functions share this calling convention.
typedef jsval (*jsos_code)(jsval callee, jsval self, uint64_t argc, const jsval *argv);

// Static description of a function, emitted by the compiler (one per
// function in the source) or by the runtime for natives.
typedef struct jsos_fn_desc {
  jsos_code call;
  jsos_code construct;     // natives that are constructors (Map), else 0
  const jsos_cell *name;   // static string
  const jsos_cell *source; // static string, or 0 for natives
  uint32_t length;
  uint32_t flags;
} jsos_fn_desc;

enum {
  // [[Construct]] makes an object from `prototype` and calls the function
  // with it as `this` (ordinary functions, not arrows or methods).
  JSOS_FN_CONSTRUCTOR = 1,
  // A class constructor: calling it without `new` throws, and the object
  // has CLS_SLOTS slots (made by jsos_class_new).
  JSOS_FN_CLASS = 2,
  // A derived class constructor (`extends`): [[Construct]] passes
  // newTarget as `this`, and super() makes the object.
  JSOS_FN_DERIVED = 4,
  // An async function (async.c): its [[Prototype]] is %AsyncFunction.prototype%.
  JSOS_FN_ASYNC = 8,
  // A generator function (generator.c): its [[Prototype]] is
  // %GeneratorFunction.prototype%, and it has a `prototype` (made on first
  // use) that generator objects inherit from. With JSOS_FN_ASYNC, an async
  // generator function (asyncgen.c), the same with Async in the names.
  JSOS_FN_GENERATOR = 16,
};
extern JSOS_AGENT jsval jsos_proto_async_function, jsos_proto_generator_function, jsos_proto_async_generator_function;
// A new object inheriting from %GeneratorPrototype% or %AsyncGeneratorPrototype%
// (a generator function's `prototype`).
jsval jsos_generator_prototype_for(void);
jsval jsos_async_generator_prototype_for(void);

// What compiled code remembers at an `o.name` site (expr.ts makes it
// thread-local, a root, so the shapes and object it holds stay alive):
// where the property was for one shape of receiver. The runtime fills it
// (object.c); compiled code checks it (compiled.h), and calls the runtime
// for what it doesn't check itself.
enum {
  JSOS_IC_SHAPE,        // receivers of this shape have it as their own data property...
  JSOS_IC_SLOT,         // ...in this slot
  JSOS_IC_PSHAPE,       // receivers of this shape don't have it...
  JSOS_IC_PROTO,        // ...and when their prototype is this object...
  JSOS_IC_PROTO_SHAPE,  // ...of this shape, it has it...
  JSOS_IC_PSLOT,        // ...as a data property in this slot (below JSOS_IC_GETTER), or as below
};
// A method call's cache (`o.m(...)`) has two words more, on the same
// 64-byte line: the function it called last, and that function's code.
enum { JSOS_IC_FN = JSOS_IC_PSLOT + 1, JSOS_IC_CODE };
// JSOS_IC_FN before the first call: no callee is the hole.
#define JSOS_IC_NO_FN JS_HOLE
// Nowhere, and the prototype's prototype is null: undefined.
#define JSOS_IC_MISSING (~0ull)
// A typed array's length, from %TypedArray%.prototype's getter.
#define JSOS_IC_TA_LENGTH (~1ull)
// With a slot: an accessor, whose getter is called. The getter is read from
// the slot on each hit, so redefining it (the same shape) is seen.
#define JSOS_IC_GETTER (1ull << 62)

static inline const jsos_fn_desc *jsos_fn_desc_of(jsval f) {
  return (const jsos_fn_desc *)(uintptr_t)jsos_slots(f)[FN_DESC];
}

jsval jsos_closure_new(const jsos_fn_desc *d, jsval env);
jsval jsos_closure_env(jsval f);
// A class constructor; `fields` (a function or undefined) defines the
// instance fields on each new object before the constructor body runs.
jsval jsos_class_new(const jsos_fn_desc *d, jsval env, jsval fields);
jsval jsos_env_new(uint64_t n);
jsval jsos_box_new(void);  // holds HOLE
// The code to call for `f`, or throws "TypeError: <what> is not a function".
jsos_code jsos_callee_code(jsval f, const char *what);
jsval jsos_call(jsval f, jsval self, uint64_t argc, const jsval *argv);
jsval jsos_construct(jsval f, uint64_t argc, const jsval *argv, const char *what);
int jsos_is_constructor(jsval f);  // IsConstructor
// [[Construct]] with a newTarget (the class `new` was applied to).
jsval jsos_construct_new(jsval f, uint64_t argc, const jsval *argv, jsval new_target, const char *what);
void jsos_class_extend(jsval cls, jsval proto, jsval parent);
jsval jsos_super_construct(jsval cls, jsval new_target, uint64_t argc, const jsval *argv);
jsval jsos_super_construct_spread(jsval cls, jsval new_target, jsval args);
jsval jsos_super_bind(jsval cls, jsval obj, jsval old_this);
jsval jsos_derived_return(jsval v, jsval this_value);
jsval jsos_super_get(jsval home, jsval key, jsval receiver);
jsval jsos_instanceof(jsval v, jsval f);
jsval jsos_function_to_string(jsval f);

#endif
