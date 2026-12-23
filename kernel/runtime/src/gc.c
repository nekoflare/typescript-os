// Garbage-collected heap: non-moving mark-sweep, generational by sticky
// mark bits, conservative stack scanning. Freestanding (only the platform
// hooks in platform.h).
//
// Memory comes from the platform in 64 KiB blocks aligned to 64 KiB. Each
// block starts with a header holding its mark bitmap, so the block of a cell
// is `addr & ~0xFFFF`. A small block holds cells of one size class (16 B to
// 8 KiB, 32 classes) and keeps its own free list; a bigger cell gets its own
// run of blocks (a "large" block holding one cell). A hash map from 64
// KiB-aligned address to block tells the conservative scan whether an
// address is in the heap.
//
// Generations: mark bits stay set after a collection, so a marked cell is an
// old one, and a cell allocated since the last collection (always from a
// free, unmarked one) is young. A minor collection marks from the roots as
// a full one does, but stops at old cells; besides the roots it traces the
// old cells that a young one may have been stored into since: the
// remembered set, which the write barrier fills (gc.h, jsos_gc_barrier:
// the collector sets JSOS_CELL_OLD on each traced cell it traces, and the
// first store of a cell into it after that remembers it), and every old
// coroutine frame, which compiled code writes without a barrier. Only
// blocks allocated from since the last collection can hold young cells, so
// a minor collection sweeps only those. A full collection clears the mark
// bits first, and sweeps everything. jsos_gc_alloc collects when NURSERY
// bytes were allocated since the last collection: a full collection when
// what's old has doubled since the last full one, else a minor.
//
// Roots:
//  - the machine stack and the callee-saved registers, conservatively: any
//    word that is a NaN-boxed cell pointer, a raw address anywhere inside an
//    allocated cell, or the low 48 bits of either, keeps that cell alive
//    (the C compiler may keep only an unboxed, interior or untagged pointer in a
//    register);
//  - the agent's thread-local block (tls.h), conservatively: the compiled
//    program's top-level bindings and inline caches and the runtime's own
//    per-agent variables (JSOS_AGENT) are all in it, among words that aren't
//    jsvals (the C compiler may shrink a global it only ever sets to constants, to an
//    i1, say; C keeps counts and pointers outside the heap there). The
//    runtime's caches that only point at cells (object.c's lookups, the
//    intern table's `seen`) keep them alive at most until the sweep that
//    empties them. The inline caches are most of the block (a kernel has
//    over a hundred thousand), and only the runtime writes them, so where
//    the linker puts them together (kernel/sections.ld: __jsos_ics_start
//    and __jsos_ics_end) a minor collection scans only the 64-byte cards of
//    them written since the last collection (jsos_gc_cache_written);
//  - slots registered with jsos_gc_add_root, and ranges with
//    jsos_gc_add_range (libraries' thread-local variables), scanned whole;
//    libraries' inline caches (jsos_gc_add_caches) by their cards, too.
// The intern table (jsstring.c) and the shape transitions (object.c) are
// weak: after marking, jsos_intern_sweep and jsos_shape_sweep drop what
// nothing else reached (in a minor collection, what's old counts as reached).
// Cells themselves are traced precisely. A value may also point to a static
// cell outside the heap (JSOS_CELL_STATIC, e.g. a string literal); marking
// skips those. A collection happens only inside
// jsos_gc_alloc (or an explicit jsos_gc_collect), and sweeps right away.
// Built with -DJSOS_GC_STRESS it collects every 61 allocations (or
// JSOS_GC_STRESS_EVERY), a full collection every eighth time, once the
// runtime is set up, and poisons freed cells, so that a reference the
// collector can't see faults. With -DJSOS_GC_VERIFY each minor collection
// first checks that no old cell outside the remembered set holds a young
// one: a store that missed its barrier traps there.
#include "exception.h"
#include "gc.h"
#include "jsstring.h"
#include "object.h"
#include "platform.h"

// The platform's may do better than a trap (platform.h).
__attribute__((weak)) _Noreturn void jsos_out_of_memory(const char *what) { jsos_trap(what); }

#define BLOCK_SIZE ((size_t)64 * 1024)
#define BLOCK_MASK (~(uintptr_t)(BLOCK_SIZE - 1))
#define ATOM 16
#define MAX_SMALL 8192
#define NUM_CLASSES 32
#define LARGE NUM_CLASSES
#define MARK_WORDS (BLOCK_SIZE / ATOM / 64)
#define NURSERY ((size_t)4 * 1024 * 1024)   // allocated between collections
#define MIN_FULL ((size_t)8 * 1024 * 1024)  // old bytes below which no full collection
#define POOL_KEEP 16                        // empty blocks kept for reuse

// A cell on a free list: kind is JSOS_CELL_FREE.
typedef struct free_cell {
  jsos_cell header;
  struct free_cell *next;
} free_cell;

typedef struct block {
  struct block *next;   // in its class list, the pool, or the large list
  struct block *avail;  // in its class's list of blocks with free cells
  free_cell *free;      // its free cells (not while it's the one allocated from)
  size_t cell_size;     // for a large block: everything after the header
  size_t bytes;         // BLOCK_SIZE, or the whole run for a large block
  size_t live;          // bytes in its marked cells, as of its last sweep
  uint32_t cell_count;  // 0 while the block sits in the pool
  uint32_t cls;         // size class, or LARGE
  uint32_t touched;     // allocated from since the last collection
  uint32_t unswept;     // its unmarked cells are dead but not yet freed (sweep_lazily)
  uint64_t marks[MARK_WORDS];
} block;

#define DATA_OFFSET ((sizeof(block) + ATOM - 1) & ~(size_t)(ATOM - 1))

static JSOS_AGENT uintptr_t stack_base;
static JSOS_AGENT uintptr_t roots_lo, roots_hi;  // the agent's TLS block
// The inline caches in it, if the linker put them together (else ics_lo ==
// ics_hi), and a byte per 64-byte card from cards_lo to ics_hi: written since
// the last collection. Those cards are also listed in dirty_cards. Libraries'
// caches (cache_ranges) are below the block's, and cards_lo with them.
#define CARD_SHIFT 6
static JSOS_AGENT uintptr_t ics_lo, ics_hi, cards_lo;
static JSOS_AGENT uint8_t *cards;
static JSOS_AGENT size_t cards_bytes;
static uint32_t class_size[NUM_CLASSES];
static uint8_t class_of_atoms[MAX_SMALL / ATOM + 1];
static JSOS_AGENT block *class_blocks[NUM_CLASSES];
// Allocation: from free_lists[cls], the rest of current[cls]'s free cells;
// then from the next of avail[cls].
static JSOS_AGENT free_cell *free_lists[NUM_CLASSES];
static JSOS_AGENT block *current[NUM_CLASSES];
static JSOS_AGENT block *avail[NUM_CLASSES];
static JSOS_AGENT block *large_blocks;
static JSOS_AGENT block *pool;
static JSOS_AGENT size_t pool_count;
static JSOS_AGENT uintptr_t heap_lo = UINTPTR_MAX, heap_hi;
static JSOS_AGENT size_t young_bytes;              // allocated since the last collection
static JSOS_AGENT size_t full_trigger = MIN_FULL;  // live bytes that make the next one full
static JSOS_AGENT struct jsos_gc_stats stats;

// --- growable arrays of pointers (mark stack, roots, remembered set) -------

typedef struct {
  void **items;
  size_t len, cap;
} ptr_vec;

// An agent may be ended at any interrupt, and what it has is freed then
// (jsos_gc_teardown): the variables say what that is at every moment. So one
// that's replaced is 0 while its size changes, and is freed when nothing
// says it's there any more; the stores have to stay in that order.
#define IN_ORDER() __asm__ volatile("" ::: "memory")

static void vec_push(ptr_vec *v, void *x) {
  if (v->len == v->cap) {
    size_t cap = v->cap ? v->cap * 2 : 4096 / sizeof(void *);
    void **items = jsos_platform_alloc(cap * sizeof(void *), 4096);
    if (!items) jsos_out_of_memory("out of memory (GC bookkeeping)");
    void **old = v->items;
    size_t old_cap = v->cap;
    if (old) __builtin_memcpy(items, old, v->len * sizeof(void *));
    v->items = 0;
    IN_ORDER();
    v->cap = cap;
    IN_ORDER();
    v->items = items;
    IN_ORDER();
    if (old) jsos_platform_free(old, old_cap * sizeof(void *));
  }
  v->items[v->len++] = x;
}

static JSOS_AGENT ptr_vec mark_stack, extra_roots;
static JSOS_AGENT ptr_vec root_ranges;  // lo, hi, lo, hi, ...
static JSOS_AGENT ptr_vec cache_ranges;  // likewise: libraries' inline caches
// Old cells stored into since the last collection (JSOS_CELL_OLD cleared).
static JSOS_AGENT ptr_vec remembered;
// Every coroutine frame there is: minor collections rescan the old ones.
static JSOS_AGENT ptr_vec frames;
// Cards of the inline caches written since the last collection (indices).
static JSOS_AGENT ptr_vec dirty_cards;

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
    map_entry *all = jsos_platform_alloc(cap * sizeof(map_entry), 4096);
    if (!all) jsos_out_of_memory("out of memory (GC bookkeeping)");
    map = 0;
    IN_ORDER();
    map_cap = cap;
    map_used = map_live = 0;
    IN_ORDER();
    map = all;
    IN_ORDER();
    for (size_t i = 0; i < old_cap; i++)
      if (old[i].key > MAP_TOMB) map_put_raw(old[i].key, old[i].b);
    IN_ORDER();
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

// Format a small block for class `cls` with all its cells free.
static void format_block(block *b, uint32_t cls) {
  b->cls = cls;
  b->cell_size = class_size[cls];
  b->cell_count = (uint32_t)((BLOCK_SIZE - DATA_OFFSET) / b->cell_size);
  b->live = 0;
  b->unswept = 0;
  __builtin_memset(b->marks, 0, sizeof b->marks);
  // Linked in reverse so allocation walks the block upwards.
  free_cell *head = 0;
  for (uint32_t i = b->cell_count; i-- > 0;) {
    free_cell *c = (free_cell *)(block_data(b) + i * b->cell_size);
    c->header.kind = JSOS_CELL_FREE;
    c->next = head;
    head = c;
  }
  b->free = head;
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

// Where the kernel's linker script puts the inline caches, in the TLS image
// (which starts at __tdata_start); elsewhere (the host) these are 0.
extern const uint8_t __tdata_start[] __attribute__((weak));
extern const uint8_t __jsos_ics_start[] __attribute__((weak));
extern const uint8_t __jsos_ics_end[] __attribute__((weak));

void jsos_gc_init(void *base, void *tls_lo, void *tls_hi) {
  stack_base = (uintptr_t)base;
  roots_lo = (uintptr_t)tls_lo;
  roots_hi = (uintptr_t)tls_hi;
  // The block must be this agent's: these variables are in it.
  if ((uintptr_t)&stack_base < roots_lo || (uintptr_t)&stack_base >= roots_hi) jsos_trap("jsos_gc_init: not the current TLS block");
  init_classes();
  if (__tdata_start && (uintptr_t)__jsos_ics_end > (uintptr_t)__jsos_ics_start) {
    ics_lo = roots_lo + (size_t)(__jsos_ics_start - __tdata_start);
    ics_hi = roots_lo + (size_t)(__jsos_ics_end - __tdata_start);
    if (ics_lo < roots_lo || ics_hi > roots_hi) jsos_trap("jsos_gc_init: the inline caches aren't in the TLS block");
    cards_lo = ics_lo;
    cards_bytes = (((ics_hi - ics_lo) >> CARD_SHIFT) + 1 + 4095) & ~(size_t)4095;
    cards = jsos_platform_alloc(cards_bytes, 4096);
    if (!cards) jsos_out_of_memory("out of memory (GC bookkeeping)");
  }
}

void jsos_gc_cache_written(void *p, size_t bytes) {
  uintptr_t a = (uintptr_t)p;
  if (a < cards_lo || a + bytes > ics_hi || !bytes) return;  // scanned whole anyway
  for (size_t c = (a - cards_lo) >> CARD_SHIFT; c <= (a + bytes - 1 - cards_lo) >> CARD_SHIFT; c++)
    if (!cards[c]) {
      cards[c] = 1;
      vec_push(&dirty_cards, (void *)c);
    }
}

// A page of cards covers this much.
#define CARDS_PAGE ((uintptr_t)4096 << CARD_SHIFT)

void jsos_gc_add_caches(void *lo, void *hi) {
  uintptr_t from = (uintptr_t)lo;
  if (ics_lo == ics_hi || (uintptr_t)hi > ics_lo) {  // nothing has cards here
    jsos_gc_add_range(lo, hi);
    return;
  }
  if (from < cards_lo) {
    // The cards there are go behind those for what's below.
    size_t more = (cards_lo - from + CARDS_PAGE - 1) / CARDS_PAGE * 4096;
    uint8_t *all = jsos_platform_alloc(more + cards_bytes, 4096);
    if (!all) jsos_out_of_memory("out of memory (GC bookkeeping)");
    uint8_t *old = cards;
    size_t old_bytes = cards_bytes;
    __builtin_memcpy(all + more, old, old_bytes);
    cards = 0;
    IN_ORDER();
    cards_bytes = old_bytes + more;
    cards_lo -= more << CARD_SHIFT;
    for (size_t i = 0; i < dirty_cards.len; i++) dirty_cards.items[i] = (void *)((uintptr_t)dirty_cards.items[i] + more);
    IN_ORDER();
    cards = all;
    IN_ORDER();
    jsos_platform_free(old, old_bytes);
  }
  vec_push(&cache_ranges, lo);
  vec_push(&cache_ranges, hi);
}

static size_t sweep_small_block(block *b);

// The next block of class `cls` with free cells to allocate from.
static int next_block(uint32_t cls) {
  block *b = avail[cls];
  if (b) {
    avail[cls] = b->avail;
    // Swept now, just before its cells are allocated (sweep_lazily).
    if (b->unswept) {
      sweep_small_block(b);
      b->unswept = 0;
    }
  } else {
    if ((b = pool)) {
      pool = b->next;
      pool_count--;
    } else if (!(b = new_blocks(BLOCK_SIZE))) {
      return 0;
    }
    format_block(b, cls);
  }
  b->touched = 1;
  current[cls] = b;
  free_lists[cls] = b->free;
  b->free = 0;
  return 1;
}

static jsos_cell *alloc_small(uint32_t cls) {
  if (!free_lists[cls] && !next_block(cls)) return 0;
  free_cell *c = free_lists[cls];
  free_lists[cls] = c->next;
  // The next allocation's cell, which a sweep last touched long ago: its
  // `next` would be a cache miss then.
  __builtin_prefetch(c->next, 1);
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
static void collect(int full);

static size_t payload_bytes(uint32_t kind, uint32_t count) {
  switch (kind) {
  case JSOS_CELL_VALUES:
  case JSOS_CELL_OBJECT:
  case JSOS_CELL_SYMBOL: return (size_t)count * sizeof(jsval);
  case JSOS_CELL_STR16: return (size_t)count * 2;
  default: return count;
  }
}

#ifdef JSOS_GC_STRESS
extern JSOS_AGENT int jsos_gc_stress;
#endif

jsos_cell *jsos_gc_alloc(uint32_t kind, uint32_t count) {
  if (!stack_base) jsos_trap("jsos_gc_alloc before jsos_gc_init");
  size_t size = (sizeof(jsos_cell) + payload_bytes(kind, count) + ATOM - 1) & ~(size_t)(ATOM - 1);
#ifdef JSOS_GC_STRESS
  // Testing the collector's users: collect often (-DJSOS_GC_STRESS), once
  // the runtime is set up (builtins.c).
  static JSOS_AGENT unsigned stress;
#ifndef JSOS_GC_STRESS_EVERY
#define JSOS_GC_STRESS_EVERY 61
#endif
  if (jsos_gc_stress && ++stress % JSOS_GC_STRESS_EVERY == 0) collect(stress % (8 * JSOS_GC_STRESS_EVERY) == 0);
#endif
  if (young_bytes + size > NURSERY) collect(stats.live_bytes > full_trigger);

  jsos_cell *c;
  size_t cell_size;
  if (size <= MAX_SMALL) {
    uint32_t cls = class_of_atoms[size / ATOM];
    c = alloc_small(cls);
    if (!c) {
      collect(1);
      c = alloc_small(cls);
    }
    cell_size = class_size[cls];
  } else {
    c = alloc_large(size);
    if (!c) {
      collect(1);
      c = alloc_large(size);
    }
    cell_size = c ? block_of(c)->cell_size : 0;
  }
  if (!c) jsos_out_of_memory("out of memory");
  young_bytes += cell_size;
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
  if (kind == JSOS_CELL_FRAME) vec_push(&frames, c);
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

void jsos_gc_add_range(void *lo, void *hi) {
  vec_push(&root_ranges, lo);
  vec_push(&root_ranges, hi);
}

void jsos_gc_remember(jsos_cell *c) {
  c->flags &= (uint16_t)~JSOS_CELL_OLD;
  vec_push(&remembered, c);
}

void jsos_gc_stats(struct jsos_gc_stats *out) {
  *out = stats;
  out->in_use_bytes = stats.live_bytes + young_bytes;
}

// --- marking ---------------------------------------------------------------------

static inline size_t cell_index(block *b, jsos_cell *c) {
  return ((uintptr_t)c - block_data(b)) / b->cell_size;
}

static inline int is_marked(block *b, size_t i) { return (b->marks[i >> 6] >> (i & 63)) & 1; }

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
  return is_marked(b, cell_index(b, c));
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

// Traces what's on the mark stack: its cells are marked; each traced one
// becomes old (JSOS_CELL_OLD), as what it holds is marked too.
static void drain(void) {
  while (mark_stack.len) {
    jsos_cell *c = mark_stack.items[--mark_stack.len];
    if (c->kind == JSOS_CELL_FRAME) {
      uintptr_t lo = (uintptr_t)jsos_cell_bytes(c);
      scan_range(lo, lo + c->count);
      continue;
    }
    c->flags |= JSOS_CELL_OLD;
    jsval *v = jsos_cell_values(c);
    // Marking reads each cell's header, a cache miss each: asked for all at
    // once first, they overlap rather than come one after another.
    for (uint32_t i = 0; i < c->count; i++)
      if (js_is_cell(v[i])) __builtin_prefetch(js_as_cell(v[i]));
    for (uint32_t i = 0; i < c->count; i++) mark_value(v[i]);
  }
}

// Conservatively scan the whole aligned words in [lo, hi).
static void scan_range(uintptr_t lo, uintptr_t hi) {
  for (uintptr_t p = (lo + 7) & ~(uintptr_t)7; p + 8 <= hi; p += 8) mark_conservative(*(uintptr_t *)p);
}

#ifdef JSOS_GC_VERIFY
// Before a minor collection: no old cell outside the remembered set may hold
// a young one (or a freed one), or a store into it missed its barrier.
static void verify_cell(jsos_cell *c) {
  if (!jsos_cell_traced(c->kind) || !(c->flags & JSOS_CELL_OLD)) return;
  jsval *v = jsos_cell_values(c);
  for (uint32_t i = 0; i < c->count; i++) {
    if (!js_is_cell(v[i])) continue;
    jsos_cell *t = js_as_cell(v[i]);
    if (t->flags & JSOS_CELL_STATIC) continue;
    if (t->kind != JSOS_CELL_FREE && jsos_gc_marked(t)) continue;
    static JSOS_AGENT char msg[128];
    const char *what = t->kind == JSOS_CELL_FREE ? "a freed" : "a young";
    char *m = msg;
    for (const char *s = "GC verify: a missed write barrier: an old cell of kind "; *s;) *m++ = *s++;
    *m++ = (char)('0' + c->kind % 10);
    if (c->kind == JSOS_CELL_OBJECT) {
      for (const char *s = ", class "; *s;) *m++ = *s++;
      uint64_t cls = v[0];
      if (cls >= 10) *m++ = (char)('0' + cls / 10 % 10);
      *m++ = (char)('0' + cls % 10);
    }
    for (const char *s = ", holds "; *s;) *m++ = *s++;
    for (const char *s = what; *s;) *m++ = *s++;
    for (const char *s = " cell in slot "; *s;) *m++ = *s++;
    char digits[12];
    int n = 0;
    uint32_t k = i;
    do digits[n++] = (char)('0' + k % 10), k /= 10;
    while (k);
    while (n) *m++ = digits[--n];
    *m = 0;
    jsos_trap(msg);
  }
}

// Inline caches outside the dirty cards hold nothing young.
static void verify_caches(uintptr_t lo, uintptr_t hi) {
  for (uintptr_t p = lo; p + 8 <= hi; p += 8) {
    if (cards[(p - cards_lo) >> CARD_SHIFT]) continue;
    uintptr_t w = *(uintptr_t *)p;
    jsos_cell *c = find_cell(w);
    if (!c) c = find_cell((uintptr_t)((int64_t)(w << 16) >> 16));
    if (c && !jsos_gc_marked(c)) jsos_trap("GC verify: an inline cache written without jsos_gc_cache_written holds a young cell");
  }
}

static void verify(void) {
  verify_caches(ics_lo, ics_hi);
  for (size_t i = 0; i < cache_ranges.len; i += 2) verify_caches((uintptr_t)cache_ranges.items[i], (uintptr_t)cache_ranges.items[i + 1]);
  for (uint32_t cls = 0; cls < NUM_CLASSES; cls++)
    for (block *b = class_blocks[cls]; b; b = b->next)
      for (uint32_t i = 0; i < b->cell_count; i++)
        if (is_marked(b, i)) verify_cell((jsos_cell *)(block_data(b) + i * b->cell_size));
  for (block *b = large_blocks; b; b = b->next)
    if (b->marks[0] & 1) verify_cell((jsos_cell *)block_data(b));
}
#endif

// --- sweeping --------------------------------------------------------------------

// Frees the unmarked cells of a small block, leaving the marks: its live bytes.
static size_t sweep_small_block(block *b) {
  free_cell *head = 0;
  size_t live = 0;
  for (uint32_t i = b->cell_count; i-- > 0;) {
    free_cell *c = (free_cell *)(block_data(b) + i * b->cell_size);
    if (is_marked(b, i)) {
      live += b->cell_size;
      continue;
    }
    c->header.kind = JSOS_CELL_FREE;
    c->next = head;
    head = c;
  }
  b->free = head;
  b->live = live;
  return live;
}

// Sweeping is lazy: a collection counts a block's live bytes by its marks,
// and the block's dead cells are freed only when allocation takes the block
// up (next_block), as its cells are written then anyway, rather than all at
// once, by which time allocation has left them out of the cache. Every
// collection first frees what's left (finish_sweeping), before it marks: the
// conservative scan takes a cell whose kind isn't JSOS_CELL_FREE for a live
// one.

// A block's live bytes, by its marks, without reading its cells.
static size_t marked_bytes(block *b) {
  size_t n = 0;
  for (size_t w = 0; w < MARK_WORDS; w++) n += (size_t)__builtin_popcountll(b->marks[w]);
  return n * b->cell_size;
}

#ifdef JSOS_GC_STRESS
// Dead cells' contents (not the header or a free cell's link, which the
// lazy sweep writes) poisoned as soon as they're dead: a dangling reference
// reads non-canonical "pointers" and faults.
static void poison_dead(block *b) {
  for (uint32_t i = 0; i < b->cell_count; i++) {
    uint64_t *c = (uint64_t *)(block_data(b) + i * b->cell_size);
    if (!is_marked(b, i) && ((jsos_cell *)c)->kind != JSOS_CELL_FREE)
      for (size_t w = sizeof(free_cell) / 8; w < b->cell_size / 8; w++) c[w] = 0xA5A5A5A5A5A5A5A5ull;
  }
}
#endif

static void finish_sweeping(void) {
  for (uint32_t cls = 0; cls < NUM_CLASSES; cls++)
    for (block *b = class_blocks[cls]; b; b = b->next)
      if (b->unswept) {
        sweep_small_block(b);
        b->unswept = 0;
      }
}

// A full collection sweeps every block, a minor one those allocated from
// since the last (only they can hold young cells).
static void sweep(int full) {
  size_t live = 0;
  for (uint32_t cls = 0; cls < NUM_CLASSES; cls++) {
    // The rest of the current block's free cells go back to it.
    if (current[cls]) current[cls]->free = free_lists[cls];
    free_lists[cls] = 0;
    current[cls] = 0;
    avail[cls] = 0;
    block **link = &class_blocks[cls];
    for (block *b; (b = *link);) {
      if (full || b->touched) {
        b->live = marked_bytes(b);
        b->free = 0;  // until it's swept
        b->unswept = b->live < (size_t)b->cell_count * b->cell_size;
#ifdef JSOS_GC_STRESS
        if (b->unswept) poison_dead(b);
#endif
      }
      b->touched = 0;
      if (b->live) {
        live += b->live;
        if (b->free || b->unswept) {
          b->avail = avail[cls];
          avail[cls] = b;
        }
        link = &b->next;
      } else {
        *link = b->next;
        b->unswept = 0;
        release_block(b);
      }
    }
  }
  block **link = &large_blocks;
  for (block *b; (b = *link);) {
    if (b->marks[0] & 1) {
      live += b->cell_size;
      link = &b->next;
    } else {
      *link = b->next;
      free_blocks(b);
    }
  }
  stats.live_bytes = live;
  if (live > stats.peak_live_bytes) stats.peak_live_bytes = live;
}

// --- collection ------------------------------------------------------------------

static void clear_marks(void) {
  for (uint32_t cls = 0; cls < NUM_CLASSES; cls++)
    for (block *b = class_blocks[cls]; b; b = b->next) __builtin_memset(b->marks, 0, sizeof b->marks);
  for (block *b = large_blocks; b; b = b->next) b->marks[0] = 0;
}

__attribute__((noinline)) static void collect_from(uintptr_t *stack_lo, int full) {
  double t0 = jsos_platform_time_ms();
  finish_sweeping();  // with the last collection's marks, before they change
  if (full) {
    clear_marks();
    remembered.len = 0;  // what's live is marked anew, and made old again
  } else {
#ifdef JSOS_GC_VERIFY
    verify();
#endif
    // Old cells stored into, and old frames, are traced again.
    for (size_t i = 0; i < remembered.len; i++) vec_push(&mark_stack, remembered.items[i]);
    remembered.len = 0;
    for (size_t i = 0; i < frames.len; i++)
      if (jsos_gc_marked(frames.items[i])) vec_push(&mark_stack, frames.items[i]);
  }
  scan_range((uintptr_t)stack_lo, stack_base);
  if (full || ics_lo == ics_hi) {
    scan_range(roots_lo, roots_hi);
    for (size_t i = 0; i < cache_ranges.len; i += 2) scan_range((uintptr_t)cache_ranges.items[i], (uintptr_t)cache_ranges.items[i + 1]);
  } else {
    // The inline caches not written since the last collection hold only
    // what that one marked (or what's static).
    scan_range(roots_lo, ics_lo);
    scan_range(ics_hi, roots_hi);
    for (size_t i = 0; i < dirty_cards.len; i++) {
      uintptr_t lo = cards_lo + ((uintptr_t)dirty_cards.items[i] << CARD_SHIFT), hi = lo + ((uintptr_t)1 << CARD_SHIFT);
      scan_range(lo, hi < ics_hi ? hi : ics_hi);
    }
  }
  for (size_t i = 0; i < dirty_cards.len; i++) cards[(uintptr_t)dirty_cards.items[i]] = 0;
  dirty_cards.len = 0;
  for (size_t i = 0; i < root_ranges.len; i += 2) scan_range((uintptr_t)root_ranges.items[i], (uintptr_t)root_ranges.items[i + 1]);
  for (size_t i = 0; i < extra_roots.len; i++) mark_value(*(jsval *)extra_roots.items[i]);
  drain();
  // Frames nothing reached go.
  size_t kept = 0;
  for (size_t i = 0; i < frames.len; i++)
    if (jsos_gc_marked(frames.items[i])) frames.items[kept++] = frames.items[i];
  frames.len = kept;
  jsos_intern_sweep();  // the intern table is weak: before its strings go
  jsos_shape_sweep();   // so are shape transitions
  jsos_shared_sweep();  // and SharedArrayBuffers' references
  double t1 = jsos_platform_time_ms();
  sweep(full);
  double t2 = jsos_platform_time_ms();
  young_bytes = 0;
  stats.collections++;
  if (full) {
    stats.full_collections++;
    full_trigger = stats.live_bytes * 2 > MIN_FULL ? stats.live_bytes * 2 : MIN_FULL;
  }
  stats.sweep_ms += t2 - t1;
  if (t2 - t1 > stats.max_sweep_ms) stats.max_sweep_ms = t2 - t1;
  stats.pause_ms += stats.last_pause_ms = t2 - t0;
  if (stats.last_pause_ms > stats.max_pause_ms) stats.max_pause_ms = stats.last_pause_ms;
}

static void collect(int full) {
  // Callers may hold heap pointers in callee-saved registers: store them in
  // this frame, which collect_from scans along with every frame above it.
  // (Caller-saved registers were already spilled by the callers themselves.)
  // jsos_setjmp saves exactly those (setjmp.c, per architecture).
  jsos_handler regs;
  jsos_setjmp(&regs);
  collect_from((uintptr_t *)&regs, full);
}

void jsos_gc_collect(void) { collect(1); }
void jsos_gc_collect_minor(void) { collect(0); }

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
    current[cls] = 0;
    avail[cls] = 0;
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
  if (cards) jsos_platform_free(cards, cards_bytes);
  cards = 0;
  ics_lo = ics_hi = cards_lo = 0;
  ptr_vec *vecs[] = {&mark_stack, &extra_roots, &root_ranges, &cache_ranges, &remembered, &frames, &dirty_cards};
  for (size_t i = 0; i < sizeof vecs / sizeof vecs[0]; i++) {
    if (vecs[i]->items) jsos_platform_free(vecs[i]->items, vecs[i]->cap * sizeof(void *));
    *vecs[i] = (ptr_vec){0};
  }
  stack_base = 0;
}

jsval jsos_intrinsic_gc(void) {
  jsos_gc_collect();
  return JS_UNDEFINED;
}
