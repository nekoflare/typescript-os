// Garbage-collected heap: non-moving mark-sweep, conservative stack scanning.
// Freestanding (only the platform hooks in platform.h).
//
// Memory comes from the platform in 64 KiB blocks aligned to 64 KiB. Each
// block starts with a header holding its mark bitmap, so the block of a cell
// is `addr & ~0xFFFF`. A small block holds cells of one size class (16 B to
// 8 KiB, 32 classes); a bigger cell gets its own run of blocks (a "large"
// block holding one cell). A hash map from 64 KiB-aligned address to block
// tells the conservative scan whether an address is in the heap.
//
// Roots:
//  - the machine stack and the callee-saved registers, conservatively: any
//    word that is a NaN-boxed cell pointer, a raw address anywhere inside an
//    allocated cell, or the low 48 bits of either, keeps that cell alive
//    (LLVM may keep only an unboxed, interior or untagged pointer in a
//    register);
//  - the agent's thread-local block (tls.h), conservatively: the compiled
//    program's top-level bindings and inline caches and the runtime's own
//    per-agent variables (JSOS_AGENT) are all in it, among words that aren't
//    jsvals (LLVM may shrink a global it only ever sets to constants, to an
//    i1, say; C keeps counts and pointers outside the heap there). The
//    runtime's caches that only point at cells (object.c's lookups, the
//    intern table's `seen`) keep them alive at most until the sweep that
//    empties them;
//  - slots registered with jsos_gc_add_root.
// The intern table (jsstring.c) and the shape transitions (object.c) are
// weak: after marking, jsos_intern_sweep and jsos_shape_sweep drop what
// nothing else reached.
// Cells themselves are traced precisely. A value may also point to a static
// cell outside the heap (JSOS_CELL_STATIC, e.g. a string literal); marking
// skips those. A collection happens only inside
// jsos_gc_alloc (or an explicit jsos_gc_collect) and sweeps eagerly.
// Built with -DJSOS_GC_STRESS it collects every 61 allocations (or
// JSOS_GC_STRESS_EVERY) once the runtime is set up, and poisons
// freed cells, so that a reference the collector can't see faults.
#include "exception.h"
#include "gc.h"
#include "jsstring.h"
#include "object.h"
#include "platform.h"

#define BLOCK_SIZE ((size_t)64 * 1024)
#define BLOCK_MASK (~(uintptr_t)(BLOCK_SIZE - 1))
#define ATOM 16
#define MAX_SMALL 8192
#define NUM_CLASSES 32
#define LARGE NUM_CLASSES
#define MARK_WORDS (BLOCK_SIZE / ATOM / 64)
#define MIN_TRIGGER ((size_t)4 * 1024 * 1024)  // never collect below this
#define POOL_KEEP 16                           // empty blocks kept for reuse

typedef struct block {
  struct block *next;  // in its class list, the pool, or the large list
  size_t cell_size;    // for a large block: everything after the header
  size_t bytes;        // BLOCK_SIZE, or the whole run for a large block
  uint32_t cell_count; // 0 while the block sits in the pool
  uint32_t cls;        // size class, or LARGE
  uint64_t marks[MARK_WORDS];
} block;

#define DATA_OFFSET ((sizeof(block) + ATOM - 1) & ~(size_t)(ATOM - 1))

// A cell on a free list: kind is JSOS_CELL_FREE.
typedef struct free_cell {
  jsos_cell header;
  struct free_cell *next;
} free_cell;

static JSOS_AGENT uintptr_t stack_base;
static JSOS_AGENT uintptr_t roots_lo, roots_hi;  // the agent's TLS block
static uint32_t class_size[NUM_CLASSES];
static uint8_t class_of_atoms[MAX_SMALL / ATOM + 1];
static JSOS_AGENT block *class_blocks[NUM_CLASSES];
static JSOS_AGENT free_cell *free_lists[NUM_CLASSES];
static JSOS_AGENT block *large_blocks;
static JSOS_AGENT block *pool;
static JSOS_AGENT size_t pool_count;
static JSOS_AGENT uintptr_t heap_lo = UINTPTR_MAX, heap_hi;
static JSOS_AGENT size_t trigger = MIN_TRIGGER;
static JSOS_AGENT struct jsos_gc_stats stats;

// --- growable arrays of pointers (mark stack, registered roots) -----------

typedef struct {
  void **items;
  size_t len, cap;
} ptr_vec;

static void vec_push(ptr_vec *v, void *x) {
  if (v->len == v->cap) {
    size_t cap = v->cap ? v->cap * 2 : 4096 / sizeof(void *);
    void **items = jsos_platform_alloc(cap * sizeof(void *), 4096);
    if (!items) jsos_trap("out of memory (GC bookkeeping)");
    if (v->items) {
      __builtin_memcpy(items, v->items, v->len * sizeof(void *));
      jsos_platform_free(v->items, v->cap * sizeof(void *));
    }
    v->items = items;
    v->cap = cap;
  }
  v->items[v->len++] = x;
}

static JSOS_AGENT ptr_vec mark_stack, extra_roots;

// --- block map: 64 KiB-aligned address -> block ----------------------------
// Open addressing with linear probing; deleted entries become tombstones.

#define MAP_TOMB ((uintptr_t)1)
typedef struct {
  uintptr_t key;
  block *b;
} map_entry;
static JSOS_AGENT map_entry *map;
static JSOS_AGENT size_t map_cap, map_used, map_live;  // used counts tombstones

static size_t map_slot(uintptr_t key) {
  return (size_t)(((key >> 16) * 0x9E3779B97F4A7C15ull) >> 32) & (map_cap - 1);
}

static void map_put_raw(uintptr_t key, block *b) {
  size_t i = map_slot(key);
  while (map[i].key > MAP_TOMB) i = (i + 1) & (map_cap - 1);
  if (map[i].key == 0) map_used++;
  map[i].key = key;
  map[i].b = b;
  map_live++;
}

static void map_put(uintptr_t key, block *b) {
  if ((map_used + 1) * 2 > map_cap) {
    size_t cap = 512;
    while (cap < (map_live + 1) * 4) cap *= 2;
    map_entry *old = map;
    size_t old_cap = map_cap;
    map = jsos_platform_alloc(cap * sizeof(map_entry), 4096);
    if (!map) jsos_trap("out of memory (GC bookkeeping)");
    map_cap = cap;
    map_used = map_live = 0;
    for (size_t i = 0; i < old_cap; i++)
      if (old[i].key > MAP_TOMB) map_put_raw(old[i].key, old[i].b);
    if (old) jsos_platform_free(old, old_cap * sizeof(map_entry));
  }
  map_put_raw(key, b);
}

static block *map_get(uintptr_t key) {
  if (!map_cap) return 0;
  for (size_t i = map_slot(key); map[i].key; i = (i + 1) & (map_cap - 1))
    if (map[i].key == key) return map[i].b;
  return 0;
}

static void map_del(uintptr_t key) {
  for (size_t i = map_slot(key); map[i].key; i = (i + 1) & (map_cap - 1))
    if (map[i].key == key) {
      map[i].key = MAP_TOMB;
      map_live--;
      return;
    }
}

// --- blocks ------------------------------------------------------------------

static block *new_blocks(size_t bytes) {
  block *b = jsos_platform_alloc(bytes, BLOCK_SIZE);
  if (!b) return 0;
  b->bytes = bytes;
  uintptr_t lo = (uintptr_t)b, hi = lo + bytes;
  for (uintptr_t a = lo; a < hi; a += BLOCK_SIZE) map_put(a, b);
  if (lo < heap_lo) heap_lo = lo;
  if (hi > heap_hi) heap_hi = hi;
  stats.heap_bytes += bytes;
  return b;
}

static void free_blocks(block *b) {
  uintptr_t lo = (uintptr_t)b, hi = lo + b->bytes;
  for (uintptr_t a = lo; a < hi; a += BLOCK_SIZE) map_del(a);
  stats.heap_bytes -= b->bytes;
  jsos_platform_free(b, b->bytes);
}

static inline uintptr_t block_data(block *b) { return (uintptr_t)b + DATA_OFFSET; }
static inline block *block_of(void *cell) { return (block *)((uintptr_t)cell & BLOCK_MASK); }

// Format a small block for class `cls` and put all its cells on the free list.
static void format_block(block *b, uint32_t cls) {
  b->cls = cls;
  b->cell_size = class_size[cls];
  b->cell_count = (uint32_t)((BLOCK_SIZE - DATA_OFFSET) / b->cell_size);
  __builtin_memset(b->marks, 0, sizeof b->marks);
  // Push in reverse so allocation walks the block upwards.
  for (uint32_t i = b->cell_count; i-- > 0;) {
    free_cell *c = (free_cell *)(block_data(b) + i * b->cell_size);
    c->header.kind = JSOS_CELL_FREE;
    c->next = free_lists[cls];
    free_lists[cls] = c;
  }
  b->next = class_blocks[cls];
  class_blocks[cls] = b;
}

static void release_block(block *b) {
  if (pool_count < POOL_KEEP) {
    b->cell_count = 0;  // the conservative scan finds nothing here
    b->next = pool;
    pool = b;
    pool_count++;
  } else {
    free_blocks(b);
  }
}

// --- allocation ----------------------------------------------------------------

static void init_classes(void) {
  int n = 0;
  for (uint32_t s = ATOM; s <= 128; s += ATOM) class_size[n++] = s;
  for (uint32_t base = 128; base < MAX_SMALL; base *= 2)
    for (uint32_t k = 1; k <= 4; k++) class_size[n++] = base + base / 4 * k;
  uint32_t cls = 0;
  for (uint32_t a = 1; a <= MAX_SMALL / ATOM; a++) {
    while (class_size[cls] < a * ATOM) cls++;
    class_of_atoms[a] = (uint8_t)cls;
  }
}

void jsos_gc_init(void *base, void *tls_lo, void *tls_hi) {
  stack_base = (uintptr_t)base;
  roots_lo = (uintptr_t)tls_lo;
  roots_hi = (uintptr_t)tls_hi;
  // The block must be this agent's: these variables are in it.
  if ((uintptr_t)&stack_base < roots_lo || (uintptr_t)&stack_base >= roots_hi) jsos_trap("jsos_gc_init: not the current TLS block");
  init_classes();
}

static jsos_cell *alloc_small(uint32_t cls) {
  if (!free_lists[cls]) {
    block *b = pool;
    if (b) {
      pool = b->next;
      pool_count--;
    } else if (!(b = new_blocks(BLOCK_SIZE))) {
      return 0;
    }
    format_block(b, cls);
  }
  free_cell *c = free_lists[cls];
  free_lists[cls] = c->next;
  return &c->header;
}

static jsos_cell *alloc_large(size_t size) {
  size_t bytes = (DATA_OFFSET + size + BLOCK_SIZE - 1) & ~(BLOCK_SIZE - 1);
  if (bytes < size) return 0;  // overflow
  block *b = new_blocks(bytes);
  if (!b) return 0;
  b->cls = LARGE;
  b->cell_size = bytes - DATA_OFFSET;
  b->cell_count = 1;
  b->next = large_blocks;
  large_blocks = b;
  return (jsos_cell *)block_data(b);
}

static void sample(uint32_t kind, size_t size);

static size_t payload_bytes(uint32_t kind, uint32_t count) {
  switch (kind) {
  case JSOS_CELL_VALUES:
  case JSOS_CELL_OBJECT:
  case JSOS_CELL_SYMBOL: return (size_t)count * sizeof(jsval);
  case JSOS_CELL_STR16: return (size_t)count * 2;
  default: return count;
  }
}

jsos_cell *jsos_gc_alloc(uint32_t kind, uint32_t count) {
  if (!stack_base) jsos_trap("jsos_gc_alloc before jsos_gc_init");
  size_t size = (sizeof(jsos_cell) + payload_bytes(kind, count) + ATOM - 1) & ~(size_t)(ATOM - 1);
#ifdef JSOS_GC_STRESS
  // Testing the collector's users: collect often (-DJSOS_GC_STRESS), once
  // the runtime is set up (builtins.c).
  extern JSOS_AGENT int jsos_gc_stress;
  static JSOS_AGENT unsigned stress;
#ifndef JSOS_GC_STRESS_EVERY
#define JSOS_GC_STRESS_EVERY 61
#endif
  if (jsos_gc_stress && ++stress % JSOS_GC_STRESS_EVERY == 0) jsos_gc_collect();
#endif
  if (stats.in_use_bytes + size > trigger) jsos_gc_collect();

  jsos_cell *c;
  size_t cell_size;
  if (size <= MAX_SMALL) {
    uint32_t cls = class_of_atoms[size / ATOM];
    c = alloc_small(cls);
    if (!c) {
      jsos_gc_collect();
      c = alloc_small(cls);
    }
    cell_size = class_size[cls];
  } else {
    c = alloc_large(size);
    if (!c) {
      jsos_gc_collect();
      c = alloc_large(size);
    }
    cell_size = c ? block_of(c)->cell_size : 0;
  }
  if (!c) jsos_trap("out of memory");
  stats.in_use_bytes += cell_size;
  if (__builtin_expect(jsos_gc_sample != 0, 0)) sample(kind, cell_size);

  // Values start out undefined, everything else zero: each byte written once.
  size_t filled = sizeof(jsos_cell);
  if (jsos_cell_traced(kind)) {
    jsval *v = jsos_cell_values(c);
    for (uint32_t i = 0; i < count; i++) v[i] = JS_UNDEFINED;
    filled += (size_t)count * sizeof(jsval);
  }
  __builtin_memset((uint8_t *)c + filled, 0, size - filled);
  c->kind = (uint16_t)kind;
  c->flags = 0;
  c->count = count;
  return c;
}

JSOS_AGENT void (*jsos_gc_sample)(uint32_t kind, size_t size, size_t marks);
JSOS_AGENT size_t jsos_gc_sample_bytes;
static JSOS_AGENT size_t sample_used;  // bytes since the last mark

static void sample(uint32_t kind, size_t size) {
  sample_used += size;
  if (sample_used < jsos_gc_sample_bytes) return;
  size_t marks = sample_used / jsos_gc_sample_bytes;
  sample_used -= marks * jsos_gc_sample_bytes;
  jsos_gc_sample(kind, size, marks);
}

void jsos_gc_add_root(jsval *slot) { vec_push(&extra_roots, slot); }

void jsos_gc_stats(struct jsos_gc_stats *out) { *out = stats; }

// --- marking ---------------------------------------------------------------------

static inline size_t cell_index(block *b, jsos_cell *c) {
  return ((uintptr_t)c - block_data(b)) / b->cell_size;
}

static void mark_cell(jsos_cell *c) {
  if (c->flags & JSOS_CELL_STATIC) return;
  block *b = block_of(c);
  size_t i = cell_index(b, c);
  uint64_t bit = 1ull << (i & 63);
  if (b->marks[i >> 6] & bit) return;
  b->marks[i >> 6] |= bit;
  if (jsos_cell_traced(c->kind) || c->kind == JSOS_CELL_FRAME) vec_push(&mark_stack, c);
}

int jsos_gc_marked(jsos_cell *c) {
  if (c->flags & JSOS_CELL_STATIC) return 1;
  block *b = block_of(c);
  size_t i = cell_index(b, c);
  return (b->marks[i >> 6] >> (i & 63)) & 1;
}

static inline void mark_value(jsval v) {
  if (js_is_cell(v)) mark_cell(js_as_cell(v));
}

// The allocated cell containing address `a`, if any.
static jsos_cell *find_cell(uintptr_t a) {
  if (a < heap_lo || a >= heap_hi) return 0;
  block *b = map_get(a & BLOCK_MASK);
  if (!b || a < block_data(b)) return 0;
  size_t i = (a - block_data(b)) / b->cell_size;
  if (i >= b->cell_count) return 0;
  jsos_cell *c = (jsos_cell *)(block_data(b) + i * b->cell_size);
  return c->kind == JSOS_CELL_FREE ? 0 : c;
}

// A word may be a cell's address (or inside it), a NaN-boxed cell, or just
// the low 48 bits of either: compilers split boxing up, keeping the bare
// address bits across a call and putting the tag back after (clang does this
// with js_from_cell), so the top 16 bits are ignored and the rest
// sign-extended, as js_as_cell does.
static void mark_conservative(uintptr_t w) {
  jsos_cell *c = find_cell(w);
  if (!c) c = find_cell((uintptr_t)((int64_t)(w << 16) >> 16));
  if (c) mark_cell(c);
}

static void scan_range(uintptr_t lo, uintptr_t hi);

static void drain(void) {
  while (mark_stack.len) {
    jsos_cell *c = mark_stack.items[--mark_stack.len];
    if (c->kind == JSOS_CELL_FRAME) {
      uintptr_t lo = (uintptr_t)jsos_cell_bytes(c);
      scan_range(lo, lo + c->count);
      continue;
    }
    jsval *v = jsos_cell_values(c);
    for (uint32_t i = 0; i < c->count; i++) mark_value(v[i]);
  }
}

// Conservatively scan the whole aligned words in [lo, hi).
static void scan_range(uintptr_t lo, uintptr_t hi) {
  for (uintptr_t p = (lo + 7) & ~(uintptr_t)7; p + 8 <= hi; p += 8) mark_conservative(*(uintptr_t *)p);
}

// --- sweeping --------------------------------------------------------------------

static size_t sweep_small_block(block *b, free_cell **list) {
  free_cell *head = 0, *tail = 0;
  size_t live = 0;
  for (uint32_t i = b->cell_count; i-- > 0;) {
    free_cell *c = (free_cell *)(block_data(b) + i * b->cell_size);
    if (b->marks[i >> 6] & (1ull << (i & 63))) {
      live += b->cell_size;
      continue;
    }
#ifdef JSOS_GC_STRESS
    // Poison: a dangling reference reads non-canonical "pointers" and faults.
    for (size_t w = sizeof(free_cell) / 8; w < b->cell_size / 8; w++) ((uint64_t *)c)[w] = 0xA5A5A5A5A5A5A5A5ull;
#endif
    c->header.kind = JSOS_CELL_FREE;
    c->next = head;
    head = c;
    if (!tail) tail = c;
  }
  __builtin_memset(b->marks, 0, sizeof b->marks);
  if (live && head) {
    tail->next = *list;
    *list = head;
  }
  return live;
}

static void sweep(void) {
  size_t live = 0;
  for (uint32_t cls = 0; cls < NUM_CLASSES; cls++) {
    free_lists[cls] = 0;
    block **link = &class_blocks[cls];
    for (block *b; (b = *link);) {
      size_t n = sweep_small_block(b, &free_lists[cls]);
      if (n) {
        live += n;
        link = &b->next;
      } else {
        *link = b->next;
        release_block(b);
      }
    }
  }
  block **link = &large_blocks;
  for (block *b; (b = *link);) {
    if (b->marks[0] & 1) {
      b->marks[0] = 0;
      live += b->cell_size;
      link = &b->next;
    } else {
      *link = b->next;
      free_blocks(b);
    }
  }
  stats.live_bytes = stats.in_use_bytes = live;
  if (live > stats.peak_live_bytes) stats.peak_live_bytes = live;
}

// --- collection ------------------------------------------------------------------

__attribute__((noinline)) static void collect_from(uintptr_t *stack_lo) {
  double t0 = jsos_platform_time_ms();
  scan_range((uintptr_t)stack_lo, stack_base);
  scan_range(roots_lo, roots_hi);
  for (size_t i = 0; i < extra_roots.len; i++) mark_value(*(jsval *)extra_roots.items[i]);
  drain();
  jsos_intern_sweep();  // the intern table is weak: before its strings go
  jsos_shape_sweep();   // so are shape transitions
  jsos_shared_sweep();  // and SharedArrayBuffers' references
  double t1 = jsos_platform_time_ms();
  sweep();
  double t2 = jsos_platform_time_ms();
  stats.collections++;
  stats.sweep_ms += t2 - t1;
  if (t2 - t1 > stats.max_sweep_ms) stats.max_sweep_ms = t2 - t1;
  stats.pause_ms += stats.last_pause_ms = t2 - t0;
  if (stats.last_pause_ms > stats.max_pause_ms) stats.max_pause_ms = stats.last_pause_ms;
  trigger = stats.live_bytes * 2 > MIN_TRIGGER ? stats.live_bytes * 2 : MIN_TRIGGER;
}

void jsos_gc_collect(void) {
  // Callers may hold heap pointers in callee-saved registers: store them in
  // this frame, which collect_from scans along with every frame above it.
  // (Caller-saved registers were already spilled by the callers themselves.)
  // jsos_setjmp saves exactly those (exception.c, per architecture).
  jsos_handler regs;
  jsos_setjmp(&regs);
  collect_from((uintptr_t *)&regs);
}

// An agent that's done: everything it got from the platform goes back.
// Nothing outside the agent points into its heap.
void jsos_gc_teardown(void) {
  for (uint32_t cls = 0; cls < NUM_CLASSES; cls++) {
    for (block *b = class_blocks[cls], *next; b; b = next) {
      next = b->next;
      jsos_platform_free(b, b->bytes);
    }
    class_blocks[cls] = 0;
    free_lists[cls] = 0;
  }
  for (block *b = large_blocks, *next; b; b = next) {
    next = b->next;
    jsos_platform_free(b, b->bytes);
  }
  for (block *b = pool, *next; b; b = next) {
    next = b->next;
    jsos_platform_free(b, b->bytes);
  }
  large_blocks = pool = 0;
  if (map) jsos_platform_free(map, map_cap * sizeof(map_entry));
  map = 0;
  map_cap = map_used = map_live = 0;
  ptr_vec *vecs[] = {&mark_stack, &extra_roots};
  for (int i = 0; i < 2; i++) {
    if (vecs[i]->items) jsos_platform_free(vecs[i]->items, vecs[i]->cap * sizeof(void *));
    *vecs[i] = (ptr_vec){0};
  }
  stack_base = 0;
}

jsval jsos_intrinsic_gc(void) {
  jsos_gc_collect();
  return JS_UNDEFINED;
}
