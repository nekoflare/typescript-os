// Entering user mode (EL0), and coming back from it (user.c; what stops a
// program comes by vectors.S and exceptions.c).

#include "../user.h"
#include "frame.h"

#define SP_AT 248
#define PC_AT 256
#define PSTATE_AT 264

    .text

// void jsos_user_enter(struct jsos_user *u), with interrupts masked: returns
// when something stops the program, its general registers saved.
    .globl jsos_user_enter
jsos_user_enter:
    stp x29, x30, [sp, #-176]!
    mov x29, sp
    stp x19, x20, [sp, #16]
    stp x21, x22, [sp, #32]
    stp x23, x24, [sp, #48]
    stp x25, x26, [sp, #64]
    stp x27, x28, [sp, #80]
    stp d8, d9, [sp, #96]
    stp d10, d11, [sp, #112]
    stp d12, d13, [sp, #128]
    stp d14, d15, [sp, #144]
    str x0, [sp, #160]
    mov x19, x0
    add x0, x19, #JSOS_USER_FP
    bl jsos_aarch64_fp_restore
    ldr x0, [x19, #SP_AT]
    ldr x1, [x19, #PC_AT]
    ldr x2, [x19, #PSTATE_AT]
    ldr x3, [x19, #JSOS_USER_TP]
    msr sp_el0, x0
    msr elr_el1, x1
    msr spsr_el1, x2
    msr tpidr_el0, x3
    mov x30, x19
    ldp x0, x1, [x30, #0]
    ldp x2, x3, [x30, #16]
    ldp x4, x5, [x30, #32]
    ldp x6, x7, [x30, #48]
    ldp x8, x9, [x30, #64]
    ldp x10, x11, [x30, #80]
    ldp x12, x13, [x30, #96]
    ldp x14, x15, [x30, #112]
    ldp x16, x17, [x30, #128]
    ldp x18, x19, [x30, #144]
    ldp x20, x21, [x30, #160]
    ldp x22, x23, [x30, #176]
    ldp x24, x25, [x30, #192]
    ldp x26, x27, [x30, #208]
    ldp x28, x29, [x30, #224]
    ldr x30, [x30, #240]
    eret

// Where a program that was stopped is left (exceptions.c): on the stack
// jsos_user_enter left, interrupts masked; what's in the FP/SIMD registers is
// still the program's.
    .globl jsos_user_return
jsos_user_return:
    ldr x0, [sp, #160]
    add x0, x0, #JSOS_USER_FP
    bl jsos_aarch64_fp_save
    msr fpcr, xzr
    msr fpsr, xzr
    ldp d14, d15, [sp, #144]
    ldp d12, d13, [sp, #128]
    ldp d10, d11, [sp, #112]
    ldp d8, d9, [sp, #96]
    ldp x27, x28, [sp, #80]
    ldp x25, x26, [sp, #64]
    ldp x23, x24, [sp, #48]
    ldp x21, x22, [sp, #32]
    ldp x19, x20, [sp, #16]
    ldp x29, x30, [sp], #176
    ret
