// Garbage-collected heap. See gc.c for the design.
#ifndef JSOS_GC_H
#define JSOS_GC_H

#include <stddef.h>
#include <stdint.h>
#include "value.h"

enum jsos_cell_kind {
  JSOS_CELL_FREE = 0,    // on a free list; never handed out
  JSOS_CELL_VALUES = 1,  // `count` jsvals after the header, all traced
  JSOS_CELL_BYTES = 2,   // `count` raw bytes after the header, not traced
  JSOS_CELL_STR8 = 3,    // JS string of `count` Latin-1 code units (bytes)
  JSOS_CELL_STR16 = 4,   // JS string of `count` UTF-16 code units
};

enum jsos_cell_flags {
  // Not in the heap: a constant in the program image (string literals). The
  // GC never marks or frees it; it is immutable.
  JSOS_CELL_STATIC = 1,
};

// Every cell starts with this header. Heap cells are 16-byte aligned.
// Keep in sync with compiler/src/value.rs (static cells are emitted there).
typedef struct jsos_cell {
  uint16_t kind;
  uint16_t flags;
  uint32_t count;
} jsos_cell;

static inline jsval *jsos_cell_values(jsos_cell *c) { return (jsval *)(c + 1); }
static inline uint8_t *jsos_cell_bytes(jsos_cell *c) { return (uint8_t *)(c + 1); }

// Call once before anything else, with an address at or above every stack
// frame that may hold heap pointers (e.g. __builtin_frame_address(0) in main).
void jsos_gc_init(void *stack_base);

// A new cell. VALUES slots start as undefined, everything else zeroed.
// May collect first. Traps when out of memory.
jsos_cell *jsos_gc_alloc(uint32_t kind, uint32_t count);

void jsos_gc_collect(void);

// Keep *slot (a jsval outside the heap, e.g. a C static) alive and up to date.
void jsos_gc_add_root(jsval *slot);

struct jsos_gc_stats {
  size_t collections;
  size_t live_bytes;    // in cells that survived the last collection
  size_t in_use_bytes;  // in cells right now (live + allocated since)
  size_t heap_bytes;    // obtained from the platform and not given back
};
void jsos_gc_stats(struct jsos_gc_stats *out);

#endif
