// x86-64's entry (from Limine), its console (COM1) and QEMU's exit; the
// rest of booting is boot.c's kmain.
#include <stddef.h>
#include <stdint.h>
#include "../arch.h"
#include "../irq.h"
#include "io.h"

// QEMU's isa-debug-exit device (-device isa-debug-exit,iobase=0xf4): QEMU
// exits with status (code << 1) | 1. On real hardware nothing listens there.
void jsos_arch_exit(int code) { outb(0xF4, (uint8_t)code); }

// ---------------------------------------------------------------- serial (COM1)

#define COM1 0x3F8

void jsos_serial_init(void) {
  outb(COM1 + 1, 0x00);  // no interrupts
  outb(COM1 + 3, 0x80);  // DLAB on: next two bytes set the divisor
  outb(COM1 + 0, 0x01);  // 115200 baud
  outb(COM1 + 1, 0x00);
  outb(COM1 + 3, 0x03);  // 8 bits, no parity, one stop bit
  outb(COM1 + 2, 0xC7);  // FIFOs on and cleared
  outb(COM1 + 4, 0x03);  // DTR, RTS
}

// With the FIFOs on (a 16550A), an empty transmitter takes 16 bytes: one
// status read per 16 (under a hypervisor each port access is an exit).
void jsos_serial_write(const char *s, size_t n) {
  for (size_t i = 0; i < n;) {
    while (!(inb(COM1 + 5) & 0x20)) {}  // wait for the transmit FIFO to empty
    for (size_t end = i + 16; i < n && i < end; i++) outb(COM1, (uint8_t)s[i]);
  }
}

// ---------------------------------------------------------------- entry

#define STR_(x) #x
#define STR(x) STR_(x)

// Limine enters here (interrupts off, no IDT, SSE off). Everything else is
// compiled for x86-64-v3 and may use AVX, so this part is assembly: check
// that the CPU has x86-64-v3, enable SSE and AVX, switch to our own stack.
__asm__(
    ".text\n"
    ".global _start\n"
    "_start:\n"
    // CPUID.1:ECX needs FMA (12), MOVBE (22), XSAVE (26), AVX (28), F16C (29).
    "  mov $1, %eax\n"
    "  cpuid\n"
    "  and $0x34401000, %ecx\n"
    "  cmp $0x34401000, %ecx\n"
    "  jne .Lno_v3\n"
    // CPUID.7.0:EBX needs BMI1 (3), AVX2 (5), BMI2 (8).
    "  mov $7, %eax\n"
    "  xor %ecx, %ecx\n"
    "  cpuid\n"
    "  and $0x128, %ebx\n"
    "  cmp $0x128, %ebx\n"
    "  jne .Lno_v3\n"
    // CR0: clear EM (2), set MP (1), NE (5) and WP (16).
    "  mov %cr0, %rax\n"
    "  and $~0x4, %rax\n"
    "  or $0x10022, %rax\n"
    "  mov %rax, %cr0\n"
    // CR4: OSFXSR (9), OSXMMEXCPT (10), OSXSAVE (18).
    "  mov %cr4, %rax\n"
    "  or $0x40600, %rax\n"
    "  mov %rax, %cr4\n"
    // XCR0: x87, SSE and AVX state.
    "  xor %ecx, %ecx\n"
    "  xgetbv\n"
    "  or $7, %eax\n"
    "  xsetbv\n"
    "  lea kernel_stack+" STR(KERNEL_STACK_SIZE) "(%rip), %rsp\n"
    "  xor %ebp, %ebp\n"
    "  lea jsos_limine_boot_info(%rip), %rdi\n"  // kmain(boot_info): Limine's
    "  call kmain\n"
    // Not x86-64-v3: say so on COM1 (unconfigured, which QEMU doesn't mind) and halt.
    ".Lno_v3:\n"
    "  lea .Lno_v3_msg(%rip), %rsi\n"
    "  mov $0x3F8, %dx\n"
    "1:\n"
    "  lodsb\n"
    "  test %al, %al\n"
    "  jz 2f\n"
    "  outb %al, %dx\n"
    "  jmp 1b\n"
    "2:\n"
    "  cli\n"
    "  hlt\n"
    "  jmp 2b\n"
    ".section .rodata\n"
    ".Lno_v3_msg: .asciz \"jsos: this CPU lacks x86-64-v3 (AVX2, BMI2, FMA, ...)\\n\"\n"
    ".text\n");
