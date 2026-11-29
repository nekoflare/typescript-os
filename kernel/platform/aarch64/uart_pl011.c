// Arm's PL011 (QEMU virt; the Raspberry Pi 5's debug UART, "arm,pl011-axi";
// SBSA's generic UART, its subset): a byte to DR once FR says the transmit
// FIFO has room.
#include "aarch64.h"
#include "uart.h"

#define DR 0x00
#define FR 0x18
#define FR_TXFF (1u << 5)
#define CR 0x30
#define CR_UARTEN (1u << 0)
#define CR_TXE (1u << 8)

static const char *init(struct jsos_uart *u, const struct jsos_fdt_node *n) {
  // The SBSA UART has no CR (it's always on); a PL011 the firmware left
  // off is turned on as it was set up (QEMU's transmits either way).
  if (!jsos_fdt_compatible(n, "arm,sbsa-uart")) {
    uint32_t cr = jsos_read32(u->base, CR);
    if ((cr & (CR_UARTEN | CR_TXE)) != (CR_UARTEN | CR_TXE)) jsos_write32(u->base, CR, cr | CR_UARTEN | CR_TXE);
  }
  return 0;
}

static void write(struct jsos_uart *u, const char *s, size_t n) {
  for (size_t i = 0; i < n; i++) {
    while (jsos_read32(u->base, FR) & FR_TXFF) {}
    jsos_write32(u->base, DR, (uint8_t)s[i]);
  }
}

static const char *const COMPATIBLE[] = {"arm,pl011", "arm,pl011-axi", "arm,sbsa-uart", 0};
const struct jsos_uart_driver jsos_uart_pl011 = {COMPATIBLE, init, write};
