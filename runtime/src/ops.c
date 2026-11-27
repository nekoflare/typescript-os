// Core JS operators on primitive values. Freestanding: no libc.
// Strings and objects don't exist yet, so ToPrimitive is the identity.
#include "value.h"

double js_to_number(jsval v) {
  if (js_is_number(v)) return js_as_double(v);
  switch (v) {
  case JS_NULL:
  case JS_FALSE: return 0.0;
  case JS_TRUE: return 1.0;
  default: return __builtin_nan("");  // undefined
  }
}

#define NUM(v) js_to_number(v)
#define BINOP(name, expr) \
  jsval jsos_##name(jsval a, jsval b) { double x = NUM(a), y = NUM(b); return expr; }

BINOP(add, js_from_double(x + y))
BINOP(sub, js_from_double(x - y))
BINOP(mul, js_from_double(x * y))
BINOP(div, js_from_double(x / y))
BINOP(mod, js_from_double(__builtin_fmod(x, y)))  // TODO: own fmod for the kernel
BINOP(lt, js_bool(x < y))
BINOP(gt, js_bool(x > y))
BINOP(le, js_bool(x <= y))
BINOP(ge, js_bool(x >= y))

jsval jsos_strict_eq(jsval a, jsval b) {
  if (js_is_number(a) && js_is_number(b)) return js_bool(js_as_double(a) == js_as_double(b));
  return js_bool(a == b);
}
jsval jsos_strict_ne(jsval a, jsval b) { return jsos_strict_eq(a, b) == JS_TRUE ? JS_FALSE : JS_TRUE; }

// Loose equality for the primitives that exist so far (numbers, booleans,
// null, undefined). Strings and objects will need ToPrimitive here.
jsval jsos_loose_eq(jsval a, jsval b) {
  if (js_is_nullish(a) || js_is_nullish(b)) return js_bool(js_is_nullish(a) && js_is_nullish(b));
  return js_bool(js_to_number(a) == js_to_number(b));
}
jsval jsos_loose_ne(jsval a, jsval b) { return jsos_loose_eq(a, b) == JS_TRUE ? JS_FALSE : JS_TRUE; }

// Number::exponentiate differs from C pow for NaN exponents and |base| == 1.
jsval jsos_exp(jsval a, jsval b) {
  double x = NUM(a), y = NUM(b);
  if (y != y) return JS_CANON_NAN;
  if ((x == 1.0 || x == -1.0) && (y == __builtin_inf() || y == -__builtin_inf())) return JS_CANON_NAN;
  return js_from_double(__builtin_pow(x, y));  // TODO: own pow for the kernel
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
  return v == JS_TRUE;
}
int jsos_is_nullish(jsval v) { return js_is_nullish(v); }

jsval jsos_neg(jsval v) { return js_from_double(-NUM(v)); }
jsval jsos_not(jsval v) { return js_bool(!jsos_truthy(v)); }
jsval jsos_to_number(jsval v) { return js_from_double(NUM(v)); }
