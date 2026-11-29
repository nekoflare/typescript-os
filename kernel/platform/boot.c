// Kernel platform layer (replaces runtime/src/host.c): Limine entry point,
// memory for the GC heap, serial output, traps. The framebuffer is fb.c,
// time and the machine machine.c, raw hardware
// access for the TypeScript drivers hw.c, the IDT and interrupts irq.c.
// x86-64's: _start sets up its CPU, serial is COM1's ports, traps halt.

#if !defined(__x86_64__)
#error "boot.c is x86-64's: another architecture needs its own entry, serial and halt"
#endif
#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/gc.h"
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/tls.h"
#include "../../runtime/src/value.h"
#include "agent.h"
#include "fb.h"
#include "hw.h"
#include "irq.h"
#include "io.h"
#include "limine.h"
#include "machine.h"

void jsos_main(void);  // the compiled TypeScript

// ---------------------------------------------------------------- Limine

#define REQUEST __attribute__((used, section(".limine_requests"))) static volatile

__attribute__((used, section(".limine_requests_start"))) static volatile uint64_t
    requests_start[] = LIMINE_REQUESTS_START_MARKER;
__attribute__((used, section(".limine_requests_end"))) static volatile uint64_t
    requests_end[] = LIMINE_REQUESTS_END_MARKER;

REQUEST uint64_t base_revision[] = LIMINE_BASE_REVISION(6);
REQUEST struct limine_hhdm_request hhdm_request = {.id = LIMINE_HHDM_REQUEST_ID};
REQUEST struct limine_memmap_request memmap_request = {.id = LIMINE_MEMMAP_REQUEST_ID};

_Noreturn static void halt(void) {
  for (;;) __asm__ volatile("cli; hlt");
}

// QEMU's isa-debug-exit device (-device isa-debug-exit,iobase=0xf4): QEMU
// exits with status (code << 1) | 1. On real hardware nothing listens there.
static void qemu_exit(uint8_t code) { outb(0xF4, code); }

// ---------------------------------------------------------------- serial (COM1)

#define COM1 0x3F8

static void serial_init(void) {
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
static void serial_write(const char *s, size_t n) {
  for (size_t i = 0; i < n;) {
    while (!(inb(COM1 + 5) & 0x20)) {}  // wait for the transmit FIFO to empty
    for (size_t end = i + 16; i < n && i < end; i++) outb(COM1, (uint8_t)s[i]);
  }
}

void jsos_serial_puts(const char *s) {
  size_t n = 0;
  while (s[n]) n++;
  uint64_t flags = jsos_irq_save();
  serial_write(s, n);
  jsos_irq_restore(flags);
}

// ---------------------------------------------------------------- runtime hooks

_Noreturn void jsos_trap(const char *msg) {
  jsos_serial_puts("jsos trap: ");
  jsos_serial_puts(msg);
  jsos_serial_puts("\n");
  qemu_exit(1);
  halt();
}

// Prints ToString(v) as UTF-8 and a newline.
jsval jsos_intrinsic_print(jsval v) {
  jsval s = jsos_to_string(v);
  size_t n = jsos_string_to_utf8(s, 0);
  // A GC'd buffer: it stays alive while on our stack and is reclaimed after.
  char *buf = (char *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)n + 1));
  jsos_string_to_utf8(s, buf);
  buf[n] = '\n';
  uint64_t flags = jsos_irq_save();  // agents print too: whole lines
  serial_write(buf, n + 1);
  jsos_irq_restore(flags);
  return JS_UNDEFINED;
}

// The GC heap is carved out of the largest usable region of physical memory,
// reached through Limine's higher-half direct map: a bump pointer, and the
// ranges given back on a free list (address order, neighbours merged) that
// allocation searches first (first fit).
static uintptr_t heap_next, heap_end;

// A free range; the header lives in the range itself (all are >= 4 KiB).
typedef struct free_range {
  size_t bytes;
  struct free_range *next;
} free_range;
static free_range *free_list;

static void heap_init(void) {
  if (!hhdm_request.response || !memmap_request.response) jsos_trap("Limine gave no memory map");
  uint64_t best_base = 0, best_len = 0;
  struct limine_memmap_response *mm = memmap_request.response;
  for (uint64_t i = 0; i < mm->entry_count; i++) {
    struct limine_memmap_entry *e = mm->entries[i];
    if (e->type == LIMINE_MEMMAP_USABLE) jsos_usable_memory += e->length;
    if (e->type == LIMINE_MEMMAP_USABLE && e->length > best_len) {
      best_base = e->base;
      best_len = e->length;
    }
  }
  if (!best_len) jsos_trap("no usable memory");
  heap_next = best_base + hhdm_request.response->offset;
  heap_end = heap_next + best_len;
}

// Puts [p, p + bytes) on the free list, merged with free neighbours.
static void release(uintptr_t p, size_t bytes) {
  if (!bytes) return;
  free_range **link = &free_list;
  while (*link && (uintptr_t)*link < p) link = &(*link)->next;
  free_range *next = *link;
  free_range *r = (free_range *)p;
  r->bytes = bytes;
  r->next = next;
  if (next && p + bytes == (uintptr_t)next) {  // merge with the one after
    r->bytes += next->bytes;
    r->next = next->next;
  }
  *link = r;
  // Merge with the one before (link points into it unless r is first).
  if (link != &free_list) {
    free_range *prev = (free_range *)((char *)link - __builtin_offsetof(free_range, next));
    if ((uintptr_t)prev + prev->bytes == p) {
      prev->bytes += r->bytes;
      prev->next = r->next;
    }
  }
}

// Every agent allocates: interrupts are off inside (agent.h).
static void *alloc_locked(size_t bytes, size_t align);

void *jsos_platform_alloc(size_t bytes, size_t align) {
  uint64_t flags = jsos_irq_save();
  void *p = alloc_locked(bytes, align);
  jsos_irq_restore(flags);
  return p;
}

static void *alloc_locked(size_t bytes, size_t align) {
  for (free_range **link = &free_list; *link; link = &(*link)->next) {
    free_range *r = *link;
    uintptr_t start = (uintptr_t)r, end = start + r->bytes;
    uintptr_t p = (start + align - 1) & ~(uintptr_t)(align - 1);
    if (p < start || p > end || end - p < bytes) continue;
    *link = r->next;
    release(start, p - start);        // the part before the alignment
    release(p + bytes, end - p - bytes);  // and after the block
    __builtin_memset((void *)p, 0, bytes);
    return (void *)p;
  }
  uintptr_t p = (heap_next + align - 1) & ~(uintptr_t)(align - 1);
  if (p < heap_next || p > heap_end || heap_end - p < bytes) return 0;
  release(heap_next, p - heap_next);
  heap_next = p + bytes;
  __builtin_memset((void *)p, 0, bytes);  // usable memory isn't zeroed by Limine
  return (void *)p;
}

void jsos_platform_free(void *p, size_t bytes) {
  uint64_t flags = jsos_irq_save();
  release((uintptr_t)p, bytes);
  jsos_irq_restore(flags);
}

// ---------------------------------------------------------------- entry

#define STACK_SIZE KERNEL_STACK_SIZE  // irq.h
#define STR_(x) #x
#define STR(x) STR_(x)
// Not static: _start refers to these by name.
__attribute__((aligned(16))) uint8_t kernel_stack[STACK_SIZE];

// The TLS image (kernel/sections.ld; runtime/src/tls.h).
extern const uint8_t __tdata_start[], __tdata_end[], __tbss_end[], __tls_align[];

// The first agent's TLS block (its state: runtime/src/value.h JSOS_AGENT),
// made current: the thread pointer is the FS base. Agent 0 is what runs
// now (agent.c).
static void tls_init(void **lo, void **hi) {
  struct jsos_tls_image img = {
      __tdata_start, (size_t)(__tdata_end - __tdata_start), (size_t)(__tbss_end - __tdata_start), (size_t)__tls_align};
  size_t bytes = (jsos_tls_block_size(&img) + 4095) & ~(size_t)4095, align = jsos_tls_block_align(&img);
  void *block = jsos_platform_alloc(bytes, align < 4096 ? 4096 : align);
  if (!block) jsos_trap("out of memory (TLS block)");
  uintptr_t tp = jsos_tls_block_init(&img, block);
  enum { IA32_FS_BASE = 0xC0000100 };
  __asm__ volatile("wrmsr" ::"c"(IA32_FS_BASE), "a"((uint32_t)tp), "d"((uint32_t)(tp >> 32)));
  jsos_tls_block_range(&img, tp, lo, hi);
  jsos_agents_init(&img, tp);
}

// Called by _start on kernel_stack with SSE and AVX enabled.
__attribute__((used, noreturn)) void kmain(void) {
  serial_init();
  jsos_idt_init();
  if (!LIMINE_BASE_REVISION_SUPPORTED(base_revision)) jsos_trap("Limine base revision 6 not supported");
  heap_init();
  void *tls_lo, *tls_hi;
  tls_init(&tls_lo, &tls_hi);
  jsos_hw_init(hhdm_request.response->offset);
  jsos_machine_init();
  jsos_fb_init();
  jsos_gc_init(kernel_stack + STACK_SIZE, tls_lo, tls_hi);
  jsos_main();
  qemu_exit(0);
  halt();
}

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
    // CR0: clear EM (2), set MP (1) and NE (5).
    "  mov %cr0, %rax\n"
    "  and $~0x4, %rax\n"
    "  or $0x22, %rax\n"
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
    "  lea kernel_stack+" STR(STACK_SIZE) "(%rip), %rsp\n"
    "  xor %ebp, %ebp\n"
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
