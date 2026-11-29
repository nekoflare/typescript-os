// The hardware, raw: what the kernel's TypeScript drivers (kernel/src/hw/)
// can't do themselves because it takes an instruction: port I/O, MSRs,
// CPUID, physical memory (through Limine's higher-half direct map, mapping
// what isn't mapped yet: device memory, ACPI tables), and where the ACPI
// RSDP is. Everything above that (parsing tables, enumerating buses,
// programming controllers) is TypeScript.
//
// Addresses and values are numbers: physical addresses fit in a double, and
// 64-bit registers are read and written as 32-bit halves (no BigInt yet).
// x86-64's: port I/O, MSRs, CPUID and the VMware backdoor are x86
// instructions; kernel/src/hw/ uses them behind __JSOS_ARCH__ checks.

#if !defined(__x86_64__)
#error "hw.c is x86-64's: another architecture needs its own hardware intrinsics"
#endif
#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/object.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/value.h"
#include "agent.h"
#include "hw.h"
#include "io.h"
#include "irq.h"
#include "machine.h"
#include "limine.h"

__attribute__((used, section(".limine_requests"))) static volatile struct limine_rsdp_request rsdp_request = {
    .id = LIMINE_RSDP_REQUEST_ID};
__attribute__((used, section(".limine_requests"))) static volatile struct limine_dtb_request dtb_request = {
    .id = LIMINE_DTB_REQUEST_ID};

static uint64_t hhdm;  // virtual = physical + hhdm

// ToNumber as a physical address or length: an integer in [0, 2^52).
static uint64_t to_phys(jsval v) {
  double d = js_to_number(v);
  if (!(d >= 0 && d < 4503599627370496.0) || d != (double)(uint64_t)d) jsos_trap("bad physical address");
  return (uint64_t)d;
}

static int to_width(jsval v) {
  uint32_t w = jsos_to_uint32(v);
  if (w != 8 && w != 16 && w != 32) jsos_trap("access width must be 8, 16 or 32");
  return (int)w;
}

// ---------------------------------------------------------------- ports

static inline void outl(uint16_t port, uint32_t v) { __asm__ volatile("outl %0, %1" ::"a"(v), "Nd"(port)); }
static inline uint16_t inw(uint16_t port) {
  uint16_t v;
  __asm__ volatile("inw %1, %0" : "=a"(v) : "Nd"(port));
  return v;
}
static inline uint32_t inl(uint16_t port) {
  uint32_t v;
  __asm__ volatile("inl %1, %0" : "=a"(v) : "Nd"(port));
  return v;
}

// portRead(port, width): in from an I/O port (width 8, 16 or 32 bits).
jsval jsos_intrinsic_portRead(jsval vport, jsval vwidth) {
  uint16_t port = (uint16_t)jsos_to_uint32(vport);
  switch (to_width(vwidth)) {
    case 8: return js_from_double(inb(port));
    case 16: return js_from_double(inw(port));
    default: return js_from_double(inl(port));
  }
}

// portWrite(port, width, value): out to an I/O port.
jsval jsos_intrinsic_portWrite(jsval vport, jsval vwidth, jsval vvalue) {
  uint16_t port = (uint16_t)jsos_to_uint32(vport);
  uint32_t v = jsos_to_uint32(vvalue);
  switch (to_width(vwidth)) {
    case 8: outb(port, (uint8_t)v); break;
    case 16: outw(port, (uint16_t)v); break;
    default: outl(port, v); break;
  }
  return JS_UNDEFINED;
}

// ---------------------------------------------------------------- MSRs, CPUID

static inline uint64_t rdmsr(uint32_t msr) {
  uint32_t lo, hi;
  __asm__ volatile("rdmsr" : "=a"(lo), "=d"(hi) : "c"(msr));
  return (uint64_t)hi << 32 | lo;
}

// msrRead(msr, high): the low (or, if `high`, the high) 32 bits of an MSR.
jsval jsos_intrinsic_msrRead(jsval vmsr, jsval vhigh) {
  uint64_t v = rdmsr(jsos_to_uint32(vmsr));
  return js_from_double((double)(jsos_truthy(vhigh) ? (uint32_t)(v >> 32) : (uint32_t)v));
}

// msrWrite(msr, low, high).
jsval jsos_intrinsic_msrWrite(jsval vmsr, jsval vlo, jsval vhi) {
  uint32_t msr = jsos_to_uint32(vmsr), lo = jsos_to_uint32(vlo), hi = jsos_to_uint32(vhi);
  __asm__ volatile("wrmsr" ::"c"(msr), "a"(lo), "d"(hi) : "memory");
  return JS_UNDEFINED;
}

// cpuid(leaf, subleaf, register): eax, ebx, ecx or edx (0-3) of CPUID.
jsval jsos_intrinsic_cpuid(jsval vleaf, jsval vsub, jsval vreg) {
  uint32_t r[4];
  cpuid(jsos_to_uint32(vleaf), jsos_to_uint32(vsub), r);
  return js_from_double(r[jsos_to_uint32(vreg) & 3]);
}

// vmwareBackdoor(cmd, arg): VMware's (and QEMU's vmport's) hypercall, an
// `in` from port 0x5658 with a magic number in eax, the command in ecx and
// its argument in ebx; returns [eax, ebx, ecx, edx] after it (one call: a
// command may consume data). Elsewhere the port reads as nothing.
jsval jsos_intrinsic_vmwareBackdoor(jsval vcmd, jsval varg) {
  uint32_t r[4];
  __asm__ volatile("inl %%dx, %%eax"
                   : "=a"(r[0]), "=b"(r[1]), "=c"(r[2]), "=d"(r[3])
                   : "a"(0x564D5868u), "b"(jsos_to_uint32(varg)), "c"(jsos_to_uint32(vcmd)), "d"(0x5658u));
  jsval a = jsos_array_new(4);
  for (int i = 0; i < 4; i++) jsos_set(a, js_from_double(i), js_from_double(r[i]));
  return a;
}

// ---------------------------------------------------------------- physical memory

#define PTE_PRESENT 0x1ull
#define PTE_WRITE 0x2ull
#define PTE_PWT 0x8ull
#define PTE_PCD 0x10ull
#define PTE_HUGE 0x80ull
#define PTE_NX (1ull << 63)
#define PTE_ADDR 0x000FFFFFFFFFF000ull
#define EFER 0xC0000080

static uint64_t nx;  // PTE_NX if EFER.NXE is on, else 0 (the bit would be reserved)

static uint64_t *table_at(uint64_t phys) { return (uint64_t *)(phys + hhdm); }

// The table an entry points to, made (empty) if it isn't there; 0 if the
// entry is a huge page: everything under it is mapped already.
static uint64_t *next_table(volatile uint64_t *entry) {
  uint64_t e = *entry;
  if (e & PTE_PRESENT) return e & PTE_HUGE ? 0 : table_at(e & PTE_ADDR);
  uint64_t *t = jsos_platform_alloc(4096, 4096);  // zeroed
  if (!t) jsos_trap("out of memory (page tables)");
  *entry = ((uint64_t)t - hhdm) | PTE_PRESENT | PTE_WRITE;
  return t;
}

// Maps the 4 KiB page at `phys` at phys + hhdm, unless something maps it
// already (then that mapping, and its caching, stays).
static void map_page(uint64_t phys, int uncached) {
  uint64_t virt = phys + hhdm, cr3;
  __asm__ volatile("mov %%cr3, %0" : "=r"(cr3));
  uint64_t *pdpt = next_table(&table_at(cr3 & PTE_ADDR)[virt >> 39 & 511]);
  uint64_t *pd = pdpt ? next_table(&pdpt[virt >> 30 & 511]) : 0;
  uint64_t *pt = pd ? next_table(&pd[virt >> 21 & 511]) : 0;
  if (!pt) return;
  volatile uint64_t *e = &pt[virt >> 12 & 511];
  if (*e & PTE_PRESENT) return;
  *e = phys | PTE_PRESENT | PTE_WRITE | nx | (uncached ? PTE_PCD | PTE_PWT : 0);
  __asm__ volatile("invlpg (%0)" ::"r"(virt) : "memory");
}

// mapPhys(addr, length, uncached): makes [addr, addr + length) of physical
// memory readable and writable with physRead/physWrite. RAM and what Limine
// mapped (ACPI tables in reclaimable memory, the framebuffer) usually is
// already; device registers aren't, and want `uncached`.
jsval jsos_intrinsic_mapPhys(jsval vaddr, jsval vlen, jsval vuncached) {
  uint64_t addr = to_phys(vaddr), len = to_phys(vlen);
  int uncached = jsos_truthy(vuncached);
  for (uint64_t p = addr & ~0xFFFull; p < addr + len; p += 4096) map_page(p, uncached);
  return JS_UNDEFINED;
}

// physRead(addr, width): 8, 16 or 32 bits of physical memory (mapped: mapPhys).
jsval jsos_intrinsic_physRead(jsval vaddr, jsval vwidth) {
  uint64_t a = to_phys(vaddr) + hhdm;
  switch (to_width(vwidth)) {
    case 8: return js_from_double(*(volatile uint8_t *)a);
    case 16: return js_from_double(*(volatile uint16_t *)a);
    default: return js_from_double(*(volatile uint32_t *)a);
  }
}

// physWrite(addr, width, value).
jsval jsos_intrinsic_physWrite(jsval vaddr, jsval vwidth, jsval vvalue) {
  uint64_t a = to_phys(vaddr) + hhdm;
  uint32_t v = jsos_to_uint32(vvalue);
  switch (to_width(vwidth)) {
    case 8: *(volatile uint8_t *)a = (uint8_t)v; break;
    case 16: *(volatile uint16_t *)a = (uint16_t)v; break;
    default: *(volatile uint32_t *)a = v; break;
  }
  return JS_UNDEFINED;
}

// ---------------------------------------------------------------- DMA
//
// Memory devices read and write themselves (rings, contexts, buffers):
// physically contiguous, from the platform allocator (all of it is RAM
// under the direct map, so physical = virtual - hhdm), and cached: x86's
// DMA is coherent with the caches.

JSOS_STATIC_STRING(s_bytes, "bytes");
JSOS_STATIC_STRING(s_phys, "phys");

// dmaAlloc(bytes, below4G): {bytes: Uint8Array, phys} for `bytes` (rounded
// up to whole pages) of zeroed, page-aligned, physically contiguous memory,
// or undefined if there is none (or none below 4 GiB, if asked: for
// devices with 32-bit addresses). It is never freed.
jsval jsos_intrinsic_dmaAlloc(jsval vbytes, jsval vbelow) {
  uint64_t n = to_phys(vbytes);
  if (n == 0 || n > 0x40000000) jsos_trap("dmaAlloc: size must be between 1 byte and 1 GiB");
  n = (n + 4095) & ~4095ull;
  uint8_t *p = jsos_platform_alloc(n, 4096);
  if (!p) return JS_UNDEFINED;
  uint64_t phys = (uint64_t)p - hhdm;
  if (jsos_truthy(vbelow) && phys + n > 0x100000000ull) {
    jsos_platform_free(p, n);
    return JS_UNDEFINED;
  }
  jsval o = jsos_object_new();
  jsos_define(o, JSOS_STR(s_bytes), jsos_typed_array_external(JSOS_TA_UINT8, p, n), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_phys), js_from_double((double)phys), JSOS_ATTR_DEFAULT);
  return o;
}

// dmaBarrier(): what was written to DMA memory before it is written (seen
// by the device, and so by its registers) before what comes after, and what
// is read after it is read again from memory. Compiled code reads typed
// arrays inline, so without it a spin loop on a status the device writes
// may read it once.
jsval jsos_intrinsic_dmaBarrier(void) {
  __asm__ volatile("mfence" ::: "memory");
  return JS_UNDEFINED;
}

// ---------------------------------------------------------------- ACPI

// acpiRsdp(): the RSDP's physical address, or 0 if the firmware has none.
jsval jsos_intrinsic_acpiRsdp(void) {
  struct limine_rsdp_response *r = rsdp_request.response;
  if (!r || !r->address) return js_from_double(0);
  uint64_t a = (uint64_t)r->address;
  if (a >= hhdm) a -= hhdm;  // older base revisions gave a direct-map address
  return js_from_double((double)a);
}

// fdtAddress(): the flattened device tree's physical address, or 0 if the
// firmware (or Limine's dtb_path) gave none.
jsval jsos_intrinsic_fdtAddress(void) {
  struct limine_dtb_response *r = dtb_request.response;
  if (!r || !r->dtb_ptr) return js_from_double(0);
  uint64_t a = (uint64_t)r->dtb_ptr;
  if (a >= hhdm) a -= hhdm;
  return js_from_double((double)a);
}

// ---------------------------------------------------------------- interrupts
//
// The entry (irq.c) records vectors; these let TypeScript (src/hw/irq.ts)
// take them, wait for them, and tell the entry what it needs to know.

static int tsc_deadline;  // CPUID.1:ECX.24: the LAPIC timer can fire at a TSC value

static int any_pending(void) { return jsos_irq_any_pending(); }

// irqController(lapic): the local APIC's registers are at physical `lapic`
// (mapped by TypeScript); interrupts send their EOI there.
jsval jsos_intrinsic_irqController(jsval vlapic) {
  jsos_lapic = (volatile uint32_t *)(to_phys(vlapic) + hhdm);
  return JS_UNDEFINED;
}

// irqLevel(vector, ioapic, pin): `vector` comes from a level-triggered line,
// pin `pin` of the IOAPIC at physical `ioapic` (mapped): mask it there when it
// arrives. ioapic 0 forgets it.
jsval jsos_intrinsic_irqLevel(jsval vvector, jsval vioapic, jsval vpin) {
  uint32_t v = jsos_to_uint32(vvector) & 255;
  uint64_t io = to_phys(vioapic);
  jsos_irq_level[v].reg = 0x10 + 2 * (jsos_to_uint32(vpin) & 0xFF);
  jsos_irq_level[v].ioapic = io ? (volatile uint32_t *)(io + hhdm) : 0;
  return JS_UNDEFINED;
}

// irqEnable(on): interrupts on (sti) or off (cli).
jsval jsos_intrinsic_irqEnable(jsval von) {
  if (jsos_truthy(von)) __asm__ volatile("sti" ::: "memory");
  else __asm__ volatile("cli" ::: "memory");
  return JS_UNDEFINED;
}

// irqTake(): the lowest vector that arrived since it was last taken, or -1.
jsval jsos_intrinsic_irqTake(void) {
  for (int w = 0; w < 4; w++) {
    uint64_t bits = jsos_irq_pending[w];
    while (bits) {
      int b = __builtin_ctzll(bits);
      uint64_t old = __atomic_fetch_and(&jsos_irq_pending[w], ~(1ull << b), __ATOMIC_SEQ_CST);
      if (old & (1ull << b)) return js_from_double(w * 64 + b);
      bits = jsos_irq_pending[w];
    }
  }
  return js_from_double(-1);
}

// irqWait(until): gives the CPU up (to other agents, or halts) until an
// interrupt arrives or `until` (timeNow() milliseconds; Infinity: no
// deadline), whichever is first. The scheduler arms the LAPIC timer, in
// TSC-deadline mode (src/hw/lapic.ts sets it up), for the deadline; without
// TSC-deadline support it spins for a deadline instead.
jsval jsos_intrinsic_irqWait(jsval vuntil) {
  double until = js_to_number(vuntil);
  if (until < 1e300 && !tsc_deadline) {
    while (!any_pending() && jsos_time_ms() < until) cpu_relax();
    return JS_UNDEFINED;
  }
  uint64_t at = 0;
  if (until < 1e300) {
    at = jsos_tsc_at(until);
    if (at <= rdtsc()) return JS_UNDEFINED;
  }
  jsos_agent_wait(at, 1);
  return JS_UNDEFINED;
}

// agentSpawn(id): a new agent (agent.c) running module `id` (a worker's
// entry; modules.mjs puts its ID where `new Worker(new URL(...))` names it):
// its number, or -1 when there's no such module.
jsval jsos_intrinsic_agentSpawn(jsval vid) {
  jsval s = jsos_to_string(vid);
  uint32_t n = jsos_string_length(s);
  char id[256];
  if (n >= sizeof id) return js_from_double(-1);
  for (uint32_t i = 0; i < n; i++) {
    uint32_t c = jsos_string_at(s, i);
    if (c > 0x7F) return js_from_double(-1);
    id[i] = (char)c;
  }
  return js_from_double(jsos_agent_spawn(id, n));
}

// agentAlive(n): whether agent n is still running.
jsval jsos_intrinsic_agentAlive(jsval vn) { return js_bool(jsos_agent_alive((int)js_to_number(vn))); }

// profileStart(hz) / profileDump(): irq.c's sampling profiler, `hz`
// samples a second (make perf only: it takes over the LAPIC timer).
jsval jsos_intrinsic_profileStart(jsval vhz) {
  jsos_profile_start((uint64_t)((double)(jsos_tsc_at(1000.0) - jsos_tsc_at(0.0)) / js_to_number(vhz)));
  return JS_UNDEFINED;
}

jsval jsos_intrinsic_profileDump(void) {
  jsos_profile_dump();
  return JS_UNDEFINED;
}

// halt(): stops the CPU for good (interrupts off).
jsval jsos_intrinsic_halt(void) {
  for (;;) __asm__ volatile("cli; hlt");
}

void jsos_hw_init(uint64_t hhdm_offset) {
  hhdm = hhdm_offset;
  nx = rdmsr(EFER) & (1u << 11) ? PTE_NX : 0;
  uint32_t r[4];
  cpuid(1, 0, r);
  tsc_deadline = (r[2] >> 24) & 1;
  uint64_t cr4;
  __asm__ volatile("mov %%cr4, %0" : "=r"(cr4));
  if (cr4 & (1u << 12)) jsos_trap("5-level paging is not supported");
}
