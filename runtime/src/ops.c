// Core JS operators. Freestanding: no libc.
#include "value.h"
#include "jsmath.h"
#include "jsstring.h"
#include "object.h"
#include "platform.h"

// ToPrimitive. Objects can't have their own valueOf/toString yet, so the
// default ones always apply: valueOf returns the object itself, which isn't
// primitive, so the result is toString's whatever the hint.
static jsval to_primitive(jsval v) { return js_is_object(v) ? jsos_object_to_string(v) : v; }

double js_to_number(jsval v) {
  if (js_is_number(v)) return js_as_double(v);
  switch (v) {
  case JS_NULL:
  case JS_FALSE: return 0.0;
  case JS_TRUE: return 1.0;
  case JS_UNDEFINED: return __builtin_nan("");
  }
  if (js_is_string(v)) return jsos_string_to_number(v);
  if (js_is_object(v)) return jsos_string_to_number(jsos_object_to_string(v));
  jsos_trap("ToNumber: unsupported value");
}

#define NUM(v) js_to_number(v)
#define BINOP(name, expr) \
  jsval jsos_##name(jsval a, jsval b) { double x = NUM(a), y = NUM(b); return expr; }

jsval jsos_add(jsval a, jsval b) {
  if (js_is_number(a) && js_is_number(b)) return js_from_double(js_as_double(a) + js_as_double(b));
  a = to_primitive(a);
  b = to_primitive(b);
  if (js_is_string(a) || js_is_string(b)) return jsos_string_concat(jsos_to_string(a), jsos_to_string(b));
  return js_from_double(NUM(a) + NUM(b));
}
BINOP(sub, js_from_double(x - y))
BINOP(mul, js_from_double(x * y))
BINOP(div, js_from_double(x / y))
BINOP(mod, js_from_double(jsos_fmod(x, y)))
// Relational comparison: two strings compare by code units, anything else
// as numbers (NaN compares false).
#define RELOP(name, op)                                                            \
  jsval jsos_##name(jsval a, jsval b) {                                            \
    a = to_primitive(a);                                                           \
    b = to_primitive(b);                                                           \
    if (js_is_string(a) && js_is_string(b)) return js_bool(jsos_string_cmp(a, b) op 0); \
    return js_bool(NUM(a) op NUM(b));                                              \
  }
RELOP(lt, <)
RELOP(gt, >)
RELOP(le, <=)
RELOP(ge, >=)

jsval jsos_strict_eq(jsval a, jsval b) {
  if (js_is_number(a) && js_is_number(b)) return js_bool(js_as_double(a) == js_as_double(b));
  if (js_is_string(a) && js_is_string(b)) return js_bool(jsos_string_eq(a, b));
  return js_bool(a == b);
}
jsval jsos_strict_ne(jsval a, jsval b) { return jsos_strict_eq(a, b) == JS_TRUE ? JS_FALSE : JS_TRUE; }

// Loose equality. Two objects compare by identity; an object against a
// primitive is converted with ToPrimitive. Then two strings compare as
// strings, and any other mix of numbers, booleans and strings as numbers.
jsval jsos_loose_eq(jsval a, jsval b) {
  if (js_is_nullish(a) || js_is_nullish(b)) return js_bool(js_is_nullish(a) && js_is_nullish(b));
  if (js_is_object(a) && js_is_object(b)) return js_bool(a == b);
  a = to_primitive(a);
  b = to_primitive(b);
  if (js_is_string(a) && js_is_string(b)) return js_bool(jsos_string_eq(a, b));
  return js_bool(js_to_number(a) == js_to_number(b));
}
jsval jsos_loose_ne(jsval a, jsval b) { return jsos_loose_eq(a, b) == JS_TRUE ? JS_FALSE : JS_TRUE; }

// Number::exponentiate differs from C pow for NaN exponents and |base| == 1.
jsval jsos_exp(jsval a, jsval b) {
  double x = NUM(a), y = NUM(b);
  if (y != y) return JS_CANON_NAN;
  if ((x == 1.0 || x == -1.0) && (y == __builtin_inf() || y == -__builtin_inf())) return JS_CANON_NAN;
  return js_from_double(jsos_pow(x, y));
}

// ECMAScript ToUint32, done on the bits so it is exact for every double.
static uint32_t to_uint32(jsval v) {
  double d = NUM(v);
  uint64_t bits;
  __builtin_memcpy(&bits, &d, sizeof bits);
  int exp = (int)((bits >> 52) & 0x7FF);
  if (exp == 0x7FF) return 0;            // NaN, Infinity
  int e = exp - 1075;                     // value = mant * 2^e
  if (exp == 0 || e <= -53) return 0;     // |d| < 1 (incl. subnormals and 0)
  uint64_t mant = (bits & ((1ull << 52) - 1)) | (1ull << 52);
  uint32_t r;
  if (e < 0) r = (uint32_t)(mant >> -e);
  else if (e < 32) r = (uint32_t)(mant << e);
  else r = 0;
  return (bits >> 63) ? (uint32_t)-r : r;
}
static int32_t to_int32(jsval v) { return (int32_t)to_uint32(v); }

jsval jsos_bit_and(jsval a, jsval b) { return js_from_double(to_int32(a) & to_int32(b)); }
jsval jsos_bit_or(jsval a, jsval b) { return js_from_double(to_int32(a) | to_int32(b)); }
jsval jsos_bit_xor(jsval a, jsval b) { return js_from_double(to_int32(a) ^ to_int32(b)); }
jsval jsos_bit_not(jsval a) { return js_from_double(~to_int32(a)); }
jsval jsos_shl(jsval a, jsval b) { return js_from_double((int32_t)(to_uint32(a) << (to_uint32(b) & 31))); }
jsval jsos_sar(jsval a, jsval b) { return js_from_double(to_int32(a) >> (to_uint32(b) & 31)); }
jsval jsos_shr(jsval a, jsval b) { return js_from_double(to_uint32(a) >> (to_uint32(b) & 31)); }

int jsos_truthy(jsval v) {
  if (js_is_number(v)) { double d = js_as_double(v); return d == d && d != 0.0; }
  if (js_is_string(v)) return jsos_string_length(v) != 0;
  return v == JS_TRUE || js_is_object(v);
}
int jsos_is_nullish(jsval v) { return js_is_nullish(v); }

jsval jsos_neg(jsval v) { return js_from_double(-NUM(v)); }
jsval jsos_not(jsval v) { return js_bool(!jsos_truthy(v)); }
jsval jsos_to_number(jsval v) { return js_from_double(NUM(v)); }

JSOS_STATIC_STRING(s_number, "number");
JSOS_STATIC_STRING(s_string, "string");
JSOS_STATIC_STRING(s_boolean, "boolean");
JSOS_STATIC_STRING(s_undefined, "undefined");
JSOS_STATIC_STRING(s_object, "object");

jsval jsos_typeof(jsval v) {
  if (js_is_number(v)) return JSOS_STR(s_number);
  if (js_is_string(v)) return JSOS_STR(s_string);
  if (js_is_object(v)) return JSOS_STR(s_object);
  switch (v) {
  case JS_TRUE:
  case JS_FALSE: return JSOS_STR(s_boolean);
  case JS_UNDEFINED: return JSOS_STR(s_undefined);
  case JS_NULL: return JSOS_STR(s_object);
  }
  jsos_trap("typeof: unsupported value");
}
