// setjmp and longjmp: the runtime's own, for the host and the kernel alike
// (no libc there), without glibc's signal mask and pointer mangling.
// Exceptions use them (exception.c), and the collector, to spill the
// registers where it scans (gc.c). Freestanding.
//
// They save what each ABI has callees preserve, the stack pointer and where
// to resume, in the order of jsos_handler's slots (exception.h; the compiler
// lays it out too). They're assembly at file scope (GCC takes `naked`
// functions on some architectures only), in a file of their own: GCC's
// link-time optimisation doesn't see the symbols such assembly defines, so
// the build compiles this without it (kernel/GNUmakefile).
#include "exception.h"

#define JSOS_ASM_BEGIN(name) \
  ".pushsection .text." #name ", \"ax\", @progbits\n.p2align 4\n.globl " #name "\n.type " #name ", @function\n" #name ":\n"
#define JSOS_ASM_END(name) ".size " #name ", . - " #name "\n.popsection\n"
#if defined(__x86_64__)
// x86-64 System V: rbx, rbp and r12-r15 are callee-saved; no vector register is.
__asm__(JSOS_ASM_BEGIN(jsos_setjmp)
      "movq %rbx, 0(%rdi)\n"
      "movq %rbp, 8(%rdi)\n"
      "movq %r12, 16(%rdi)\n"
      "movq %r13, 24(%rdi)\n"
      "movq %r14, 32(%rdi)\n"
      "movq %r15, 40(%rdi)\n"
      "leaq 8(%rsp), %rdx\n"  // the stack pointer after our return
      "movq %rdx, 48(%rdi)\n"
      "movq (%rsp), %rdx\n"  // our return address
      "movq %rdx, 56(%rdi)\n"
      "xorl %eax, %eax\n"
      "ret\n"
    JSOS_ASM_END(jsos_setjmp));

__asm__(JSOS_ASM_BEGIN(jsos_longjmp)
      "movq 0(%rdi), %rbx\n"
      "movq 8(%rdi), %rbp\n"
      "movq 16(%rdi), %r12\n"
      "movq 24(%rdi), %r13\n"
      "movq 32(%rdi), %r14\n"
      "movq 40(%rdi), %r15\n"
      "movq 48(%rdi), %rsp\n"
      "movl $1, %eax\n"
      "jmpq *56(%rdi)\n"
    JSOS_ASM_END(jsos_longjmp));
#elif defined(__aarch64__)
// AAPCS64: x19-x28, x29 (fp), x30 (lr: where to resume), sp, and the low
// halves of v8-v15 (d8-d15) are callee-saved.
__asm__(JSOS_ASM_BEGIN(jsos_setjmp)
      "stp x19, x20, [x0, #0]\n"
      "stp x21, x22, [x0, #16]\n"
      "stp x23, x24, [x0, #32]\n"
      "stp x25, x26, [x0, #48]\n"
      "stp x27, x28, [x0, #64]\n"
      "stp x29, x30, [x0, #80]\n"
      "mov x16, sp\n"
      "str x16, [x0, #96]\n"
      "stp d8, d9, [x0, #104]\n"
      "stp d10, d11, [x0, #120]\n"
      "stp d12, d13, [x0, #136]\n"
      "stp d14, d15, [x0, #152]\n"
      "mov w0, #0\n"
      "ret\n"
    JSOS_ASM_END(jsos_setjmp));

__asm__(JSOS_ASM_BEGIN(jsos_longjmp)
      "ldp x19, x20, [x0, #0]\n"
      "ldp x21, x22, [x0, #16]\n"
      "ldp x23, x24, [x0, #32]\n"
      "ldp x25, x26, [x0, #48]\n"
      "ldp x27, x28, [x0, #64]\n"
      "ldp x29, x30, [x0, #80]\n"
      "ldr x16, [x0, #96]\n"
      "mov sp, x16\n"
      "ldp d8, d9, [x0, #104]\n"
      "ldp d10, d11, [x0, #120]\n"
      "ldp d12, d13, [x0, #136]\n"
      "ldp d14, d15, [x0, #152]\n"
      "mov w0, #1\n"
      "ret\n"
    JSOS_ASM_END(jsos_longjmp));  // to x30: just after the jsos_setjmp call
#elif defined(__riscv) && __riscv_xlen == 64
// RISC-V LP64: s0-s11, ra (where to resume), sp, and with the D extension
// fs0-fs11 are callee-saved (without F/D there are no FP registers; their
// slots go unused).
#if defined(__riscv_flen) && __riscv_flen != 64
#error "jsos_setjmp: fs0-fs11 with an FP register width other than 64 bits"
#endif
#if defined(__riscv_flen)
#define JSOS_FS(op)                                                                                   \
  op " fs0, 112(a0)\n" op " fs1, 120(a0)\n" op " fs2, 128(a0)\n" op " fs3, 136(a0)\n" op              \
     " fs4, 144(a0)\n" op " fs5, 152(a0)\n" op " fs6, 160(a0)\n" op " fs7, 168(a0)\n" op " fs8, 176(a0)\n" \
     op " fs9, 184(a0)\n" op " fs10, 192(a0)\n" op " fs11, 200(a0)\n"
#else
#define JSOS_FS(op) ""
#endif
__asm__(JSOS_ASM_BEGIN(jsos_setjmp)
      "sd s0, 0(a0)\n"
      "sd s1, 8(a0)\n"
      "sd s2, 16(a0)\n"
      "sd s3, 24(a0)\n"
      "sd s4, 32(a0)\n"
      "sd s5, 40(a0)\n"
      "sd s6, 48(a0)\n"
      "sd s7, 56(a0)\n"
      "sd s8, 64(a0)\n"
      "sd s9, 72(a0)\n"
      "sd s10, 80(a0)\n"
      "sd s11, 88(a0)\n"
      "sd ra, 96(a0)\n"
      "sd sp, 104(a0)\n" JSOS_FS("fsd")
      "li a0, 0\n"
      "ret\n"
    JSOS_ASM_END(jsos_setjmp));

__asm__(JSOS_ASM_BEGIN(jsos_longjmp)
      "ld s0, 0(a0)\n"
      "ld s1, 8(a0)\n"
      "ld s2, 16(a0)\n"
      "ld s3, 24(a0)\n"
      "ld s4, 32(a0)\n"
      "ld s5, 40(a0)\n"
      "ld s6, 48(a0)\n"
      "ld s7, 56(a0)\n"
      "ld s8, 64(a0)\n"
      "ld s9, 72(a0)\n"
      "ld s10, 80(a0)\n"
      "ld s11, 88(a0)\n"
      "ld ra, 96(a0)\n"
      "ld sp, 104(a0)\n" JSOS_FS("fld")
      "li a0, 1\n"
      "ret\n"
    JSOS_ASM_END(jsos_longjmp));  // to ra: just after the jsos_setjmp call
#undef JSOS_FS
#elif defined(__loongarch__) && __loongarch_grlen == 64
// LoongArch LP64D: s0-s8 ($r23-$r31), fp ($r22), ra (where to resume), sp
// and fs0-fs7 ($f24-$f31) are callee-saved. ($r21 is reserved: nobody's.)
#if !defined(__loongarch_double_float)
#error "jsos_setjmp: LoongArch without 64-bit FP registers"
#endif
__asm__(JSOS_ASM_BEGIN(jsos_setjmp)
      "st.d $s0, $a0, 0\n"
      "st.d $s1, $a0, 8\n"
      "st.d $s2, $a0, 16\n"
      "st.d $s3, $a0, 24\n"
      "st.d $s4, $a0, 32\n"
      "st.d $s5, $a0, 40\n"
      "st.d $s6, $a0, 48\n"
      "st.d $s7, $a0, 56\n"
      "st.d $s8, $a0, 64\n"
      "st.d $fp, $a0, 72\n"
      "st.d $ra, $a0, 80\n"
      "st.d $sp, $a0, 88\n"
      "fst.d $fs0, $a0, 96\n"
      "fst.d $fs1, $a0, 104\n"
      "fst.d $fs2, $a0, 112\n"
      "fst.d $fs3, $a0, 120\n"
      "fst.d $fs4, $a0, 128\n"
      "fst.d $fs5, $a0, 136\n"
      "fst.d $fs6, $a0, 144\n"
      "fst.d $fs7, $a0, 152\n"
      "move $a0, $zero\n"
      "jr $ra\n"
    JSOS_ASM_END(jsos_setjmp));

__asm__(JSOS_ASM_BEGIN(jsos_longjmp)
      "ld.d $s0, $a0, 0\n"
      "ld.d $s1, $a0, 8\n"
      "ld.d $s2, $a0, 16\n"
      "ld.d $s3, $a0, 24\n"
      "ld.d $s4, $a0, 32\n"
      "ld.d $s5, $a0, 40\n"
      "ld.d $s6, $a0, 48\n"
      "ld.d $s7, $a0, 56\n"
      "ld.d $s8, $a0, 64\n"
      "ld.d $fp, $a0, 72\n"
      "ld.d $ra, $a0, 80\n"
      "ld.d $sp, $a0, 88\n"
      "fld.d $fs0, $a0, 96\n"
      "fld.d $fs1, $a0, 104\n"
      "fld.d $fs2, $a0, 112\n"
      "fld.d $fs3, $a0, 120\n"
      "fld.d $fs4, $a0, 128\n"
      "fld.d $fs5, $a0, 136\n"
      "fld.d $fs6, $a0, 144\n"
      "fld.d $fs7, $a0, 152\n"
      "addi.d $a0, $zero, 1\n"
      "jr $ra\n"
    JSOS_ASM_END(jsos_longjmp));  // just after the jsos_setjmp call
#else
#error "jsos_setjmp/jsos_longjmp: save and restore the callee-saved registers for this architecture"
#endif
#undef JSOS_ASM_BEGIN
#undef JSOS_ASM_END
