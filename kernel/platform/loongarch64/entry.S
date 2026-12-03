// loongarch64's entries: the Linux boot protocol's (jsos_linux_entry, from
// the Image header: image.S) and Limine's (_start, at the end).
//
// The Image's: QEMU's -kernel leaves the CPU at PLV0 in direct address mode
// (DA: addresses are physical), interrupts off, at the Image's physical
// address, with $a0-$a2 the boot information (linux_boot.c).
//
//   1. Known state: DA mode with caches on (CC), no interrupts, FP on, the
//      boot area's stack.
//   2. The kernel's page tables (mmu.c, which runs where it was loaded: it
//      refers to everything PC-relatively), loaded with the refill handler.
//   3. The lower half a window onto physical memory (DMW0, cached), so that
//      turning paging on goes on running here; paging on.
//   4. In the higher half: zero .bss, switch to kernel_stack, map RAM
//      (linux_boot.c, which closes the window) and call kmain.
//
// A failure before then can't be printed (the UART is the device tree's,
// read later): the CPU stops in `hang`.

#include "../stack.h"
#include "loongarch64.h"

    .section .text.boot, "ax"
    .globl jsos_linux_entry
jsos_linux_entry:
    li.w $t0, CRMD_DA | CRMD_DATF_CC | CRMD_DATM_CC
    csrwr $t0, CSR_CRMD
    csrwr $zero, CSR_ECFG
    li.w $t0, EUEN_FPE
    csrwr $t0, CSR_EUEN
    move $s0, $a0
    move $s1, $a1
    move $s2, $a2
    la.pcrel $sp, __boot_stack_top
    la.pcrel $s3, __image_start     // where the Image is (PC-relative: physical)
    move $a0, $s3
    la.pcrel $t0, link_addresses
    ld.d $a1, $t0, 0                // where it's linked
    bl jsos_loongarch_boot_tables
    bnez $a0, hang
    li.w $t0, 0x11                  // DMW0: VSEG 0, coherent cached, PLV0
    csrwr $t0, CSR_DMW0
    li.w $t0, CRMD_PG | CRMD_DATF_CC | CRMD_DATM_CC
    csrwr $t0, CSR_CRMD
    la.pcrel $t0, link_addresses
    ld.d $t0, $t0, 8
    jr $t0
hang:
    idle 0
    b hang

    .balign 8
link_addresses:
    .quad __image_start
    .quad higher_half

    .text
higher_half:
    la.pcrel $t0, jsos_boot_exceptions
    csrwr $t0, CSR_EENTRY
    // .bss: zeroed here (it holds kernel_stack, 4 MiB).
    la.pcrel $t0, __bss_start
    la.pcrel $t1, __bss_end
1:  bgeu $t0, $t1, 2f
    st.d $zero, $t0, 0
    st.d $zero, $t0, 8
    addi.d $t0, $t0, 16
    b 1b
2:  la.pcrel $sp, kernel_stack
    li.w $t0, KERNEL_STACK_SIZE
    add.d $sp, $sp, $t0
    move $fp, $zero
    move $ra, $zero
    move $a0, $s0
    move $a1, $s1
    move $a2, $s2
    move $a3, $s3
    bl jsos_linux_boot              // linux_boot.c: fills jsos_boot (bootinfo.h)
    move $a0, $zero                 // kmain(boot_info): jsos_boot is filled already
    bl kmain                        // boot.c
3:  idle 0
    b 3b

// ---------------------------------------------------------------- Limine
// Limine's entry (linker-scripts/loongarch64.lds; base revision 6, limine_boot.c): PLV0, paging
// on with Limine's tables (the kernel at its link address, the direct map),
// DMW0 a window onto physical memory, interrupts off, FP off (EUEN 0), $sp
// on a stack of Limine's. kmain gets limine.c's boot info, which loads the
// kernel's own tables.
    .globl _start
_start:
    li.w $t0, EUEN_FPE
    csrwr $t0, CSR_EUEN
    csrwr $zero, CSR_ECFG
    la.pcrel $t0, jsos_boot_exceptions
    csrwr $t0, CSR_EENTRY
    la.pcrel $sp, kernel_stack
    li.w $t0, KERNEL_STACK_SIZE
    add.d $sp, $sp, $t0
    move $fp, $zero
    move $ra, $zero
    la.pcrel $a0, jsos_loongarch_limine_boot
    bl kmain
    b 3b

// Until exceptions.c installs the entry: every exception stops here.
    .balign 4096
jsos_boot_exceptions:
    idle 0
    b jsos_boot_exceptions
