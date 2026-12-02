// The interrupt controller (aarch64.h's jsos_aarch64_irq and friends): the
// device tree's, by the first driver that knows its compatible (gicv2.c,
// gicv3.c), with the generic timer's virtual-timer PPI (the /timer node's
// third interrupt) enabled for the scheduler.
#include <stddef.h>
#include <stdint.h>
#include "../../../runtime/src/object.h"
#include "../../../runtime/src/platform.h"
#include "../../../runtime/src/value.h"
#include "../fdt.h"
#include "../irq.h"
#include "aarch64.h"
#include "gic.h"

static const struct jsos_gic_driver *const DRIVERS[] = {&jsos_gicv3, &jsos_gicv2};

static const struct jsos_gic_driver *gic;
static uint32_t timer_intid = GIC_SPURIOUS;
static uint32_t lines, phandle;  // the distributor's INTIDs; the controller's node

struct controller_search {
  const struct jsos_gic_driver *driver;
  struct jsos_fdt_node *out;
};

static int visit_controller(const struct jsos_fdt_node *n, void *ctx) {
  struct controller_search *s = ctx;
  if (!jsos_fdt_has(n, "interrupt-controller") || !jsos_fdt_available(n)) return 0;
  for (size_t i = 0; i < sizeof DRIVERS / sizeof DRIVERS[0]; i++)
    for (const char *const *c = DRIVERS[i]->compatible; *c; c++)
      if (jsos_fdt_compatible(n, *c)) {
        s->driver = DRIVERS[i];
        *s->out = *n;
        return 1;
      }
  return 0;
}

// The INTID and trigger a GIC interrupt specifier (#interrupt-cells 3: SPI
// or PPI, number, flags) names: 1 if it is one.
static int intid_of(const uint32_t *cells, uint32_t count, uint32_t *intid) {
  if (count < 3 || cells[0] > 1) return 0;  // (extended SPI/PPI ranges: not yet)
  *intid = cells[1] + (cells[0] ? 16 : 32);
  return *intid < GIC_SPURIOUS;
}

void jsos_aarch64_gic_init(void) {
  struct jsos_fdt t;
  struct jsos_fdt_node n, timer, ctrl;
  if (!jsos_fdt_boot_tree(&t)) jsos_trap("no device tree: the interrupt controller is unknown");
  struct controller_search s = {0, &n};
  if (jsos_fdt_walk(&t, visit_controller, &s) != 1) jsos_trap("no GICv2 or GICv3 in the device tree");
  const char *err = s.driver->init(&n, &lines);
  if (err) jsos_trap(err);
  gic = s.driver;
  phandle = jsos_fdt_u32(&n, "phandle", jsos_fdt_u32(&n, "linux,phandle", 0));

  uint32_t cells[4], count;
  if ((!jsos_fdt_find_compatible(&t, "arm,armv8-timer", &timer) && !jsos_fdt_find_compatible(&t, "arm,armv7-timer", &timer)) ||
      !jsos_fdt_interrupt(&timer, 2, &ctrl, cells, &count) || !intid_of(cells, count, &timer_intid))
    timer_intid = 27;  // the virtual timer's PPI as SBSA fixes it
  gic->enable(timer_intid, 1);
}

int jsos_aarch64_irq(void) {
  if (!gic) return 0;
  uint32_t iar = gic->ack(), intid = iar & gic->intid_mask;
  if (intid >= GIC_SPURIOUS) return 0;
  if (intid == timer_intid) {
    gic->eoi(iar);
    return 1;
  }
  gic->enable(intid, 0);  // until its driver has dealt with it
  if (intid < 64 * JSOS_IRQ_WORDS)
    __atomic_fetch_or(&jsos_irq_pending[intid >> 6], 1ull << (intid & 63), __ATOMIC_SEQ_CST);
  gic->eoi(iar);
  return 0;
}

void jsos_aarch64_irq_configure(uint32_t intid, int edge) {
  if (!gic || intid >= GIC_SPURIOUS) return;
  gic->enable(intid, 0);
  if (intid >= 32) gic->configure(intid, edge);
  gic->enable(intid, 1);
}

void jsos_aarch64_irq_enable(uint32_t intid) {
  if (gic && intid < GIC_SPURIOUS) gic->enable(intid, 1);
}

// Taken interrupts were disabled (jsos_aarch64_irq): enabled again.
void jsos_arch_irq_done(uint32_t intid) { jsos_aarch64_irq_enable(intid); }

void jsos_aarch64_irq_disable(uint32_t intid) {
  if (gic && intid < GIC_SPURIOUS) gic->enable(intid, 0);
}

// ---------------------------------------------------------------- intrinsics
//
// For src/hw/irq/aarch64/gic.ts, which routes the device tree's interrupts on this
// controller to drivers: INTIDs are its vectors (irqTake's).

// gicInfo(): [version, INTIDs the distributor has, the controller's
// phandle (0 if it has none)], or undefined without one.
jsval jsos_intrinsic_gicInfo(void) {
  if (!gic) return JS_UNDEFINED;
  jsval a = jsos_array_new(3);
  jsos_set(a, js_from_double(0), js_from_double(gic->version));
  jsos_set(a, js_from_double(1), js_from_double(lines));
  jsos_set(a, js_from_double(2), js_from_double(phandle));
  return a;
}

static uint32_t to_intid(jsval v) {
  uint32_t intid = jsos_to_uint32(v);
  if (intid >= lines || intid == timer_intid) jsos_trap("gic: no such INTID, or the scheduler's timer");
  return intid;
}

// gicLine(intid, edge): an SPI's trigger set (PPIs keep theirs), then
// enabled. Its interrupts are disabled as they're taken: gicEnable after
// the handler.
jsval jsos_intrinsic_gicLine(jsval vintid, jsval vedge) {
  jsos_aarch64_irq_configure(to_intid(vintid), jsos_truthy(vedge));
  return JS_UNDEFINED;
}

// gicEnable(intid, on).
jsval jsos_intrinsic_gicEnable(jsval vintid, jsval von) {
  uint32_t intid = to_intid(vintid);
  if (jsos_truthy(von)) jsos_aarch64_irq_enable(intid);
  else jsos_aarch64_irq_disable(intid);
  return JS_UNDEFINED;
}

// gicPend(intid): raises it as its device would (the self-test).
jsval jsos_intrinsic_gicPend(jsval vintid) {
  gic->pend(to_intid(vintid));
  return JS_UNDEFINED;
}
