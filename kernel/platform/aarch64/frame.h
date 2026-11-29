// The frame aarch64's exception entry (vectors.S) leaves on the stack, and
// what agent.c needs to make one: for C and assembly.
#ifndef JSOS_AARCH64_FRAME_H
#define JSOS_AARCH64_FRAME_H

// x0-x30, ELR_EL1, SPSR_EL1, padding: 16-byte aligned. The interrupted
// code's stack pointer is the frame's address plus its size.
#define JSOS_FRAME_BYTES 272
#define JSOS_FRAME_ELR 248
#define JSOS_FRAME_SPSR 256
// EL1 on SP_EL1 (EL1h), nothing masked: what a fresh agent starts with.
#define JSOS_SPSR_EL1H 0x5
// q0-q31, then FPCR and FPSR.
#define JSOS_FP_STATE_BYTES 528

#ifndef __ASSEMBLER__
#include <stdint.h>
typedef struct {
  uint64_t x[31];
  uint64_t elr, spsr, pad;
} jsos_frame;
_Static_assert(sizeof(jsos_frame) == JSOS_FRAME_BYTES, "frame.h: the frame's size");
_Static_assert(__builtin_offsetof(jsos_frame, elr) == JSOS_FRAME_ELR, "frame.h: ELR");
_Static_assert(__builtin_offsetof(jsos_frame, spsr) == JSOS_FRAME_SPSR, "frame.h: SPSR");
#endif

#endif
