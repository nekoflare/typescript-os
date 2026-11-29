// The few libc functions clang emits calls to even with -ffreestanding, and
// a heap (malloc/free). The mem* functions are written with `rep movsb/stosb`
// (fast with ERMS on x86-64-v3 CPUs), so the compiler can't turn their loops
// back into calls to themselves.
#include <stddef.h>
#include "../../runtime/src/platform.h"
#include "agent.h"
#include "libc.h"

#if !defined(__x86_64__)
#error "libc.c: memcpy, memset and memmove for this architecture (loops the compiler won't make calls of)"
#endif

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
