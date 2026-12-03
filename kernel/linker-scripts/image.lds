/* The Linux boot protocol's Image (aarch64, riscv64, loongarch64;
   kernel/GNUmakefile's `make image`): the bootloader loads the flat file
   (objcopy -O binary) anywhere suitably aligned (loongarch64's: where its
   header says), with the MMU off, and jumps to its first byte, the
   header's branch (platform/ARCH/image.S; loongarch64's says where its
   entry is). The same sections as ARCH.lds
   (sections.lds), linked at the same higher-half address: the entry runs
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

    INCLUDE linker-scripts/sections.lds

    INCLUDE linker-scripts/boot-area.lds

    /* The header's image_size: what the bootloader must leave free, the
       zeroed .bss included. */
    __image_end = .;
    __image_size = __image_end - __image_start;
}
