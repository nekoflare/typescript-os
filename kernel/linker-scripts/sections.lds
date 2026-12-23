/* The kernel's sections, after what comes first in each linker script
   (ARCH.lds: Limine's requests; image.lds: the Image header). Both define
   the text, rodata and data segments. */

    . = ALIGN(CONSTANT(MAXPAGESIZE));
    .text : { *(.text .text.*) } :text

    . = ALIGN(CONSTANT(MAXPAGESIZE));
    .rodata : { *(.rodata .rodata.*) *(.srodata .srodata.*) } :rodata
    /* What libraries may use of the kernel (tools/libraries.mjs), which the
       loader finds by name. */
    jsos_exports : { KEEP(*(jsos_exports)) } :rodata
    /* The build ID (--build-id). */
    .note.gnu.build-id : { *(.note.gnu.build-id) } :rodata

    . = ALIGN(CONSTANT(MAXPAGESIZE));
    .data : { *(.data .data.*) *(.sdata .sdata.*) } :data
    /* Placed, so that ld.lld doesn't put them among the TLS sections. */
    .got : { *(.got .got.*) } :data
    .got.plt : { *(.got.plt) } :data

    /* Thread-local storage: the TLS image, each agent's state (the
       runtime's JSOS_AGENT variables, the compiled modules' bindings and
       inline caches; runtime/src/tls.h). An agent's block starts as a copy
       of it; boot.c makes the first agent's from these symbols. It starts
       at its alignment: lld puts the thread pointer at the end rounded up
       from there, and runtime/src/tls.c assumes the start is aligned. The
       inline caches come first, together: a minor collection scans only
       those written since the last one (runtime/src/gc.c, "roots"). Method
       calls' come first of those: each is a 64-byte line of its own, so
       together they take no padding. The
       alignment is an assignment, as GNU ld takes only constants for a
       section's ALIGN. */
    . = ALIGN(MAX(ALIGNOF(.tdata), ALIGNOF(.tbss)));
    .tdata : {
        __tdata_start = .;
        __jsos_ics_start = .;
        *(.tdata.jsos_call_ics)
        *(.tdata.jsos_ics)
        __jsos_ics_end = .;
        *(.tdata .tdata.*)
        __tdata_end = .;
    } :data :tls
    .tbss : {
        *(.tbss .tbss.*) *(.tcommon)
        __tbss_end = .;
    } :data :tls
    __tls_align = MAX(ALIGNOF(.tdata), ALIGNOF(.tbss));

    /* One record per compiled JS module (jsosc's module mode), walked by
       jsos_modules_start (runtime/src/global.c). */
    jsos_modules : {
        KEEP(*(jsos_modules))
    } :data
    /* And one for each that import() may give (runtime/src/library.h). */
    jsos_namespaces : {
        KEEP(*(jsos_namespaces))
    } :data
    /* And one for each in a library that the kernel's modules, or other
       libraries, import (struct jsos_late there). */
    jsos_late : {
        KEEP(*(jsos_late))
    } :data

    /* Last in :data so its zeros aren't stored in the file. */
    /* 16-byte aligned at both ends: entry code zeroes it 16 bytes at a time. */
    .bss : ALIGN(16) { *(.sbss .sbss.*) *(.bss .bss.*) *(COMMON) . = ALIGN(16); } :data

    /DISCARD/ : { *(.eh_frame*) *(.note .note.*) *(.comment) *(.ARM.attributes) *(.riscv.attributes) }
