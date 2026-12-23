// The hardware, raw: what the kernel's TypeScript drivers (kernel/src/hw/)
// can't do themselves: physical memory (through the higher-half direct
// map, mapping what isn't mapped yet: device memory, ACPI tables), DMA
// memory, where the ACPI RSDP and the device tree are, and interrupts as the
// entry recorded them. Everything above that (parsing tables, enumerating
// buses, programming controllers) is TypeScript, and so are the
// instructions drivers take (port I/O, MSRs, CPUID, barriers), as inline
// asm (kernel/src/hw/io.ts, dma.ts).
//
// Addresses and values are numbers: physical addresses fit in a double, and
// 64-bit registers are read and written as 32-bit halves (no BigInt yet).
#include <stddef.h>
#include <stdint.h>
#include "../runtime/src/jsstring.h"
#include "../runtime/src/object.h"
#include "../runtime/src/platform.h"
#include "../runtime/src/value.h"
#include "agent.h"
#include "arch.h"
#include "bootinfo.h"
#include "cpu.h"
#include "hw.h"
#include "irq.h"
#include "machine.h"

static uint64_t hhdm;  // virtual = physical + hhdm

volatile uint64_t jsos_irq_pending[JSOS_IRQ_WORDS];  // irq.h
volatile int32_t jsos_irq_owner[JSOS_IRQ_VECTORS];

// ToNumber as a physical address or length: an integer in [0, 2^52).
uint64_t jsos_to_phys(jsval v) {
  double d = js_to_number(v);
  if (!(d >= 0 && d < 4503599627370496.0) || d != (double)(uint64_t)d) jsos_trap("bad physical address");
  return (uint64_t)d;
}

static int to_width(jsval v) {
  uint32_t w = jsos_to_uint32(v);
  if (w != 8 && w != 16 && w != 32) jsos_trap("access width must be 8, 16 or 32");
  return (int)w;
}

// ---------------------------------------------------------------- physical memory

// mapPhys(addr, length, uncached): makes [addr, addr + length) of physical
// memory readable and writable with physRead/physWrite. RAM and what the bootloader
// mapped (ACPI tables in reclaimable memory, the framebuffer) usually is
// already; device registers aren't, and want `uncached`.
jsval jsos_intrinsic_mapPhys(jsval vaddr, jsval vlen, jsval vuncached) {
  uint64_t addr = jsos_to_phys(vaddr), len = jsos_to_phys(vlen);
  int uncached = jsos_truthy(vuncached);
  // Page tables are every agent's: nobody else changes them meanwhile.
  uint64_t flags = jsos_irq_save();
  for (uint64_t p = addr & ~0xFFFull; p < addr + len; p += 4096) jsos_arch_map_page(p, uncached ? JSOS_PAGE_DEVICE : JSOS_PAGE_CACHED);
  jsos_irq_restore(flags);
  return JS_UNDEFINED;
}

// physRead(addr, width): 8, 16 or 32 bits of physical memory (mapped: mapPhys).
jsval jsos_intrinsic_physRead(jsval vaddr, jsval vwidth) {
  uint64_t a = jsos_to_phys(vaddr) + hhdm;
  switch (to_width(vwidth)) {
    case 8: return js_from_double(*(volatile uint8_t *)a);
    case 16: return js_from_double(*(volatile uint16_t *)a);
    default: return js_from_double(*(volatile uint32_t *)a);
  }
}

// physWrite(addr, width, value).
jsval jsos_intrinsic_physWrite(jsval vaddr, jsval vwidth, jsval vvalue) {
  uint64_t a = jsos_to_phys(vaddr) + hhdm;
  uint32_t v = jsos_to_uint32(vvalue);
  switch (to_width(vwidth)) {
    case 8: *(volatile uint8_t *)a = (uint8_t)v; break;
    case 16: *(volatile uint16_t *)a = (uint16_t)v; break;
    default: *(volatile uint32_t *)a = v; break;
  }
  return JS_UNDEFINED;
}

// physWrite64(addr, lo, hi): one store of 64 bits, in two halves, at an
// address that's a multiple of 8 (mapped): a page table entry that a device
// reads, which mustn't be seen half written.
jsval jsos_intrinsic_physWrite64(jsval vaddr, jsval vlo, jsval vhi) {
  uint64_t a = jsos_to_phys(vaddr);
  if (a & 7) jsos_trap("physWrite64: the address must be 8-byte aligned");
  *(volatile uint64_t *)(a + hhdm) = (uint64_t)jsos_to_uint32(vhi) << 32 | jsos_to_uint32(vlo);
  return JS_UNDEFINED;
}

// deviceMemory(addr, bytes): whole pages of a device's memory, mapped
// write-combined, as a Uint8Array over them; undefined if any of it is RAM
// (or anything the memory map has but a framebuffer), or was mapped another
// way before: a page's first mapping stays.
jsval jsos_intrinsic_deviceMemory(jsval vaddr, jsval vbytes) {
  uint64_t at = jsos_to_phys(vaddr), n = jsos_to_phys(vbytes);
  if (!n || ((at | n) & 4095)) jsos_trap("deviceMemory: whole pages only");
  for (uint32_t i = 0; i < jsos_boot.memmap_count; i++) {
    const struct jsos_mem_range *r = &jsos_boot.memmap[i];
    if (r->type != JSOS_MEM_FRAMEBUFFER && r->type != JSOS_MEM_RESERVED && r->type != JSOS_MEM_RESERVED_NOMAP &&
        at < r->base + r->length && r->base < at + n)
      return JS_UNDEFINED;
  }
  for (uint64_t p = at; p < at + n; p += 4096) {
    uint64_t flags = jsos_irq_save();
    int combined = jsos_arch_map_combined(p);
    jsos_irq_restore(flags);
    if (!combined) return JS_UNDEFINED;
  }
  return jsos_typed_array_external(JSOS_TA_UINT8, (void *)(at + hhdm), n);
}

// physCompareExchange(addr, expected, desired): the 32 bits at addr
// (aligned, mapped: mapPhys) replaced with desired if they're expected,
// atomically; what they were. The firmware's ACPI global lock is one.
jsval jsos_intrinsic_physCompareExchange(jsval vaddr, jsval vexpected, jsval vdesired) {
  uint64_t a = jsos_to_phys(vaddr);
  if (a & 3) jsos_trap("physCompareExchange: the address must be 4-byte aligned");
  uint32_t old = jsos_to_uint32(vexpected);
  __atomic_compare_exchange_n((volatile uint32_t *)(a + hhdm), &old, jsos_to_uint32(vdesired), 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
  return js_from_double(old);
}

// ---------------------------------------------------------------- DMA
//
// Memory devices read and write themselves (rings, contexts, buffers):
// physically contiguous, from the platform allocator (all of it is RAM
// under the direct map, so physical = virtual - hhdm), and cached: x86's
// DMA is coherent with the caches (aarch64 SoCs' often isn't: TODO.md).

JSOS_STATIC_STRING(s_bytes, "bytes");
JSOS_STATIC_STRING(s_phys, "phys");

// dmaAlloc(bytes, addressBits, shared): {bytes, phys} for `bytes` (rounded up
// to whole pages) of zeroed, page-aligned, physically contiguous memory,
// or undefined if there is none (or none of what a device that has only so
// many address bits reaches, 24 to 64; true: 32, false: all): that comes from
// memory kept for it (boot.c). It is never freed. `bytes` is a
// Uint8Array, or with `shared` a SharedArrayBuffer, which a message to
// another agent passes as it is (a ring a driver's agent gives the layer
// above it): its header takes the page before.
jsval jsos_intrinsic_dmaAlloc(jsval vbytes, jsval vbits, jsval vshared) {
  uint64_t n = jsos_to_phys(vbytes);
  if (n == 0 || n > 0x40000000) jsos_trap("dmaAlloc: size must be between 1 byte and 1 GiB");
  n = (n + 4095) & ~4095ull;
  int shared = jsos_truthy(vshared);
  uint64_t extra = shared ? 4096 : 0;
  double bits = vbits == JS_TRUE ? 32 : js_is_number(vbits) ? js_as_double(vbits) : 64;
  uint8_t *p = bits >= 64 ? jsos_platform_alloc(n + extra, 4096) : jsos_low_alloc(n + extra, 1ull << (int)(bits < 12 ? 12 : bits));
  if (!p) return JS_UNDEFINED;
  uint64_t phys = (uint64_t)p + extra - hhdm;
  jsval o = jsos_object_new();
  jsval bytes = shared ? jsos_shared_fixed(p + extra, n) : jsos_typed_array_external(JSOS_TA_UINT8, p, n);
  jsos_define(o, JSOS_STR(s_bytes), bytes, JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_phys), js_from_double((double)phys), JSOS_ATTR_DEFAULT);
  return o;
}

// ---------------------------------------------------------------- ACPI

// acpiRsdp(): the RSDP's physical address, or 0 if the firmware has none.
jsval jsos_intrinsic_acpiRsdp(void) {
  return js_from_double((double)jsos_boot.rsdp);
}

// fdtAddress(): the flattened device tree's physical address, or 0 if the
// firmware (or Limine's dtb_path) gave none.
jsval jsos_intrinsic_fdtAddress(void) {
  return js_from_double((double)jsos_boot.dtb);
}

// ---------------------------------------------------------------- interrupts
//
// The entry (irq.c) records vectors; these let TypeScript (src/hw/irq/irq.ts)
// take them, wait for them, and tell the entry what it needs to know.

static int any_pending(void) { return jsos_irq_pending_for(jsos_agent_id()); }

// irqEnable(on): interrupts on or off.
jsval jsos_intrinsic_irqEnable(jsval von) {
  if (jsos_truthy(von)) jsos_irq_enable();
  else jsos_irq_disable();
  return JS_UNDEFINED;
}

// irqTake(): the lowest of the current agent's vectors that arrived since
// it was last taken, or -1.
jsval jsos_intrinsic_irqTake(void) {
  int me = jsos_agent_id();
  for (int w = 0; w < JSOS_IRQ_WORDS; w++) {
    uint64_t bits = jsos_irq_pending[w];
    while (bits) {
      int b = __builtin_ctzll(bits);
      bits &= bits - 1;
      if (jsos_irq_owner[w * 64 + b] != me) continue;
      uint64_t old = __atomic_fetch_and(&jsos_irq_pending[w], ~(1ull << b), __ATOMIC_SEQ_CST);
      if (old & (1ull << b)) return js_from_double(w * 64 + b);
    }
  }
  return js_from_double(-1);
}

// irqOwner(vector, agent): `vector`'s interrupts are agent `agent`'s from
// now on (its driver's: irqTake gives them to it, and they wake it).
jsval jsos_intrinsic_irqOwner(jsval vvector, jsval vagent) {
  uint32_t v = jsos_to_uint32(vvector);
  if (v >= JSOS_IRQ_VECTORS) jsos_trap("irqOwner: no such vector");
  jsos_irq_owner[v] = (int32_t)js_to_number(vagent);
  return JS_UNDEFINED;
}

// irqDone(vector): its handlers ran; a line the entry held off when it
// arrived (an IOAPIC's level-triggered pin, any GIC interrupt) may
// interrupt again.
jsval jsos_intrinsic_irqDone(jsval vvector) {
  uint32_t v = jsos_to_uint32(vvector);
  if (v >= JSOS_IRQ_VECTORS) jsos_trap("irqDone: no such vector");
  uint64_t flags = jsos_irq_save();
  jsos_arch_irq_done(v);
  jsos_irq_restore(flags);
  return JS_UNDEFINED;
}

// irqWait(until): gives the CPU up (to other agents, or halts) until an
// interrupt arrives or `until` (timeNow() milliseconds; Infinity: no
// deadline), whichever is first. The scheduler arms its timer for the
// deadline (x86-64: the LAPIC's, which src/hw/irq/x86_64/lapic.ts sets up); without one
// it spins instead.
jsval jsos_intrinsic_irqWait(jsval vuntil) {
  double until = js_to_number(vuntil);
  if (until < 1e300 && !jsos_arch_deadline_timer()) {
    while (!any_pending() && jsos_time_ms() < until) jsos_cpu_relax();
    return JS_UNDEFINED;
  }
  uint64_t at = 0;
  if (until < 1e300) {
    at = jsos_ticks_at(until);
    if (at <= jsos_ticks()) return JS_UNDEFINED;
  }
  jsos_agent_wait(at, 1);
  return JS_UNDEFINED;
}

// profileStart(hz) / profileDump(): the sampling profiler (x86_64/irq.c),
// `hz` samples a second (make perf only: it takes over the timer).
jsval jsos_intrinsic_profileStart(jsval vhz) {
  jsos_profile_start((uint64_t)((double)(jsos_ticks_at(1000.0) - jsos_ticks_at(0.0)) / js_to_number(vhz)));
  return JS_UNDEFINED;
}

jsval jsos_intrinsic_profileDump(void) {
  jsos_profile_dump();
  return JS_UNDEFINED;
}

// halt(): stops the CPU for good (interrupts off).
void jsos_hw_init(uint64_t hhdm_offset) {
  hhdm = hhdm_offset;
  jsos_arch_hw_init();
}
