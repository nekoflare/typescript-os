/* The boot area and the symbols platform/ARCH/ (entry.S, mmu.c) finds the
   kernel's parts by, on aarch64 and loongarch64, after sections.ld in both
   of their linker scripts (linker-image.ld: the Image; linker-limine.ld:
   Limine's ELF). __image_start is the script's own: where the kernel
   starts. */

    /* The kernel's mappings (one permission each: code, read-only, the
       rest), and what the entry zeroes once the MMU is on. */
    __text_start = ADDR(.text);
    __rodata_start = ADDR(.rodata);
    __data_start = ADDR(.data);
    __bss_start = ADDR(.bss);
    __bss_end = ADDR(.bss) + SIZEOF(.bss);

    /* The boot area: on the Linux route zeroed before the MMU is on, so
       apart from .bss, which is zeroed after (Limine zeroes it with .bss);
       loongarch64's isn't zeroed (its mmu.c sets what it keeps there).
       Page tables for the kernel's mapping (one per 2 MiB of the kernel)
       and 64 more for the direct map and the first device mappings, then
       the stack the Linux route's entry runs on until the MMU is on. Not
       in the file, but in the Image's image_size. */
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
