// ECMAScript StringToNumber (ECMA-262 7.1.4.1.1). Freestanding: no libc.
//
// Decimal literals are rounded correctly (to nearest, ties to even) like V8,
// not merely to the 20 significant digits the spec allows. Short inputs take
// Clinger's fast path (one exact double operation); the rest divide bignums.
// Only the first MAX_DIGITS significant digits are kept, plus a sticky
// nonzero digit standing for anything after them: a halfway point between
// two doubles has at most 767 significant digits, so this can't change which
// side of one the value falls on.
#include <stddef.h>
#include <stdint.h>
#include "number.h"

#define MAX_DIGITS 800

// ---------------------------------------------------------------- bignums

// Big enough for 10^(324 + MAX_DIGITS + 1) * 2^57 < 2^3800.
#define BIG_WORDS 128

typedef struct {
  int n;  // words in use; w[n..] are garbage
  uint32_t w[BIG_WORDS];
} big;

static void big_set(big *a, uint32_t v) {
  a->w[0] = v;
  a->n = v != 0;
}

static void big_mul_add(big *a, uint32_t m, uint32_t add) {
  uint64_t carry = add;
  for (int i = 0; i < a->n; i++) {
    uint64_t t = (uint64_t)a->w[i] * m + carry;
    a->w[i] = (uint32_t)t;
    carry = t >> 32;
  }
  if (carry) a->w[a->n++] = (uint32_t)carry;
}

static void big_mul_pow10(big *a, int n) {
  for (; n >= 9; n -= 9) big_mul_add(a, 1000000000u, 0);
  static const uint32_t p[9] = {1, 10, 100, 1000, 10000, 100000, 1000000, 10000000, 100000000};
  if (n) big_mul_add(a, p[n], 0);
}

static int big_bits(const big *a) {
  return a->n ? 32 * (a->n - 1) + 32 - __builtin_clz(a->w[a->n - 1]) : 0;
}

static void big_shl(big *a, int n) {
  if (!a->n || !n) return;
  int words = n / 32, bits = n % 32;
  int len = a->n + words + 1;
  for (int i = len - 1; i >= 0; i--) {
    uint32_t hi = i - words < a->n && i - words >= 0 ? a->w[i - words] : 0;
    uint32_t lo = i - words - 1 < a->n && i - words - 1 >= 0 ? a->w[i - words - 1] : 0;
    a->w[i] = bits ? (hi << bits) | (lo >> (32 - bits)) : hi;
  }
  a->n = len;
  while (a->n && !a->w[a->n - 1]) a->n--;
}

static void big_shr1(big *a) {
  for (int i = 0; i < a->n; i++) a->w[i] = (a->w[i] >> 1) | (i + 1 < a->n ? a->w[i + 1] << 31 : 0);
  if (a->n && !a->w[a->n - 1]) a->n--;
}

static int big_cmp(const big *a, const big *b) {
  if (a->n != b->n) return a->n < b->n ? -1 : 1;
  for (int i = a->n - 1; i >= 0; i--) {
    if (a->w[i] != b->w[i]) return a->w[i] < b->w[i] ? -1 : 1;
  }
  return 0;
}

// a -= b, requires a >= b.
static void big_sub(big *a, const big *b) {
  int64_t borrow = 0;
  for (int i = 0; i < a->n; i++) {
    int64_t t = (int64_t)a->w[i] - (i < b->n ? b->w[i] : 0) - borrow;
    borrow = t < 0;
    a->w[i] = (uint32_t)(t + (borrow << 32));
  }
  while (a->n && !a->w[a->n - 1]) a->n--;
}

// ---------------------------------------------------------------- rounding

static double from_bits(uint64_t b) {
  double d;
  __builtin_memcpy(&d, &b, sizeof d);
  return d;
}

// The double nearest to (q + sticky * epsilon) * 2^sh, ties to even, where q
// is nonzero and below 2^63 and sticky is set when there are nonzero bits
// below q (then q must have at least 54 bits, so they are below the rounding
// bit).
static double make_double(uint64_t q, int sh, int sticky) {
  int bl = 64 - __builtin_clzll(q);
  int e2 = bl - 1 + sh;  // 2^e2 <= value < 2^(e2+1)
  if (e2 > 1023) return __builtin_inf();
  int drop = bl - 53;  // bits of q below the last significand bit
  if (e2 < -1022) drop += -1022 - e2;  // subnormal: fewer significand bits
  uint64_t m;
  if (drop <= 0) {
    m = q << -drop;
  } else if (drop > bl) {
    return 0;  // below half the smallest subnormal
  } else {
    m = drop < 64 ? q >> drop : 0;
    uint64_t rest = q & ((drop < 64 ? 1ull << drop : 0) - 1);
    uint64_t half = 1ull << (drop - 1);
    if (rest > half || (rest == half && (sticky || (m & 1)))) m++;
  }
  // m is now the significand: in [2^52, 2^53] scaled by 2^(e2-52), or for
  // subnormals below 2^52 scaled by 2^-1074. Carries from rounding up run
  // into the exponent field, up to infinity, which is what we want.
  if (e2 < -1022) return from_bits(m);
  return from_bits(((uint64_t)(e2 + 1022) << 52) + m);
}

// ---------------------------------------------------------------- decimal

static const double pow10_exact[23] = {1e0,  1e1,  1e2,  1e3,  1e4,  1e5,  1e6,  1e7,
                                       1e8,  1e9,  1e10, 1e11, 1e12, 1e13, 1e14, 1e15,
                                       1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22};

// DIGITS (n of them, '0'..'9', the first nonzero) * 10^e, for n > 0.
static double decimal_to_double(const char *digits, int n, int e) {
  // Positive, so the value is 0.DIGITS * 10^(n+e).
  if (n + e > 310) return __builtin_inf();
  if (n + e < -324) return 0;
  if (n <= 15) {
    // Clinger's fast path: both operands are exact, so one rounding.
    uint64_t d = 0;
    for (int i = 0; i < n; i++) d = d * 10 + (uint64_t)(digits[i] - '0');
    if (e >= 0 && e <= 22) return (double)d * pow10_exact[e];
    if (e < 0 && e >= -22) return (double)d / pow10_exact[-e];
  }
  // value = num / den exactly.
  big num, den;
  big_set(&num, 0);
  for (int i = 0; i < n; i++) big_mul_add(&num, 10, (uint32_t)(digits[i] - '0'));
  big_set(&den, 1);
  if (e >= 0) big_mul_pow10(&num, e);
  else big_mul_pow10(&den, -e);
  // Scale so that the quotient q has 55 or 56 bits: num / den is in
  // [2^(bn-bd-1), 2^(bn-bd+1)), so times 2^s it's in [2^55, 2^57).
  int s = 56 - (big_bits(&num) - big_bits(&den));
  if (s > 0) big_shl(&num, s);
  else big_shl(&den, -s);
  // Long division, one quotient bit at a time.
  big_shl(&den, 56);
  uint64_t q = 0;
  for (int i = 56; i >= 0; i--) {
    if (big_cmp(&num, &den) >= 0) {
      big_sub(&num, &den);
      q |= 1ull << i;
    }
    big_shr1(&den);
  }
  return make_double(q, -s, num.n != 0);
}

// ---------------------------------------------------------------- syntax

typedef struct {
  const void *units;
  size_t len;
  int wide;
} input;

static uint32_t at(const input *in, size_t i) {
  return in->wide ? ((const uint16_t *)in->units)[i] : ((const uint8_t *)in->units)[i];
}

// StrWhiteSpaceChar: WhiteSpace or LineTerminator.
static int is_space(uint32_t c) {
  switch (c) {
  case 0x09: case 0x0A: case 0x0B: case 0x0C: case 0x0D: case 0x20: case 0xA0:
  case 0x1680: case 0x2028: case 0x2029: case 0x202F: case 0x205F: case 0x3000: case 0xFEFF:
    return 1;
  }
  return c >= 0x2000 && c <= 0x200A;
}

static int digit_value(uint32_t c) {
  if (c >= '0' && c <= '9') return (int)(c - '0');
  c |= 0x20;
  if (c >= 'a' && c <= 'z') return (int)(c - 'a' + 10);
  return 99;
}

// NonDecimalIntegerLiteral digits in [i, end), each `bits` wide. Arbitrarily
// long, rounded correctly.
static double non_decimal(const input *in, size_t i, size_t end, int bits) {
  if (i == end) return __builtin_nan("");
  uint64_t q = 0;
  int kept = 0, extra = 0, sticky = 0;
  for (; i < end; i++) {
    int d = digit_value(at(in, i));
    if (d >= 1 << bits) return __builtin_nan("");
    for (int b = bits - 1; b >= 0; b--) {
      int bit = d >> b & 1;
      if (kept < 63) {
        q = q << 1 | (uint64_t)bit;
        kept += q != 0;
      } else {
        sticky |= bit;
        if (extra < 100000) extra++;  // far past infinity already
      }
    }
  }
  return q ? make_double(q, extra, sticky) : 0;
}

double jsos_number_parse(const void *units, size_t len, int wide) {
  input in = {units, len, wide};
  size_t i = 0, end = len;
  while (i < end && is_space(at(&in, i))) i++;
  while (end > i && is_space(at(&in, end - 1))) end--;
  if (i == end) return 0;

  if (end - i > 2 && at(&in, i) == '0') {
    uint32_t p = at(&in, i + 1) | 0x20;
    if (p == 'x') return non_decimal(&in, i + 2, end, 4);
    if (p == 'o') return non_decimal(&in, i + 2, end, 3);
    if (p == 'b') return non_decimal(&in, i + 2, end, 1);
  }

  double sign = 1;
  if (at(&in, i) == '+' || at(&in, i) == '-') {
    if (at(&in, i) == '-') sign = -1;
    i++;
  }
  static const char inf[] = "Infinity";
  if (end - i == 8) {
    int k = 0;
    while (k < 8 && at(&in, i + k) == (uint32_t)inf[k]) k++;
    if (k == 8) return sign * __builtin_inf();
  }

  // Significant digits go in `digits`; value = 0.DIGITS * 10^point.
  char digits[MAX_DIGITS + 1];
  int n = 0, sticky = 0, point = 0, seen = 0;
  for (; i < end && at(&in, i) >= '0' && at(&in, i) <= '9'; i++, seen = 1) {
    char c = (char)at(&in, i);
    if (n == 0 && c == '0') continue;  // leading zero
    if (n < MAX_DIGITS) digits[n++] = c;
    else sticky |= c != '0';
    if (point < 1000000) point++;
  }
  if (i < end && at(&in, i) == '.') {
    i++;
    for (; i < end && at(&in, i) >= '0' && at(&in, i) <= '9'; i++, seen = 1) {
      char c = (char)at(&in, i);
      if (n == 0 && c == '0') {
        if (point > -1000000) point--;
        continue;
      }
      if (n < MAX_DIGITS) digits[n++] = c;
      else sticky |= c != '0';
    }
  }
  if (!seen) return __builtin_nan("");  // "", ".", "+", "e5", ...
  if (i < end && (at(&in, i) | 0x20) == 'e') {
    i++;
    int esign = 1, exp = 0;
    if (i < end && (at(&in, i) == '+' || at(&in, i) == '-')) {
      if (at(&in, i) == '-') esign = -1;
      i++;
    }
    if (i == end) return __builtin_nan("");
    for (; i < end && at(&in, i) >= '0' && at(&in, i) <= '9'; i++) {
      if (exp < 1000000) exp = exp * 10 + (int)(at(&in, i) - '0');
    }
    point += esign * exp;
  }
  if (i != end) return __builtin_nan("");

  if (sticky) digits[n++] = '1';  // stands for the nonzero digits dropped
  while (n && digits[n - 1] == '0') n--;
  if (n == 0) return sign * 0.0;
  return sign * decimal_to_double(digits, n, point - n);
}
