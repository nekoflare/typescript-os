// aarch64's exception vectors (VBAR_EL1, set by exceptions.c's
// jsos_arch_init) and FP/SIMD save and restore for the scheduler.
//
// Exceptions come from EL1 on SP_EL1 (the second group of four), or from
// programs (EL0, AArch64: the third), whose frame is on the stack
// jsos_user_enter left. The entry saves x0-x30, ELR and SPSR on the interrupted
// stack (frame.h), calls jsos_exception(frame, kind), and resumes the frame
// it returns: the same one, or another agent's (agent.c switched). FP/SIMD
// registers aren't touched: the C it calls is built -mgeneral-regs-only,
// and the scheduler saves them when it switches.
//
// Where that stack has no room left (it's below TPIDRRO_EL0, which nobody
// else uses: cpu.h's jsos_set_stack_limit), the frame goes on a stack for
// that, and jsos_exception is told so: what comes next is the report.
// TPIDR_EL1 is where x0 is kept meanwhile.

#include "frame.h"

    .text
    .balign 2048
    .globl jsos_vectors
jsos_vectors:
// kind: 0-3 sync, IRQ, FIQ, SError from EL1h; 4-7 from EL1t (SP_EL0, which
// the kernel never uses); 8-11 from EL0 (programs); 12-15 from AArch32: none runs.
.macro slot kind
    .balign 128
    msr tpidr_el1, x0
    mrs x0, tpidrro_el0
    cmp sp, x0
    b.lo out_of_stack
    sub sp, sp, #JSOS_FRAME_BYTES
    mrs x0, tpidr_el1
    stp x0, x1, [sp, #0]
    mov x0, #\kind
    b entry
.endm
    slot 4
    slot 5
    slot 6
    slot 7
    slot 0
    slot 1
    slot 2
    slot 3
    slot 8
    slot 9
    slot 10
    slot 11
    slot 12
    slot 13
    slot 14
    slot 15

out_of_stack:
    msr tpidrro_el0, x1
    mov x1, sp
    ldr x0, =fault_stack_top
    sub x0, x0, #JSOS_FRAME_BYTES
    str x1, [x0, #JSOS_FRAME_SP]
    mov sp, x0
    mrs x0, tpidr_el1
    mrs x1, tpidrro_el0
    stp x0, x1, [sp, #0]
    msr tpidrro_el0, xzr            // this stack will do for whatever else comes
    mov x0, #JSOS_OUT_OF_STACK
    b entry
    .ltorg

entry:
    stp x2, x3, [sp, #16]
    stp x4, x5, [sp, #32]
    stp x6, x7, [sp, #48]
    stp x8, x9, [sp, #64]
    stp x10, x11, [sp, #80]
    stp x12, x13, [sp, #96]
    stp x14, x15, [sp, #112]
    stp x16, x17, [sp, #128]
    stp x18, x19, [sp, #144]
    stp x20, x21, [sp, #160]
    stp x22, x23, [sp, #176]
    stp x24, x25, [sp, #192]
    stp x26, x27, [sp, #208]
    stp x28, x29, [sp, #224]
    mrs x1, elr_el1
    stp x30, x1, [sp, #240]
    mrs x1, spsr_el1
    str x1, [sp, #JSOS_FRAME_SPSR]
    // x29 is still the interrupted code's frame pointer: stack walks from
    // the handler go on into it.
    mov x1, x0
    mov x0, sp
    bl jsos_exception
    mov sp, x0
    ldr x1, [sp, #JSOS_FRAME_SPSR]
    ldp x30, x0, [sp, #240]
    msr spsr_el1, x1
    msr elr_el1, x0
    ldp x0, x1, [sp, #0]
    ldp x2, x3, [sp, #16]
    ldp x4, x5, [sp, #32]
    ldp x6, x7, [sp, #48]
    ldp x8, x9, [sp, #64]
    ldp x10, x11, [sp, #80]
    ldp x12, x13, [sp, #96]
    ldp x14, x15, [sp, #112]
    ldp x16, x17, [sp, #128]
    ldp x18, x19, [sp, #144]
    ldp x20, x21, [sp, #160]
    ldp x22, x23, [sp, #176]
    ldp x24, x25, [sp, #192]
    ldp x26, x27, [sp, #208]
    ldp x28, x29, [sp, #224]
    add sp, sp, #JSOS_FRAME_BYTES
    eret

    .bss
    .balign 16
    .skip 65536
fault_stack_top:
    .text

// jsos_aarch64_fp_save(area), jsos_aarch64_fp_restore(area): q0-q31, FPCR
// and FPSR (JSOS_FP_STATE_BYTES, 16-byte aligned).
    .globl jsos_aarch64_fp_save
jsos_aarch64_fp_save:
    stp q0, q1, [x0, #0]
    stp q2, q3, [x0, #32]
    stp q4, q5, [x0, #64]
    stp q6, q7, [x0, #96]
    stp q8, q9, [x0, #128]
    stp q10, q11, [x0, #160]
    stp q12, q13, [x0, #192]
    stp q14, q15, [x0, #224]
    stp q16, q17, [x0, #256]
    stp q18, q19, [x0, #288]
    stp q20, q21, [x0, #320]
    stp q22, q23, [x0, #352]
    stp q24, q25, [x0, #384]
    stp q26, q27, [x0, #416]
    stp q28, q29, [x0, #448]
    stp q30, q31, [x0, #480]
    mrs x1, fpcr
    mrs x2, fpsr
    add x0, x0, #512
    stp x1, x2, [x0]
    ret

    .globl jsos_aarch64_fp_restore
jsos_aarch64_fp_restore:
    ldp q0, q1, [x0, #0]
    ldp q2, q3, [x0, #32]
    ldp q4, q5, [x0, #64]
    ldp q6, q7, [x0, #96]
    ldp q8, q9, [x0, #128]
    ldp q10, q11, [x0, #160]
    ldp q12, q13, [x0, #192]
    ldp q14, q15, [x0, #224]
    ldp q16, q17, [x0, #256]
    ldp q18, q19, [x0, #288]
    ldp q20, q21, [x0, #320]
    ldp q22, q23, [x0, #352]
    ldp q24, q25, [x0, #384]
    ldp q26, q27, [x0, #416]
    ldp q28, q29, [x0, #448]
    ldp q30, q31, [x0, #480]
    add x0, x0, #512
    ldp x1, x2, [x0]
    msr fpcr, x1
    msr fpsr, x2
    ret
