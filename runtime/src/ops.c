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

int jsos_truthy(jsval v) {
  if (js_is_number(v)) { double d = js_as_double(v); return d == d && d != 0.0; }
  return v == JS_TRUE;
}
int jsos_is_nullish(jsval v) { return js_is_nullish(v); }

jsval jsos_neg(jsval v) { return js_from_double(-NUM(v)); }
jsval jsos_not(jsval v) { return js_bool(!jsos_truthy(v)); }
jsval jsos_to_number(jsval v) { return js_from_double(NUM(v)); }
