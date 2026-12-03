// Entering user mode, and coming back from it (user.c, irq.c).
//
// A program's call is sysenter (Intel's; an AMD CPU has none in 64-bit mode,
// and what it raises for it is taken for one: src/posix/cpu.ts). The CPU
// keeps nothing of where that was, so the program says: its stack pointer is
// in r10, and where it goes on, right after the instruction, in r11. The way
// back is sysexit, which takes rcx and rdx for that, wherever the call simply
// ends; iretq otherwise, and wherever there's no sysenter, as there's no
// sysexit then.

#include "../user.h"
#include "user.h"

#define REG(n) (8 * (n))
#define RAX REG(0)
#define RCX REG(1)
#define RDX REG(2)
#define RBX REG(3)
#define RSP REG(4)
#define RBP REG(5)
#define RSI REG(6)
#define RDI REG(7)
#define R8 REG(8)
#define R9 REG(9)
#define R10 REG(10)
#define R11 REG(11)
#define R12 REG(12)
#define R13 REG(13)
#define R14 REG(14)
#define R15 REG(15)
#define RIP REG(16)
#define RFLAGS REG(17)

    .text

// void jsos_user_enter(struct jsos_user *u), with interrupts off: returns
// when something stops the program, its general registers saved.
    .globl jsos_user_enter
jsos_user_enter:
    push %rbp
    push %rbx
    push %r12
    push %r13
    push %r14
    push %r15
    mov %rsp, jsos_user_sp(%rip)
    mov jsos_user_rsp0(%rip), %rax      // where an interrupt's frame goes (the TSS's)
    mov %rsp, (%rax)
    mov %rdi, jsos_user_current(%rip)
    // Its FPU's and vector registers, as XSAVE or FXSAVE has them (fpu.c). What
    // can't be loaded raises a #GP here, after which irq.c goes on at
    // jsos_user_fp_fault.
    mov jsos_x86_xcr0(%rip), %rax
    test %rax, %rax
    jz 1f
    mov %rax, %rdx
    shr $32, %rdx
    .globl jsos_user_xrstor
jsos_user_xrstor:
    xrstor64 JSOS_USER_FP(%rdi)
    jmp 2f
1:
    .globl jsos_user_fxrstor
jsos_user_fxrstor:
    fxrstor64 JSOS_USER_FP(%rdi)
2:
    cmpl $0, JSOS_USER_QUICK(%rdi)
    jne quick

    // (Its code and stack segments: user.c checked them.)
    movzwl JSOS_USER_SEG_SS(%rdi), %eax
    push %rax
    pushq RSP(%rdi)
    pushq RFLAGS(%rdi)
    movzwl JSOS_USER_SEG_CS(%rdi), %eax
    push %rax
    pushq RIP(%rdi)
    mov RAX(%rdi), %rax
    mov RCX(%rdi), %rcx
    mov RDX(%rdi), %rdx
    mov RBX(%rdi), %rbx
    mov RBP(%rdi), %rbp
    mov RSI(%rdi), %rsi
    mov R8(%rdi), %r8
    mov R9(%rdi), %r9
    mov R10(%rdi), %r10
    mov R11(%rdi), %r11
    mov R12(%rdi), %r12
    mov R13(%rdi), %r13
    mov R14(%rdi), %r14
    mov R15(%rdi), %r15
    mov RDI(%rdi), %rdi
    iretq

quick:
    movl $0, JSOS_USER_QUICK(%rdi)
    // (Its flags, but with interrupts off until the last moment.)
    mov RFLAGS(%rdi), %rax
    and $~0x300, %rax
    push %rax
    popfq
    mov RAX(%rdi), %rax
    mov RSP(%rdi), %rcx
    mov RIP(%rdi), %rdx
    mov RBX(%rdi), %rbx
    mov RBP(%rdi), %rbp
    mov RSI(%rdi), %rsi
    mov R8(%rdi), %r8
    mov R9(%rdi), %r9
    mov R10(%rdi), %r10
    mov R11(%rdi), %r11
    mov R12(%rdi), %r12
    mov R13(%rdi), %r13
    mov R14(%rdi), %r14
    mov R15(%rdi), %r15
    mov RDI(%rdi), %rdi
    sti
    sysexitq

// Where a program that was stopped by an interrupt or an exception is left
// (irq.c): on the stack jsos_user_enter left, interrupts off.
    .globl jsos_user_return
jsos_user_return:
    pop %r15
    pop %r14
    pop %r13
    pop %r12
    pop %rbx
    pop %rbp
    ret

// What the program's registers were to be couldn't be loaded (irq.c, from
// the #GP of jsos_user_xrstor or jsos_user_fxrstor): it never ran, and
// jsos_arch_user_run says why.
    .globl jsos_user_fp_fault
jsos_user_fp_fault:
    movl $1, jsos_user_fp_failed(%rip)
    mov jsos_user_sp(%rip), %rsp
    jmp jsos_user_return

// sysenter: interrupts are off, the stack is sysenter_stack, everything else
// the program's. Its flags may be of any kind, and what comes next mustn't be
// stepped through (TF) or fail (NT): a #DB for the former comes first, which
// irq.c lets go on without it.
    .globl jsos_user_sysenter
jsos_user_sysenter:
    push %rax
    pushfq
    push $2
    popfq
    mov jsos_user_current(%rip), %rax
    mov %rbx, RBX(%rax)
    mov %rcx, RCX(%rax)
    mov %rdx, RDX(%rax)
    mov %rbp, RBP(%rax)
    mov %rsi, RSI(%rax)
    mov %rdi, RDI(%rax)
    mov %r8, R8(%rax)
    mov %r9, R9(%rax)
    mov %r10, R10(%rax)
    mov %r10, RSP(%rax)
    mov %r11, R11(%rax)
    sub $2, %r11
    mov %r11, RIP(%rax)
    mov %r12, R12(%rax)
    mov %r13, R13(%rax)
    mov %r14, R14(%rax)
    mov %r15, R15(%rax)
    pop %rcx
    and $0x40dd5, %ecx                  // those that are a program's: CF, PF, AF, ZF, SF, TF, DF, OF, AC
    or $0x202, %ecx
    mov %rcx, RFLAGS(%rax)
    pop %rcx
    mov %rcx, RAX(%rax)
    movl $JSOS_USER_CALL, JSOS_USER_REASON(%rax)
    movl $1, jsos_user_has_sysexit(%rip)
    mov jsos_user_sp(%rip), %rsp
    jmp jsos_user_return

    .bss
    .balign 16
    .skip 256
    .globl jsos_sysenter_stack
jsos_sysenter_stack:
    .balign 8
    .globl jsos_user_sp, jsos_user_current, jsos_user_rsp0, jsos_user_has_sysexit, jsos_user_fp_failed
jsos_user_sp:
    .quad 0
jsos_user_current:
    .quad 0
jsos_user_rsp0:
    .quad 0
jsos_user_has_sysexit:
    .quad 0
jsos_user_fp_failed:
    .quad 0

    .section .note.GNU-stack, "", @progbits
