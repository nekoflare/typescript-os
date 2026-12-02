// loongarch64's exception entry (EENTRY, set by exceptions.c's
// jsos_arch_init: one for every exception and interrupt), the TLB refill
// handler (TLBRENTRY: mmu.c) and the machine error one (MERRENTRY).
//
// The entry saves every register on the interrupted stack (frame.h): the
// general-purpose ones, ERA, PRMD, ESTAT and BADV, and the FP ones, which
// the C it calls may use. It calls jsos_exception(frame, kind) and resumes
// the frame that returns: the same one, or another agent's (agent.c
// switched). Interrupts are off meanwhile (the CPU turned CRMD.IE off; ERTN
// takes PRMD.PIE back).
//
// Where the stack has no room left (it's below KS1: cpu.h's
// jsos_set_stack_limit), the frame goes on a stack for that, and
// jsos_exception is told so: what comes next is the report. KS0 holds $t0
// meanwhile.

#include "frame.h"
#include "loongarch64.h"

    .text
    .balign 4096
    .globl jsos_exception_entry
jsos_exception_entry:
    csrwr $t0, CSR_KS0
    csrrd $t0, CSR_KS1
    bltu $sp, $t0, 2f
    addi.d $t0, $sp, -JSOS_FRAME_BYTES
    st.d $sp, $t0, JSOS_FRAME_SP
    move $sp, $t0
    move $t0, $zero
    b 3f
2:  la.pcrel $t0, fault_stack_top
    addi.d $t0, $t0, -JSOS_FRAME_BYTES
    st.d $sp, $t0, JSOS_FRAME_SP
    move $sp, $t0
    csrwr $zero, CSR_KS1            // this stack will do for whatever else comes
    li.w $t0, JSOS_OUT_OF_STACK
3:  st.d $ra, $sp, JSOS_FRAME_R(1)
    st.d $tp, $sp, JSOS_FRAME_R(2)
    .irp n, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31
    st.d $r\n, $sp, JSOS_FRAME_R(\n)
    .endr
    move $a1, $t0
    csrrd $t0, CSR_KS0
    st.d $t0, $sp, JSOS_FRAME_R(12)
    csrrd $t0, CSR_ERA
    st.d $t0, $sp, JSOS_FRAME_ERA
    csrrd $t0, CSR_PRMD
    st.d $t0, $sp, JSOS_FRAME_PRMD
    csrrd $t0, CSR_ESTAT
    st.d $t0, $sp, JSOS_FRAME_ESTAT
    csrrd $t0, CSR_BADV
    st.d $t0, $sp, JSOS_FRAME_BADV
    .irp n, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31
    fst.d $f\n, $sp, JSOS_FRAME_F(\n)
    .endr
    movfcsr2gr $t0, $fcsr0
    st.d $t0, $sp, JSOS_FRAME_FCSR
    .irp n, 0, 1, 2, 3, 4, 5, 6, 7
    movcf2gr $t0, $fcc\n
    st.b $t0, $sp, JSOS_FRAME_FCC + \n
    .endr
    // $fp is still the interrupted code's: stack walks from the handler go
    // on into it.
    move $a0, $sp
    bl jsos_exception
    move $sp, $a0
    .irp n, 0, 1, 2, 3, 4, 5, 6, 7
    ld.b $t0, $sp, JSOS_FRAME_FCC + \n
    movgr2cf $fcc\n, $t0
    .endr
    ld.d $t0, $sp, JSOS_FRAME_FCSR
    movgr2fcsr $fcsr0, $t0
    .irp n, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31
    fld.d $f\n, $sp, JSOS_FRAME_F(\n)
    .endr
    ld.d $t0, $sp, JSOS_FRAME_ERA
    csrwr $t0, CSR_ERA
    ld.d $t0, $sp, JSOS_FRAME_PRMD
    csrwr $t0, CSR_PRMD
    ld.d $ra, $sp, JSOS_FRAME_R(1)
    ld.d $tp, $sp, JSOS_FRAME_R(2)
    .irp n, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31
    ld.d $r\n, $sp, JSOS_FRAME_R(\n)
    .endr
    ld.d $sp, $sp, JSOS_FRAME_SP
    ertn

// The TLB refill: the CPU is in direct address mode here, at TLBRENTRY's
// physical address (so this is position-independent), and asks for the
// even and odd pages around TLBRBADV: the walk through the tables PGD
// names (PGDH's or PGDL's) by the layout PWCL and PWCH give (mmu.c's). A
// 2 MiB page is a level-1 entry, which LDDIR passes on and LDPTE splits.
// Every directory entry leads to a table, the invalid ones to an empty page
// table: what isn't mapped is filled in as invalid, and its access then
// takes a page invalid exception through the entry above.
    .balign 4096
    .globl jsos_tlb_refill
jsos_tlb_refill:
    csrwr $t0, CSR_TLBRSAVE
    csrrd $t0, 0x1b                 // PGD
    lddir $t0, $t0, 3
    lddir $t0, $t0, 2
    lddir $t0, $t0, 1
    ldpte $t0, 0
    ldpte $t0, 1
    tlbfill
    csrrd $t0, CSR_TLBRSAVE
    ertn

// A machine error (a cache's ECC): the CPU stops (MERRENTRY, physical).
    .balign 4096
    .globl jsos_machine_error
jsos_machine_error:
    idle 0
    b jsos_machine_error

    .bss
    .balign 16
    .skip 65536
fault_stack_top:
