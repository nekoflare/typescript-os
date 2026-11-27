/* Kernel layout: higher half (as Limine requires), one segment per permission. */
OUTPUT_FORMAT(elf64-x86-64)
ENTRY(_start)

PHDRS
{
    limine_requests PT_LOAD FLAGS(0x06); /* RW */
    text PT_LOAD FLAGS(0x05);            /* RX */
    rodata PT_LOAD FLAGS(0x04);          /* R */
    data PT_LOAD FLAGS(0x06);            /* RW */
}

SECTIONS
{
    . = 0xffffffff80000000;

    .limine_requests : {
        KEEP(*(.limine_requests_start))
        KEEP(*(.limine_requests))
        KEEP(*(.limine_requests_end))
    } :limine_requests

    . = ALIGN(CONSTANT(MAXPAGESIZE));
    .text : { *(.text .text.*) } :text

    . = ALIGN(CONSTANT(MAXPAGESIZE));
    .rodata : { *(.rodata .rodata.*) } :rodata

    . = ALIGN(CONSTANT(MAXPAGESIZE));
    .data : { *(.data .data.*) } :data

    /* JS top-level bindings (emitted by jsosc): GC roots, scanned between these symbols. */
    jsos_roots : {
        __start_jsos_roots = .;
        KEEP(*(jsos_roots))
        __stop_jsos_roots = .;
    } :data

    /* Last in :data so its zeros aren't stored in the file. */
    .bss : { *(.bss .bss.*) *(COMMON) } :data

    /DISCARD/ : { *(.eh_frame*) *(.note .note.*) *(.comment) }
}
