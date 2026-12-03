// The LoongArch Linux boot protocol's Image header (Linux's
// Documentation/arch/loongarch/booting.rst), the Image's first 64 bytes
// (linker-scripts/image.lds), as QEMU's -kernel reads it: it loads the Image at
// load_offset and jumps to kernel_entry (both physical) in direct address
// mode, with $a0-$a2 the boot information (linux_boot.c). No PE header: it
// isn't an EFI application (the disk image's Limine is the UEFI route).
//
// jsos_linux_entry is the port's (entry.S): it runs where it was loaded
// until it has mapped the kernel at its link address.

#define JSOS_IMAGE_PHYS 0x200000  // mmu.h's

    .section .image_header, "ax"
    .globl jsos_image_header
jsos_image_header:
    .long 0x5a4d                    // "MZ"
    .long 0
    .quad jsos_linux_entry - jsos_image_header + JSOS_IMAGE_PHYS  // kernel_entry
    .quad __image_size              // kernel_size, .bss included (linker-scripts/image.lds)
    .quad JSOS_IMAGE_PHYS           // load_offset
    .quad 0                         // reserved
    .quad 0
    .quad 0
    .long 0x818223cd                // LINUX_PE_MAGIC
    .long 0                         // the PE header's offset: none
