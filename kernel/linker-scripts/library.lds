/* A library (libraries.json): modules' objects linked into one relocatable
   object (ld -r), with one section of each kind for the loader to place. The
   thread-local storage is laid out as the kernel's is (sections.lds), but the
   inline caches, first there too, are a section of their own: the loader says
   how many bytes of them there are. */
SECTIONS
{
    .text 0 : { *(.text .text.*) }
    .rodata 0 : { *(.rodata .rodata.*) }
    .jsos_abi 0 : { KEEP(*(.jsos_abi)) }
    .data 0 : { *(.data .data.*) }
    .jsos_ics 0 : { *(.tdata.jsos_call_ics) *(.tdata.jsos_ics) }
    .tdata 0 : { *(.tdata .tdata.*) }
    .tbss 0 : { *(.tbss .tbss.*) *(.tcommon) }
    jsos_modules 0 : { KEEP(*(jsos_modules)) }
    jsos_namespaces 0 : { KEEP(*(jsos_namespaces)) }
    .bss 0 : { *(.bss .bss.*) *(COMMON) }

    /DISCARD/ : { *(.eh_frame*) *(.note .note.*) *(.comment) }
}
