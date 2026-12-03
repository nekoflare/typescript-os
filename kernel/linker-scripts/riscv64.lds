/* The kernel for Limine: higher half (as Limine requires), one segment per
   permission. */
OUTPUT_FORMAT(elf64-littleriscv)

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

    .limine_requests : {
        KEEP(*(.limine_requests_start))
        KEEP(*(.limine_requests))
        KEEP(*(.limine_requests_end))
    } :limine_requests

    INCLUDE linker-scripts/sections.lds
}
