// Vectors: what compilers make of loops, and strings by hand, at every length and misalignment.
#include "../sys.h"

static unsigned char a[300], b[300];
static int ints[200];
static u64 longs[100];

static void *copy(void *d, const void *s, size_t n) {
  void *r = d;
  for (size_t vl; n; n -= vl) {
    __asm__ volatile("vsetvli %0, %1, e8, m1, ta, ma\n vle8.v v1, (%2)\n vse8.v v1, (%3)" : "=&r"(vl) : "r"(n), "r"(s), "r"(d) : "v1", "memory");
    s = (const char *)s + vl;
    d = (char *)d + vl;
  }
  return r;
}
static size_t vlen(const char *s) {
  const char *p = s;
  i64 at;
  do {
    size_t vl;
    __asm__ volatile("vsetvli %0, zero, e8, m1, ta, ma\n vle8ff.v v1, (%2)\n csrr %0, vl\n vmseq.vi v0, v1, 0\n vfirst.m %1, v0" : "=&r"(vl), "=&r"(at) : "r"(p) : "v0", "v1", "memory");
    if (at < 0) p += vl;
  } while (at < 0);
  return (size_t)(p + at - s);
}

int main(int argc, char **argv) {
  for (int i = 0; i < 300; i++) a[i] = (unsigned char)(i * 7 + 1);
  u64 h = 0;
  for (int n = 0; n < 70; n++)
    for (int off = 0; off < 9; off++) {
      for (int i = 0; i < 300; i++) b[i] = 0;
      copy(b + off, a + n % 5, (size_t)n);
      for (int i = 0; i < 300; i++) h = h * 31 + b[i];
    }
  showx("copies", h);
  // A string that ends at the end of what's mapped.
  char *page = (char *)sys(mmap, 0, 8192, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  sys(munmap, page + 4096, 4096);
  for (int i = 0; i < 4095; i++) page[i] = 'x';
  for (int n = 0; n < 40; n++) h += vlen(page + 4095 - n) * (u64)(n + 1);
  showx("strings", h);
  // Loops compilers vectorize.
  for (int i = 0; i < 200; i++) ints[i] = i * i - 5000;
  int sum = 0, most = -1000000000, odd = 0;
  for (int i = 0; i < 200; i++) {
    sum += ints[i] * 3;
    if (ints[i] > most) most = ints[i];
    odd += ints[i] & 1 ? i : -1;
  }
  show("sum", sum);
  show("most", most);
  show("odd", odd);
  for (int i = 0; i < 100; i++) longs[i] = (u64)i * 0x123456789abcdefull;
  u64 x = 0;
  for (int i = 0; i < 100; i++) x ^= longs[i] << (i & 7) | (longs[99 - i] > longs[i] ? 1 : 0);
  showx("longs", x);
  float f[33], g = 0;
  for (int i = 0; i < 33; i++) f[i] = (float)i * 0.5f;
  for (int i = 0; i < 33; i++) f[i] = f[i] * f[i] + 1;
  for (int i = 0; i < 33; i++) g += f[i];
  show("floats", (i64)(g * 16));
  short s[64], t[64];
  for (int i = 0; i < 64; i++) s[i] = (short)(i * 1500 - 30000);
  for (int i = 0; i < 64; i++) t[i] = s[i] > 100 ? s[i] >> 3 : (short)-s[i];
  i64 all = 0;
  for (int i = 0; i < 64; i++) all = all * 3 + t[i];
  showx("shorts", (u64)all);
  return 0;
}
