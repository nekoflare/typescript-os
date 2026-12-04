// BigInt values. See bigint.c.
#ifndef JSOS_BIGINT_H
#define JSOS_BIGINT_H

#include <stdint.h>
#include "gc.h"

// A BigInt is a JSOS_CELL_BIGINT cell (never changed once made) of `count`
// bytes: this header, then `len` 32-bit limbs of the magnitude, least
// significant first, the top one non-zero (0n has none and is never
// negative). Keep in sync with compiler/src/cbuild.ts, which emits literals.
typedef struct {
  uint32_t neg;
  uint32_t len;
  uint32_t d[];
} jsos_bigint;

static inline int js_is_bigint(jsval v) { return js_is_cell(v) && js_as_cell(v)->kind == JSOS_CELL_BIGINT; }
static inline jsos_bigint *jsos_bigint_of(jsval v) { return (jsos_bigint *)jsos_cell_bytes(js_as_cell(v)); }

jsval jsos_bigint_from_int64(int64_t v);
jsval jsos_bigint_from_uint64(uint64_t v);
// NumberToBigInt: a RangeError unless d is an integer.
jsval jsos_bigint_from_number(double d);
// The Number closest to b (ties to even), as Number(b).
double jsos_bigint_to_double(jsval b);
// The low 64 bits of b in two's complement (BigInt.asUintN(64, b)).
uint64_t jsos_bigint_low64(jsval b);
// BigInt::toString with a radix from 2 to 36.
jsval jsos_bigint_to_string(jsval b, int radix);
// StringToBigInt, or JS_UNDEFINED when the string isn't one.
jsval jsos_string_to_bigint(jsval s);
// ToBigInt: booleans, strings (a SyntaxError if not one) and BigInts;
// anything else a TypeError, objects after ToPrimitive.
jsval jsos_to_bigint(jsval v);

// The BigInt operators: both operands BigInts.
jsval jsos_bigint_add(jsval a, jsval b);
jsval jsos_bigint_sub(jsval a, jsval b);
jsval jsos_bigint_mul(jsval a, jsval b);
jsval jsos_bigint_div(jsval a, jsval b);  // truncating; a RangeError for 0n
jsval jsos_bigint_rem(jsval a, jsval b);  // the dividend's sign
jsval jsos_bigint_pow(jsval a, jsval b);
jsval jsos_bigint_neg(jsval a);
jsval jsos_bigint_and(jsval a, jsval b);
jsval jsos_bigint_or(jsval a, jsval b);
jsval jsos_bigint_xor(jsval a, jsval b);
jsval jsos_bigint_not(jsval a);
jsval jsos_bigint_shl(jsval a, jsval b);  // a << b; a negative b shifts right
jsval jsos_bigint_sar(jsval a, jsval b);  // a >> b (floor)
// -1, 0 or 1.
int jsos_bigint_cmp(jsval a, jsval b);
// -1, 0 or 1 comparing b with the number d mathematically; 2 when d is NaN.
int jsos_bigint_cmp_number(jsval b, double d);
int jsos_bigint_eq(jsval a, jsval b);
int jsos_bigint_is_zero(jsval b);
uint64_t jsos_bigint_hash(jsval b);

void jsos_bigint_init(void);  // the BigInt constructor and prototype (builtins.c)

#endif
