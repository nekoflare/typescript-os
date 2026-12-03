// aarch64's entries: Limine's (_start, at the end) and, first, the aarch64
// Linux boot protocol's (Linux's
// Documentation/arch/arm64/booting.rst), from the Image header's branch
// (image.S). The bootloader leaves: the MMU and data cache off, interrupts
// masked, x0 the device tree's physical address, the Image anywhere 2 MiB
// aligned in RAM with image_size bytes free there, and the CPU at EL2 (a
// Raspberry Pi's firmware, U-Boot on most boards) or EL1 (under a
// hypervisor: Qualcomm's). Nothing here assumes a machine: what differs
// comes from ID registers, and the device tree is read in C.
//
//   1. At EL2: set EL2 up so EL1 runs untrapped (timers, FP/SIMD, the GIC's
//      system registers, ...), and drop to EL1. The kernel runs at EL1.
//   2. Known EL1 state: MMU off, FP/SIMD on, vectors that stop.
//   3. Zero the boot area (.boot: page table pool, this stack) and build
//      the page tables (mmu.c), still at the load address.
//   4. Throw away cache lines the boot area may have from before (it was
//      written with the cache off), load MAIR/TCR/TTBRs, flush the TLB,
//      and turn the MMU on from the identity-mapped page.
//   5. In the higher half: zero .bss, switch to kernel_stack, map the device
//      tree and RAM (linux_boot.c: jsos_boot), and call kmain.
//
// A failure before the MMU is on can't be printed (the UART is the device
// tree's, read once the MMU is on): the CPU stops in `hang`, x0 the reason.

#include "../stack.h"

// SCTLR_EL1 with the MMU off: little-endian, the bits RES1 in ARMv8.0
// (EOS, TSCXT, EIS, SPAN, nTLSMD, LSMAOE). On: also M, C, SA, I.
#define SCTLR_EL1_OFF 0x30d00800
#define SCTLR_EL1_ON (SCTLR_EL1_OFF | (1 << 0) | (1 << 2) | (1 << 3) | (1 << 12))

#define HCR_EL2_RW (1 << 31)    // EL1 is AArch64
#define HCR_EL2_E2H_BIT 34      // EL2 host mode (VHE): RES1 without FEAT_E2H0
#define SPSR_EL1H_MASKED 0x3c5  // EL1 with SP_EL1, D, A, I and F masked

// Registers by encoding, for assemblers that don't know their names.
#define ID_AA64MMFR0_EL1 S3_0_C0_C7_0
#define HFGRTR_EL2 S3_4_C1_C1_4
#define HFGWTR_EL2 S3_4_C1_C1_5
#define HFGITR_EL2 S3_4_C1_C1_6
#define HDFGRTR_EL2 S3_4_C3_C1_4
#define HDFGWTR_EL2 S3_4_C3_C1_5
#define HCRX_EL2 S3_4_C1_C2_2
#define ICC_SRE_EL2 S3_4_C12_C9_5
#define ICH_HCR_EL2 S3_4_C12_C11_0
#define SCTLR_EL12 S3_5_C1_C0_0
#define TTBR0_EL12 S3_5_C2_C0_0
#define TTBR1_EL12 S3_5_C2_C0_1
#define TCR_EL12 S3_5_C2_C0_2
#define MAIR_EL12 S3_5_C10_C2_0

// Everything up to the MMU going on runs where the bootloader put the
// Image, so it's in .text.boot, which may only refer to things PC-relatively
// (kernel/GNUmakefile checks its relocations): the load address is whatever
// adrp gives, never a constant. The link addresses it needs (where the
// higher half is) are data: `link_addresses`, read PC-relatively.
    .section .text.boot, "ax"
    .globl jsos_linux_entry
jsos_linux_entry:
    mov x19, x0                     // the device tree (physical)
    adrp x20, __image_start         // where the Image is (PC-relative: physical)
    add x20, x20, :lo12:__image_start
    mrs x21, CurrentEL
    lsr x21, x21, #2
    cmp x21, #1
    b.eq el1
    cmp x21, #2
    mov x0, #0x100                  // reason: not entered at EL1 or EL2
    b.ne hang

// ---------------------------------------------------------------- 1. EL2 -> EL1
el2:
    // Does E2H stay set (no FEAT_E2H0)? Then EL2's registers have VHE's
    // layout, and EL1's are reached through *_EL12.
    mov x0, #HCR_EL2_RW
    msr hcr_el2, x0
    isb
    mrs x22, hcr_el2
    ubfx x22, x22, #HCR_EL2_E2H_BIT, #1
    bl el2_traps

    // EL1 starts with its MMU off, whatever firmware left there.
    mov x0, #(SCTLR_EL1_OFF & 0xffff)
    movk x0, #(SCTLR_EL1_OFF >> 16), lsl #16
    cbnz x22, 7f
    msr sctlr_el1, x0
    b 8f
7:  msr SCTLR_EL12, x0
8:  mov x0, #SPSR_EL1H_MASKED
    msr spsr_el2, x0
    adr x0, el1
    msr elr_el2, x0
    isb
    eret

// EL2's setup for an untrapped EL1, either route's (Limine's: _start):
// x22 is HCR_EL2.E2H (VHE's register layouts). Uses x0 and x1.
el2_traps:
    // EL1 gets the physical timer and counter, FP/SIMD (and SVE) untrapped.
    cbnz x22, 1f
    mov x0, #3                      // CNTHCTL_EL2: EL1PCEN, EL1PCTEN
    mov x1, #0x22ff                 // CPTR_EL2: its RES1 bits; TFP, TZ, TTA, TCPAC clear
    b 2f
1:  mov x0, #(3 << 10)              // CNTHCTL_EL2 (E2H): EL1PCTEN, EL1PCEN
    mov x1, #(3 << 20)              // CPTR_EL2 (E2H): FPEN, as CPACR_EL1's
2:  msr cnthctl_el2, x0
    msr cptr_el2, x1
    msr cntvoff_el2, xzr
    msr vttbr_el2, xzr              // no stage 2 translation
    msr hstr_el2, xzr

    // MDCR_EL2: EL1 gets all of the PMU's counters (HPMN), traps nothing.
    mrs x0, id_aa64dfr0_el1
    ubfx x0, x0, #8, #4             // PMUVer: 0 none, 0xf IMPLEMENTATION DEFINED
    mov x1, #0
    cbz x0, 3f
    cmp x0, #0xf
    b.eq 3f
    mrs x1, pmcr_el0
    ubfx x1, x1, #11, #5            // N
3:  msr mdcr_el2, x1

    // EL1 sees this CPU's IDs.
    mrs x0, midr_el1
    msr vpidr_el2, x0
    mrs x0, mpidr_el1
    msr vmpidr_el2, x0

    // A GICv3/v4: its system register interface for EL1 (SRE, Enable), and
    // no virtual interrupts. A GICv2 (the Raspberry Pi 5's) needs nothing.
    mrs x0, id_aa64pfr0_el1
    ubfx x0, x0, #24, #4            // GIC
    cbz x0, 4f
    mrs x0, ICC_SRE_EL2
    orr x0, x0, #(1 << 0)           // SRE
    orr x0, x0, #(1 << 3)           // Enable: EL1 may use ICC_SRE_EL1
    msr ICC_SRE_EL2, x0
    isb
    msr ICH_HCR_EL2, xzr
4:
    // Fine-grained traps (FEAT_FGT) and HCRX_EL2 (FEAT_HCX): firmware may
    // leave them set, and EL1 has nowhere to go when one fires.
    mrs x0, ID_AA64MMFR0_EL1
    ubfx x0, x0, #56, #4            // FGT
    cbz x0, 5f
    msr HFGRTR_EL2, xzr
    msr HFGWTR_EL2, xzr
    msr HFGITR_EL2, xzr
    msr HDFGRTR_EL2, xzr
    msr HDFGWTR_EL2, xzr
5:  mrs x0, id_aa64mmfr1_el1
    ubfx x0, x0, #40, #4            // HCX
    cbz x0, 6f
    msr HCRX_EL2, xzr
6:  ret

// ---------------------------------------------------------------- 2. EL1
el1:
    msr daifset, #0xf
    mov x0, #(SCTLR_EL1_OFF & 0xffff)
    movk x0, #(SCTLR_EL1_OFF >> 16), lsl #16
    msr sctlr_el1, x0
    mov x0, #(3 << 20)              // CPACR_EL1.FPEN: FP/SIMD untrapped (compiled code uses it)
    msr cpacr_el1, x0
    adrp x0, jsos_boot_vectors
    add x0, x0, :lo12:jsos_boot_vectors
    msr vbar_el1, x0
    isb

// ---------------------------------------------------------------- 3. stage one
    // The MMU is off, so these are plain stores to memory.
    adrp x0, __boot_start
    add x0, x0, :lo12:__boot_start
    adrp x1, __boot_end
    add x1, x1, :lo12:__boot_end
1:  stp xzr, xzr, [x0], #16
    cmp x0, x1
    b.lo 1b
    adrp x0, __boot_stack_top
    add x0, x0, :lo12:__boot_stack_top
    mov sp, x0
    mov x29, #0
    mov x30, #0
    mov x0, x20
    adrp x1, link_addresses
    ldr x1, [x1, :lo12:link_addresses]  // __image_start's link address
    bl jsos_boot_map_early
    cbnz x0, hang

// ---------------------------------------------------------------- 4. the MMU on
    // The boot area was written past the cache: any line it has there is
    // stale. (The rest of the Image the bootloader cleaned to the point of
    // coherency, as the protocol asks.)
    adrp x0, __boot_start
    add x0, x0, :lo12:__boot_start
    adrp x1, __boot_end
    add x1, x1, :lo12:__boot_end
    mrs x2, ctr_el0
    ubfx x2, x2, #16, #4            // DminLine: log2 of the smallest line, in words
    mov x3, #4
    lsl x3, x3, x2
    sub x2, x3, #1
    bic x0, x0, x2
2:  dc ivac, x0
    add x0, x0, x3
    cmp x0, x1
    b.lo 2b
    dsb sy

    adrp x0, jsos_boot_regs
    add x0, x0, :lo12:jsos_boot_regs
    ldp x1, x2, [x0]
    msr mair_el1, x1
    msr tcr_el1, x2
    ldp x1, x2, [x0, #16]
    msr ttbr0_el1, x1
    msr ttbr1_el1, x2
    isb
    tlbi vmalle1                    // whatever firmware's translations left
    dsb nsh
    isb
    adrp x1, link_addresses
    add x1, x1, :lo12:link_addresses
    ldr x1, [x1, #8]                // higher_half's link address
    mov x0, #(SCTLR_EL1_ON & 0xffff)
    movk x0, #(SCTLR_EL1_ON >> 16), lsl #16
    b enable_mmu

// Identity-mapped (TTBR0: virtual = physical here), so the instruction
// after the MMU goes on is where it was.
    .balign 64
    .globl jsos_idmap_start, jsos_idmap_end
jsos_idmap_start:
enable_mmu:
    msr sctlr_el1, x0
    isb
    ic iallu                        // what was fetched with the MMU off
    dsb nsh
    isb
    br x1
jsos_idmap_end:

hang:
    wfe
    b hang

// The link addresses .text.boot needs (absolute: data, not code).
    .section .rodata, "a"
    .balign 16
link_addresses:
    .quad __image_start
    .quad higher_half

    .text

// ---------------------------------------------------------------- 5. the higher half
higher_half:
    ldr x0, =jsos_boot_vectors
    msr vbar_el1, x0
    isb
    // .bss: zeroed here, through the cache (it holds kernel_stack, 4 MiB).
    ldr x0, =__bss_start
    ldr x1, =__bss_end
1:  cmp x0, x1
    b.hs 2f
    stp xzr, xzr, [x0], #16
    b 1b
2:  ldr x0, =kernel_stack + KERNEL_STACK_SIZE
    mov sp, x0
    mov x29, #0
    mov x30, #0
    mov x0, x19
    bl jsos_linux_boot              // linux_boot.c: fills jsos_boot (bootinfo.h)
    mov x0, #0                      // kmain(boot_info): jsos_boot is filled already
    bl kmain                        // boot.c
    mov x0, #0x200                  // reason: kmain returned
    b hang
    .ltorg

// ---------------------------------------------------------------- Limine
// Limine's entry (linker-scripts/aarch64.lds; base revision 6, limine_boot.c): the
// MMU on with Limine's tables (the kernel at its link address and the
// direct map in TTBR1, an identity map in TTBR0), caches on, interrupts
// masked, FP/SIMD trapped (CPACR_EL1 = 0), SP on a stack of Limine's. At
// EL1, or, when firmware ran at EL2, at EL2 with VHE (HCR_EL2.{E2H, TGE}
// set: the *_EL1 names reach EL2's registers). Then EL2 is set up as on
// the Linux route and the CPU drops to EL1 on the same tables: EL2's
// SCTLR, TCR, MAIR and TTBRs (EL1's layout, under E2H) copied into EL1's.
// kmain gets limine.c's boot info, which takes the tables over (mmu.c).
    .globl _start
_start:
    msr daifset, #0xf
    mrs x0, CurrentEL
    lsr x0, x0, #2
    cmp x0, #2
    b.ne 1f
    mov x22, #1                     // never at EL2 without VHE
    bl el2_traps
    mrs x0, sctlr_el1
    msr SCTLR_EL12, x0
    mrs x0, tcr_el1
    msr TCR_EL12, x0
    mrs x0, mair_el1
    msr MAIR_EL12, x0
    mrs x0, ttbr0_el1
    msr TTBR0_EL12, x0
    mrs x0, ttbr1_el1
    msr TTBR1_EL12, x0
    // E2H stays (it may be RES1); TGE clear: EL1 runs, and takes its interrupts.
    mov x0, #HCR_EL2_RW
    orr x0, x0, #(1 << HCR_EL2_E2H_BIT)
    msr hcr_el2, x0
    mov x0, #SPSR_EL1H_MASKED
    msr spsr_el2, x0
    adr x0, 1f
    msr elr_el2, x0
    isb
    eret
1:  msr spsel, #1                   // SP_EL1: Limine enters on SP_EL0 (PSTATE.SP 0)
    mov x0, #(3 << 20)              // CPACR_EL1.FPEN: FP/SIMD untrapped
    msr cpacr_el1, x0
    ldr x0, =jsos_boot_vectors
    msr vbar_el1, x0
    isb
    tlbi vmalle1                    // whatever EL1's regime cached before
    dsb nsh
    isb
    ldr x0, =kernel_stack + KERNEL_STACK_SIZE
    mov sp, x0
    mov x29, #0
    mov x30, #0
    ldr x0, =jsos_aarch64_limine_boot  // kmain(boot_info): limine.c
    bl kmain
    mov x0, #0x200                  // reason: kmain returned
    b hang
    .ltorg

// Until the port installs its own: every exception stops here, in a loop
// whose address says which (VBAR_EL1 + 0x80 * n).
    .balign 2048
    .globl jsos_boot_vectors
jsos_boot_vectors:
    .rept 16
    wfe
    b . - 4
    .balign 128
    .endr
