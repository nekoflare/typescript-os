// The RISC-V Linux boot protocol's Image header (Linux's
// Documentation/arch/riscv/boot-image-header.rst): the Image's first 64
// bytes (linker-scripts/image.lds). The bootloader (OpenSBI, or QEMU's -kernel) loads
// it and jumps to its first byte in S-mode with the MMU off, the hart's ID
// in a0 and the device tree's physical address in a1.
//
// jsos_linux_entry is the port's: it runs position-independently, where it
// was loaded, until it has mapped the kernel at its link address.

    .section .image_header, "ax"
    .option push
    .option norvc           // code0 must be one 4-byte instruction
    .globl jsos_image_header
jsos_image_header:
    j jsos_linux_entry      // code0
    .option pop
    .long 0                 // code1
    .quad 0x200000          // text_offset: 2 MiB into RAM, as Linux's rv64
    .quad __image_size      // image_size, .bss included (linker-scripts/image.lds)
    .quad 0                 // flags: little-endian
    .long 0x2               // version 0.2
    .long 0                 // res1
    .quad 0                 // res2
    .ascii "RISCV\0\0\0"    // magic (deprecated, still checked by some loaders)
    .ascii "RSC\x05"        // magic2
    .long 0                 // res3
