// Interrupts and CPU exceptions: the IDT, an entry stub per vector, and what
// happens on entry. A CPU exception is fatal: it's reported (serial and the
// screen) with the registers, and the machine stops. A device interrupt is
// for TypeScript, but TypeScript can't run here (the runtime isn't
// reentrant: the interrupted code may be mid-allocation, mid-GC, mid-try),
// so this only records it for the event loop (src/hw/irq.ts) to dispatch.
//
// Built with -mgeneral-regs-only: an interrupt may land anywhere in compiled
// TypeScript, which keeps doubles in XMM registers, and the entry saves only
// the general-purpose ones.

#if !defined(__x86_64__)
#error "irq.c is x86-64's (the IDT, the LAPIC timer): another architecture needs its own interrupt entry"
#endif
#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/gc.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/value.h"
#include "agent.h"
#include "fb.h"
#include "io.h"
#include "irq.h"

// The registers as the entry stub leaves them on the stack: what it pushed
// (the general-purpose registers, the vector, the error code or 0), then
// what the CPU pushed.
typedef struct {
  uint64_t r15, r14, r13, r12, r11, r10, r9, r8, rbp, rdi, rsi, rdx, rcx, rbx, rax;
  uint64_t vector, error;
  uint64_t rip, cs, rflags, rsp, ss;
} frame;

typedef struct __attribute__((packed)) {
  uint16_t offset_lo, selector;
  uint8_t ist, type;
  uint16_t offset_mid;
  uint32_t offset_hi, reserved;
} gate;

static gate idt[256];

// ---------------------------------------------------------------- stubs

// 256 stubs, 16 bytes apart: push 0 where the CPU pushes no error code
// (all but 8, 10-14, 17, 21, 29, 30), push the vector, jump to the common
// entry, which saves the registers, calls jsos_interrupt with the frame and
// returns with iretq: popping the frame jsos_interrupt returns, which is
// another agent's when it switched (agent.c). RSP is 16-aligned at the call: the CPU aligns it before
// pushing its 5 words, and 2 + 15 more makes 22.
__asm__(
    ".text\n"
    ".global jsos_isr_stubs\n"
    ".align 16\n"
    "jsos_isr_stubs:\n"
    ".set vec, 0\n"
    ".rept 256\n"
    "  .align 16\n"
    "  .if vec == 8 || (vec >= 10 && vec <= 14) || vec == 17 || vec == 21 || vec == 29 || vec == 30\n"
    "  .else\n"
    "    pushq $0\n"
    "  .endif\n"
    "  pushq $vec\n"
    "  jmp isr_common\n"
    "  .set vec, vec + 1\n"
    ".endr\n"
    "isr_common:\n"
    "  push %rax\n push %rbx\n push %rcx\n push %rdx\n push %rsi\n push %rdi\n push %rbp\n"
    "  push %r8\n push %r9\n push %r10\n push %r11\n push %r12\n push %r13\n push %r14\n push %r15\n"
    "  mov %rsp, %rdi\n"
    "  cld\n"
    "  call jsos_interrupt\n"
    "  mov %rax, %rsp\n"
    "  pop %r15\n pop %r14\n pop %r13\n pop %r12\n pop %r11\n pop %r10\n pop %r9\n pop %r8\n"
    "  pop %rbp\n pop %rdi\n pop %rsi\n pop %rdx\n pop %rcx\n pop %rbx\n pop %rax\n"
    "  add $16, %rsp\n"
    "  iretq\n");
extern char jsos_isr_stubs[];

// ---------------------------------------------------------------- stack walking

// Return addresses up the frame pointer chain from rbp `bp` (everything is
// built with frame pointers): each frame is [caller's rbp, return address].
// A frame pointer is believed while it stays on the stack and goes up.
static int walk_stack(uint64_t bp, uint64_t *out, int max) {
  uint64_t lo, hi;
  jsos_agent_stack(&lo, &hi);
  int n = 0;
  while (n < max && bp >= lo && bp + 16 <= hi && !(bp & 7)) {
    uint64_t *fp = (uint64_t *)bp;
    if (fp[1] < 0xffffffff80000000ull) break;
    out[n++] = fp[1];
    if (fp[0] <= bp) break;
    bp = fp[0];
  }
  return n;
}

// ---------------------------------------------------------------- exceptions

static const char *const EXCEPTIONS[32] = {
    "divide error",        "debug",
    "NMI",                 "breakpoint",
    "overflow",            "bound range exceeded",
    "invalid opcode",      "device not available",
    "double fault",        "coprocessor segment overrun",
    "invalid TSS",         "segment not present",
    "stack fault",         "general protection fault",
    "page fault",          "reserved",
    "x87 floating-point",  "alignment check",
    "machine check",       "SIMD floating-point",
    "virtualization",      "control protection",
    "reserved",            "reserved",
    "reserved",            "reserved",
    "reserved",            "reserved",
    "hypervisor injection", "VMM communication",
    "security",            "reserved",
};

// A tiny formatter: appends to buf at *n (without overflowing it).
#define REPORT 768
static void put(char *buf, size_t *n, const char *s) {
  while (*s && *n < REPORT - 1) buf[(*n)++] = *s++;
}
static void put_hex(char *buf, size_t *n, uint64_t v) {
  char d[19] = "0x";
  int len = 2, shift = 60;
  while (shift > 0 && !(v >> shift & 0xF)) shift -= 4;
  for (; shift >= 0; shift -= 4) d[len++] = "0123456789abcdef"[v >> shift & 0xF];
  d[len] = 0;
  put(buf, n, d);
}
static void put_reg(char *buf, size_t *n, const char *name, uint64_t v) {
  put(buf, n, name);
  put(buf, n, "=");
  put_hex(buf, n, v);
  put(buf, n, " ");
}

static int reporting;

_Noreturn static void exception(frame *f) {
  if (reporting) jsos_trap("CPU exception while reporting a CPU exception");
  reporting = 1;
  uint64_t cr2;
  __asm__ volatile("mov %%cr2, %0" : "=r"(cr2));
  char head[REPORT], regs[REPORT];
  size_t h = 0, r = 0;
  put(head, &h, "CPU exception ");
  put_hex(head, &h, f->vector);
  put(head, &h, " (");
  put(head, &h, EXCEPTIONS[f->vector & 31]);
  put(head, &h, ") at rip ");
  put_hex(head, &h, f->rip);
  if (f->vector == 14) {
    put(head, &h, ", address ");
    put_hex(head, &h, cr2);
    put(head, &h, f->error & 1 ? " (protection, " : " (not mapped, ");
    put(head, &h, f->error & 2 ? "write" : f->error & 16 ? "instruction fetch" : "read");
    put(head, &h, ")");
  } else if (f->vector == 8 || (f->vector >= 10 && f->vector <= 14) || f->vector == 17 || f->vector == 21) {
    put(head, &h, ", error ");
    put_hex(head, &h, f->error);
  }
  head[h] = 0;
  put_reg(regs, &r, "rax", f->rax);
  put_reg(regs, &r, "rbx", f->rbx);
  put_reg(regs, &r, "rcx", f->rcx);
  put_reg(regs, &r, "rdx", f->rdx);
  put_reg(regs, &r, "rsi", f->rsi);
  put_reg(regs, &r, "rdi", f->rdi);
  put_reg(regs, &r, "rbp", f->rbp);
  put_reg(regs, &r, "rsp", f->rsp);
  put_reg(regs, &r, "r8", f->r8);
  put_reg(regs, &r, "r9", f->r9);
  put_reg(regs, &r, "r10", f->r10);
  put_reg(regs, &r, "r11", f->r11);
  put_reg(regs, &r, "r12", f->r12);
  put_reg(regs, &r, "r13", f->r13);
  put_reg(regs, &r, "r14", f->r14);
  put_reg(regs, &r, "r15", f->r15);
  put_reg(regs, &r, "rflags", f->rflags);
  regs[r] = 0;
  jsos_serial_puts(regs);
  jsos_serial_puts("\n");
  // Where it was called from (symbolize with llvm-addr2line -f -e build/jsos.elf).
  uint64_t calls[24];
  int nc = walk_stack(f->rbp, calls, 24);
  char bt[REPORT];
  size_t b = 0;
  put(bt, &b, "backtrace:");
  for (int i = 0; i < nc; i++) {
    put(bt, &b, " ");
    put_hex(bt, &b, calls[i]);
  }
  put(bt, &b, "\n");
  bt[b] = 0;
  jsos_serial_puts(bt);
  jsos_fb_panic(head, regs);
  jsos_trap(head);
}

// ---------------------------------------------------------------- device interrupts

volatile uint64_t jsos_irq_pending[4];
volatile uint32_t *jsos_lapic;
struct jsos_level_line jsos_irq_level[256];

#define SPURIOUS 0xFF
#define LAPIC_EOI (0xB0 / 4)
#define IOREGSEL 0
#define IOWIN (0x10 / 4)
#define MASKED 0x10000

// Records the vector for irqTake. A level-triggered line would interrupt
// again as soon as it's acknowledged, until its driver has dealt with the
// device, so it's masked at its IOAPIC first (irq.ts unmasks it after the
// handler). The IOAPIC's register window is shared with TypeScript, which
// may be between choosing a register and using it: the selector is put back.
void jsos_irq(uint64_t vector) {
  if (vector == SPURIOUS) return;  // no EOI for the spurious vector
  struct jsos_level_line *l = &jsos_irq_level[vector];
  if (l->ioapic) {
    uint32_t sel = l->ioapic[IOREGSEL];
    l->ioapic[IOREGSEL] = l->reg;
    l->ioapic[IOWIN] |= MASKED;
    l->ioapic[IOREGSEL] = sel;
  }
  __atomic_fetch_or(&jsos_irq_pending[vector >> 6], 1ull << (vector & 63), __ATOMIC_SEQ_CST);
  if (jsos_lapic) jsos_lapic[LAPIC_EOI] = 0;
}

// ---------------------------------------------------------------- sampling profiler

// profileStart(hz) (hw.c): the LAPIC timer (TSC-deadline mode, on
// TIMER_VECTOR in src/hw/irq.ts), re-armed on every tick, records where the
// CPU was and the return addresses up the stack (walk_stack); profileDump() prints them for
// tools/profile.py. Only for make perf: the scripted session runs on the
// virtual clock, so nothing else (irqWait) uses the timer.
#define PROFILE_VECTOR 0x40
#define PROFILE_SAMPLES 32768
#define PROFILE_DEPTH 16
#define TSC_DEADLINE_MSR 0x6E0
static uint64_t profile[PROFILE_SAMPLES][PROFILE_DEPTH];
static uint32_t profile_count;
static uint64_t profile_period, profile_lost;

// The allocation profile, recorded alongside: every ALLOC_EVERY bytes the GC
// allocates, the cell's kind, size and mark count, and the stack.
#define ALLOC_SAMPLES 32768
#define ALLOC_DEPTH 28
#define ALLOC_EVERY 8192
static uint64_t alloc_profile[ALLOC_SAMPLES][ALLOC_DEPTH];
static uint32_t alloc_count;
static uint64_t alloc_lost;

static void alloc_sample(uint32_t kind, size_t size, size_t marks) {
  if (alloc_count >= ALLOC_SAMPLES) {
    alloc_lost += marks;
    return;
  }
  uint64_t *out = alloc_profile[alloc_count++];
  out[0] = kind;
  out[1] = size;
  out[2] = marks;
  int n = 3 + walk_stack((uint64_t)__builtin_frame_address(0), out + 3, ALLOC_DEPTH - 3);
  while (n < ALLOC_DEPTH) out[n++] = 0;
}

static inline void arm(uint64_t at) {
  __asm__ volatile("wrmsr" ::"c"(TSC_DEADLINE_MSR), "a"((uint32_t)at), "d"((uint32_t)(at >> 32)) : "memory");
}

static void profile_tick(frame *f) {
  if (profile_count < PROFILE_SAMPLES) {
    uint64_t *out = profile[profile_count++];
    out[0] = f->rip;
    int n = 1 + walk_stack(f->rbp, out + 1, PROFILE_DEPTH - 1);
    while (n < PROFILE_DEPTH) out[n++] = 0;
  } else {
    profile_lost++;
  }
  arm(rdtsc() + profile_period);
  if (jsos_lapic) jsos_lapic[LAPIC_EOI] = 0;
}

void jsos_profile_start(uint64_t period) {
  profile_period = period;
  profile_count = 0;
  alloc_count = 0;
  jsos_gc_sample_bytes = ALLOC_EVERY;
  jsos_gc_sample = alloc_sample;
  arm(rdtsc() + period);
}

void jsos_profile_dump(void) {
  profile_period = 0;
  arm(0);  // disarms
  jsos_gc_sample = 0;
  char line[REPORT];
  for (uint32_t i = 0; i < profile_count; i++) {
    size_t n = 0;
    put(line, &n, "profile:");
    for (int d = 0; d < PROFILE_DEPTH && profile[i][d]; d++) {
      put(line, &n, " ");
      put_hex(line, &n, profile[i][d]);
    }
    put(line, &n, "\n");
    line[n] = 0;
    jsos_serial_puts(line);
  }
  size_t n = 0;
  put(line, &n, "profile: lost ");
  put_hex(line, &n, profile_lost);
  put(line, &n, "\n");
  line[n] = 0;
  jsos_serial_puts(line);
  // "alloc: kind size marks ret1 ret2 ..." (the first return address is in
  // jsos_gc_alloc), then "alloc: every N" and "alloc: lost N" (marks).
  for (uint32_t i = 0; i < alloc_count; i++) {
    n = 0;
    put(line, &n, "alloc:");
    for (int d = 0; d < ALLOC_DEPTH && (d < 3 || alloc_profile[i][d]); d++) {
      put(line, &n, " ");
      put_hex(line, &n, alloc_profile[i][d]);
    }
    put(line, &n, "\n");
    line[n] = 0;
    jsos_serial_puts(line);
  }
  n = 0;
  put(line, &n, "alloc: every ");
  put_hex(line, &n, ALLOC_EVERY);
  put(line, &n, "\n");
  put(line, &n, "alloc: lost ");
  put_hex(line, &n, alloc_lost);
  put(line, &n, "\n");
  line[n] = 0;
  jsos_serial_puts(line);
}

// ---------------------------------------------------------------- entry

// Every interrupt: handled, then the scheduler says which frame to resume.
__attribute__((used)) uint64_t jsos_interrupt(frame *f) {
  int timer = 0;
  if (f->vector < 32) exception(f);
  if (f->vector == PROFILE_VECTOR && profile_period) {
    profile_tick(f);
    timer = 1;
  } else if (f->vector == JSOS_TIMER_VECTOR) {
    if (jsos_lapic) jsos_lapic[LAPIC_EOI] = 0;
    timer = 1;
  } else if (f->vector != JSOS_YIELD_VECTOR) {
    jsos_irq(f->vector);
    jsos_agents_irq();
  }
  return jsos_schedule((uint64_t)f, timer);
}

int jsos_profiling(void) { return profile_period != 0; }

void jsos_idt_init(void) {
  uint16_t cs;
  __asm__ volatile("mov %%cs, %0" : "=r"(cs));
  for (int v = 0; v < 256; v++) {
    uint64_t a = (uint64_t)(jsos_isr_stubs + 16 * v);
    idt[v] = (gate){
        .offset_lo = (uint16_t)a,
        .selector = cs,
        .ist = 0,
        .type = 0x8E,  // present, ring 0, 64-bit interrupt gate (IF cleared on entry)
        .offset_mid = (uint16_t)(a >> 16),
        .offset_hi = (uint32_t)(a >> 32),
        .reserved = 0,
    };
  }
  struct __attribute__((packed)) {
    uint16_t limit;
    uint64_t base;
  } idtr = {sizeof idt - 1, (uint64_t)idt};
  __asm__ volatile("lidt %0" ::"m"(idtr));
}
