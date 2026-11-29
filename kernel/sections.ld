/* The kernel's sections, after what comes first in each linker script
   (linker.ld: Limine's requests; linker-image.ld: the Image header). Both
   define the text, rodata and data segments. */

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

    /* One record per compiled JS module (jsosc's module mode), walked by
       jsos_modules_start (runtime/src/global.c). */
    jsos_modules : {
        KEEP(*(jsos_modules))
    } :data

    /* Last in :data so its zeros aren't stored in the file. */
    .bss : { *(.bss .bss.*) *(COMMON) } :data

    /DISCARD/ : { *(.eh_frame*) *(.note .note.*) *(.comment) }
