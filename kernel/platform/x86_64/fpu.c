// The x87 FPU's, SSE's and every later extension's registers: which the CPU
// saves and restores for agents and programs, and how. The kernel itself is
// compiled for x86-64's baseline (x87 and SSE). Programs have every user state
// component the CPU has (CPUID 0DH: AVX, AVX-512, AMX, APX, PKRU, and those
// to come), with XSAVE, whatever CPUID says they take; MPX's alone stays off
// (deprecated: its instructions stay no-ops). A CPU without XSAVE has FXSAVE,
// in the same area's first 512 bytes, its header saying what XSAVE's would.
#include <stdint.h>
#include "../../../runtime/src/platform.h"
#include "fpu.h"

uint64_t jsos_x86_xcr0;
uint32_t jsos_x86_user_fp_bytes = JSOS_X86_FP_MIN;
uint32_t jsos_x86_mxcsr_mask = 0xFFBF;
// What XRSTOR (and FXRSTOR) load for state as programs and agents start: every
// component in its initial configuration, the x87 control word and MXCSR
// their defaults.
__attribute__((aligned(64))) uint8_t jsos_x86_fp_initial[JSOS_X86_FP_MIN];

#define IA32_XFD 0x1C4

static inline void cpuid(uint32_t leaf, uint32_t sub, uint32_t *a, uint32_t *b, uint32_t *c, uint32_t *d) {
  __asm__ volatile("cpuid" : "=a"(*a), "=b"(*b), "=c"(*c), "=d"(*d) : "a"(leaf), "c"(sub));
}

void jsos_x86_fpu_init(void) {
  uint32_t a, b, c, d;
  *(uint16_t *)(jsos_x86_fp_initial + 0) = 0x037F;   // FCW
  *(uint32_t *)(jsos_x86_fp_initial + 24) = 0x1F80;  // MXCSR

  // MXCSR's writable bits, as FXSAVE says them (0: the default's).
  __attribute__((aligned(16))) uint8_t legacy[512] = {0};
  __asm__ volatile("fxsave64 %0" : "=m"(legacy));
  uint32_t mask = *(uint32_t *)(legacy + 28);
  if (mask) jsos_x86_mxcsr_mask = mask;

  cpuid(1, 0, &a, &b, &c, &d);
  if (!(c & 1u << 26)) return;  // no XSAVE
  uint64_t cr4;
  __asm__ volatile("mov %%cr4, %0" : "=r"(cr4));
  __asm__ volatile("mov %0, %%cr4" ::"r"(cr4 | 1ull << 18) : "memory");  // OSXSAVE
  cpuid(0xD, 0, &a, &b, &c, &d);
  uint64_t xcr0 = ((uint64_t)d << 32 | a) & ~(3ull << 3);
  __asm__ volatile("xsetbv" ::"c"(0), "a"((uint32_t)xcr0), "d"((uint32_t)(xcr0 >> 32)) : "memory");
  jsos_x86_xcr0 = xcr0;
  // (EBX: what the components XCR0 now has take, in the standard format.)
  cpuid(0xD, 0, &a, &b, &c, &d);
  if (b > JSOS_X86_FP_MIN) jsos_x86_user_fp_bytes = (b + 63) & ~63u;
  // None of them is to fault for being used (XFD), whatever firmware left.
  cpuid(0xD, 1, &a, &b, &c, &d);
  if (a & 1u << 4) __asm__ volatile("wrmsr" ::"c"(IA32_XFD), "a"(0), "d"(0));
}

// Puts what a program's area says (as XSAVE's, whichever saved it) where
// XRSTOR or FXRSTOR won't fault for that alone: no components the CPU hasn't
// on, nothing in the header's reserved bytes, MXCSR's reserved bits clear.
// Without XSAVE, a component its XSTATE_BV says is initial is made so, as
// XRSTOR would.
void jsos_x86_fp_sanitize(uint8_t *area) {
  uint64_t *bv = (uint64_t *)(area + 512);
  *(uint32_t *)(area + 24) &= jsos_x86_mxcsr_mask;
  if (jsos_x86_xcr0) {
    bv[0] &= jsos_x86_xcr0;
    bv[1] = bv[2] = 0;  // bytes 23:8
    return;
  }
  if (!(bv[0] & 1)) {
    // x87: FCW 037FH, FSW, FTW (all empty), FOP, FIP, FDP, ST0-ST7 0.
    __builtin_memset(area, 0, 24);
    *(uint16_t *)area = 0x037F;
    __builtin_memset(area + 32, 0, 128);
  }
  if (!(bv[0] & 2)) __builtin_memset(area + 160, 0, 256);  // XMM0-XMM15
  bv[0] = 3;
}
