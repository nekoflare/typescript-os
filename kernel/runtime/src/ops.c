// Core JS operators. Freestanding: no libc.
#include "value.h"
#include "bigint.h"
#include "jsmath.h"
#include "jsstring.h"
#include "object.h"
#include "platform.h"

static jsval to_primitive(jsval v, int hint) { return jsos_to_primitive(v, hint); }

double js_to_number(jsval v) {
  if (js_is_number(v)) return js_as_double(v);
  switch (v) {
  case JS_NULL:
  case JS_FALSE: return 0.0;
  case JS_TRUE: return 1.0;
  case JS_UNDEFINED: return __builtin_nan("");
  }
  if (js_is_string(v)) return jsos_string_to_number(v);
  if (js_is_object(v)) return js_to_number(to_primitive(v, JSOS_HINT_NUMBER));
  if (js_is_symbol(v)) jsos_throw_message("TypeError: Cannot convert a Symbol value to a number");
  if (js_is_bigint(v)) jsos_throw_message("TypeError: Cannot convert a BigInt value to a number");
  jsos_trap("ToNumber: unsupported value");
}

static _Noreturn void mixed(void) { jsos_throw_message("TypeError: Cannot mix BigInt and other types, use explicit conversions"); }

// ToNumeric: a number or a BigInt.
jsval jsos_to_numeric(jsval v) {
  if (js_is_number(v) || js_is_bigint(v)) return v;
  v = to_primitive(v, JSOS_HINT_NUMBER);
  return js_is_bigint(v) ? v : js_from_double(js_to_number(v));
}

// ToNumber for an operand of an arithmetic operator whose other operand is a
// number (compiled code's typed arithmetic): a BigInt can't mix with it.
double jsos_to_number_mix(jsval v) {
  jsval n = jsos_to_numeric(v);
  if (js_is_bigint(n)) mixed();
  return js_as_double(n);
}
// The same for `>>>`, which BigInts don't have at all.
double jsos_to_number_ushr(jsval v) {
  jsval n = jsos_to_numeric(v);
  if (js_is_bigint(n)) jsos_throw_message("TypeError: BigInts have no unsigned right shift, use >> instead");
  return js_as_double(n);
}

#define NUM(v) js_to_number(v)

// Both operands with ToNumeric, in order: 1 if both are BigInts, 0 if both
// numbers (now in *x, *y), else a TypeError.
static int numeric_pair(jsval *a, jsval *b) {
  *a = jsos_to_numeric(*a);
  *b = jsos_to_numeric(*b);
  int ba = js_is_bigint(*a), bb = js_is_bigint(*b);
  if (ba != bb) mixed();
  return ba;
}

jsval jsos_add(jsval a, jsval b) {
  if (js_is_number(a) && js_is_number(b)) return js_from_double(js_as_double(a) + js_as_double(b));
  a = to_primitive(a, JSOS_HINT_DEFAULT);
  b = to_primitive(b, JSOS_HINT_DEFAULT);
  if (js_is_string(a) || js_is_string(b)) return jsos_string_concat(jsos_to_string(a), jsos_to_string(b));
  if (numeric_pair(&a, &b)) return jsos_bigint_add(a, b);
  return js_from_double(js_as_double(a) + js_as_double(b));
}

#define ARITH(name, big, expr)                          \
  jsval jsos_##name(jsval a, jsval b) {                 \
    if (numeric_pair(&a, &b)) return big(a, b);         \
    double x = js_as_double(a), y = js_as_double(b);    \
    return expr;                                        \
  }
ARITH(sub, jsos_bigint_sub, js_from_double(x - y))
ARITH(mul, jsos_bigint_mul, js_from_double(x * y))
ARITH(div, jsos_bigint_div, js_from_double(x / y))
ARITH(mod, jsos_bigint_rem, js_from_double(jsos_fmod(x, y)))

// IsLessThan of two primitives: 1, 0, or -1 for undefined (NaN, or a string
// that isn't a BigInt).
static int less_than(jsval a, jsval b) {
  if (js_is_string(a) && js_is_string(b)) return jsos_string_cmp(a, b) < 0;
  if (js_is_bigint(a) && js_is_string(b)) {
    b = jsos_string_to_bigint(b);
    return b == JS_UNDEFINED ? -1 : jsos_bigint_cmp(a, b) < 0;
  }
  if (js_is_string(a) && js_is_bigint(b)) {
    a = jsos_string_to_bigint(a);
    return a == JS_UNDEFINED ? -1 : jsos_bigint_cmp(a, b) < 0;
  }
  a = jsos_to_numeric(a);
  b = jsos_to_numeric(b);
  int ba = js_is_bigint(a), bb = js_is_bigint(b);
  if (ba && bb) return jsos_bigint_cmp(a, b) < 0;
  if (ba) {
    int c = jsos_bigint_cmp_number(a, js_as_double(b));
    return c == 2 ? -1 : c < 0;
  }
  if (bb) {
    int c = jsos_bigint_cmp_number(b, js_as_double(a));
    return c == 2 ? -1 : c > 0;
  }
  double x = js_as_double(a), y = js_as_double(b);
  if (x != x || y != y) return -1;
  return x < y;
}

// a < b and a > b are b < a's and a < b's results; a <= b and a >= b are
// true when b < a (or a < b) is false, but not when it is undefined.
jsval jsos_lt(jsval a, jsval b) {
  a = to_primitive(a, JSOS_HINT_NUMBER);
  b = to_primitive(b, JSOS_HINT_NUMBER);
  return js_bool(less_than(a, b) == 1);
}
jsval jsos_gt(jsval a, jsval b) {
  a = to_primitive(a, JSOS_HINT_NUMBER);
  b = to_primitive(b, JSOS_HINT_NUMBER);
  return js_bool(less_than(b, a) == 1);
}
jsval jsos_le(jsval a, jsval b) {
  a = to_primitive(a, JSOS_HINT_NUMBER);
  b = to_primitive(b, JSOS_HINT_NUMBER);
  return js_bool(less_than(b, a) == 0);
}
jsval jsos_ge(jsval a, jsval b) {
  a = to_primitive(a, JSOS_HINT_NUMBER);
  b = to_primitive(b, JSOS_HINT_NUMBER);
  return js_bool(less_than(a, b) == 0);
}

jsval jsos_strict_eq(jsval a, jsval b) {
  if (js_is_number(a) && js_is_number(b)) return js_bool(js_as_double(a) == js_as_double(b));
  if (js_is_string(a) && js_is_string(b)) return js_bool(jsos_string_eq(a, b));
  if (js_is_bigint(a) && js_is_bigint(b)) return js_bool(jsos_bigint_eq(a, b));
  return js_bool(a == b);
}
jsval jsos_strict_ne(jsval a, jsval b) { return jsos_strict_eq(a, b) == JS_TRUE ? JS_FALSE : JS_TRUE; }

// Loose equality. Two objects compare by identity; an object against a
// primitive is converted with ToPrimitive. Then two strings compare as
// strings, a BigInt with a string by StringToBigInt, a BigInt with anything
// else mathematically, and any other mix of numbers, booleans and strings as
// numbers.
jsval jsos_loose_eq(jsval a, jsval b) {
  if (js_is_nullish(a) || js_is_nullish(b)) return js_bool(js_is_nullish(a) && js_is_nullish(b));
  if (js_is_object(a) && js_is_object(b)) return js_bool(a == b);
  a = to_primitive(a, JSOS_HINT_DEFAULT);
  b = to_primitive(b, JSOS_HINT_DEFAULT);
  if (js_is_nullish(a) || js_is_nullish(b)) return js_bool(js_is_nullish(a) && js_is_nullish(b));
  if (js_is_string(a) && js_is_string(b)) return js_bool(jsos_string_eq(a, b));
  if (js_is_symbol(a) || js_is_symbol(b)) return js_bool(a == b);
  if (js_is_bigint(a) || js_is_bigint(b)) {
    if (!js_is_bigint(a)) {
      jsval t = a;
      a = b, b = t;
    }
    if (js_is_bigint(b)) return js_bool(jsos_bigint_eq(a, b));
    if (js_is_string(b)) {
      b = jsos_string_to_bigint(b);
      return js_bool(b != JS_UNDEFINED && jsos_bigint_eq(a, b));
    }
    return js_bool(jsos_bigint_cmp_number(a, js_to_number(b)) == 0);
  }
  return js_bool(js_to_number(a) == js_to_number(b));
}
jsval jsos_loose_ne(jsval a, jsval b) { return jsos_loose_eq(a, b) == JS_TRUE ? JS_FALSE : JS_TRUE; }

// Number::exponentiate differs from C pow for NaN exponents and |base| == 1.
jsval jsos_exp(jsval a, jsval b) {
  if (numeric_pair(&a, &b)) return jsos_bigint_pow(a, b);
  double x = js_as_double(a), y = js_as_double(b);
  if (y != y) return JS_CANON_NAN;
  if ((x == 1.0 || x == -1.0) && (y == __builtin_inf() || y == -__builtin_inf())) return JS_CANON_NAN;
  return js_from_double(jsos_pow(x, y));
}

// ECMAScript ToUint32, done on the bits so it is exact for every double.
uint32_t jsos_to_uint32(jsval v) {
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
static uint32_t to_uint32(jsval v) { return jsos_to_uint32(v); }
static int32_t to_int32(jsval v) { return (int32_t)to_uint32(v); }

#define BITOP(name, big, expr)                  \
  jsval jsos_##name(jsval a, jsval b) {         \
    if (numeric_pair(&a, &b)) return big(a, b); \
    return js_from_double(expr);                \
  }
BITOP(bit_and, jsos_bigint_and, to_int32(a) & to_int32(b))
BITOP(bit_or, jsos_bigint_or, to_int32(a) | to_int32(b))
BITOP(bit_xor, jsos_bigint_xor, to_int32(a) ^ to_int32(b))
BITOP(shl, jsos_bigint_shl, (int32_t)(to_uint32(a) << (to_uint32(b) & 31)))
BITOP(sar, jsos_bigint_sar, to_int32(a) >> (to_uint32(b) & 31))
jsval jsos_shr(jsval a, jsval b) {
  if (numeric_pair(&a, &b)) jsos_throw_message("TypeError: BigInts have no unsigned right shift, use >> instead");
  return js_from_double(to_uint32(a) >> (to_uint32(b) & 31));
}
jsval jsos_bit_not(jsval a) {
  a = jsos_to_numeric(a);
  if (js_is_bigint(a)) return jsos_bigint_not(a);
  return js_from_double(~to_int32(a));
}

int jsos_truthy(jsval v) {
  if (js_is_number(v)) { double d = js_as_double(v); return d == d && d != 0.0; }
  if (js_is_string(v)) return jsos_string_length(v) != 0;
  if (js_is_bigint(v)) return !jsos_bigint_is_zero(v);
  return v == JS_TRUE || js_is_object(v) || js_is_symbol(v);
}
int jsos_is_nullish(jsval v) { return js_is_nullish(v); }

jsval jsos_neg(jsval v) {
  v = jsos_to_numeric(v);
  return js_is_bigint(v) ? jsos_bigint_neg(v) : js_from_double(-js_as_double(v));
}
// ++ and -- of a value already converted with ToNumeric.
jsval jsos_inc(jsval v) {
  v = jsos_to_numeric(v);
  return js_is_bigint(v) ? jsos_bigint_add(v, jsos_bigint_from_int64(1)) : js_from_double(js_as_double(v) + 1);
}
jsval jsos_dec(jsval v) {
  v = jsos_to_numeric(v);
  return js_is_bigint(v) ? jsos_bigint_sub(v, jsos_bigint_from_int64(1)) : js_from_double(js_as_double(v) - 1);
}
jsval jsos_not(jsval v) { return js_bool(!jsos_truthy(v)); }
jsval jsos_to_number(jsval v) { return js_from_double(NUM(v)); }

JSOS_STATIC_STRING(s_number, "number");
JSOS_STATIC_STRING(s_string, "string");
JSOS_STATIC_STRING(s_boolean, "boolean");
JSOS_STATIC_STRING(s_undefined, "undefined");
JSOS_STATIC_STRING(s_object, "object");
JSOS_STATIC_STRING(s_function, "function");
JSOS_STATIC_STRING(s_symbol, "symbol");
JSOS_STATIC_STRING(s_bigint, "bigint");

jsval jsos_typeof(jsval v) {
  if (js_is_number(v)) return JSOS_STR(s_number);
  if (js_is_string(v)) return JSOS_STR(s_string);
  if (js_is_object(v)) return js_is_function(v) ? JSOS_STR(s_function) : JSOS_STR(s_object);
  switch (v) {
  case JS_TRUE:
  case JS_FALSE: return JSOS_STR(s_boolean);
  case JS_UNDEFINED: return JSOS_STR(s_undefined);
  case JS_NULL: return JSOS_STR(s_object);
  }
  if (js_is_symbol(v)) return JSOS_STR(s_symbol);
  if (js_is_bigint(v)) return JSOS_STR(s_bigint);
  jsos_trap("typeof: unsupported value");
}
