// Integers, bits, floats, atomics: results that depend on every step.
#include "../sys.h"

static u64 seed = 88172645463325252ull;
static u64 next(void) {
  seed ^= seed << 13;
  seed ^= seed >> 7;
  seed ^= seed << 17;
  return seed;
}
static u64 mix(u64 h, u64 v) { return (h ^ v) * 0x100000001b3ull; }

static double root(double x) {
  __asm__("fsqrt.d %0, %0" : "+f"(x));
  return x;
}

int main(int argc, char **argv) {
  u64 h = 0xcbf29ce484222325ull;
  for (int i = 0; i < 20000; i++) {
    u64 a = next(), b = next() >> (a & 63);
    i64 x = (i64)a >> (b & 31), y = (i64)(b << 3) - 7;
    h = mix(h, a + b);
    h = mix(h, a * b);
    h = mix(h, (u64)((unsigned __int128)a * b >> 64));
    h = mix(h, (u64)((__int128)x * y >> 64));
    if (b) h = mix(h, a / b + a % b);
    if (y) h = mix(h, (u64)(x / y - x % y));
    if ((int)b) h = mix(h, (u64)(i64)((int)a / (int)(b | 1) + (int)a % (int)(b | 1)));
    h = mix(h, (u64)__builtin_popcountll(a) + (u64)__builtin_clzll(a | 1) * 64 + (u64)__builtin_ctzll(b | 1ull << 63));
    h = mix(h, __builtin_bswap64(a) ^ (a << (b & 63) | a >> (-b & 63)));
    h = mix(h, (x < y ? x : y) ^ (a > b ? a : b));
    h = mix(h, (u64)(i64)(int)((unsigned)a << (b & 31)) ^ (u64)(i64)((int)a >> (b & 31)));
    h = mix(h, (u64)(i64)(signed char)a + (u64)(i64)(short)b + (unsigned char)x + (unsigned short)y);
  }
  showx("integers", h);
  double d = 1, e = 0;
  float f = 1;
  for (int i = 1; i < 5000; i++) {
    d = d * 1.0000001 + 1.0 / i - d / (i + 3.5);
    e = __builtin_fma(e, 0.75, root(d * i + 1) - d);
    f = f * 0.999f + (float)i / 7.0f;
    if (d > 1e6 || d < -1e6) d = 1;
    e += (double)(i64)(d * 1000) + (double)(unsigned)i + (int)f;
  }
  union { double d; u64 u; float f; unsigned w; } u;
  u.d = d;
  showx("double", u.u);
  u.d = e;
  showx("sum", u.u);
  u.f = f;
  showx("float", u.w);
  u.d = __builtin_inf() - __builtin_inf();
  showx("nan", u.u);
  u64 cell = 5;
  __atomic_fetch_add(&cell, 10, __ATOMIC_SEQ_CST);
  u64 old = __atomic_exchange_n(&cell, 99, __ATOMIC_SEQ_CST);
  u64 want = 99;
  int swapped = __atomic_compare_exchange_n(&cell, &want, 7, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
  unsigned small = 0x80000000u;
  __atomic_fetch_or(&small, 3, __ATOMIC_SEQ_CST);
  show("atomics", (i64)(old * 1000 + cell * 10 + (u64)swapped));
  showx("small", __atomic_fetch_xor(&small, 1, __ATOMIC_SEQ_CST));
  // Code that writes code.
  unsigned *code = (unsigned *)sys(mmap, 0, 4096, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  for (unsigned k = 1; k <= 3; k++) {
    code[0] = 0x00000513 | (k * 11) << 20; // li a0, k * 11
    code[1] = 0x00008067;                  // ret
    __asm__ volatile("fence.i");
    show("wrote", ((i64(*)(void))code)());
  }
  return 0;
}
