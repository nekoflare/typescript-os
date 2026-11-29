/* aarch64's kernel for Limine: linker.ld's layout, and the boot area and
   symbols platform/aarch64/ shares with the Image's route (boot-area.ld:
   mmu.c's page-table pool). */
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

    INCLUDE sections.ld
    INCLUDE boot-area.ld
}
