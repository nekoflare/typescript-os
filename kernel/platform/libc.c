// The few libc functions clang emits calls to even with -ffreestanding, and
// a heap (malloc/free). The mem* functions are assembly, so the compiler
// can't turn their loops back into calls to themselves: `rep movsb/stosb`
// on x86-64 (fast with ERMS on x86-64-v3 CPUs), 16 bytes a step on aarch64
// (unaligned is fine: the kernel's memory is Normal memory), 8 on
// loongarch64 (unaligned is fine there too: UAL, on cached memory).
#include <stddef.h>
#include "../../runtime/src/platform.h"
#include "agent.h"
#include "libc.h"

#if defined(__x86_64__)

void *memcpy(void *restrict dst, const void *restrict src, size_t n) {
  void *d = dst;
  __asm__ volatile("rep movsb" : "+D"(d), "+S"(src), "+c"(n) : : "memory");
  return dst;
}

void *memset(void *dst, int c, size_t n) {
  void *d = dst;
  __asm__ volatile("rep stosb" : "+D"(d), "+c"(n) : "a"(c) : "memory");
  return dst;
}

void *memmove(void *dst, const void *src, size_t n) {
  if ((char *)dst <= (const char *)src || (char *)dst >= (const char *)src + n) return memcpy(dst, src, n);
  // Overlapping with dst above src: copy backwards.
  char *d = (char *)dst + n - 1;
  const char *s = (const char *)src + n - 1;
  __asm__ volatile("std; rep movsb; cld" : "+D"(d), "+S"(s), "+c"(n) : : "memory");
  return dst;
}

#elif defined(__aarch64__)

// memcpy(x0 dst, x1 src, x2 n): 16 bytes at a time, then the rest by bytes.
// Forwards, so memmove takes it whenever dst is below src.
__asm__(
    ".text\n"
    ".globl memcpy\n"
    "memcpy:\n"
    "  mov x3, x0\n"
    "  cmp x2, #16\n"
    "  b.lo 2f\n"
    "1:\n"
    "  ldp x4, x5, [x1], #16\n"
    "  stp x4, x5, [x3], #16\n"
    "  sub x2, x2, #16\n"
    "  cmp x2, #16\n"
    "  b.hs 1b\n"
    "2:\n"
    "  cbz x2, 4f\n"
    "3:\n"
    "  ldrb w4, [x1], #1\n"
    "  strb w4, [x3], #1\n"
    "  subs x2, x2, #1\n"
    "  b.ne 3b\n"
    "4:\n"
    "  ret\n"
    // memset(x0 dst, w1 c, x2 n): the byte in all eight of a register.
    ".globl memset\n"
    "memset:\n"
    "  mov x3, x0\n"
    "  and x1, x1, #0xff\n"
    "  orr x1, x1, x1, lsl #8\n"
    "  orr x1, x1, x1, lsl #16\n"
    "  orr x1, x1, x1, lsl #32\n"
    "  cmp x2, #16\n"
    "  b.lo 2f\n"
    "1:\n"
    "  stp x1, x1, [x3], #16\n"
    "  sub x2, x2, #16\n"
    "  cmp x2, #16\n"
    "  b.hs 1b\n"
    "2:\n"
    "  cbz x2, 4f\n"
    "3:\n"
    "  strb w1, [x3], #1\n"
    "  subs x2, x2, #1\n"
    "  b.ne 3b\n"
    "4:\n"
    "  ret\n"
    // memmove(x0 dst, x1 src, x2 n): memcpy unless dst overlaps src from
    // above; then backwards, from the end.
    ".globl memmove\n"
    "memmove:\n"
    "  cmp x0, x1\n"
    "  b.ls memcpy\n"
    "  add x4, x1, x2\n"
    "  cmp x0, x4\n"
    "  b.hs memcpy\n"
    "  add x3, x0, x2\n"
    "  cmp x2, #16\n"
    "  b.lo 2f\n"
    "1:\n"
    "  ldp x5, x6, [x4, #-16]!\n"
    "  stp x5, x6, [x3, #-16]!\n"
    "  sub x2, x2, #16\n"
    "  cmp x2, #16\n"
    "  b.hs 1b\n"
    "2:\n"
    "  cbz x2, 4f\n"
    "3:\n"
    "  ldrb w5, [x4, #-1]!\n"
    "  strb w5, [x3, #-1]!\n"
    "  subs x2, x2, #1\n"
    "  b.ne 3b\n"
    "4:\n"
    "  ret\n");

#elif defined(__loongarch__)

__asm__(
    ".text\n"
    ".globl memcpy\n"
    "memcpy:\n"
    "  move $a3, $a0\n"
    "1:\n"
    "  sltui $t0, $a2, 8\n"
    "  bnez $t0, 2f\n"
    "  ld.d $t1, $a1, 0\n"
    "  st.d $t1, $a3, 0\n"
    "  addi.d $a1, $a1, 8\n"
    "  addi.d $a3, $a3, 8\n"
    "  addi.d $a2, $a2, -8\n"
    "  b 1b\n"
    "2:\n"
    "  beqz $a2, 3f\n"
    "  ld.bu $t1, $a1, 0\n"
    "  st.b $t1, $a3, 0\n"
    "  addi.d $a1, $a1, 1\n"
    "  addi.d $a3, $a3, 1\n"
    "  addi.d $a2, $a2, -1\n"
    "  b 2b\n"
    "3:\n"
    "  jr $ra\n"

    ".globl memset\n"
    "memset:\n"
    "  move $a3, $a0\n"
    "  andi $a1, $a1, 0xff\n"
    "  li.d $t2, 0x0101010101010101\n"
    "  mul.d $t1, $a1, $t2\n"
    "1:\n"
    "  sltui $t0, $a2, 8\n"
    "  bnez $t0, 2f\n"
    "  st.d $t1, $a3, 0\n"
    "  addi.d $a3, $a3, 8\n"
    "  addi.d $a2, $a2, -8\n"
    "  b 1b\n"
    "2:\n"
    "  beqz $a2, 3f\n"
    "  st.b $t1, $a3, 0\n"
    "  addi.d $a3, $a3, 1\n"
    "  addi.d $a2, $a2, -1\n"
    "  b 2b\n"
    "3:\n"
    "  jr $ra\n"

    // Forwards unless dst overlaps src's end; then backwards from the end.
    ".globl memmove\n"
    "memmove:\n"
    "  bgeu $a1, $a0, memcpy\n"
    "  add.d $t3, $a1, $a2\n"
    "  bgeu $a0, $t3, memcpy\n"
    "  add.d $a1, $a1, $a2\n"
    "  add.d $a3, $a0, $a2\n"
    "1:\n"
    "  sltui $t0, $a2, 8\n"
    "  bnez $t0, 2f\n"
    "  addi.d $a1, $a1, -8\n"
    "  addi.d $a3, $a3, -8\n"
    "  ld.d $t1, $a1, 0\n"
    "  st.d $t1, $a3, 0\n"
    "  addi.d $a2, $a2, -8\n"
    "  b 1b\n"
    "2:\n"
    "  beqz $a2, 3f\n"
    "  addi.d $a1, $a1, -1\n"
    "  addi.d $a3, $a3, -1\n"
    "  ld.bu $t1, $a1, 0\n"
    "  st.b $t1, $a3, 0\n"
    "  addi.d $a2, $a2, -1\n"
    "  b 2b\n"
    "3:\n"
    "  jr $ra\n");

#else
#error "libc.c: memcpy, memset and memmove for this architecture (loops the compiler won't make calls of)"
#endif

#if defined(__loongarch__)
// Rounding to an integer: LA64 has no instruction for it but LSX's (FRINT
// rounds as FCSR says), so LLVM calls these. On the bits: what's past the
// exponent's place is the fraction. |x| below 2^52 (2^23) for the rest, so
// x - t is exact.
typedef union {
  double d;
  uint64_t u;
} f64_bits;
typedef union {
  float f;
  uint32_t u;
} f32_bits;

double trunc(double x) {
  f64_bits v = {x};
  int e = (int)(v.u >> 52 & 0x7ff) - 1023;
  if (e >= 52) return x;  // integral, infinite or NaN
  if (e < 0) {
    v.u &= 1ull << 63;  // ±0
    return v.d;
  }
  v.u &= ~(0x000fffffffffffffull >> e);
  return v.d;
}
double floor(double x) {
  double t = trunc(x);
  return t > x ? t - 1 : t;
}
double ceil(double x) {
  double t = trunc(x);
  return t < x ? t + 1 : t;
}
static double sign_one(double x) {
  f64_bits v = {x};
  return v.u >> 63 ? -1.0 : 1.0;
}
// Halfway away from zero.
double round(double x) {
  double t = trunc(x), d = x - t;
  return d >= 0.5 || d <= -0.5 ? t + sign_one(x) : t;
}
// Halfway to even.
double roundeven(double x) {
  double t = trunc(x), d = x - t;
  if (d > 0.5 || d < -0.5) return t + sign_one(x);
  if ((d == 0.5 || d == -0.5) && ((int64_t)t & 1)) return t + sign_one(x);
  return t;
}
static float truncf_bits(float x) {
  f32_bits v = {x};
  int e = (int)(v.u >> 23 & 0xff) - 127;
  if (e >= 23) return x;
  if (e < 0) {
    v.u &= 1u << 31;
    return v.f;
  }
  v.u &= ~(0x007fffffu >> e);
  return v.f;
}
float truncf(float x) { return truncf_bits(x); }
float floorf(float x) {
  float t = truncf_bits(x);
  return t > x ? t - 1 : t;
}
float ceilf(float x) {
  float t = truncf_bits(x);
  return t < x ? t + 1 : t;
}
#endif

size_t strlen(const char *s) {
  size_t n = 0;
  while (s[n]) n++;
  return n;
}

int memcmp(const void *a, const void *b, size_t n) {
  const unsigned char *x = a, *y = b;
  for (size_t i = 0; i < n; i++) {
    if (x[i] != y[i]) return x[i] - y[i];
  }
  return 0;
}

// The heap, for C and C++ in the kernel (font.c's shaping, Yoga): power-of-two
// blocks from 16 bytes to 512 KiB on free lists,
// carved from 1 MiB pools; bigger ones straight from jsos_platform_alloc.
// A 16-byte header holds the block's size class, 0 for a direct one.
typedef struct {
  size_t bytes, cls;
} block;

#define POOL_BYTES (1u << 20)
#define MAX_CLASS 19
static void *free_blocks[MAX_CLASS + 1];
static unsigned char *pool;
static size_t pool_left;

static void *malloc_locked(size_t n);
static void free_locked(void *p);

// Interrupts off inside: on one CPU, no other agent runs meanwhile (agent.h).
void *malloc(size_t n) {
  uint64_t flags = jsos_irq_save();
  void *p = malloc_locked(n);
  jsos_irq_restore(flags);
  return p;
}

void free(void *p) {
  uint64_t flags = jsos_irq_save();
  free_locked(p);
  jsos_irq_restore(flags);
}

static void *malloc_locked(size_t n) {
  size_t need = n + sizeof(block);
  block *b;
  if (need > (1u << MAX_CLASS)) {
    size_t bytes = (need + 4095) & ~(size_t)4095;
    b = jsos_platform_alloc(bytes, 4096);
    if (!b) return 0;
    *b = (block){bytes, 0};
    return b + 1;
  }
  size_t cls = 4;
  while (((size_t)1 << cls) < need) cls++;
  if (free_blocks[cls]) {
    b = free_blocks[cls];
    free_blocks[cls] = *(void **)(b + 1);
  } else {
    size_t bytes = (size_t)1 << cls;
    if (pool_left < bytes) {
      pool = jsos_platform_alloc(POOL_BYTES, 4096);
      if (!pool) return 0;
      pool_left = POOL_BYTES;
    }
    b = (block *)pool;
    pool += bytes;
    pool_left -= bytes;
  }
  *b = (block){(size_t)1 << cls, cls};
  return b + 1;
}

static void free_locked(void *p) {
  if (!p) return;
  block *b = (block *)p - 1;
  if (b->cls == 0) {
    jsos_platform_free(b, b->bytes);
    return;
  }
  *(void **)p = free_blocks[b->cls];
  free_blocks[b->cls] = b;
}
