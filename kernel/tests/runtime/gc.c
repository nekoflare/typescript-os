// GC unit test. Linked with the runtime and host.c like a compiled program,
// so host.c's main calls jsos_gc_init and then this jsos_main.
#include <stdio.h>
#include <stdlib.h>
#include "../../runtime/src/gc.h"

static int failures;
#define CHECK(cond)                                                     \
  do {                                                                  \
    if (!(cond)) {                                                      \
      printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);            \
      failures++;                                                       \
    }                                                                   \
  } while (0)

static size_t live_after_gc(void) {
  jsos_gc_collect();
  struct jsos_gc_stats s;
  jsos_gc_stats(&s);
  return s.live_bytes;
}

static jsos_cell *pair(jsval a, jsval b) {
  jsos_cell *c = jsos_gc_alloc(JSOS_CELL_VALUES, 2);
  jsos_cell_values(c)[0] = a;
  jsos_cell_values(c)[1] = b;
  return c;
}

// Garbage that nothing points to. noinline so its pointers die with its frame.
__attribute__((noinline)) static void churn(size_t bytes) {
  for (size_t done = 0; done < bytes;) {
    uint32_t n = 1 + (uint32_t)(done / 48 % 100);  // assorted small sizes
    jsos_gc_alloc(JSOS_CELL_VALUES, n);
    jsos_gc_alloc(JSOS_CELL_BYTES, n * 3);
    done += n * 11;
  }
}

// Clobber the stack below the caller so stale pointers from earlier calls
// don't keep test objects alive.
__attribute__((noinline)) static void wipe_stack(void) {
  volatile char buf[64 * 1024];
  for (size_t i = 0; i < sizeof buf; i++) buf[i] = 0;
}

static jsval list_root = JS_UNDEFINED;
static jsval old_root = JS_UNDEFINED;

// Generations: an old cell given a new one (through the write barrier)
// keeps it through minor collections, which don't trace the old cell's
// other contents again.
__attribute__((noinline)) static void old_holds_young(void) {
  jsos_cell *old = pair(JS_NULL, JS_NULL);
  old_root = js_from_cell(old);
  jsos_gc_collect();
  CHECK(old->flags & JSOS_CELL_OLD);
  jsos_cell_set(old, 0, js_from_cell(pair(js_from_double(42), JS_NULL)));
  CHECK(!(old->flags & JSOS_CELL_OLD));  // remembered
  jsos_cell_set(old, 1, js_from_cell(pair(js_from_double(43), JS_NULL)));
}

static int old_still_holds(void) {
  jsos_cell *old = js_as_cell(old_root);
  for (int i = 0; i < 2; i++) {
    jsval v = jsos_cell_values(old)[i];
    if (!js_is_cell(v)) return 0;
    jsos_cell *c = js_as_cell(v);
    if (c->kind != JSOS_CELL_VALUES || js_as_double(jsos_cell_values(c)[0]) != 42 + i) return 0;
  }
  return 1;
}

__attribute__((noinline)) static void build_list(int n) {
  for (int i = 0; i < n; i++) list_root = js_from_cell(pair(js_from_double(i), list_root));
}

static int check_list(int n) {
  jsval v = list_root;
  for (int i = n - 1; i >= 0; i--) {
    if (!js_is_cell(v)) return 0;
    jsos_cell *c = js_as_cell(v);
    if (c->kind != JSOS_CELL_VALUES || c->count != 2) return 0;
    if (js_as_double(jsos_cell_values(c)[0]) != i) return 0;
    v = jsos_cell_values(c)[1];
  }
  return v == JS_UNDEFINED;
}

__attribute__((noinline)) static void make_cycle(void) {
  jsos_cell *a = pair(JS_NULL, JS_NULL), *b = pair(js_from_cell(a), JS_NULL);
  jsos_cell_set(a, 1, js_from_cell(b));
  for (int i = 0; i < 10000; i++) pair(js_from_cell(a), js_from_cell(b));
}

__attribute__((noinline)) static void make_large_garbage(int n) {
  for (int i = 0; i < n; i++) jsos_gc_alloc(JSOS_CELL_BYTES, 1 << 20);
}

void jsos_main(void) {
  jsos_gc_add_root(&list_root);
  jsos_gc_add_root(&old_root);

  // Unreachable garbage is reclaimed, and the heap stays bounded.
  churn(200u << 20);
  wipe_stack();
  CHECK(live_after_gc() < (64u << 10));
  struct jsos_gc_stats s;
  jsos_gc_stats(&s);
  CHECK(s.collections > 10);
  CHECK(s.heap_bytes < (32u << 20));

  // A registered root keeps a 100k-element list alive through churn.
  build_list(100000);
  churn(50u << 20);
  CHECK(check_list(100000));
  wipe_stack();
  size_t with_list = live_after_gc();
  CHECK(with_list >= 100000 * 32);
  list_root = JS_UNDEFINED;
  wipe_stack();
  CHECK(live_after_gc() < with_list / 100);

  // Cycles are collected.
  make_cycle();
  wipe_stack();
  CHECK(live_after_gc() < (64u << 10));

  // Stack roots: a boxed value, a raw pointer and an interior pointer.
  volatile jsval boxed = js_from_cell(pair(js_from_double(1), JS_NULL));
  jsos_cell *volatile raw = pair(js_from_double(2), JS_NULL);
  jsos_cell *big = jsos_gc_alloc(JSOS_CELL_BYTES, 100000);
  for (int i = 0; i < 100000; i++) jsos_cell_bytes(big)[i] = (uint8_t)i;
  uint8_t *volatile inside = jsos_cell_bytes(big) + 77777;
  big = 0;
  churn(50u << 20);
  CHECK(js_as_cell(boxed)->kind == JSOS_CELL_VALUES);
  CHECK(js_as_double(jsos_cell_values(js_as_cell(boxed))[0]) == 1);
  CHECK(raw->kind == JSOS_CELL_VALUES && js_as_double(jsos_cell_values(raw)[0]) == 2);
  jsos_cell *bigc = (jsos_cell *)(inside - 77777 - sizeof(jsos_cell));
  CHECK(bigc->kind == JSOS_CELL_BYTES && bigc->count == 100000);
  int ok = 1;
  for (int i = 0; i < 100000; i++) ok &= jsos_cell_bytes(bigc)[i] == (uint8_t)i;
  CHECK(ok);
  boxed = JS_UNDEFINED;
  raw = 0;
  inside = 0;
  bigc = 0;

  // Large cells are given back to the platform.
  make_large_garbage(500);  // 500 MiB in total
  wipe_stack();
  live_after_gc();
  jsos_gc_stats(&s);
  CHECK(s.heap_bytes < (32u << 20));

  // Minor collections: an old cell keeps what was stored into it since.
  struct jsos_gc_stats before;
  jsos_gc_stats(&before);
  old_holds_young();
  wipe_stack();
  churn(50u << 20);
  CHECK(old_still_holds());
  jsos_gc_stats(&s);
  CHECK(s.collections - before.collections > 5);
  CHECK(s.full_collections - before.full_collections <= 1);  // the one in old_holds_young
  jsos_gc_collect_minor();
  CHECK(old_still_holds());
  jsos_gc_collect();
  CHECK(old_still_holds());
  old_root = JS_UNDEFINED;

  // New cells are initialised.
  jsos_cell *v = jsos_gc_alloc(JSOS_CELL_VALUES, 300);
  ok = 1;
  for (int i = 0; i < 300; i++) ok &= jsos_cell_values(v)[i] == JS_UNDEFINED;
  CHECK(ok);
  jsos_cell *b = jsos_gc_alloc(JSOS_CELL_BYTES, 5000);
  ok = 1;
  for (int i = 0; i < 5000; i++) ok &= jsos_cell_bytes(b)[i] == 0;
  CHECK(ok);

  jsos_gc_stats(&s);
  printf("%s: %zu collections\n", failures ? "FAILED" : "ok", s.collections);
  if (failures) exit(1);
}
