// The console of machines a device tree describes (arch.h's
// jsos_serial_init/write; aarch64's, loongarch64's): the UART its /chosen
// stdout-path names, else its serial0 alias (Qualcomm's
// Android bootloaders give no stdout-path), driven by the first driver in
// DRIVERS that knows its compatible. Without one, output is dropped.
#include <stddef.h>
#include <stdint.h>
#include "arch.h"
#include "fdt.h"
#include "mmio.h"
#include "uart.h"

static const struct jsos_uart_driver *const DRIVERS[] = {&jsos_uart_pl011, &jsos_uart_8250};

static const struct jsos_uart_driver *driver;
static struct jsos_uart uart;

static const struct jsos_uart_driver *driver_for(const struct jsos_fdt_node *n) {
  for (size_t i = 0; i < sizeof DRIVERS / sizeof DRIVERS[0]; i++)
    for (const char *const *c = DRIVERS[i]->compatible; *c; c++)
      if (jsos_fdt_compatible(n, *c)) return DRIVERS[i];
  return 0;
}

void jsos_serial_init(void) {
  struct jsos_fdt t;
  struct jsos_fdt_node n;
  uint64_t pa, size;
  if (!jsos_fdt_boot_tree(&t)) return;
  if (!jsos_fdt_stdout(&t, &n) && !jsos_fdt_alias(&t, "serial0", &n)) return;
  const struct jsos_uart_driver *d = driver_for(&n);
  if (!d || !jsos_fdt_available(&n) || !jsos_fdt_reg_phys(&n, 0, &pa, &size)) return;
  uart.base = jsos_arch_mmio(pa, size ? size : 0x1000);
  if (!uart.base || d->init(&uart, &n)) return;
  driver = d;
}

void jsos_serial_write(const char *s, size_t n) {
  if (driver) driver->write(&uart, s, n);
}
