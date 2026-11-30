// aarch64's part of hw.c: mapPhys's pages through mmu.c's tables (RAM
// cached, device registers Device-nGnRE), the C drivers' MMIO, the
// interrupt controller's setup, the exit and PSCI.
#include <stdint.h>
#include "../../../runtime/src/object.h"
#include "../../../runtime/src/platform.h"
#include "../../../runtime/src/value.h"
#include "../arch.h"
#include "../bootinfo.h"
#include "../cpu.h"
#include "../irq.h"
#include "../fdt.h"
#include "aarch64.h"
#include "mmu.h"

// Page tables past the boot pool: the platform allocator's pages, zeroed
// and in the direct map.
static void *table_page(void) { return jsos_platform_alloc(4096, 4096); }

void jsos_arch_hw_init(void) {
  jsos_aarch64_table_alloc = table_page;
  jsos_aarch64_gic_init();
}

volatile void *jsos_aarch64_mmio(uint64_t pa, uint64_t len) {
  uint64_t b = pa & ~0xfffull, e = (pa + len + 0xfff) & ~0xfffull;
  if (!len || !jsos_boot.hhdm || e < b) return 0;
  if (jsos_aarch64_map(jsos_boot.hhdm + b, b, e - b, JSOS_MAP_DEVICE)) return 0;
  jsos_aarch64_flush_tlb();
  return (volatile void *)(jsos_boot.hhdm + pa);
}

// Memory the device tree reserved with no-map must never be mapped
// cacheable (a speculative fill can be a fatal bus error on some SoCs):
// asked to, it's mapped as device memory instead.
static int no_map(uint64_t page) {
  for (uint32_t i = 0; i < jsos_boot.memmap_count; i++) {
    const struct jsos_mem_range *r = &jsos_boot.memmap[i];
    if (r->type == JSOS_MEM_RESERVED_NOMAP && page - r->base < r->length) return 1;
  }
  return 0;
}

// Framebuffers are Normal non-cacheable: writes combine, and unaligned
// accesses (memcpy's) are allowed, which Device memory faults on.
void jsos_arch_map_page(uint64_t page, int kind) {
  int mem = kind == JSOS_PAGE_WRITE_COMBINING ? JSOS_MAP_NONCACHED
            : kind == JSOS_PAGE_DEVICE || no_map(page) ? JSOS_MAP_DEVICE
                                                       : JSOS_MAP_NORMAL;
  if (jsos_aarch64_map(jsos_boot.hhdm + page, page, 4096, mem)) jsos_trap("mapPhys: out of memory, or beyond the physical address size");
  jsos_aarch64_flush_tlb();
}

// Generated code runs from a read-only mapping of its own, as the direct map
// isn't executable: physical address p at EXEC_BASE + p.
#define EXEC_BASE 0xffffe00000000000ull
uint64_t jsos_arch_exec_alias(uint64_t phys, uint64_t bytes) {
  if (phys + bytes > 1ull << 40 || jsos_aarch64_map_code(EXEC_BASE + phys, phys, bytes)) return 0;
  jsos_aarch64_flush_tlb();
  return EXEC_BASE + phys;
}

// Agents' stacks, one above the other, a page apart.
#define STACK_BASE 0xfffff00000000000ull
static uint64_t next_stack = STACK_BASE;
void *jsos_arch_map_stack(uint64_t phys, uint64_t bytes) {
  uint64_t at = next_stack + 4096;
  if (jsos_aarch64_map(at, phys, bytes, JSOS_MAP_NORMAL)) return 0;
  next_stack = at + bytes;
  jsos_aarch64_flush_tlb();
  return (void *)at;
}

void jsos_arch_guard_page(void *at) {
  uint64_t flags = jsos_irq_save();
  if (jsos_aarch64_unmap_page((uint64_t)at)) jsos_serial_puts("no guard page for agent 0's stack\n");
  jsos_irq_restore(flags);
}

// The data cache's lines (as written, through the direct map) go to where
// instruction fetches see them, and the instruction cache's (as fetched)
// go away.
void jsos_arch_exec_sync(uint64_t at, uint64_t bytes) {
  uint64_t ctr;
  __asm__("mrs %0, ctr_el0" : "=r"(ctr));
  uint64_t dline = 4ull << ((ctr >> 16) & 15), iline = 4ull << (ctr & 15), end = at + bytes;
  uint64_t direct = jsos_boot.hhdm - EXEC_BASE;
  for (uint64_t p = at & ~(dline - 1); p < end; p += dline) __asm__ volatile("dc cvau, %0" ::"r"(p + direct) : "memory");
  __asm__ volatile("dsb ish" ::: "memory");
  for (uint64_t p = at & ~(iline - 1); p < end; p += iline) __asm__ volatile("ic ivau, %0" ::"r"(p) : "memory");
  __asm__ volatile("dsb ish; isb" ::: "memory");
}

// The generic timer fires at a count (CNTV_CVAL_EL0): always.
int jsos_arch_deadline_timer(void) { return 1; }

// QEMU's virt has no isa-debug-exit: with -semihosting and the boot option
// opt/jsos/exit=semihosting, SYS_EXIT ends QEMU with `code` as its status
// (as isa-debug-exit would, (code << 1) | 1). Otherwise nothing: on real
// hardware the report stays on the screen, as on x86-64. (The HLT would be
// an undefined instruction without a debugger or emulator to take it,
// hence the opt-in.)
int jsos_aarch64_fw_cfg_flag(const char *name, const char *value);  // fw_cfg.c

void jsos_arch_exit(int code) {
  if (!jsos_aarch64_fw_cfg_flag("opt/jsos/exit", "semihosting")) return;
  uint64_t block[2] = {0x20026, (uint64_t)((code << 1) | 1)};  // ADP_Stopped_ApplicationExit, status
  register uint64_t op __asm__("x0") = 0x18, arg __asm__("x1") = (uint64_t)block;  // SYS_EXIT
  __asm__ volatile("hlt #0xf000" : "+r"(op) : "r"(arg) : "memory");
}

// ---------------------------------------------------------------- PSCI

static uint64_t to_arg(jsval v) {
  double d = js_to_number(v);
  return d >= 0 && d < 18446744073709551616.0 ? (uint64_t)d : 0;
}

// psciCall(fn, a1, a2, a3): a PSCI function (SYSTEM_OFF 0x84000008,
// SYSTEM_RESET 0x84000009, ...) through the conduit the device tree's
// PSCI node names (by compatible, as Linux finds it: arm,psci-1.0 or
// arm,psci-0.2; 0.1's arm,psci alone has other function IDs and no
// SYSTEM_OFF, so it counts as none) as its method: hvc under a hypervisor
// such as QEMU's virt, smc to the secure firmware (Qualcomm's, the
// Raspberry Pi's TF-A). Its x0, or -1 (NOT_SUPPORTED) without PSCI.
// SMCCC 1.0 lets the callee clobber x4-x17.
jsval jsos_intrinsic_psciCall(jsval vfn, jsval va1, jsval va2, jsval va3) {
  struct jsos_fdt t;
  struct jsos_fdt_node n;
  uint32_t len;
  if (!jsos_fdt_boot_tree(&t) ||
      (!jsos_fdt_find_compatible(&t, "arm,psci-1.0", &n) && !jsos_fdt_find_compatible(&t, "arm,psci-0.2", &n)))
    return js_from_double(-1);
  const uint8_t *m = jsos_fdt_prop(&n, "method", &len);
  int hvc = m && len == 4 && m[0] == 'h' && m[1] == 'v' && m[2] == 'c';
  int smc = m && len == 4 && m[0] == 's' && m[1] == 'm' && m[2] == 'c';
  if (!hvc && !smc) return js_from_double(-1);
  register uint64_t x0 __asm__("x0") = jsos_to_uint32(vfn);
  register uint64_t x1 __asm__("x1") = to_arg(va1);
  register uint64_t x2 __asm__("x2") = to_arg(va2);
  register uint64_t x3 __asm__("x3") = to_arg(va3);
#define SMCCC_CLOBBERS "x4", "x5", "x6", "x7", "x8", "x9", "x10", "x11", "x12", "x13", "x14", "x15", "x16", "x17", "memory"
  if (hvc) __asm__ volatile("hvc #0" : "+r"(x0), "+r"(x1), "+r"(x2), "+r"(x3)::SMCCC_CLOBBERS);
  else __asm__ volatile("smc #0" : "+r"(x0), "+r"(x1), "+r"(x2), "+r"(x3)::SMCCC_CLOBBERS);
  return js_from_double((double)(int32_t)x0);
}
