// 8250/16550-style UARTs on MMIO (many SoCs: Synopsys DesignWare's, Rockchip,
// Allwinner, the Raspberry Pi 5's RP1 ones; QEMU's loongarch64 virt), registers `reg-shift` apart and
// `reg-io-width` wide: up to a FIFO's worth into THR once LSR says it's
// empty (16 bytes if the firmware left the FIFOs on, else one).
#include "mmio.h"
#include "uart.h"

#define THR 0
#define IIR 2
#define IIR_FIFOS 0xc0
#define LSR 5
#define LSR_THRE 0x20

static uint32_t reg_read(struct jsos_uart *u, uint32_t r) {
  return u->width == 4 ? jsos_read32(u->base, r << u->shift) : jsos_read8(u->base, r << u->shift);
}
static void reg_write(struct jsos_uart *u, uint32_t r, uint8_t v) {
  if (u->width == 4) jsos_write32(u->base, r << u->shift, v);
  else jsos_write8(u->base, r << u->shift, v);
}

static const char *init(struct jsos_uart *u, const struct jsos_fdt_node *n) {
  u->shift = jsos_fdt_u32(n, "reg-shift", 0);
  u->width = jsos_fdt_u32(n, "reg-io-width", 1);
  if (u->shift > 3 || (u->width != 1 && u->width != 4)) return "unsupported reg-shift or reg-io-width";
  u->fifo = (reg_read(u, IIR) & IIR_FIFOS) == IIR_FIFOS ? 16 : 1;
  return 0;
}

static void write(struct jsos_uart *u, const char *s, size_t n) {
  for (size_t i = 0; i < n;) {
    while (!(reg_read(u, LSR) & LSR_THRE)) {}
    for (size_t end = i + u->fifo; i < n && i < end; i++) reg_write(u, THR, (uint8_t)s[i]);
  }
}

static const char *const COMPATIBLE[] = {"ns16550a", "ns16550", "ns8250", "snps,dw-apb-uart", 0};
const struct jsos_uart_driver jsos_uart_8250 = {COMPATIBLE, init, write};
