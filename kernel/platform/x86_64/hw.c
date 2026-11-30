// x86-64's hardware intrinsics: port I/O, MSRs, CPUID and the VMware
// backdoor (kernel/src/hw/ uses them behind __JSOS_ARCH__ checks), its page
// tables for mapPhys (hw.c), and what the APIC drivers tell the interrupt
// entry.
#include <stddef.h>
#include <stdint.h>
#include "../../../runtime/src/jsstring.h"
#include "../../../runtime/src/object.h"
#include "../../../runtime/src/platform.h"
#include "../../../runtime/src/value.h"
#include "../arch.h"
#include "../bootinfo.h"
#include "../hw.h"
#include "io.h"
#include "../irq.h"
#include "x86.h"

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

uint64_t jsos_rdmsr(uint32_t msr) {
  uint32_t lo, hi;
  __asm__ volatile("rdmsr" : "=a"(lo), "=d"(hi) : "c"(msr));
  return (uint64_t)hi << 32 | lo;
}

// msrRead(msr, high): the low (or, if `high`, the high) 32 bits of an MSR.
jsval jsos_intrinsic_msrRead(jsval vmsr, jsval vhigh) {
  uint64_t v = jsos_rdmsr(jsos_to_uint32(vmsr));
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
#define PTE_PAT 0x80ull  // in a 4 KiB page's entry (where a table's has PTE_HUGE)
#define PTE_NX (1ull << 63)
#define PTE_ADDR 0x000FFFFFFFFFF000ull
#define EFER 0xC0000080

static uint64_t nx;  // PTE_NX if EFER.NXE is on, else 0 (the bit would be reserved)

static uint64_t *table_at(uint64_t phys) { return (uint64_t *)(phys + jsos_boot.hhdm); }

// The table an entry points to, made (empty) if it isn't there; 0 if the
// entry is a huge page: everything under it is mapped already.
static uint64_t *next_table(volatile uint64_t *entry) {
  uint64_t e = *entry;
  if (e & PTE_PRESENT) return e & PTE_HUGE ? 0 : table_at(e & PTE_ADDR);
  uint64_t *t = jsos_platform_alloc(4096, 4096);  // zeroed
  if (!t) jsos_trap("out of memory (page tables)");
  *entry = ((uint64_t)t - jsos_boot.hhdm) | PTE_PRESENT | PTE_WRITE;
  return t;
}

// Maps the 4 KiB page at `phys` at `virt` with `flags` (read-only, if that's
// all), unless something maps
// `virt` already (then that mapping, and its caching, stays).
static void map_page(uint64_t virt, uint64_t phys, uint64_t flags) {
  uint64_t cr3;
  __asm__ volatile("mov %%cr3, %0" : "=r"(cr3));
  uint64_t *pdpt = next_table(&table_at(cr3 & PTE_ADDR)[virt >> 39 & 511]);
  uint64_t *pd = pdpt ? next_table(&pdpt[virt >> 30 & 511]) : 0;
  uint64_t *pt = pd ? next_table(&pd[virt >> 21 & 511]) : 0;
  if (!pt) return;
  volatile uint64_t *e = &pt[virt >> 12 & 511];
  if (*e & PTE_PRESENT) return;
  *e = phys | PTE_PRESENT | flags;
  __asm__ volatile("invlpg (%0)" ::"r"(virt) : "memory");
}

// A page's caching is the PAT entry its PAT, PCD and PWT bits pick (PAT
// below): WB (none), UC (PCD | PWT) for devices, WC (PAT | PWT) for
// framebuffers. Uncached, a framebuffer is slow to write (memcpy's
// `rep movsb` does one byte a store on UC memory); write-combined, stores
// go out in whole lines.
void jsos_arch_map_page(uint64_t phys, int kind) {
  uint64_t caching = kind == JSOS_PAGE_DEVICE ? PTE_PCD | PTE_PWT : kind == JSOS_PAGE_WRITE_COMBINING ? PTE_PAT | PTE_PWT : 0;
  map_page(phys + jsos_boot.hhdm, phys, PTE_WRITE | nx | caching);
}

// Generated code runs from a read-only mapping of its own, as the direct map
// isn't executable: physical address p at EXEC_BASE + p, by 2 MiB pages where they
// fit.
#define EXEC_BASE 0xffffe00000000000ull
uint64_t jsos_arch_exec_alias(uint64_t phys, uint64_t bytes) {
  uint64_t cr3;
  __asm__ volatile("mov %%cr3, %0" : "=r"(cr3));
  for (uint64_t p = phys; p < phys + bytes;) {
    uint64_t virt = EXEC_BASE + p;
    if (!(p & 0x1FFFFF) && phys + bytes - p >= 0x200000) {
      uint64_t *pdpt = next_table(&table_at(cr3 & PTE_ADDR)[virt >> 39 & 511]);
      uint64_t *pd = pdpt ? next_table(&pdpt[virt >> 30 & 511]) : 0;
      volatile uint64_t *e = pd ? &pd[virt >> 21 & 511] : 0;
      if (e && !(*e & PTE_PRESENT)) {
        *e = p | PTE_PRESENT | PTE_HUGE;
        __asm__ volatile("invlpg (%0)" ::"r"(virt) : "memory");
        p += 0x200000;
        continue;
      }
    }
    map_page(virt, p, 0);
    p += 4096;
  }
  return EXEC_BASE + phys;
}

// Agents' stacks, one above the other, a page apart.
#define STACK_BASE 0xfffff00000000000ull
static uint64_t next_stack = STACK_BASE;
void *jsos_arch_map_stack(uint64_t phys, uint64_t bytes) {
  uint64_t at = next_stack + 4096;
  next_stack = at + bytes;
  for (uint64_t o = 0; o < bytes; o += 4096) map_page(at + o, phys + o, PTE_WRITE | nx);
  return (void *)at;
}

void jsos_arch_guard_page(void *at) {
  uint64_t cr3, virt = (uint64_t)at;
  __asm__ volatile("mov %%cr3, %0" : "=r"(cr3));
  uint64_t *t = table_at(cr3 & PTE_ADDR);
  for (int shift = 39; shift > 12; shift -= 9) {
    volatile uint64_t *e = &t[virt >> shift & 511];
    if (!(*e & PTE_PRESENT)) return;
    if (*e & PTE_HUGE) {
      // A large page becomes a table of smaller ones that say the same (and are large again, below 1 GiB).
      uint64_t *n = jsos_platform_alloc(4096, 4096);
      if (!n) return;
      uint64_t step = 1ull << (shift - 9), flags = *e & ~(shift == 21 ? PTE_HUGE : 0);
      for (uint64_t i = 0; i < 512; i++) n[i] = flags + i * step;
      *e = ((uint64_t)n - jsos_boot.hhdm) | PTE_PRESENT | PTE_WRITE;
      __asm__ volatile("mov %0, %%cr3" ::"r"(cr3) : "memory");
    }
    t = table_at(*e & PTE_ADDR);
  }
  t[virt >> 12 & 511] = 0;
  __asm__ volatile("invlpg (%0)" ::"r"(virt) : "memory");
}

// Caches and pipelines find out by themselves.
void jsos_arch_exec_sync(uint64_t at, uint64_t bytes) { (void)at, (void)bytes; }

// ---------------------------------------------------------------- interrupts

static int tsc_deadline;  // CPUID.1:ECX.24: the LAPIC timer can fire at a TSC value

int jsos_arch_deadline_timer(void) { return tsc_deadline; }

// irqController(lapic): the local APIC's registers are at physical `lapic`
// (mapped by TypeScript); interrupts send their EOI there.
jsval jsos_intrinsic_irqController(jsval vlapic) {
  jsos_lapic = (volatile uint32_t *)(jsos_to_phys(vlapic) + jsos_boot.hhdm);
  return JS_UNDEFINED;
}

// irqLevel(vector, ioapic, pin): `vector` comes from a level-triggered line,
// pin `pin` of the IOAPIC at physical `ioapic` (mapped): mask it there when it
// arrives. ioapic 0 forgets it.
jsval jsos_intrinsic_irqLevel(jsval vvector, jsval vioapic, jsval vpin) {
  uint32_t v = jsos_to_uint32(vvector) & 255;
  uint64_t io = jsos_to_phys(vioapic);
  jsos_irq_level[v].reg = 0x10 + 2 * (jsos_to_uint32(vpin) & 0xFF);
  jsos_irq_level[v].ioapic = io ? (volatile uint32_t *)(io + jsos_boot.hhdm) : 0;
  return JS_UNDEFINED;
}

// A level-triggered line's pin is unmasked at its IOAPIC (the entry masked
// it). TypeScript may be between choosing a register and using it: the
// selector is put back. (Interrupts are off: hw.c.)
void jsos_arch_irq_done(uint32_t vector) {
  if (vector >= 256) return;
  struct jsos_level_line *l = &jsos_irq_level[vector];
  if (!l->ioapic) return;
  uint32_t sel = l->ioapic[0];
  l->ioapic[0] = l->reg;
  l->ioapic[0x10 / 4] &= ~0x10000u;
  l->ioapic[0] = sel;
}

// The PAT, as Limine's protocol sets it up (so its mappings, the HHDM's
// framebuffer among them, keep their caching): PA0 WB, PA1 WT, PA2 UC-,
// PA3 UC, PA4 WP, PA5 WC; and PA6 UC-, PA7 UC, which it leaves open.
#define IA32_PAT 0x277
#define PAT_VALUE 0x0007010500070406ull

void jsos_arch_hw_init(void) {
  if (jsos_rdmsr(IA32_PAT) != PAT_VALUE) {
    // Changing it under existing mappings: flush caches and TLB around the write.
    uint64_t cr3;
    __asm__ volatile("wbinvd; mov %%cr3, %0" : "=r"(cr3) : : "memory");
    __asm__ volatile("wrmsr" ::"c"(IA32_PAT), "a"((uint32_t)PAT_VALUE), "d"((uint32_t)(PAT_VALUE >> 32)) : "memory");
    __asm__ volatile("wbinvd; mov %0, %%cr3" ::"r"(cr3) : "memory");
  }
  nx = jsos_rdmsr(EFER) & (1u << 11) ? PTE_NX : 0;
  uint32_t r[4];
  cpuid(1, 0, r);
  tsc_deadline = (r[2] >> 24) & 1;
  uint64_t cr4;
  __asm__ volatile("mov %%cr4, %0" : "=r"(cr4));
  if (cr4 & (1u << 12)) jsos_trap("5-level paging is not supported");
}
