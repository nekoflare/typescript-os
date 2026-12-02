// aarch64's exceptions (vectors.S calls jsos_exception with the frame): an
// SVC is an agent giving the CPU up (agent.c's yield), an IRQ is the
// interrupt controller's to take (gic.c), whatever comes of a program (EL0)
// is where jsos_user_enter returns (user.c), anything else is fatal: reported
// on the console and the screen with the registers, ESR and FAR decoded,
// and the machine stops. As on x86-64, TypeScript never runs here: device
// interrupts are only recorded (jsos_irq_pending) for its event loop.
//
// Built with -mgeneral-regs-only: an exception may land anywhere in
// compiled TypeScript, whose FP/SIMD registers the entry doesn't save.
#include <stddef.h>
#include <stdint.h>
#include "../../../runtime/src/platform.h"
#include "../agent.h"
#include "../arch.h"
#include "../fb.h"
#include "../irq.h"
#include "../report.h"
#include "aarch64.h"
#include "frame.h"

extern char jsos_vectors[];

void jsos_arch_init(void) {
  jsos_set_stack_limit(0);  // agent.c's jsos_agents_init knows it
  __asm__ volatile("msr vbar_el1, %0; isb" ::"r"(jsos_vectors) : "memory");
  // Programs keep the caches coherent with the code they write themselves (JITs:
  // __clear_cache), as the architecture lets EL0 do once allowed: reading
  // CTR_EL0 (UCT) and cleaning and invalidating to the point of unification (UCI).
  uint64_t sctlr;
  __asm__ volatile("mrs %0, sctlr_el1" : "=r"(sctlr));
  sctlr |= (1ull << 15) | (1ull << 26);
  __asm__ volatile("msr sctlr_el1, %0; isb" ::"r"(sctlr) : "memory");
}

// ---------------------------------------------------------------- reports

// ESR_EL1.EC: what kind of exception (the Arm ARM's names, shortened).
static const char *exception_class(uint32_t ec) {
  switch (ec) {
    case 0x00: return "unknown reason (undefined instruction)";
    case 0x01: return "WFI/WFE trapped";
    case 0x07: return "FP/SIMD access trapped";
    case 0x0e: return "illegal execution state";
    case 0x15: return "SVC";
    case 0x18: return "system register access trapped";
    case 0x19: return "SVE access trapped";
    case 0x20: return "instruction abort from EL0";
    case 0x21: return "instruction abort";
    case 0x22: return "PC alignment fault";
    case 0x24: return "data abort from EL0";
    case 0x25: return "data abort";
    case 0x26: return "SP alignment fault";
    case 0x2c: return "floating-point exception";
    case 0x2f: return "SError";
    case 0x30: case 0x31: return "breakpoint";
    case 0x32: case 0x33: return "software step";
    case 0x34: case 0x35: return "watchpoint";
    case 0x3c: return "BRK instruction";
    default: return "exception";
  }
}

// An abort's fault status code (DFSC/IFSC).
static const char *fault_status(uint32_t fsc) {
  switch (fsc & 0x3c) {
    case 0x04: return "not mapped (translation fault)";
    case 0x08: return "access flag fault";
    case 0x0c: return "permission fault";
  }
  switch (fsc) {
    case 0x00: case 0x01: case 0x02: case 0x03: return "address size fault";
    case 0x10: return "synchronous external abort";
    case 0x11: return "synchronous tag check fault";
    case 0x21: return "alignment fault";
    case 0x30: return "TLB conflict";
    default: return "fault";
  }
}

static const char *const KINDS[16] = {
    "synchronous exception", "IRQ", "FIQ", "SError", "synchronous exception (on SP_EL0)", "IRQ (on SP_EL0)",
    "FIQ (on SP_EL0)", "SError (on SP_EL0)", "exception from EL0", "exception from EL0", "exception from EL0",
    "exception from EL0", "exception from AArch32", "exception from AArch32", "exception from AArch32",
    "exception from AArch32",
};

static int reporting;

_Noreturn static void fault(jsos_frame *f, uint64_t kind) {
  if (reporting) jsos_trap("CPU exception while reporting a CPU exception");
  reporting = 1;
  uint64_t esr, far;
  __asm__ volatile("mrs %0, esr_el1; mrs %1, far_el1" : "=r"(esr), "=r"(far));
  uint32_t ec = (uint32_t)(esr >> 26) & 0x3f;
  char head[REPORT], regs[REPORT];
  size_t h = 0, r = 0;
  put(head, &h, "CPU exception: ");
  put(head, &h, kind == 0 || kind == JSOS_OUT_OF_STACK ? exception_class(ec) : KINDS[kind & 15]);
  if (kind == JSOS_OUT_OF_STACK) put(head, &h, ", out of stack,");
  put(head, &h, " at pc ");
  put_hex(head, &h, f->elr);
  if (kind == 0 && (ec == 0x20 || ec == 0x21 || ec == 0x24 || ec == 0x25)) {
    put(head, &h, ", address ");
    put_hex(head, &h, far);
    put(head, &h, " (");
    put(head, &h, fault_status((uint32_t)esr & 0x3f));
    if (ec >= 0x24) put(head, &h, esr & (1u << 6) ? ", write" : ", read");
    put(head, &h, ")");
  } else if (kind == 0 && (ec == 0x22 || ec == 0x26)) {
    put(head, &h, ", address ");
    put_hex(head, &h, far);
  }
  put(head, &h, ", ESR ");
  put_hex(head, &h, esr);
  head[h] = 0;
  static const char *const names[31] = {"x0",  "x1",  "x2",  "x3",  "x4",  "x5",  "x6",  "x7",  "x8",  "x9",  "x10",
                                        "x11", "x12", "x13", "x14", "x15", "x16", "x17", "x18", "x19", "x20", "x21",
                                        "x22", "x23", "x24", "x25", "x26", "x27", "x28", "fp",  "lr"};
  for (int i = 0; i < 31; i++) put_reg(regs, &r, names[i], f->x[i]);
  put_reg(regs, &r, "sp", kind == JSOS_OUT_OF_STACK ? f->sp : (uint64_t)f + JSOS_FRAME_BYTES);
  put_reg(regs, &r, "spsr", f->spsr);
  regs[r] = 0;
  jsos_serial_puts(regs);
  jsos_serial_puts("\n");
  // Where it was called from (symbolize with llvm-addr2line -f -e build/aarch64/jsos-image.elf).
  uint64_t calls[24];
  int nc = walk_stack(f->x[29], calls, 24);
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

// ---------------------------------------------------------------- entry

#define EC_SVC64 0x15

// Every exception: handled, then the scheduler says which frame to resume.
__attribute__((used)) uint64_t jsos_exception(jsos_frame *f, uint64_t kind) {
  if (kind == 0) {
    uint64_t esr;
    __asm__ volatile("mrs %0, esr_el1" : "=r"(esr));
    if ((esr >> 26 & 0x3f) == EC_SVC64) return jsos_schedule((uint64_t)f, 0);  // yield
    fault(f, kind);
  }
  // A program's: what it did, or an IRQ.
  if (kind == 8 || kind == 9) jsos_aarch64_leave_user(f, kind == 9);
  if (kind == 8) return (uint64_t)f;
  if (kind == 1 || kind == 9) {
    int timer = jsos_aarch64_irq();
    if (!timer) jsos_agents_irq();
    return jsos_schedule((uint64_t)f, timer);
  }
  fault(f, kind);
}

// ---------------------------------------------------------------- the profiler

// make perf's sampling profiler is x86-64's (x86_64/irq.c) for now.
int jsos_profiling(void) { return 0; }
void jsos_profile_start(uint64_t period) {
  (void)period;
  jsos_serial_puts("profiler: not on aarch64 yet\n");
}
void jsos_profile_dump(void) {}
