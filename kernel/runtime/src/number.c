// ECMAScript Number::toString(x) for radix 10 (ECMA-262 6.1.6.1.20).
// Freestanding: no libc, no libm.
//
// The digits are the shortest decimal string that reads back as x, found with
// Burger & Dybvig's free-format algorithm ("Printing Floating-Point Numbers
// Quickly and Accurately", 1996) on small fixed-size bignums. It is exact
// but not fast; a Ryu-style table method can replace it if printing numbers
// ever shows up in a profile.
#include <stddef.h>
#include <stdint.h>
#include "number.h"

// ---------------------------------------------------------------- bignums

// The largest intermediate is about 10^324 * 2^54 < 2^1135, so 40 words is enough.
#define BIG_WORDS 40

typedef struct {
  uint32_t w[BIG_WORDS];  // little-endian
} big;

static void big_set(big *a, uint64_t v) {
  for (int i = 0; i < BIG_WORDS; i++) a->w[i] = 0;
  a->w[0] = (uint32_t)v;
  a->w[1] = (uint32_t)(v >> 32);
}

static void big_shl(big *a, int n) {
  int words = n / 32, bits = n % 32;
  for (int i = BIG_WORDS - 1; i >= 0; i--) {
    uint32_t hi = i - words >= 0 ? a->w[i - words] : 0;
    uint32_t lo = i - words - 1 >= 0 ? a->w[i - words - 1] : 0;
    a->w[i] = bits ? (hi << bits) | (lo >> (32 - bits)) : hi;
  }
}

static void big_mul_small(big *a, uint32_t m) {
  uint64_t carry = 0;
  for (int i = 0; i < BIG_WORDS; i++) {
    uint64_t t = (uint64_t)a->w[i] * m + carry;
    a->w[i] = (uint32_t)t;
    carry = t >> 32;
  }
}

static void big_mul_pow10(big *a, int n) {
  for (; n >= 9; n -= 9) big_mul_small(a, 1000000000u);
  static const uint32_t p[9] = {1, 10, 100, 1000, 10000, 100000, 1000000, 10000000, 100000000};
  if (n) big_mul_small(a, p[n]);
}

static void big_add(big *r, const big *a, const big *b) {
  uint64_t carry = 0;
  for (int i = 0; i < BIG_WORDS; i++) {
    uint64_t t = (uint64_t)a->w[i] + b->w[i] + carry;
    r->w[i] = (uint32_t)t;
    carry = t >> 32;
  }
}

// a -= b, requires a >= b.
static void big_sub(big *a, const big *b) {
  int64_t borrow = 0;
  for (int i = 0; i < BIG_WORDS; i++) {
    int64_t t = (int64_t)a->w[i] - b->w[i] - borrow;
    borrow = t < 0;
    a->w[i] = (uint32_t)(t + (borrow << 32));
  }
}

static int big_cmp(const big *a, const big *b) {
  for (int i = BIG_WORDS - 1; i >= 0; i--) {
    if (a->w[i] != b->w[i]) return a->w[i] < b->w[i] ? -1 : 1;
  }
  return 0;
}

// Compare a + b with c.
static int big_cmp_sum(const big *a, const big *b, const big *c) {
  big t;
  big_add(&t, a, b);
  return big_cmp(&t, c);
}

// ---------------------------------------------------------------- digits

// Shortest digits of a finite x > 0: writes the digits (no terminator) and
// sets *exp so that x = 0.DIGITS * 10^exp. Returns the digit count (<= 17).
static int shortest_digits(double x, char *digits, int *exp) {
  uint64_t bits;
  __builtin_memcpy(&bits, &x, sizeof bits);
  int biased = (int)(bits >> 52) & 0x7FF;
  uint64_t f = bits & ((1ull << 52) - 1);
  int e;
  if (biased == 0) {
    e = -1074;  // subnormal
  } else {
    f |= 1ull << 52;
    e = biased - 1075;
  }
  // x = f * 2^e. The gaps to the neighbouring doubles are m- below and m+
  // above, everything scaled by 2 so that the midpoints are integers.
  // Round-half-even reading means the midpoints themselves read back as x
  // exactly when f is even.
  int even = (f & 1) == 0;
  int unequal_gaps = f == (1ull << 52) && biased > 1;  // the gap below is half as wide
  big r, s, mp, mm;
  if (e >= 0) {
    big_set(&r, f);
    big_shl(&r, e + 1 + unequal_gaps);
    big_set(&s, 2u << unequal_gaps);
    big_set(&mp, 1);
    big_shl(&mp, e + unequal_gaps);
    big_set(&mm, 1);
    big_shl(&mm, e);
  } else {
    big_set(&r, f << (1 + unequal_gaps));
    big_set(&s, 1);
    big_shl(&s, 1 - e + unequal_gaps);
    big_set(&mp, 1u << unequal_gaps);
    big_set(&mm, 1);
  }

  // Estimate k = ceil(log10(x)) from the binary exponent. The estimate is
  // never too high and at most one too low; the check below fixes that.
  int top_bit = 63 - __builtin_clzll(f);
  int p = e + top_bit;  // 2^p <= x < 2^(p+1)
  double est = p * 0.30102999566398114;
  int k = (int)est;
  if (k < est) k++;  // ceil
  if (k >= 0) {
    big_mul_pow10(&s, k);
  } else {
    big_mul_pow10(&r, -k);
    big_mul_pow10(&mp, -k);
    big_mul_pow10(&mm, -k);
  }
  int c = big_cmp_sum(&r, &mp, &s);
  if (even ? c >= 0 : c > 0) {
    k++;
    big_mul_small(&s, 10);
  }

  int n = 0;
  for (;;) {
    big_mul_small(&r, 10);
    big_mul_small(&mp, 10);
    big_mul_small(&mm, 10);
    int d = 0;
    while (big_cmp(&r, &s) >= 0) {
      big_sub(&r, &s);
      d++;
    }
    int lc = big_cmp(&r, &mm);
    int low = even ? lc <= 0 : lc < 0;  // rounding down still reads as x
    int hc = big_cmp_sum(&r, &mp, &s);
    int high = even ? hc >= 0 : hc > 0;  // rounding up still reads as x
    if (!low && !high) {
      digits[n++] = (char)('0' + d);
      continue;
    }
    if (low && high) {
      // Both work: take the closer one, and the even one on a tie (ECMA-262 step 5).
      big r2 = r;
      big_mul_small(&r2, 2);
      int t = big_cmp(&r2, &s);
      if (t > 0 || (t == 0 && (d & 1))) d++;
    } else if (high) {
      d++;
    }
    digits[n++] = (char)('0' + d);
    break;
  }
  *exp = k;
  return n;
}

// ---------------------------------------------------------------- layout

static char *put_uint(char *p, int v) {
  char tmp[8];
  int n = 0;
  do tmp[n++] = (char)('0' + v % 10); while (v /= 10);
  while (n) *p++ = tmp[--n];
  return p;
}

static char *put_str(char *p, const char *s) {
  while (*s) *p++ = *s++;
  return p;
}

size_t jsos_number_to_string(double x, char *buf) {
  char *p = buf;
  if (x != x) {
    p = put_str(p, "NaN");
  } else if (x == 0) {
    *p++ = '0';  // also -0
  } else {
    if (x < 0) {
      *p++ = '-';
      x = -x;
    }
    if (x == __builtin_inf()) {
      p = put_str(p, "Infinity");
    } else if (x < 0x1p53 && x == (double)(uint64_t)x) {
      // A whole number exact as a double: its digits are its shortest
      // representation, and come without shortest_digits' search (a
      // property name or an index made into a string, `"n" + i`).
      char tmp[16];
      int n = 0;
      for (uint64_t v = (uint64_t)x; v; v /= 10) tmp[n++] = (char)('0' + v % 10);
      while (n) *p++ = tmp[--n];
    } else {
      // x = DIGITS * 10^(n-k), following the spec's names.
      char d[17];
      int n;
      int k = shortest_digits(x, d, &n);
      if (k <= n && n <= 21) {
        for (int i = 0; i < k; i++) *p++ = d[i];
        for (int i = k; i < n; i++) *p++ = '0';
      } else if (0 < n && n <= 21) {
        for (int i = 0; i < n; i++) *p++ = d[i];
        *p++ = '.';
        for (int i = n; i < k; i++) *p++ = d[i];
      } else if (-6 < n && n <= 0) {
        *p++ = '0';
        *p++ = '.';
        for (int i = n; i < 0; i++) *p++ = '0';
        for (int i = 0; i < k; i++) *p++ = d[i];
      } else {
        *p++ = d[0];
        if (k > 1) {
          *p++ = '.';
          for (int i = 1; i < k; i++) *p++ = d[i];
        }
        *p++ = 'e';
        *p++ = n - 1 < 0 ? '-' : '+';
        p = put_uint(p, n - 1 < 0 ? 1 - n : n - 1);
      }
    }
  }
  *p = 0;
  return (size_t)(p - buf);
}

// ---------------------------------------------------------------- toFixed

// x >>= n.
static void big_shr(big *a, int n) {
  int words = n / 32, bits = n % 32;
  for (int i = 0; i < BIG_WORDS; i++) {
    uint32_t lo = i + words < BIG_WORDS ? a->w[i + words] : 0;
    uint32_t hi = i + words + 1 < BIG_WORDS ? a->w[i + words + 1] : 0;
    a->w[i] = bits ? (lo >> bits) | (hi << (32 - bits)) : lo;
  }
}

static int big_bit(const big *a, int n) { return n < BIG_WORDS * 32 && (a->w[n / 32] >> (n % 32)) & 1; }

static int big_is_zero(const big *a) {
  for (int i = 0; i < BIG_WORDS; i++)
    if (a->w[i]) return 0;
  return 1;
}

// a /= d, returning the remainder.
static uint32_t big_div_small(big *a, uint32_t d) {
  uint64_t rem = 0;
  for (int i = BIG_WORDS - 1; i >= 0; i--) {
    uint64_t t = (rem << 32) | a->w[i];
    a->w[i] = (uint32_t)(t / d);
    rem = t % d;
  }
  return (uint32_t)rem;
}

size_t jsos_number_to_fixed(double x, int f, char *buf) {
  char *p = buf;
  if (x < 0) {
    *p++ = '-';
    x = -x;
  }
  // n = the integer nearest x * 10^f, the larger on a tie; x = m * 2^e exactly.
  uint64_t bits;
  __builtin_memcpy(&bits, &x, sizeof bits);
  int biased = (int)(bits >> 52) & 0x7FF;
  uint64_t m = bits & ((1ull << 52) - 1);
  int e = biased ? biased - 1075 : -1074;
  if (biased) m |= 1ull << 52;
  // x < 10^21 < 2^70 and 10^f <= 10^100 < 2^333, so everything fits in 1280 bits.
  big n;
  big_set(&n, m);
  big_mul_pow10(&n, f);
  if (e >= 0) {
    big_shl(&n, e);
  } else {
    int up = big_bit(&n, -e - 1);
    if (-e >= BIG_WORDS * 32) big_set(&n, 0);
    else big_shr(&n, -e);
    if (up) {
      big one;
      big_set(&one, 1);
      big_add(&n, &n, &one);
    }
  }
  // Its decimal digits, at least f + 1 of them, least significant first.
  char d[JSOS_TO_FIXED_BUF];
  int k = 0;
  while (!big_is_zero(&n)) {
    uint32_t r = big_div_small(&n, 1000000000u);
    int last = big_is_zero(&n);
    for (int i = 0; i < 9 && (!last || r); i++, r /= 10) d[k++] = (char)('0' + r % 10);
  }
  while (k < f + 1) d[k++] = '0';
  while (k > f) *p++ = d[--k];
  if (f) {
    *p++ = '.';
    while (k) *p++ = d[--k];
  }
  *p = 0;
  return (size_t)(p - buf);
}

// ---------------------------------------------------------------- toLocaleString

size_t jsos_number_to_locale(double x, char *buf) {
  char *p = buf;
  if (__builtin_signbit(x)) {
    *p++ = '-';
    x = -x;
  }
  // x = 0.DIGITS * 10^n, of which 3 decimals are kept: the shortest digits
  // are what's rounded, a 5 upwards.
  char d[18] = "0";
  int n = 0, k = 0;
  if (x > 0) k = shortest_digits(x, d + 1, &n);
  int keep = n + 3;
  if (keep < k) {
    int up = keep >= 0 && d[1 + keep] >= '5';
    k = keep < 0 ? 0 : keep;
    if (up) {
      int i = k;
      while (d[i] == '9') i--;  // (d[0] is a 0)
      d[i]++;
      k = i;
    }
  }
  // (Rounded up past its first digit, it has one more before the point.)
  char *digits = d + 1;
  if (d[0] == '1') digits = d, n++, k = 1;
  while (k > 0 && digits[k - 1] == '0') k--;
  if (n <= 0 || k == 0) *p++ = '0';
  if (k > 0)
    for (int i = 0; i < n; i++) {
      if (i && (n - i) % 3 == 0) *p++ = ',';
      *p++ = i < k ? digits[i] : '0';
    }
  if (k > 0 && k > n) {
    *p++ = '.';
    for (int i = n; i < k; i++) *p++ = i < 0 ? '0' : digits[i];
  }
  *p = 0;
  return (size_t)(p - buf);
}
