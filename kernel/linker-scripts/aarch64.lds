/* The kernel for Limine, whose entry shares a boot area with the Image's
   route (image.lds): x86_64.lds's layout, and the boot area and symbols
   platform/aarch64/ finds the kernel's parts by (boot-area.lds: mmu.c's
   page-table pool). */
OUTPUT_FORMAT(elf64-littleaarch64)

ENTRY(_start)

PHDRS
{
    limine_requests PT_LOAD FLAGS(0x06); /* RW */
    text PT_LOAD FLAGS(0x05);            /* RX */
    rodata PT_LOAD FLAGS(0x04);          /* R */
    data PT_LOAD FLAGS(0x06);            /* RW */
    tls PT_TLS;                          /* the TLS image, inside data */
}

SECTIONS
{
    . = 0xffffffff80000000;
    __image_start = .;

    .limine_requests : {
        KEEP(*(.limine_requests_start))
        KEEP(*(.limine_requests))
        KEEP(*(.limine_requests_end))
    } :limine_requests

    INCLUDE linker-scripts/sections.lds
    INCLUDE linker-scripts/boot-area.lds
}
