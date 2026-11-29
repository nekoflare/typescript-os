// The console's UART drivers (serial.c picks one from the device tree):
// each only writes, polled, with the line settings the boot firmware left
// (as Linux's earlycon does): baud rates need clocks the platform's C
// doesn't drive. One file each; a new one is a row in serial.c's table.
#ifndef JSOS_AARCH64_UART_H
#define JSOS_AARCH64_UART_H

#include <stddef.h>
#include <stdint.h>
#include "../fdt.h"

struct jsos_uart {
  volatile void *base;  // reg[0], mapped
  uint32_t shift;       // 8250: register i is at base + (i << shift)
  uint32_t width;       // 8250: register access width in bytes (1 or 4)
  uint32_t fifo;        // 8250: bytes THR takes once empty
};

struct jsos_uart_driver {
  const char *const *compatible;  // 0-terminated
  // Gets the UART ready to write (base already mapped): 0, or what's wrong.
  const char *(*init)(struct jsos_uart *u, const struct jsos_fdt_node *n);
  void (*write)(struct jsos_uart *u, const char *s, size_t n);
};

extern const struct jsos_uart_driver jsos_uart_pl011, jsos_uart_8250;

#endif
