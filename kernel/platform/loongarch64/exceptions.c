// loongarch64's exceptions (vectors.S calls jsos_exception with the frame):
// a SYSCALL is an agent giving the CPU up (agent.c's yield), an interrupt is
// the timer's or the EIOINTC's (eiointc.c), anything else is fatal: reported
// on the console and the screen with the registers and the exception
// decoded, and the machine stops. As on the other architectures, TypeScript
// never runs here: device interrupts are only recorded (jsos_irq_pending)
// for its event loop. No program runs in user mode (PLV3) here: the POSIX
// kernel is x86-64's and aarch64's.
#include <stddef.h>
#include <stdint.h>
#include "../../../runtime/src/platform.h"
#include "../agent.h"
#include "../arch.h"
#include "../fb.h"
#include "../irq.h"
#include "../report.h"
#include "frame.h"
#include "loongarch64.h"

extern char jsos_exception_entry[];

void jsos_arch_init(void) {
  jsos_set_stack_limit(0);  // agent.c's jsos_agents_init knows it
  csr_write(CSR_EENTRY, (uint64_t)jsos_exception_entry);
  csr_write(CSR_ECFG, 0);  // one entry for all; interrupts on as their sources are (hw.c)
  csr_write(CSR_EUEN, EUEN_FPE);
}

// ---------------------------------------------------------------- reports

// ESTAT's Ecode (and EsubCode where it says more): what kind of exception
// (the Reference Manual's names, spelled out).
static const char *exception_name(uint32_t ecode, uint32_t subcode) {
  switch (ecode) {
    case 0x1: return "page invalid, load";
    case 0x2: return "page invalid, store";
    case 0x3: return "page invalid, fetch";
    case 0x4: return "page modification (a store to a read-only page)";
    case 0x5: return "page not readable";
    case 0x6: return "page not executable";
    case 0x7: return "page privilege";
    case 0x8: return subcode ? "address error, memory access" : "address error, fetch";
    case 0x9: return "alignment";
    case 0xa: return "bound check";
    case 0xb: return "SYSCALL";
    case 0xc: return "BREAK";
    case 0xd: return "instruction not defined";
    case 0xe: return "instruction privilege";
    case 0xf: return "FP disabled";
    case 0x10: return "LSX disabled";
    case 0x11: return "LASX disabled";
    case 0x12: return "floating-point";
    case 0x13: return "watchpoint";
    case 0x14: return "binary translation disabled";
    default: return "exception";
  }
}

static int reporting;

_Noreturn static void fault(jsos_frame *f, uint64_t kind) {
  if (reporting) jsos_trap("CPU exception while reporting a CPU exception");
  reporting = 1;
  uint32_t ecode = (uint32_t)(f->estat >> 16) & 0x3f, subcode = (uint32_t)(f->estat >> 22) & 0x1ff;
  char head[REPORT], regs[REPORT];
  size_t h = 0, r = 0;
  put(head, &h, "CPU exception: ");
  put(head, &h, ecode == 0 ? "interrupt" : exception_name(ecode, subcode));
  if (kind == JSOS_OUT_OF_STACK) put(head, &h, ", out of stack,");
  if (f->prmd & 3) put(head, &h, " in user mode");
  put(head, &h, " at pc ");
  put_hex(head, &h, f->era);
  if ((ecode >= 0x1 && ecode <= 0x9) || ecode == 0x13) {
    put(head, &h, ", address ");
    put_hex(head, &h, f->badv);
  }
  put(head, &h, ", ESTAT ");
  put_hex(head, &h, f->estat);
  head[h] = 0;
  static const char *const names[32] = {"zero", "ra", "tp", "sp", "a0", "a1", "a2", "a3", "a4", "a5", "a6",
                                        "a7",   "t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "r21",
                                        "fp",   "s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"};
  for (int i = 1; i < 32; i++) put_reg(regs, &r, names[i], f->r[i]);
  put_reg(regs, &r, "prmd", f->prmd);
  regs[r] = 0;
  jsos_serial_puts(regs);
  jsos_serial_puts("\n");
  // Where it was called from (symbolize with llvm-addr2line -f -e build/loongarch64/jsos-image.elf).
  uint64_t calls[24];
  int nc = walk_stack(f->r[22], calls, 24);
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

// Every exception: handled, then the scheduler says which frame to resume.
__attribute__((used)) uint64_t jsos_exception(jsos_frame *f, uint64_t kind) {
  uint32_t ecode = (uint32_t)(f->estat >> 16) & 0x3f;
  if (kind != 0 || (f->prmd & 3)) fault(f, kind);
  if (ecode == ECODE_SYS) {  // yield: resumed after the SYSCALL
    f->era += 4;
    return jsos_schedule((uint64_t)f, 0);
  }
  if (ecode != ECODE_INT) fault(f, kind);
  uint32_t pending = (uint32_t)f->estat & (uint32_t)csr_read(CSR_ECFG) & 0x1fff;
  int timer = 0;
  if (pending & INT_TI) {
    csr_write(CSR_TICLR, 1);
    timer = 1;
  }
  if (pending & INT_HWI(1)) {
    jsos_loongarch_eiointc_irq();
    jsos_agents_irq();
  }
  return jsos_schedule((uint64_t)f, timer);
}

// ---------------------------------------------------------------- the profiler

// make perf's sampling profiler is x86-64's (x86_64/irq.c) for now.
int jsos_profiling(void) { return 0; }
void jsos_profile_start(uint64_t period) {
  (void)period;
  jsos_serial_puts("profiler: not on loongarch64 yet\n");
}
void jsos_profile_dump(void) {}
