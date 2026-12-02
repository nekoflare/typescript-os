// The extended I/O interrupt controller (EIOINTC), which every LoongArch
// interrupt from outside the CPU comes through: 256 vectors, raised by the
// PCH-PIC's lines and the PCH-MSI's messages (src/hw/irq/loongarch64/, in
// TypeScript: they're MMIO) and routed here, all of them, to this CPU's
// HWI1. Its registers are IOCSRs, which take an instruction: so it's C, as
// the GIC is aarch64's. Vectors are TypeScript's (jsos_irq_pending, irqTake).
#include <stdint.h>
#include "../../../runtime/src/object.h"
#include "../../../runtime/src/platform.h"
#include "../../../runtime/src/value.h"
#include "../fdt.h"
#include "../irq.h"
#include "loongarch64.h"

#define VECTORS 256
#define WORDS (VECTORS / 32)
#define IPMAP 0x14c0     // a byte for each 32 vectors: the CPU interrupt (HWIn) as bit n
#define ENABLE 0x1600    // a bit a vector
#define BOUNCE 0x1680
#define COREISR 0x1800   // this CPU's pending vectors; writing 1 acknowledges
#define COREMAP 0x1c00   // a byte a vector: the CPUs it goes to, a bit each

static int present;
static uint32_t phandle;
// What's enabled, and the level-triggered vectors, which are disabled as
// they're taken until their handlers have run (an edge's, a message's,
// would be lost then: QEMU keeps them pending once they come).
static uint32_t enabled[WORDS], held[WORDS];

static const char *const COMPATIBLE[] = {"loongson,ls2k2000-eiointc", "loongson,ls2k0500-eiointc", "loongson,ls3a5000-eiointc"};

void jsos_loongarch_eiointc_init(void) {
  if (!(iocsr_read32(IOCSR_FEATURES) & IOCSR_FEATURE_EXTIOI)) return;
  struct jsos_fdt t;
  struct jsos_fdt_node n;
  if (jsos_fdt_boot_tree(&t))
    for (uint32_t i = 0; i < sizeof COMPATIBLE / sizeof COMPATIBLE[0]; i++)
      if (jsos_fdt_find_compatible(&t, COMPATIBLE[i], &n)) {
        phandle = jsos_fdt_u32(&n, "phandle", jsos_fdt_u32(&n, "linux,phandle", 0));
        break;
      }
  iocsr_write64(IOCSR_MISC_FUNC, iocsr_read64(IOCSR_MISC_FUNC) | IOCSR_MISC_EXTIOI_EN);
  for (int i = 0; i < VECTORS / 32 / 4; i++) iocsr_write32(IPMAP + i * 4, 0x02020202);  // HWI1
  for (int i = 0; i < VECTORS / 4; i++) iocsr_write32(COREMAP + i * 4, 0x01010101);   // CPU 0
  for (int i = 0; i < WORDS; i++) {
    iocsr_write32(ENABLE + i * 4, 0);
    iocsr_write32(BOUNCE + i * 4, 0);
    iocsr_write32(COREISR + i * 4, 0xffffffff);
  }
  present = 1;
}

void jsos_loongarch_eiointc_irq(void) {
  if (!present) return;
  for (int w = 0; w < WORDS; w++) {
    uint32_t isr = iocsr_read32(COREISR + w * 4);
    if (!isr) continue;
    uint32_t hold = isr & held[w];
    if (hold) iocsr_write32(ENABLE + w * 4, enabled[w] &= ~hold);
    iocsr_write32(COREISR + w * 4, isr);
    for (; isr; isr &= isr - 1) {
      uint32_t v = (uint32_t)w * 32 + (uint32_t)__builtin_ctz(isr);
      __atomic_fetch_or(&jsos_irq_pending[v >> 6], 1ull << (v & 63), __ATOMIC_SEQ_CST);
    }
  }
}

static void enable(uint32_t v, int on) {
  uint32_t w = v / 32, bit = 1u << (v % 32);
  enabled[w] = on ? enabled[w] | bit : enabled[w] & ~bit;
  iocsr_write32(ENABLE + w * 4, enabled[w]);
}

// A held vector's handlers ran: it's enabled again, and comes back at once
// if its line is still raised.
void jsos_arch_irq_done(uint32_t v) {
  if (present && v < VECTORS && held[v / 32] & 1u << (v % 32)) enable(v, 1);
}

// ---------------------------------------------------------------- intrinsics
//
// For src/hw/irq/loongarch64/eiointc.ts, which routes the PCH-PIC's lines
// and the PCH-MSI's messages to drivers.

// eiointcInfo(): [vectors, the controller's phandle (0 if the device tree
// has none)], or undefined without one.
jsval jsos_intrinsic_eiointcInfo(void) {
  if (!present) return JS_UNDEFINED;
  jsval a = jsos_array_new(2);
  jsos_set(a, js_from_double(0), js_from_double(VECTORS));
  jsos_set(a, js_from_double(1), js_from_double(phandle));
  return a;
}

static uint32_t to_vector(jsval vv) {
  uint32_t v = jsos_to_uint32(vv);
  if (!present || v >= VECTORS) jsos_trap("eiointc: no such vector");
  return v;
}

// eiointcLine(vector, level): enabled; a level-triggered line's is held off
// as it's taken, until irqDone.
jsval jsos_intrinsic_eiointcLine(jsval vv, jsval vlevel) {
  uint32_t v = to_vector(vv), bit = 1u << (v % 32);
  held[v / 32] = jsos_truthy(vlevel) ? held[v / 32] | bit : held[v / 32] & ~bit;
  enable(v, 1);
  return JS_UNDEFINED;
}

// eiointcEnable(vector, on).
jsval jsos_intrinsic_eiointcEnable(jsval vv, jsval von) {
  enable(to_vector(vv), jsos_truthy(von));
  return JS_UNDEFINED;
}
