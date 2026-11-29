// The interrupt controller (aarch64.h's jsos_aarch64_irq and friends): the
// device tree's, by the first driver that knows its compatible (gicv2.c,
// gicv3.c), with the generic timer's virtual-timer PPI (the /timer node's
// third interrupt) enabled for the scheduler.
#include <stddef.h>
#include <stdint.h>
#include "../../../runtime/src/platform.h"
#include "../fdt.h"
#include "../irq.h"
#include "aarch64.h"
#include "gic.h"

static const struct jsos_gic_driver *const DRIVERS[] = {&jsos_gicv3, &jsos_gicv2};

static const struct jsos_gic_driver *gic;
static uint32_t timer_intid = GIC_SPURIOUS;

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
  const char *err = s.driver->init(&n);
  if (err) jsos_trap(err);
  gic = s.driver;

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

void jsos_aarch64_irq_disable(uint32_t intid) {
  if (gic && intid < GIC_SPURIOUS) gic->enable(intid, 0);
}
