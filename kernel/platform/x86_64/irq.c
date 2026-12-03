// Interrupts and CPU exceptions: the IDT, an entry stub per vector, and what
// happens on entry. A CPU exception of the kernel's is fatal: it's reported (serial and the
// screen) with the registers, and the machine stops. A program's (user_entry.S), like
// anything that interrupts one, is where jsos_user_enter returns, with what it was in the
// struct jsos_user. A device interrupt is
// for TypeScript, but TypeScript can't run here (the runtime isn't
// reentrant: the interrupted code may be mid-allocation, mid-GC, mid-try),
// so this only records it for the event loop (src/hw/irq/irq.ts) to dispatch.
//
// Built with -mgeneral-regs-only: an interrupt may land anywhere in compiled
// TypeScript, which keeps doubles in XMM registers, and the entry saves only
// the general-purpose ones.

#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/gc.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/value.h"
#include "../agent.h"
#include "../arch.h"
#include "../cpu.h"
#include "../fb.h"
#include "../irq.h"
#include "../report.h"
#include "fpu.h"
#include "io.h"
#include "user.h"
#include "x86.h"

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

static int reporting;

// Whether that's in the page below the current agent's stack (a double fault
// then: what the CPU pushes for the page fault has no room either).
static int stack_overflow(uint64_t address) {
  uint64_t lo, hi;
  jsos_agent_stack(&lo, &hi);
  return address < lo + 4096 && address >= lo - 4096;
}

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
  } else if (f->vector == 8 && stack_overflow(cr2)) {
    put(head, &h, ": out of stack");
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
  // Where it was called from (symbolize with llvm-addr2line -f -e bin-x86_64/jsos).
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

volatile uint32_t *jsos_lapic;
struct jsos_level_line jsos_irq_level[256];

#define SPURIOUS 0xFF

// The timer, for the scheduler (agent.c): the LAPIC's, which counts down
// once. (It may be longer until then than it can count: it comes too early,
// and the scheduler sets it again.)
uint64_t jsos_lapic_rate;
void jsos_x86_timer_set(uint64_t at) {
  if (!jsos_lapic_rate) return;
  uint64_t now = jsos_ticks(), n = 0;
  if (at) {
    n = (uint64_t)((unsigned __int128)(at > now ? at - now : 0) * jsos_lapic_rate >> 32) + 1;
    if (n > 0xffffffff) n = 0xffffffff;
  }
  jsos_lapic[LAPIC_TIMER_INITIAL] = (uint32_t)n;  // 0: it stops
}

#define IOREGSEL 0
#define IOWIN (0x10 / 4)
#define MASKED 0x10000

// Records the vector for irqTake. A level-triggered line would interrupt
// again as soon as it's acknowledged, until its driver has dealt with the
// device, so it's masked at its IOAPIC first (src/hw/irq/irq.ts unmasks it after the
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

// profileStart(hz) (hw.c): the LAPIC timer (on
// TIMER_VECTOR in src/hw/irq/irq.ts), re-armed on every tick, records where the
// CPU was and the return addresses up the stack (walk_stack); profileDump() prints them for
// tools/profile.py. Only for make perf: the scripted session runs on the
// virtual clock, so nothing else (irqWait) uses the timer.
#define PROFILE_VECTOR 0x40
#define PROFILE_SAMPLES 32768
#define PROFILE_DEPTH 16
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

static void profile_tick(frame *f) {
  if (profile_count < PROFILE_SAMPLES) {
    uint64_t *out = profile[profile_count++];
    out[0] = f->rip;
    int n = 1 + walk_stack(f->rbp, out + 1, PROFILE_DEPTH - 1);
    while (n < PROFILE_DEPTH) out[n++] = 0;
  } else {
    profile_lost++;
  }
  jsos_x86_timer_set(jsos_ticks() + profile_period);
  if (jsos_lapic) jsos_lapic[LAPIC_EOI] = 0;
}

void jsos_profile_start(uint64_t period) {
  profile_period = period;
  profile_count = 0;
  alloc_count = 0;
  jsos_gc_sample_bytes = ALLOC_EVERY;
  jsos_gc_sample = alloc_sample;
  jsos_x86_timer_set(jsos_ticks() + period);
}

// The dump is megabytes of text: when QEMU has a debug console on port
// 0xE9 (make perf: -debugcon file:test-x86_64/profile.txt) it goes there in big
// pieces with rep outsb, which KVM hands QEMU a page at a time; on serial
// every byte is a VM exit (a 15 MB dump took minutes).
static char dump_buf[65536 + 1];
static size_t dump_len;
static int debugcon;

static void dump_flush(void) {
  if (!dump_len) return;
  if (debugcon) {
    const char *p = dump_buf;
    size_t n = dump_len;
    __asm__ volatile("rep outsb" : "+S"(p), "+c"(n) : "d"((uint16_t)0xE9) : "memory");
  } else {
    dump_buf[dump_len] = 0;
    jsos_serial_puts(dump_buf);
  }
  dump_len = 0;
}

static void dump(const char *line) {
  size_t n = 0;
  while (line[n]) n++;
  if (dump_len + n > sizeof dump_buf - 1) dump_flush();
  for (size_t i = 0; i < n; i++) dump_buf[dump_len++] = line[i];
}

// The dump is smaller with identical stacks once each, with a count, and
// addresses in the kernel as hex offsets from its base (tools/profile.py
// reads both forms): sort the rows (heapsort, on an index), then merge runs.
#define KERNEL_BASE 0xffffffff80000000ull
static uint32_t order[PROFILE_SAMPLES > ALLOC_SAMPLES ? PROFILE_SAMPLES : ALLOC_SAMPLES];

static int rows_less(const uint64_t *rows, int w, uint32_t a, uint32_t b) {
  const uint64_t *x = rows + (size_t)a * w, *y = rows + (size_t)b * w;
  for (int i = 0; i < w; i++)
    if (x[i] != y[i]) return x[i] < y[i];
  return 0;
}

static void sift(const uint64_t *rows, int w, uint32_t root, uint32_t n) {
  for (;;) {
    uint32_t c = 2 * root + 1;
    if (c >= n) return;
    if (c + 1 < n && rows_less(rows, w, order[c], order[c + 1])) c++;
    if (!rows_less(rows, w, order[root], order[c])) return;
    uint32_t t = order[root];
    order[root] = order[c];
    order[c] = t;
    root = c;
  }
}

static void sort_rows(const uint64_t *rows, int w, uint32_t n) {
  for (uint32_t i = 0; i < n; i++) order[i] = i;
  for (uint32_t i = n / 2; i-- > 0;) sift(rows, w, i, n);
  for (uint32_t end = n; end-- > 1;) {
    uint32_t t = order[0];
    order[0] = order[end];
    order[end] = t;
    sift(rows, w, 0, end);
  }
}

static void put_addr(char *buf, size_t *n, uint64_t v) {
  if (v < KERNEL_BASE) return put_hex(buf, n, v);
  v -= KERNEL_BASE;
  char d[17];
  int len = 0, shift = 60;
  while (shift > 0 && !(v >> shift & 0xF)) shift -= 4;
  for (; shift >= 0; shift -= 4) d[len++] = "0123456789abcdef"[v >> shift & 0xF];
  d[len] = 0;
  put(buf, n, d);
}

static void put_count(char *buf, size_t *n, uint32_t v) {
  char d[12];
  int len = 11;
  d[len] = 0;
  do d[--len] = (char)('0' + v % 10), v /= 10;
  while (v);
  put(buf, n, d + len);
  put(buf, n, "*");
}

// "TAG: COUNT* fields...": the rows of `rows` (w words each, trailing zeros
// left out but the first `keep`), identical ones merged; fields below
// `addr_from` in hex, the rest as addresses.
static void dump_rows(const char *tag, const uint64_t *rows, int w, uint32_t n, int keep, int addr_from) {
  char line[REPORT];
  sort_rows(rows, w, n);
  for (uint32_t i = 0; i < n;) {
    uint32_t j = i + 1;
    while (j < n && !rows_less(rows, w, order[i], order[j])) j++;
    const uint64_t *r = rows + (size_t)order[i] * w;
    size_t len = 0;
    put(line, &len, tag);
    put(line, &len, " ");
    put_count(line, &len, j - i);
    for (int d = 0; d < w && (d < keep || r[d]); d++) {
      put(line, &len, " ");
      if (d < addr_from) put_hex(line, &len, r[d]);
      else put_addr(line, &len, r[d]);
    }
    put(line, &len, "\n");
    line[len] = 0;
    dump(line);
    i = j;
  }
}

void jsos_profile_dump(void) {
  debugcon = inb(0xE9) == 0xE9;  // QEMU's debug console reads back its port
  profile_period = 0;
  jsos_x86_timer_set(0);  // disarms
  jsos_gc_sample = 0;
  char line[REPORT];
  dump_rows("profile:", &profile[0][0], PROFILE_DEPTH, profile_count, 1, 0);
  size_t n = 0;
  put(line, &n, "profile: lost ");
  put_hex(line, &n, profile_lost);
  put(line, &n, "\n");
  line[n] = 0;
  dump(line);
  // "alloc: COUNT* kind size marks ret1 ret2 ..." (the first return address
  // is in jsos_gc_alloc), then "alloc: every N" and "alloc: lost N" (marks).
  dump_rows("alloc:", &alloc_profile[0][0], ALLOC_DEPTH, alloc_count, 3, 3);
  n = 0;
  put(line, &n, "alloc: every ");
  put_hex(line, &n, ALLOC_EVERY);
  put(line, &n, "\n");
  put(line, &n, "alloc: lost ");
  put_hex(line, &n, alloc_lost);
  put(line, &n, "\n");
  line[n] = 0;
  dump(line);
  dump_flush();
}

// ---------------------------------------------------------------- entry

// A program was interrupted, or did something: what it was goes into its
// struct jsos_user, and the frame becomes one that goes on in the kernel,
// where jsos_user_enter returns.
static void leave_user(frame *f) {
  struct jsos_user *u = jsos_user_current;
  u->regs[0] = f->rax, u->regs[1] = f->rcx, u->regs[2] = f->rdx, u->regs[3] = f->rbx;
  u->regs[4] = f->rsp, u->regs[5] = f->rbp, u->regs[6] = f->rsi, u->regs[7] = f->rdi;
  u->regs[8] = f->r8, u->regs[9] = f->r9, u->regs[10] = f->r10, u->regs[11] = f->r11;
  u->regs[12] = f->r12, u->regs[13] = f->r13, u->regs[14] = f->r14, u->regs[15] = f->r15;
  u->regs[16] = f->rip, u->regs[17] = f->rflags;
  u->cs = (uint16_t)f->cs, u->ss = (uint16_t)f->ss;
  jsos_x86_user_left(u);
  u->reason = JSOS_USER_INTERRUPT;
  if (f->vector == 14) {
    u->reason = JSOS_USER_FAULT;
    u->code = f->error & 16 ? 4 : f->error & 2 ? 2 : 1;
    u->error = f->error;
    __asm__ volatile("mov %%cr2, %0" : "=r"(u->address));
  } else if (f->vector < 32) {
    u->reason = JSOS_USER_EXCEPTION;
    u->code = (uint32_t)f->vector;
    u->error = f->error;
  }
  f->rip = (uint64_t)jsos_user_return;
  f->cs = JSOS_KERNEL_CS;
  f->rflags = 2;
  f->rsp = jsos_user_sp;
  f->ss = JSOS_KERNEL_SS;
}

// Every interrupt: handled, then the scheduler says which frame to resume.
__attribute__((used)) uint64_t jsos_interrupt(frame *f) {
  int timer = 0;
  // (An NMI, a double fault and a machine check are the machine's, whoever runs.)
  if (f->cs & 3 && f->vector != 2 && f->vector != 8 && f->vector != 18) {
    leave_user(f);
    if (f->vector < 32) return (uint64_t)f;
  } else if (f->vector == 1) {
    // A program that's stepped through made a call: the kernel isn't.
    f->rflags &= ~0x100ull;
    return (uint64_t)f;
  } else if (f->vector == 13 && (f->rip == (uint64_t)jsos_user_xrstor || f->rip == (uint64_t)jsos_user_fxrstor)) {
    // A program's FPU and vector state that can't be loaded (what fpu.c can't
    // tell beforehand, as AMX's TILECFG): the program never ran, and hears of it.
    f->rip = (uint64_t)jsos_user_fp_fault;
    return (uint64_t)f;
  } else if (f->vector < 32) {
    exception(f);
  }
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

// The stack double faults are reported on: whatever came before may have had
// none left. One for what comes wherever it likes: NMIs, machine checks, and
// the #DB of a program that steps into a call. (The CPU has the segments it
// was started with, and besides these programs' (user.h), the TSS and an LDT.)
static __attribute__((aligned(16))) uint8_t fault_stack[65536];
static __attribute__((aligned(16))) uint8_t any_stack[16384];
static struct __attribute__((packed)) {
  uint32_t reserved0;
  uint64_t rsp[3], reserved1, ist[7], reserved2;
  uint16_t reserved3, iomap;
} tss;
static __attribute__((aligned(16))) uint64_t gdt[64];
uint64_t *jsos_tss_rsp0;

// A system descriptor (two entries): a TSS's or an LDT's.
static void system_descriptor(size_t i, uint64_t base, uint32_t limit, uint8_t type) {
  gdt[i] = (limit & 0xFFFF) | (base & 0xFFFFFF) << 16 | (uint64_t)type << 40 | (uint64_t)(limit >> 16 & 0xF) << 48 |
           (base >> 24 & 0xFF) << 56;
  gdt[i + 1] = base >> 32;
}

// The LDT a program uses, of JSOS_X86_LDT_ENTRIES descriptors (0: none).
void jsos_x86_load_ldt(uint64_t ldt) {
  if (!ldt) {
    __asm__ volatile("lldt %w0" ::"r"((uint16_t)0));
    return;
  }
  system_descriptor(JSOS_LDT_SEL / 8, ldt, JSOS_X86_LDT_ENTRIES * 8 - 1, 0x82);
  __asm__ volatile("lldt %w0" ::"r"((uint16_t)JSOS_LDT_SEL) : "memory");
}

static void tss_init(void) {
  struct __attribute__((packed)) {
    uint16_t limit;
    uint64_t base;
  } gdtr;
  __asm__ volatile("sgdt %0" : "=m"(gdtr));
  // (What's past the kernel's code and stack, whatever it is, isn't needed.)
  size_t n = ((size_t)gdtr.limit + 1) / 8;
  if (n <= JSOS_KERNEL_SS / 8) return;
  for (size_t i = 0; i <= JSOS_KERNEL_SS / 8; i++) gdt[i] = ((const uint64_t *)gdtr.base)[i];
  // Programs' segments, ring 3's and present: 32-bit code and data, 64-bit
  // code, and a stack that's flat 32-bit data (4 GiB, as 32-bit code wants its
  // data and stack; 64-bit code doesn't look).
  gdt[JSOS_USER_CS32 / 8] = JSOS_USER_CS32_DESCRIPTOR;
  gdt[JSOS_USER_DS32 / 8] = JSOS_USER_DS32_DESCRIPTOR;
  gdt[JSOS_USER_CS / 8] = JSOS_USER_CS_DESCRIPTOR;
  gdt[JSOS_USER_SS / 8] = JSOS_USER_SS_DESCRIPTOR;
  tss.ist[0] = (uint64_t)(fault_stack + sizeof fault_stack);
  tss.ist[1] = (uint64_t)(any_stack + sizeof any_stack);
  tss.iomap = sizeof tss;
  // An available 64-bit TSS.
  system_descriptor(JSOS_TSS_SEL / 8, (uint64_t)&tss, sizeof tss - 1, 0x89);
  gdtr.limit = (uint16_t)((JSOS_LDT_SEL / 8 + 2) * 8 - 1);
  gdtr.base = (uint64_t)gdt;
  __asm__ volatile("lgdt %0" ::"m"(gdtr));
  __asm__ volatile("ltr %w0" ::"r"((uint16_t)JSOS_TSS_SEL));
  idt[8].ist = 1;
  idt[1].ist = idt[2].ist = idt[18].ist = 2;
  // (int3 and into are programs' to use.)
  idt[3].type = idt[4].type = 0xEE;
  jsos_tss_rsp0 = (uint64_t *)((uint8_t *)&tss + __builtin_offsetof(__typeof__(tss), rsp));
}

void jsos_arch_init(void) {
  jsos_x86_fpu_init();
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
  tss_init();
}
