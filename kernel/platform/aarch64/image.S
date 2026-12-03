// The arm64 Linux boot protocol's Image header (Linux's
// Documentation/arch/arm64/booting.rst): the Image's first 64 bytes
// (linker-scripts/image.lds). The bootloader (or QEMU's -kernel) loads the Image at a
// 2 MiB aligned address + text_offset and jumps to its first byte with the
// MMU off and the device tree's physical address in x0.
//
// jsos_linux_entry is the port's: it runs position-independently, where it
// was loaded, until it has mapped the kernel at its link address.

    .section .image_header, "ax"
    .globl jsos_image_header
jsos_image_header:
    b jsos_linux_entry      // code0
    .long 0                 // code1
    .quad 0                 // text_offset: right at the 2 MiB aligned base
    .quad __image_size      // image_size, .bss included (linker-scripts/image.lds)
    .quad 0xa               // flags: little-endian, 4 KiB pages, anywhere in RAM
    .quad 0                 // res2
    .quad 0                 // res3
    .quad 0                 // res4
    .ascii "ARM\x64"        // magic
    .long 0                 // res5 (a PE header's offset, for EFI stubs)
