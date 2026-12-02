// What CPU exception reports and the profiler share (x86_64/irq.c,
// aarch64/exceptions.c, loongarch64/exceptions.c): a tiny formatter and a stack walk.
#ifndef JSOS_REPORT_H
#define JSOS_REPORT_H

#include <stddef.h>
#include <stdint.h>
#include "agent.h"

// A tiny formatter: appends to buf at *n (without overflowing it).
#define REPORT 768
static inline void put(char *buf, size_t *n, const char *s) {
  while (*s && *n < REPORT - 1) buf[(*n)++] = *s++;
}
static inline void put_hex(char *buf, size_t *n, uint64_t v) {
  char d[19] = "0x";
  int len = 2, shift = 60;
  while (shift > 0 && !(v >> shift & 0xF)) shift -= 4;
  for (; shift >= 0; shift -= 4) d[len++] = "0123456789abcdef"[v >> shift & 0xF];
  d[len] = 0;
  put(buf, n, d);
}
static inline void put_reg(char *buf, size_t *n, const char *name, uint64_t v) {
  put(buf, n, name);
  put(buf, n, "=");
  put_hex(buf, n, v);
  put(buf, n, " ");
}

// Return addresses up the frame pointer chain from `bp` (rbp, x29, $fp:
// everything is built with frame pointers): each frame is [the caller's
// frame pointer, the return address], where the frame pointer points on
// x86-64 and aarch64, just below it on loongarch64 (whose points to where
// the stack pointer was before the call).
// A frame pointer is believed while it stays on the stack and goes up.
#if defined(__loongarch__)
#define FRAME_RECORD 16
#else
#define FRAME_RECORD 0
#endif
static inline int walk_stack(uint64_t bp, uint64_t *out, int max) {
  uint64_t lo, hi;
  jsos_agent_stack(&lo, &hi);
  int n = 0;
  while (n < max && bp - FRAME_RECORD >= lo && bp - FRAME_RECORD + 16 <= hi && !(bp & 7)) {
    uint64_t *fp = (uint64_t *)(bp - FRAME_RECORD);
    if (fp[1] < 0xffffffff80000000ull) break;
    out[n++] = fp[1];
    if (fp[0] <= bp) break;
    bp = fp[0];
  }
  return n;
}

#endif
