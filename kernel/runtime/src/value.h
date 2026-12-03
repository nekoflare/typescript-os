// JSOS value representation: NaN-boxing in a 64-bit word.
//
// Any bit pattern whose top 16 bits are below 0xFFF9 is an IEEE-754 double.
// All NaNs are canonicalised to 0x7FF8000000000000, which frees the space
// 0xFFF9_xxxx_xxxx_xxxx .. 0xFFFF_xxxx_xxxx_xxxx for tagged values.
//
//   0xFFF9 | payload   special: 0 undefined, 1 null, 2 false, 3 true,
//                      4 hole (uninitialised let/const slot, missing array
//                      element; never a JS value)
//   0xFFFC | address   pointer to a cell (gc.h; heap or static): the low 48 bits of the
//                      address, sign-extended back, so higher-half kernel
//                      addresses work too
//   0xFFFA, 0xFFFB, 0xFFFD..0xFFFF  reserved (int32, ... later)
//
// Keep in sync with compiler/src/value.rs.
#ifndef JSOS_VALUE_H
#define JSOS_VALUE_H

#include <stdint.h>

typedef uint64_t jsval;

// Per-agent state. An agent is one JS world (its heap, built-ins, job queue,
// the compiled program's top-level bindings and inline caches); each has its
// own copy of every variable declared with this: thread-local storage, the
// thread pointer switched with the agent (tls.h). The collector scans the
// current agent's block as a root (gc.c). What all agents share (static
// strings, function descriptors) is plain data.
#define JSOS_AGENT _Thread_local
struct jsos_cell;  // gc.h

#define JS_TAG_SPECIAL 0xFFF9ull
#define JS_MK_SPECIAL(n) ((JS_TAG_SPECIAL << 48) | (n))
#define JS_UNDEFINED JS_MK_SPECIAL(0)
#define JS_NULL JS_MK_SPECIAL(1)
#define JS_FALSE JS_MK_SPECIAL(2)
#define JS_TRUE JS_MK_SPECIAL(3)
#define JS_HOLE JS_MK_SPECIAL(4)  // also a missing array element (object.c)
#define JS_CANON_NAN 0x7FF8000000000000ull
#define JS_TAG_CELL 0xFFFCull

static inline int js_is_number(jsval v) { return (v >> 48) < JS_TAG_SPECIAL; }
static inline int js_is_nullish(jsval v) { return v == JS_UNDEFINED || v == JS_NULL; }
static inline jsval js_bool(int b) { return b ? JS_TRUE : JS_FALSE; }

static inline int js_is_cell(jsval v) { return (v >> 48) == JS_TAG_CELL; }
static inline struct jsos_cell *js_as_cell(jsval v) {
  return (struct jsos_cell *)(intptr_t)((int64_t)(v << 16) >> 16);
}
static inline jsval js_from_cell(struct jsos_cell *c) {
  return (JS_TAG_CELL << 48) | ((uint64_t)(uintptr_t)c & 0xFFFFFFFFFFFFull);
}

static inline double js_as_double(jsval v) {
  double d;
  __builtin_memcpy(&d, &v, sizeof d);
  return d;
}

static inline jsval js_from_double(double d) {
  if (d != d) return JS_CANON_NAN;
  jsval v;
  __builtin_memcpy(&v, &d, sizeof v);
  return v;
}

// ops.c
double js_to_number(jsval v);
jsval jsos_typeof(jsval v);
jsval jsos_to_number(jsval v);
jsval jsos_to_numeric(jsval v);  // ToNumeric: a number or a BigInt
jsval jsos_strict_eq(jsval a, jsval b);
jsval jsos_exp(jsval a, jsval b);  // a ** b
uint32_t jsos_to_uint32(jsval v);  // ToUint32 (ToInt32 is its cast)
int jsos_truthy(jsval v);
// ToPrimitive (builtins.c) with a hint: an object's @@toPrimitive gets it as
// "number", "string" or "default"; without one, OrdinaryToPrimitive tries
// toString first for "string", valueOf first otherwise.
enum { JSOS_HINT_NUMBER = 0, JSOS_HINT_STRING = 1, JSOS_HINT_DEFAULT = 2 };
jsval jsos_to_primitive(jsval v, int hint);

#endif
