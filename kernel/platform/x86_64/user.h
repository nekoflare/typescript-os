// x86-64's user mode: the segments, in the order sysenter and sysexit count
// on, the kernel's code (which Limine's GDT has), its stack, and two nobody
// uses, then programs' code and stack.
#ifndef JSOS_X86_USER_H
#define JSOS_X86_USER_H

#define JSOS_KERNEL_CS 0x28
#define JSOS_KERNEL_SS 0x30
#define JSOS_USER_CS 0x4b
#define JSOS_USER_SS 0x53

#ifndef __ASSEMBLER__
#include <stdint.h>
#include "../user.h"

// user_entry.S
void jsos_user_enter(struct jsos_user *u);
extern char jsos_user_return[], jsos_user_sysenter[], jsos_sysenter_stack[];
extern char jsos_user_xrstor[], jsos_user_fxrstor[], jsos_user_fp_fault[];
extern uint64_t jsos_user_sp, *jsos_user_rsp0, jsos_user_has_sysexit, jsos_user_fp_failed;
extern struct jsos_user *jsos_user_current;
// irq.c: where the CPU finds the stack for what interrupts a program.
extern uint64_t *jsos_tss_rsp0;
#endif
#endif
