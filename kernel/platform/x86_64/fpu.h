// x86-64's FPU and vector state (fpu.c).
#ifndef JSOS_X86_FPU_H
#define JSOS_X86_FPU_H

// An XSAVE area's legacy region and header: what the smallest takes, FXSAVE's
// included (its header is ours to keep).
#define JSOS_X86_FP_MIN 576

#ifndef __ASSEMBLER__
#include <stdint.h>

// XCR0 as set: what XSAVE saves and XRSTOR restores of programs' (0: there's no
// XSAVE, but FXSAVE).
extern uint64_t jsos_x86_xcr0;
// What a program's state takes: an XSAVE area in the standard format (its
// size a multiple of 64).
extern uint32_t jsos_x86_user_fp_bytes;
// MXCSR's bits that may be set.
extern uint32_t jsos_x86_mxcsr_mask;
extern uint8_t jsos_x86_fp_initial[JSOS_X86_FP_MIN];

// Sets XCR0 (and CR4.OSXSAVE) for every user state component there is; before agents run.
void jsos_x86_fpu_init(void);
// A program's area, as it's about to be restored: what would fault for being
// what nothing saves goes (fpu.c).
void jsos_x86_fp_sanitize(uint8_t *area);
#endif
#endif
