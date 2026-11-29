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
  JSOS_CELL_OBJECT = 5,  // JS object (object.c): `count` jsvals, all traced
  JSOS_CELL_SYMBOL = 6,  // JS Symbol (symbol.c): one jsval, its description; traced
  // `count` bytes scanned conservatively, like a stack: an async function's
  // coroutine frame (async.c), where LLVM keeps whatever lives across an
  // await, jsvals and raw pointers alike.
  JSOS_CELL_FRAME = 7,
  JSOS_CELL_BIGINT = 8,  // a BigInt (bigint.h): `count` raw bytes, not traced
};

// Cells whose payload is `count` jsvals that the GC traces.
static inline int jsos_cell_traced(uint32_t kind) {
  return kind == JSOS_CELL_VALUES || kind == JSOS_CELL_OBJECT || kind == JSOS_CELL_SYMBOL;
}

enum jsos_cell_flags {
  // Not in the heap: a constant in the program image (string literals). The
  // GC never marks or frees it; its contents never change (its flags may:
  // JSOS_CELL_INTERNED).
  JSOS_CELL_STATIC = 1,
  // A string that is the canonical one for its contents (jsos_intern): the
  // only kind of string objects use as a property key.
  JSOS_CELL_INTERNED = 2,
  // Objects' integrity (object.c, "integrity levels"): no properties or
  // elements can be added (Object.preventExtensions); an array's or
  // arguments object's elements and length can't be deleted or redefined
  // (Object.seal); nor written (Object.freeze). Keep JSOS_CELL_FROZEN_ELEMS
  // in sync with compiler/src/fastpath.rs (element stores check it).
  JSOS_CELL_NOT_EXTENSIBLE = 4,
  JSOS_CELL_SEALED_ELEMS = 8,
  JSOS_CELL_FROZEN_ELEMS = 16,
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

// Call once per agent before anything else, with an address at or above
// every stack frame that may hold heap pointers (e.g.
// __builtin_frame_address(0) in main) and the bounds of the agent's
// thread-local block (jsos_tls_block_range), which must be the current one.
void jsos_gc_init(void *stack_base, void *tls_lo, void *tls_hi);

// A new cell. Traced slots start as undefined, everything else zeroed.
// May collect first. Traps when out of memory.
jsos_cell *jsos_gc_alloc(uint32_t kind, uint32_t count);

void jsos_gc_collect(void);

// Gives the agent's whole heap back to the platform (an agent that's done:
// jsos_runtime_teardown).
void jsos_gc_teardown(void);

// Whether a collection's marking reached cell c (static cells always count).
// Only meaningful while the collector calls jsos_intern_sweep.
int jsos_gc_marked(jsos_cell *c);

// Keep *slot (a jsval outside the heap, e.g. a C static) alive and up to date.
void jsos_gc_add_root(jsval *slot);

struct jsos_gc_stats {
  size_t collections;
  size_t live_bytes;    // in cells that survived the last collection
  size_t in_use_bytes;  // in cells right now (live + allocated since)
  size_t heap_bytes;    // obtained from the platform and not given back
  size_t peak_live_bytes; // the most live_bytes has been
  double pause_ms;      // total time spent collecting
  double sweep_ms;      // the part of pause_ms spent sweeping
  double max_pause_ms;  // the longest collection
  double max_sweep_ms;  // the longest sweep
  double last_pause_ms; // the latest collection
};
void jsos_gc_stats(struct jsos_gc_stats *out);

// Allocation sampling (make perf's allocation profile): while set, called
// from jsos_gc_alloc once every jsos_gc_sample_bytes allocated (counting cell
// sizes), with the kind and size of the cell that crossed the mark and how
// many marks it crossed. It must not allocate.
extern JSOS_AGENT void (*jsos_gc_sample)(uint32_t kind, size_t size, size_t marks);
extern JSOS_AGENT size_t jsos_gc_sample_bytes;

#endif
