// What compilers make of ordinary C, by its name: each prints what it came to.
#include <math.h>
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint64_t seed = 88172645463325252ull;
static uint64_t next(void) { seed ^= seed << 13; seed ^= seed >> 7; return seed ^= seed << 17; }

static void sieve(int n) {
  char *s = calloc(n + 1, 1);
  int count = 0;
  for (int i = 2; i <= n; i++) {
    if (s[i]) continue;
    count++;
    for (long k = (long)i * i; k <= n; k += i) s[k] = 1;
  }
  printf("%d primes\n", count);
  free(s);
}
static uint32_t rotate(uint32_t x, int n) { return x >> n | x << (32 - n); }
static void sha(int n) {
  static uint32_t k[64];
  uint32_t h[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19}, w[64];
  for (int i = 0; i < 64; i++) k[i] = (uint32_t)(fabs(sin(i + 1)) * 4294967296.0);
  for (int r = 0; r < n; r++) {
    for (int i = 0; i < 16; i++) w[i] = r * 16 + i;
    for (int i = 16; i < 64; i++)
      w[i] = w[i - 16] + w[i - 7] + (rotate(w[i - 15], 7) ^ rotate(w[i - 15], 18) ^ w[i - 15] >> 3) + (rotate(w[i - 2], 17) ^ rotate(w[i - 2], 19) ^ w[i - 2] >> 10);
    uint32_t v[8];
    memcpy(v, h, 32);
    for (int i = 0; i < 64; i++) {
      uint32_t a = v[7] + (rotate(v[4], 6) ^ rotate(v[4], 11) ^ rotate(v[4], 25)) + ((v[4] & v[5]) ^ (~v[4] & v[6])) + k[i] + w[i];
      uint32_t b = (rotate(v[0], 2) ^ rotate(v[0], 13) ^ rotate(v[0], 22)) + ((v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]));
      memmove(v + 1, v, 28);
      v[4] += a;
      v[0] = a + b;
    }
    for (int i = 0; i < 8; i++) h[i] += v[i];
  }
  printf("%08x%08x%08x%08x\n", h[0], h[1], h[2], h[3]);
}
static void bodies(int n) {
  double p[5][3] = {{0, 0, 0}, {4.8, -1.1, -.1}, {8.3, 4.1, -.4}, {12.8, -15.1, -.2}, {15.3, -25.9, .1}}, v[5][3] = {{0}}, m[5] = {39.4, .03, .01, .001, .002};
  for (int i = 1; i < 5; i++) v[i][1] = sqrt(m[0] / fabs(p[i][0]));
  for (int s = 0; s < n; s++) {
    for (int i = 0; i < 5; i++)
      for (int j = i + 1; j < 5; j++) {
        double d[3], q = 0;
        for (int k = 0; k < 3; k++) d[k] = p[i][k] - p[j][k], q += d[k] * d[k];
        double g = .001 / (q * sqrt(q));
        for (int k = 0; k < 3; k++) v[i][k] -= d[k] * m[j] * g, v[j][k] += d[k] * m[i] * g;
      }
    for (int i = 0; i < 5; i++) for (int k = 0; k < 3; k++) p[i][k] += .001 * v[i][k];
  }
  printf("%.15g %.15g %.15g\n", p[0][0], p[1][1], p[4][2]);
}
static int order(const void *a, const void *b) { uint64_t x = *(uint64_t *)a, y = *(uint64_t *)b; return (x > y) - (x < y); }
static void sort(int n) {
  uint64_t *a = malloc(8 * n), sum = 0;
  for (int i = 0; i < n; i++) a[i] = next();
  qsort(a, n, 8, order);
  for (int i = 0; i < n; i++) sum = sum * 31 + (a[i] ^ i);
  printf("%016lx %d\n", sum, a[0] < a[n / 2]);
  free(a);
}
static void words(int n) {
  static struct entry { char *word; int count; } table[4096];
  char w[32];
  long total = 0;
  for (int i = 0; i < n; i++) {
    snprintf(w, sizeof w, "w%ld-%s", (long)(next() % 1500), i & 1 ? "odd" : "even");
    unsigned h = 5381;
    for (char *p = w; *p; p++) h = h * 33 ^ (unsigned char)*p;
    while (table[h &= 4095].word && strcmp(table[h].word, w)) h++;
    if (!table[h].word) table[h].word = strdup(w);
    table[h].count++;
  }
  for (int i = 0; i < 4096; i++) if (table[i].word) total += strlen(table[i].word) * table[i].count + atoi(table[i].word + 1);
  printf("%ld\n", total);
}
static int fib(int n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }
static void calls(int n) { printf("%d\n", fib(n)); }
static void machine(int n) {
  // (A jump table, as interpreters have.)
  static const unsigned char code[] = {0, 1, 2, 3, 4, 5, 6, 1, 2, 7};
  uint64_t a = 1, b = 2, c = 0;
  for (int i = 0, pc = 0; i < n; i++) {
    switch (code[pc++]) {
      case 0: a += b; break;
      case 1: b ^= a << 3; break;
      case 2: c += a & 0xffff; break;
      case 3: a = a * 6364136223846793005ull + 1; break;
      case 4: b -= c; break;
      case 5: c = c >> 1 | c << 63; break;
      case 6: a ^= b >> 17; break;
      case 7: pc = 0;
    }
  }
  printf("%lx %lx %lx\n", a, b, c);
}
static jmp_buf there;
static __thread int local = 5;
static void deep(int n) { if (n == 0) longjmp(there, 42); deep(n - 1); local++; }
static void odds(int n) {
  for (int i = 0; i < n; i++) {
    double x = (double)(int64_t)next() / 1e15;
    int64_t q = (int64_t)next();
    uint64_t d = next() >> (next() & 63) | 1;
    __int128 w = (__int128)q * (int64_t)d;
    printf("%.17g %g %a %lld %llu %d %.6Lf\n", x, sqrt(fabs(x)), sin(x) * exp(-fabs(x) / 1e4), (long long)(q / (int64_t)d), (unsigned long long)((uint64_t)q % d), __builtin_popcountll(q) + __builtin_ctzll(d) + __builtin_clzll(d), (long double)x / 3);
    printf("%016llx%016llx %f %u\n", (unsigned long long)(w >> 64), (unsigned long long)w, strtod("-12.375e2", 0) + (float)x, (unsigned)(uint64_t)fabs(x * 1000));
  }
  printf("%d %d\n", setjmp(there) ? 1 : (deep(50), 0), local);
  char *big = malloc(300000), *copy = malloc(300100);
  for (int i = 0; i < 300000; i++) big[i] = next();
  uint64_t sum = 0;
  for (int i = 0; i < 300; i++) { int l = next() % 5000, f = next() % 9000, t = next() % 99; memcpy(copy + t, big + f, l); memmove(copy + t + 7, copy + t, l); sum = sum * 31 + (memchr(copy, 0, 9000) != 0) + copy[t + l / 2]; }
  printf("%lx\n", sum);
}

int main(int argc, char **argv) {
  static const struct { const char *name; void (*f)(int); int few, many; } all[] = {
      {"sieve", sieve, 200000, 20000000}, {"sha", sha, 2000, 400000}, {"bodies", bodies, 3000, 1000000}, {"sort", sort, 20000, 1000000},
      {"words", words, 5000, 1000000},    {"calls", calls, 20, 37},   {"machine", machine, 200000, 200000000}, {"odds", odds, 300, 20000}};
  int many = argc > 2;
  for (unsigned i = 0; i < sizeof all / sizeof *all; i++)
    if (argc < 2 || !strcmp(argv[1], all[i].name)) all[i].f(many ? all[i].many : all[i].few);
  return 7;
}
