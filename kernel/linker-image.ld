/* The Linux boot protocol's Image (aarch64, riscv64; kernel/Makefile `make
   image`): the bootloader loads the flat file (objcopy -O binary) anywhere
   suitably aligned, with the MMU off, and jumps to its first byte, the
   header's branch (platform/ARCH/image.S). The same sections as linker.ld
   (sections.ld), linked at the same higher-half address: the entry runs
   position-independently until it has mapped the kernel there. */
ENTRY(jsos_image_header)

PHDRS
{
    text PT_LOAD FLAGS(0x05);   /* RX */
    rodata PT_LOAD FLAGS(0x04); /* R */
    data PT_LOAD FLAGS(0x06);   /* RW */
    tls PT_TLS;                 /* the TLS image, inside data */
}

SECTIONS
{
    . = 0xffffffff80000000;
    __image_start = .;

    /* First: the header is the Image's first 64 bytes. */
    .image_header : { KEEP(*(.image_header)) } :text

    INCLUDE sections.ld

    /* The kernel's mappings (one permission each: code, read-only, the
       rest), and what the entry zeroes once the MMU is on. */
    __rodata_start = ADDR(.rodata);
    __data_start = ADDR(.data);
    __bss_start = ADDR(.bss);
    __bss_end = ADDR(.bss) + SIZEOF(.bss);

    /* The boot area (platform/ARCH/): zeroed before the MMU is on, so
       apart from .bss, which is zeroed after. Page tables for the kernel's
       mapping (one per 2 MiB of the kernel) and 64 more for the direct
       map and the first device mappings, then the stack the entry runs on
       until the MMU is on. Not in the file, but in image_size. */
    . = ALIGN(4096);
    __boot_table_pages = (. - __image_start) / 0x200000 + 72;
    .boot (NOLOAD) : {
        __boot_start = .;
        *(.boot.bss .boot.bss.*)
        . = ALIGN(4096);
        __boot_tables = .;
        . += __boot_table_pages * 4096;
        __boot_tables_end = .;
        . += 0x4000;
        __boot_stack_top = .;
        __boot_end = .;
    } :data

    /* The header's image_size: what the bootloader must leave free, the
       zeroed .bss included. */
    __image_end = .;
    __image_size = __image_end - __image_start;
}
