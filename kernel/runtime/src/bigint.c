// BigInt: arbitrary-precision integers. Freestanding.
//
// Sign and magnitude, the magnitude in 32-bit limbs (bigint.h). Every result
// is a new cell, allocated at the largest size it can need and then trimmed
// (`len` shrinks, the cell keeps its size). Multiplication is schoolbook,
// division Knuth's algorithm D (after Hacker's Delight's divmnu); bitwise
// operators work on two's complement copies one limb wider than either
// operand. Sizes are capped at V8's 2^30 bits, past which a RangeError.
#include "bigint.h"
#include "builtins.h"

#define MAX_LIMBS (1u << 25)  // 2^30 bits

JSOS_AGENT jsval jsos_proto_bigint, jsos_global_BigInt;

static _Noreturn void too_big(void) { jsos_throw_message("RangeError: Maximum BigInt size exceeded"); }

// A new BigInt of `len` zero limbs (fill it, then trim it with done()).
static jsos_bigint *alloc(uint64_t len, jsval *out) {
  if (len > MAX_LIMBS) too_big();
  jsos_cell *c = jsos_gc_alloc(JSOS_CELL_BIGINT, (uint32_t)(sizeof(jsos_bigint) + 4 * len));
  *out = js_from_cell(c);
  jsos_bigint *b = (jsos_bigint *)jsos_cell_bytes(c);
  b->len = (uint32_t)len;
  return b;
}

static jsval done(jsval v) {
  jsos_bigint *b = jsos_bigint_of(v);
  while (b->len && !b->d[b->len - 1]) b->len--;
  if (!b->len) b->neg = 0;
  return v;
}

// Scratch limbs (a BYTES cell, found by the conservative stack scan while in use).
static uint32_t *scratch(uint64_t len) {
  if (len > MAX_LIMBS + 2) too_big();
  return (uint32_t *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)(4 * len + 4)));
}

jsval jsos_bigint_from_uint64(uint64_t v) {
  jsval r;
  jsos_bigint *b = alloc(2, &r);
  b->d[0] = (uint32_t)v;
  b->d[1] = (uint32_t)(v >> 32);
  return done(r);
}

jsval jsos_bigint_from_int64(int64_t v) {
  jsval r = jsos_bigint_from_uint64(v < 0 ? -(uint64_t)v : (uint64_t)v);
  if (v < 0) jsos_bigint_of(r)->neg = 1;
  return r;
}

static jsval small(int64_t v) { return jsos_bigint_from_int64(v); }

int jsos_bigint_is_zero(jsval b) { return jsos_bigint_of(b)->len == 0; }

// ---------------------------------------------------------------- magnitudes

static int mag_cmp(const uint32_t *a, uint32_t an, const uint32_t *b, uint32_t bn) {
  if (an != bn) return an < bn ? -1 : 1;
  for (uint32_t i = an; i-- > 0;)
    if (a[i] != b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

// r = a + b; r has max(an, bn) + 1 limbs.
static void mag_add(uint32_t *r, const uint32_t *a, uint32_t an, const uint32_t *b, uint32_t bn) {
  if (an < bn) {
    const uint32_t *t = a;
    a = b, b = t;
    uint32_t tn = an;
    an = bn, bn = tn;
  }
  uint64_t carry = 0;
  for (uint32_t i = 0; i < an; i++) {
    carry += (uint64_t)a[i] + (i < bn ? b[i] : 0);
    r[i] = (uint32_t)carry;
    carry >>= 32;
  }
  r[an] = (uint32_t)carry;
}

// r = a - b, a >= b; r has an limbs.
static void mag_sub(uint32_t *r, const uint32_t *a, uint32_t an, const uint32_t *b, uint32_t bn) {
  int64_t borrow = 0;
  for (uint32_t i = 0; i < an; i++) {
    int64_t t = (int64_t)a[i] - (i < bn ? b[i] : 0) - borrow;
    borrow = t < 0;
    r[i] = (uint32_t)t;
  }
}

// r += a * b; r has an + bn limbs, zeroed by the caller.
static void mag_mul(uint32_t *r, const uint32_t *a, uint32_t an, const uint32_t *b, uint32_t bn) {
  for (uint32_t i = 0; i < an; i++) {
    uint64_t carry = 0, x = a[i];
    if (!x) continue;
    for (uint32_t j = 0; j < bn; j++) {
      carry += x * b[j] + r[i + j];
      r[i + j] = (uint32_t)carry;
      carry >>= 32;
    }
    r[i + bn] = (uint32_t)carry;
  }
}

// Knuth's algorithm D: q = u / v (m - n + 1 limbs), r = u % v (n limbs, or
// none), for m >= n and v[n - 1] != 0. w is working space of m + 1 + n limbs.
static void mag_divmod(uint32_t *q, uint32_t *r, const uint32_t *u, uint32_t m, const uint32_t *v, uint32_t n, uint32_t *w) {
  if (n == 1) {
    uint64_t k = 0;
    for (uint32_t j = m; j-- > 0;) {
      uint64_t t = (k << 32) | u[j];
      q[j] = (uint32_t)(t / v[0]);
      k = t % v[0];
    }
    if (r) r[0] = (uint32_t)k;
    return;
  }
  uint32_t *un = w, *vn = w + m + 1;
  int s = __builtin_clz(v[n - 1]);
  for (uint32_t i = n - 1; i > 0; i--) vn[i] = (v[i] << s) | (s ? v[i - 1] >> (32 - s) : 0);
  vn[0] = v[0] << s;
  un[m] = s ? u[m - 1] >> (32 - s) : 0;
  for (uint32_t i = m - 1; i > 0; i--) un[i] = (u[i] << s) | (s ? u[i - 1] >> (32 - s) : 0);
  un[0] = u[0] << s;
  const uint64_t B = 1ull << 32;
  for (uint32_t j = m - n + 1; j-- > 0;) {
    uint64_t num = ((uint64_t)un[j + n] << 32) | un[j + n - 1];
    uint64_t qhat = num / vn[n - 1], rhat = num % vn[n - 1];
    while (qhat >= B || qhat * vn[n - 2] > ((rhat << 32) | un[j + n - 2])) {
      qhat--;
      rhat += vn[n - 1];
      if (rhat >= B) break;
    }
    int64_t k = 0, t;
    for (uint32_t i = 0; i < n; i++) {
      uint64_t p = qhat * vn[i];
      t = (int64_t)((uint64_t)un[i + j] - (uint64_t)k - (p & 0xFFFFFFFFull));
      un[i + j] = (uint32_t)t;
      k = (int64_t)((p >> 32) - (uint64_t)(t >> 32));
    }
    t = (int64_t)((uint64_t)un[j + n] - (uint64_t)k);
    un[j + n] = (uint32_t)t;
    q[j] = (uint32_t)qhat;
    if (t < 0) {  // subtracted too much: add v back
      q[j]--;
      uint64_t c = 0;
      for (uint32_t i = 0; i < n; i++) {
        c += (uint64_t)un[i + j] + vn[i];
        un[i + j] = (uint32_t)c;
        c >>= 32;
      }
      un[j + n] += (uint32_t)c;
    }
  }
  if (r)
    for (uint32_t i = 0; i < n; i++) r[i] = (un[i] >> s) | (s ? un[i + 1] << (32 - s) : 0);
}

// Divides the magnitude d[0..len) by a single limb in place; returns the remainder.
static uint32_t mag_div_small(uint32_t *d, uint32_t len, uint32_t by) {
  uint64_t k = 0;
  for (uint32_t i = len; i-- > 0;) {
    uint64_t t = (k << 32) | d[i];
    d[i] = (uint32_t)(t / by);
    k = t % by;
  }
  return (uint32_t)k;
}

// ---------------------------------------------------------------- arithmetic

// a + b with b's sign flipped when `negate_b`.
static jsval add_signed(jsval a, jsval b, int negate_b) {
  jsos_bigint *x = jsos_bigint_of(a), *y = jsos_bigint_of(b);
  int xn = x->neg, yn = y->neg ^ (negate_b && y->len);
  uint32_t n = (x->len > y->len ? x->len : y->len) + 1;
  jsval rv;
  jsos_bigint *r = alloc(n, &rv);
  x = jsos_bigint_of(a), y = jsos_bigint_of(b);
  if (xn == yn) {
    mag_add(r->d, x->d, x->len, y->d, y->len);
    r->neg = xn;
  } else if (mag_cmp(x->d, x->len, y->d, y->len) >= 0) {
    mag_sub(r->d, x->d, x->len, y->d, y->len);
    r->neg = xn;
  } else {
    mag_sub(r->d, y->d, y->len, x->d, x->len);
    r->neg = yn;
  }
  return done(rv);
}

jsval jsos_bigint_add(jsval a, jsval b) { return add_signed(a, b, 0); }
jsval jsos_bigint_sub(jsval a, jsval b) { return add_signed(a, b, 1); }

jsval jsos_bigint_neg(jsval a) {
  jsos_bigint *x = jsos_bigint_of(a);
  if (!x->len) return a;
  jsval rv;
  jsos_bigint *r = alloc(x->len, &rv);
  x = jsos_bigint_of(a);
  for (uint32_t i = 0; i < x->len; i++) r->d[i] = x->d[i];
  r->neg = !x->neg;
  return rv;
}

jsval jsos_bigint_mul(jsval a, jsval b) {
  jsos_bigint *x = jsos_bigint_of(a), *y = jsos_bigint_of(b);
  if (!x->len || !y->len) return small(0);
  jsval rv;
  jsos_bigint *r = alloc((uint64_t)x->len + y->len, &rv);
  x = jsos_bigint_of(a), y = jsos_bigint_of(b);
  mag_mul(r->d, x->d, x->len, y->d, y->len);
  r->neg = x->neg ^ y->neg;
  return done(rv);
}

// a / b (truncated) into *q and a % b into *r; either may be 0.
static void divmod(jsval a, jsval b, jsval *q, jsval *r) {
  jsos_bigint *x = jsos_bigint_of(a), *y = jsos_bigint_of(b);
  if (!y->len) jsos_throw_message("RangeError: Division by zero");
  if (mag_cmp(x->d, x->len, y->d, y->len) < 0) {
    if (q) *q = small(0);
    if (r) *r = a;
    return;
  }
  // Working space, and the quotient when only the remainder is wanted: on
  // the stack for the sizes cryptography uses (a % m after every product
  // would otherwise make garbage of three cells), else on the heap.
  uint32_t m = x->len, n = y->len;
  uint32_t local[640];
  uint64_t need = (uint64_t)m + 1 + n + (q ? 0 : m - n + 1);
  uint32_t *w = need <= sizeof local / sizeof local[0] ? local : scratch(need);
  jsval qv = 0, rv = 0;
  jsos_bigint *qb = q ? alloc(m - n + 1, &qv) : 0;
  jsos_bigint *rb = r ? alloc(n, &rv) : 0;
  x = jsos_bigint_of(a), y = jsos_bigint_of(b);
  mag_divmod(qb ? qb->d : w + m + 1 + n, rb ? rb->d : 0, x->d, m, y->d, n, w);
  if (qb) qb->neg = x->neg ^ y->neg;
  if (rb) rb->neg = x->neg;
  if (q) *q = done(qv);
  if (r) *r = done(rv);
}

jsval jsos_bigint_div(jsval a, jsval b) {
  jsval q;
  divmod(a, b, &q, 0);
  return q;
}

jsval jsos_bigint_rem(jsval a, jsval b) {
  jsval r;
  divmod(a, b, 0, &r);
  return r;
}

static uint64_t bit_length(const jsos_bigint *x) {
  if (!x->len) return 0;
  return (uint64_t)(x->len - 1) * 32 + (32 - __builtin_clz(x->d[x->len - 1]));
}

jsval jsos_bigint_pow(jsval a, jsval b) {
  jsos_bigint *x = jsos_bigint_of(a), *y = jsos_bigint_of(b);
  if (y->neg) jsos_throw_message("RangeError: Exponent must be positive");
  if (!y->len) return small(1);
  if (!x->len) return a;
  if (x->len == 1 && x->d[0] == 1) return x->neg && (y->d[0] & 1) ? a : small(1);
  // |a| >= 2: the result has at least `e` bits.
  if (y->len > 1) too_big();
  uint64_t e = y->d[0];
  if (bit_length(x) * e > (uint64_t)MAX_LIMBS * 32 + 32) too_big();
  jsval result = small(1), base = a;
  for (;;) {
    if (e & 1) result = jsos_bigint_mul(result, base);
    e >>= 1;
    if (!e) break;
    base = jsos_bigint_mul(base, base);
  }
  return result;
}

// ---------------------------------------------------------------- bitwise

// x in two's complement over n limbs (n more than x's length).
static void to_twos(const jsos_bigint *x, uint32_t *out, uint32_t n) {
  for (uint32_t i = 0; i < n; i++) out[i] = i < x->len ? x->d[i] : 0;
  if (!x->neg) return;
  uint64_t carry = 1;
  for (uint32_t i = 0; i < n; i++) {
    carry += (uint32_t)~out[i];
    out[i] = (uint32_t)carry;
    carry >>= 32;
  }
}

// The BigInt whose two's complement over n limbs is r (in place).
static jsval from_twos(jsval rv, uint32_t n) {
  jsos_bigint *r = jsos_bigint_of(rv);
  if (n && (r->d[n - 1] >> 31)) {
    r->neg = 1;
    uint64_t carry = 1;
    for (uint32_t i = 0; i < n; i++) {
      carry += (uint32_t)~r->d[i];
      r->d[i] = (uint32_t)carry;
      carry >>= 32;
    }
  }
  return done(rv);
}

static jsval bitwise(jsval a, jsval b, int op) {
  jsos_bigint *x = jsos_bigint_of(a), *y = jsos_bigint_of(b);
  uint32_t n = (x->len > y->len ? x->len : y->len) + 1;
  uint32_t *bx = scratch(n), *by = scratch(n);
  jsval rv;
  jsos_bigint *r = alloc(n, &rv);
  x = jsos_bigint_of(a), y = jsos_bigint_of(b);
  to_twos(x, bx, n);
  to_twos(y, by, n);
  for (uint32_t i = 0; i < n; i++) r->d[i] = op == 0 ? bx[i] & by[i] : op == 1 ? bx[i] | by[i] : bx[i] ^ by[i];
  return from_twos(rv, n);
}

jsval jsos_bigint_and(jsval a, jsval b) { return bitwise(a, b, 0); }
jsval jsos_bigint_or(jsval a, jsval b) { return bitwise(a, b, 1); }
jsval jsos_bigint_xor(jsval a, jsval b) { return bitwise(a, b, 2); }
jsval jsos_bigint_not(jsval a) { return jsos_bigint_sub(jsos_bigint_neg(a), small(1)); }  // -a - 1

// a * 2^k (k >= 0).
static jsval shift_left(jsval a, uint64_t k) {
  jsos_bigint *x = jsos_bigint_of(a);
  if (!x->len) return a;
  if (k > (uint64_t)MAX_LIMBS * 32) too_big();
  uint32_t limbs = (uint32_t)(k / 32), bits = (uint32_t)(k % 32);
  jsval rv;
  jsos_bigint *r = alloc((uint64_t)x->len + limbs + 1, &rv);
  x = jsos_bigint_of(a);
  for (uint32_t i = 0; i < x->len; i++) {
    uint64_t w = (uint64_t)x->d[i] << bits;
    r->d[i + limbs] |= (uint32_t)w;
    r->d[i + limbs + 1] = (uint32_t)(w >> 32);
  }
  r->neg = x->neg;
  return done(rv);
}

// floor(a / 2^k) (k >= 0).
static jsval shift_right(jsval a, uint64_t k) {
  jsos_bigint *x = jsos_bigint_of(a);
  uint64_t limbs = k / 32;
  uint32_t bits = (uint32_t)(k % 32);
  if (limbs >= x->len) return small(x->neg ? -1 : 0);
  uint32_t n = x->len - (uint32_t)limbs;
  jsval rv;
  jsos_bigint *r = alloc((uint64_t)n + 1, &rv);
  x = jsos_bigint_of(a);
  int lost = 0;  // bits shifted out, which round a negative number down
  for (uint64_t i = 0; i < limbs; i++) lost |= x->d[i] != 0;
  if (bits) lost |= (x->d[limbs] & ((1u << bits) - 1)) != 0;
  for (uint32_t i = 0; i < n; i++) {
    uint64_t w = x->d[i + limbs] >> bits;
    if (bits && i + 1 < n) w |= (uint64_t)x->d[i + limbs + 1] << (32 - bits);
    r->d[i] = (uint32_t)w;
  }
  r->neg = x->neg;
  if (x->neg && lost) {  // the magnitude rounds up
    uint64_t carry = 1;
    for (uint32_t i = 0; i <= n && carry; i++) {
      carry += r->d[i];
      r->d[i] = (uint32_t)carry;
      carry >>= 32;
    }
  }
  return done(rv);
}

// A shift count: its magnitude, saturated, and its sign.
static uint64_t shift_count(jsval b, int *neg) {
  jsos_bigint *y = jsos_bigint_of(b);
  *neg = y->neg;
  if (y->len > 2) return ~0ull;
  return y->len == 0 ? 0 : y->len == 1 ? y->d[0] : ((uint64_t)y->d[1] << 32) | y->d[0];
}

jsval jsos_bigint_shl(jsval a, jsval b) {
  int neg;
  uint64_t k = shift_count(b, &neg);
  return neg ? shift_right(a, k) : shift_left(a, k);
}

jsval jsos_bigint_sar(jsval a, jsval b) {
  int neg;
  uint64_t k = shift_count(b, &neg);
  return neg ? shift_left(a, k) : shift_right(a, k);
}

// ---------------------------------------------------------------- comparison

int jsos_bigint_cmp(jsval a, jsval b) {
  jsos_bigint *x = jsos_bigint_of(a), *y = jsos_bigint_of(b);
  if (x->neg != y->neg) return x->neg ? -1 : 1;
  int c = mag_cmp(x->d, x->len, y->d, y->len);
  return x->neg ? -c : c;
}

int jsos_bigint_eq(jsval a, jsval b) { return a == b || jsos_bigint_cmp(a, b) == 0; }

// The integer d (finite, integral) as a BigInt.
static jsval from_integral(double d) {
  uint64_t bits;
  __builtin_memcpy(&bits, &d, 8);
  int neg = (int)(bits >> 63);
  int exp = (int)((bits >> 52) & 0x7FF);
  if (exp == 0) return small(0);  // ±0 (an integral subnormal is 0)
  uint64_t mant = (bits & ((1ull << 52) - 1)) | (1ull << 52);
  int e = exp - 1075;  // d = mant * 2^e
  jsval r = e >= 0 ? shift_left(jsos_bigint_from_uint64(mant), (uint64_t)e) : jsos_bigint_from_uint64(mant >> -e);
  if (neg && !jsos_bigint_is_zero(r)) jsos_bigint_of(r)->neg = 1;
  return r;
}

int jsos_bigint_cmp_number(jsval b, double d) {
  if (d != d) return 2;
  if (d == __builtin_inf()) return -1;
  if (d == -__builtin_inf()) return 1;
  double f = __builtin_floor(d);
  int c = jsos_bigint_cmp(b, from_integral(f));
  if (f == d) return c;
  return c <= 0 ? -1 : 1;  // b <= floor(d) < d, or b >= floor(d) + 1 > d
}

uint64_t jsos_bigint_hash(jsval v) {
  jsos_bigint *b = jsos_bigint_of(v);
  uint64_t h = 0xcbf29ce484222325ull ^ b->neg;
  for (uint32_t i = 0; i < b->len; i++) h = (h ^ b->d[i]) * 0x100000001b3ull;
  return h;
}

// ---------------------------------------------------------------- numbers

jsval jsos_bigint_from_number(double d) {
  if (d != d || d == __builtin_inf() || d == -__builtin_inf() || d != __builtin_trunc(d))
    jsos_throw_with("RangeError: The number ", js_from_double(d), " cannot be converted to a BigInt because it is not an integer");
  return from_integral(d);
}

double jsos_bigint_to_double(jsval v) {
  jsos_bigint *b = jsos_bigint_of(v);
  if (b->len <= 2) {
    uint64_t m = b->len == 0 ? 0 : b->len == 1 ? b->d[0] : ((uint64_t)b->d[1] << 32) | b->d[0];
    double d = (double)m;  // rounds to nearest, ties to even
    return b->neg ? -d : d;
  }
  uint64_t n = bit_length(b);
  if (n > 1024) return b->neg ? -__builtin_inf() : __builtin_inf();
  // The top 64 bits, and whether any below them are set.
  uint64_t shift = n - 64;
  uint32_t limb = (uint32_t)(shift / 32), bit = (uint32_t)(shift % 32);
  uint64_t top = 0;
  for (int i = 2; i >= 0; i--) {
    uint32_t idx = limb + (uint32_t)i;
    uint64_t w = idx < b->len ? b->d[idx] : 0;
    int pos = i * 32 - (int)bit;  // where limb idx's bit 0 lands in `top`
    if (pos >= 64) continue;
    top |= pos >= 0 ? w << pos : w >> -pos;
  }
  int sticky = bit && (b->d[limb] & ((1u << bit) - 1));
  for (uint32_t i = 0; i < limb && !sticky; i++) sticky = b->d[i] != 0;
  uint64_t mant = top >> 11, rest = top & 0x7FF;
  if (rest > 0x400 || (rest == 0x400 && (sticky || (mant & 1)))) mant++;
  int e = (int)(n - 1);  // the value is mant * 2^(e - 52)
  if (mant >> 53) mant >>= 1, e++;
  if (e > 1023) return b->neg ? -__builtin_inf() : __builtin_inf();
  uint64_t bits = ((uint64_t)b->neg << 63) | ((uint64_t)(e + 1023) << 52) | (mant & ((1ull << 52) - 1));
  double d;
  __builtin_memcpy(&d, &bits, 8);
  return d;
}

uint64_t jsos_bigint_low64(jsval v) {
  jsos_bigint *b = jsos_bigint_of(v);
  uint64_t m = b->len == 0 ? 0 : b->len == 1 ? b->d[0] : ((uint64_t)b->d[1] << 32) | b->d[0];
  return b->neg ? -m : m;
}

// ---------------------------------------------------------------- strings

static const char digit_chars[] = "0123456789abcdefghijklmnopqrstuvwxyz";

jsval jsos_bigint_to_string(jsval v, int radix) {
  jsos_bigint *b = jsos_bigint_of(v);
  if (!b->len) return jsos_string_latin1((const uint8_t *)"0", 1);
  // The largest power of the radix in a limb, and its digit count.
  uint32_t chunk = (uint32_t)radix, per = 1;
  while ((uint64_t)chunk * (uint32_t)radix <= 0xFFFFFFFFull) chunk *= (uint32_t)radix, per++;
  int lg = 31 - __builtin_clz((uint32_t)radix);
  uint64_t cap = (uint64_t)b->len * 32 / (uint64_t)lg + per + 2;
  uint8_t *out = (uint8_t *)scratch(cap / 4 + 1);
  uint32_t len = b->len;
  uint32_t *t = scratch(len);
  b = jsos_bigint_of(v);
  for (uint32_t i = 0; i < len; i++) t[i] = b->d[i];
  uint64_t pos = cap;
  while (len) {
    uint32_t r = mag_div_small(t, len, chunk);
    while (len && !t[len - 1]) len--;
    // A chunk below the top one has all its digits, leading zeros too.
    for (uint32_t i = 0; len ? i < per : r != 0; i++) {
      out[--pos] = (uint8_t)digit_chars[r % (uint32_t)radix];
      r /= (uint32_t)radix;
    }
  }
  if (jsos_bigint_of(v)->neg) out[--pos] = '-';
  return jsos_string_latin1(out + pos, (uint32_t)(cap - pos));
}

// StrWhiteSpaceChar: WhiteSpace and LineTerminator.
static int is_space(uint16_t u) {
  return u == 9 || u == 10 || u == 11 || u == 12 || u == 13 || u == 32 || u == 0xA0 || u == 0x1680 ||
         (u >= 0x2000 && u <= 0x200A) || u == 0x2028 || u == 0x2029 || u == 0x202F || u == 0x205F || u == 0x3000 ||
         u == 0xFEFF;
}

static int digit_value(uint16_t u) {
  if (u >= '0' && u <= '9') return u - '0';
  if (u >= 'a' && u <= 'z') return u - 'a' + 10;
  if (u >= 'A' && u <= 'Z') return u - 'A' + 10;
  return 99;
}

// The digits s[from..to) in `radix` (at least one), or JS_UNDEFINED.
static jsval parse_digits(jsval s, uint32_t from, uint32_t to, int radix, int neg) {
  if (from >= to) return JS_UNDEFINED;
  for (uint32_t i = from; i < to; i++)
    if (digit_value(jsos_string_at(s, i)) >= radix) return JS_UNDEFINED;
  int lg = 32 - __builtin_clz((uint32_t)radix);  // bits per digit, rounded up
  jsval rv;
  jsos_bigint *r = alloc((uint64_t)(to - from) * (uint64_t)lg / 32 + 2, &rv);
  uint32_t len = 0;
  uint32_t i = from;
  while (i < to) {
    // Up to a limb's worth of digits at a time: r = r * radix^k + chunk.
    uint64_t mul = 1, add = 0;
    while (i < to && mul * (uint64_t)radix <= 0xFFFFFFFFull) {
      add = add * (uint64_t)radix + (uint64_t)digit_value(jsos_string_at(s, i++));
      mul *= (uint64_t)radix;
    }
    uint64_t carry = add;
    for (uint32_t j = 0; j < len; j++) {
      carry += (uint64_t)r->d[j] * mul;
      r->d[j] = (uint32_t)carry;
      carry >>= 32;
    }
    if (carry) r->d[len++] = (uint32_t)carry;
  }
  r->len = len;
  r->neg = neg;
  return done(rv);
}

jsval jsos_string_to_bigint(jsval s) {
  uint32_t from = 0, to = jsos_string_length(s);
  while (from < to && is_space(jsos_string_at(s, from))) from++;
  while (to > from && is_space(jsos_string_at(s, to - 1))) to--;
  if (from == to) return small(0);
  if (to - from > 2 && jsos_string_at(s, from) == '0') {
    uint16_t p = jsos_string_at(s, from + 1) | 0x20;
    int radix = p == 'x' ? 16 : p == 'o' ? 8 : p == 'b' ? 2 : 0;
    if (radix) return parse_digits(s, from + 2, to, radix, 0);
  }
  int neg = 0;
  uint16_t c = jsos_string_at(s, from);
  if (c == '+' || c == '-') neg = c == '-', from++;
  return parse_digits(s, from, to, 10, neg);
}

jsval jsos_to_bigint(jsval v) {
  jsval p = jsos_to_primitive(v, JSOS_HINT_NUMBER);
  if (js_is_bigint(p)) return p;
  if (p == JS_TRUE) return small(1);
  if (p == JS_FALSE) return small(0);
  if (js_is_string(p)) {
    jsval b = jsos_string_to_bigint(p);
    if (b == JS_UNDEFINED) jsos_throw_with("SyntaxError: Cannot convert ", p, " to a BigInt");
    return b;
  }
  jsos_throw_with("TypeError: Cannot convert ", p, " to a BigInt");
}

// ---------------------------------------------------------------- the constructor

// BigInt(value): numbers must be integers; anything else is ToBigInt.
NATIVE(bigint_call, "BigInt", 1) {
  jsval p = jsos_to_primitive(ARG(0), JSOS_HINT_NUMBER);
  if (js_is_number(p)) return jsos_bigint_from_number(js_as_double(p));
  return jsos_to_bigint(p);
}

// ToIndex of asIntN's and asUintN's bit count.
static uint64_t bits_arg(jsval v) {
  double d = jsos_to_integer(v);
  if (d < 0 || d > 9007199254740991.0) jsos_throw_message("RangeError: Invalid value: not (convertible to) a safe integer");
  return (uint64_t)d;
}

// b modulo 2^bits, as unsigned (or, `as_signed`, the two's complement value).
static jsval as_n(uint64_t bits, jsval b, int as_signed) {
  if (!bits) return small(0);
  jsos_bigint *x = jsos_bigint_of(b);
  uint64_t have = bit_length(x);
  // Already in range: non-negative and shorter (than bits - 1, signed).
  if (!x->neg && have + (uint64_t)as_signed <= bits) return b;
  if (x->neg && as_signed && have < bits) return b;  // >= -2^(bits-1) when shorter
  if (bits > (uint64_t)MAX_LIMBS * 32) too_big();
  uint32_t n = (uint32_t)((bits + 31) / 32);
  uint32_t w = n > x->len ? n : x->len + 1;
  uint32_t *t = scratch(w);
  jsval rv;
  jsos_bigint *r = alloc(n, &rv);
  x = jsos_bigint_of(b);
  to_twos(x, t, w);
  for (uint32_t i = 0; i < n; i++) r->d[i] = t[i];
  uint32_t top_bits = (uint32_t)(bits - (uint64_t)(n - 1) * 32);  // 1..32
  if (top_bits < 32) r->d[n - 1] &= (1u << top_bits) - 1;
  if (as_signed && (r->d[n - 1] >> (top_bits - 1)) & 1) {
    // Negative: sign-extend to the full limbs, then read it back.
    if (top_bits < 32) r->d[n - 1] |= ~((1u << top_bits) - 1);
    return from_twos(rv, n);
  }
  return done(rv);
}

NATIVE(bigint_as_int_n, "asIntN", 2) {
  uint64_t bits = bits_arg(ARG(0));
  return as_n(bits, jsos_to_bigint(ARG(1)), 1);
}

NATIVE(bigint_as_uint_n, "asUintN", 2) {
  uint64_t bits = bits_arg(ARG(0));
  return as_n(bits, jsos_to_bigint(ARG(1)), 0);
}

// thisBigIntValue (no wrapper objects: `this` is the BigInt itself).
static jsval this_bigint(jsval self, const char *method) {
  if (js_is_bigint(self)) return self;
  static JSOS_AGENT char buf[128];
  size_t n = 0;
  const char *parts[] = {"TypeError: ", method, " requires that 'this' be a BigInt"};
  for (int p = 0; p < 3; p++)
    for (const char *s = parts[p]; *s && n < sizeof buf - 1; s++) buf[n++] = *s;
  buf[n] = 0;
  jsos_throw_message(buf);
}

NATIVE(bigint_to_string, "toString", 0) {
  jsval b = this_bigint(self, "BigInt.prototype.toString");
  double radix = ARG(0) == JS_UNDEFINED ? 10 : jsos_to_integer(ARG(0));
  if (radix < 2 || radix > 36) jsos_throw_message("RangeError: toString() radix must be between 2 and 36");
  return jsos_bigint_to_string(b, (int)radix);
}
NATIVE(bigint_to_locale_string, "toLocaleString", 0) {
  return jsos_bigint_to_string(this_bigint(self, "BigInt.prototype.toLocaleString"), 10);
}
NATIVE(bigint_value_of, "valueOf", 0) { return this_bigint(self, "BigInt.prototype.valueOf"); }

void jsos_bigint_init(void) {
  jsval proto = jsos_proto_bigint = jsos_object_new();
  jsval bigint = jsos_global_BigInt = jsos_make_constructor(&bigint_call_desc, proto);
  jsos_method(bigint, &bigint_as_int_n_desc);
  jsos_method(bigint, &bigint_as_uint_n_desc);
  jsos_method(proto, &bigint_to_string_desc);
  jsos_method(proto, &bigint_to_locale_string_desc);
  jsos_method(proto, &bigint_value_of_desc);
  jsos_to_string_tag(proto, "BigInt");
}
