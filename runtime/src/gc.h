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
};

// Every heap cell starts with this header. Cells are 16-byte aligned.
typedef struct jsos_cell {
  uint32_t kind;
  uint32_t count;
} jsos_cell;

static inline jsval *jsos_cell_values(jsos_cell *c) { return (jsval *)(c + 1); }
static inline uint8_t *jsos_cell_bytes(jsos_cell *c) { return (uint8_t *)(c + 1); }

// Call once before anything else, with an address at or above every stack
// frame that may hold heap pointers (e.g. __builtin_frame_address(0) in main).
void jsos_gc_init(void *stack_base);

// A new cell. VALUES slots start as undefined, BYTES start zeroed.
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
