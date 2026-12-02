// The frame loongarch64's exception entry (vectors.S) leaves on the stack,
// and what agent.c needs to make one: for C and assembly.
#ifndef JSOS_LOONGARCH64_FRAME_H
#define JSOS_LOONGARCH64_FRAME_H

// $r0-$r31 ($r0's slot unused; $r3's is where the stack pointer was),
// ERA, PRMD, ESTAT, BADV, then $f0-$f31, FCSR0 and FCC0-7 (a byte each):
// the entry keeps the FP registers too, as C here is built with them (the
// LP64D ABI can't be mixed with one that has none), so they're part of
// every agent's frame. 16-byte aligned.
#define JSOS_FRAME_BYTES 560
#define JSOS_FRAME_R(n) ((n) * 8)
#define JSOS_FRAME_SP 24
#define JSOS_FRAME_ERA 256
#define JSOS_FRAME_PRMD 264
#define JSOS_FRAME_ESTAT 272
#define JSOS_FRAME_BADV 280
#define JSOS_FRAME_F(n) (288 + (n) * 8)
#define JSOS_FRAME_FCSR 544
#define JSOS_FRAME_FCC 552
// What jsos_exception is told instead of 0: the interrupted code has no
// stack left to take the exception on (the frame is on one for that).
#define JSOS_OUT_OF_STACK 1

#ifndef __ASSEMBLER__
#include <stdint.h>
typedef struct jsos_frame {
  uint64_t r[32];
  uint64_t era, prmd, estat, badv;
  uint64_t f[32];
  uint64_t fcsr;
  uint8_t fcc[8];
} jsos_frame;
_Static_assert(sizeof(jsos_frame) == JSOS_FRAME_BYTES, "frame.h: the frame's size");
_Static_assert(__builtin_offsetof(jsos_frame, era) == JSOS_FRAME_ERA, "frame.h: ERA");
_Static_assert(__builtin_offsetof(jsos_frame, badv) == JSOS_FRAME_BADV, "frame.h: BADV");
_Static_assert(__builtin_offsetof(jsos_frame, f) == JSOS_FRAME_F(0), "frame.h: the FP registers");
_Static_assert(__builtin_offsetof(jsos_frame, fcc) == JSOS_FRAME_FCC, "frame.h: FCC");
#endif

#endif
