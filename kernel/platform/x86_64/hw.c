// x86-64's hardware: its page tables for mapPhys (hw.c), and what the APIC
// drivers tell the interrupt entry. (Port I/O, MSRs and CPUID are inline
// asm in TypeScript: kernel/src/hw/io.ts.)
#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/object.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/value.h"
#include "../arch.h"
#include "../bootinfo.h"
#include "../cpu.h"
#include "../hw.h"
#include "io.h"
#include "../irq.h"
#include "../machine.h"
#include "x86.h"

static uint64_t rdmsr(uint32_t msr) {
  uint32_t lo, hi;
  __asm__ volatile("rdmsr" : "=a"(lo), "=d"(hi) : "c"(msr));
  return (uint64_t)hi << 32 | lo;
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

// Maps the 4 KiB page at `phys` at `virt` with `flags`, unless something maps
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

// The bootloader maps its framebuffer itself, maybe in large pages, whose
// PAT bit is another one.
#define PTE_LARGE_PAT 0x1000ull
int jsos_arch_map_combined(uint64_t phys) {
  jsos_arch_map_page(phys, JSOS_PAGE_WRITE_COMBINING);
  uint64_t cr3, virt = phys + jsos_boot.hhdm;
  __asm__ volatile("mov %%cr3, %0" : "=r"(cr3));
  uint64_t *t = table_at(cr3 & PTE_ADDR);
  for (int shift = 39;; shift -= 9) {
    uint64_t e = t[virt >> shift & 511], size = 1ull << shift;
    if (!(e & PTE_PRESENT)) return 0;
    int leaf = shift == 12 || (shift < 39 && (e & PTE_HUGE));
    if (!leaf) {
      t = table_at(e & PTE_ADDR);
      continue;
    }
    uint64_t pat = shift == 12 ? PTE_PAT : PTE_LARGE_PAT;
    uint64_t base = e & PTE_ADDR & ~(size - 1);
    return base == (phys & ~(size - 1)) && (e & PTE_WRITE) && (e & pat) && (e & PTE_PWT) && !(e & PTE_PCD);
  }
}

// A page of a library's (library.c), once what it holds is written: never
// both writable and executable.
void jsos_x86_map_library_page(uint64_t virt, uint64_t phys, int executable, int writable) {
  map_page(virt, phys, executable ? 0 : writable ? PTE_WRITE | nx : nx);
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

// Agents' TLS blocks, above the stacks' addresses, each in a slot of its own
// with the room for libraries' variables below it. A block is as far into a
// large page as its memory is, so that large pages map most of it.
#define TLS_BASE 0xfffff04000000000ull
#define TLS_SLOTS 2048
#define TLS_SLOT (64ull << 20)
#define LARGE (2ull << 20)
_Static_assert(JSOS_LIBRARY_TLS % LARGE == 0, "the room is whole large pages");
static uint64_t tls_slots[TLS_SLOTS / 64];

// The entries of a slot's large pages (of one table: 16 slots are 1 GiB).
static volatile uint64_t *tls_slot_entries(uint64_t slot) {
  uint64_t cr3, virt = TLS_BASE + slot * TLS_SLOT;
  __asm__ volatile("mov %%cr3, %0" : "=r"(cr3));
  uint64_t *pdpt = next_table(&table_at(cr3 & PTE_ADDR)[virt >> 39 & 511]);
  return &next_table(&pdpt[virt >> 30 & 511])[virt >> 21 & 511];
}

static void find_nx(void) { nx = rdmsr(EFER) & (1u << 11) ? PTE_NX : 0; }

void *jsos_arch_map_tls(void *memory, size_t bytes) {
  uint64_t flags = jsos_irq_save(), slot = 0, phys = (uint64_t)memory - jsos_boot.hhdm;
  find_nx();  // (Agent 0's is mapped before jsos_arch_hw_init.)
  if (JSOS_LIBRARY_TLS + LARGE + bytes > TLS_SLOT) jsos_trap("a TLS block is too big for its slot");
  while (slot < TLS_SLOTS && tls_slots[slot / 64] >> (slot % 64) & 1) slot++;
  if (slot == TLS_SLOTS) {
    jsos_irq_restore(flags);
    return 0;
  }
  tls_slots[slot / 64] |= 1ull << (slot % 64);
  uint64_t at = TLS_BASE + slot * TLS_SLOT + JSOS_LIBRARY_TLS + (phys & (LARGE - 1));
  volatile uint64_t *large = tls_slot_entries(slot);
  for (uint64_t o = 0; o < bytes;) {
    if ((phys + o) % LARGE == 0 && bytes - o >= LARGE) {
      large[(at + o) % TLS_SLOT / LARGE] = (phys + o) | PTE_PRESENT | PTE_WRITE | PTE_HUGE | nx;
      o += LARGE;
    } else {
      map_page(at + o, phys + o, PTE_WRITE | nx);
      o += 4096;
    }
  }
  jsos_irq_restore(flags);
  return (void *)at;
}

int jsos_arch_tls_room(void *at, size_t bytes) {
  uint64_t end = (uint64_t)at + bytes;
  int all = 1;
  uint64_t flags = jsos_irq_save();
  for (uint64_t virt = (uint64_t)at & ~4095ull; all && virt < end;) {
    volatile uint64_t *large = &tls_slot_entries((virt - TLS_BASE) / TLS_SLOT)[virt % TLS_SLOT / LARGE];
    if (*large & PTE_PRESENT) {
      if (table_at(*large & PTE_ADDR)[virt >> 12 & 511] & PTE_PRESENT) {
        virt += 4096;
        continue;
      }
    } else {
      // (Not map_page's to make: without memory for it, only this agent ends.)
      uint64_t *t = jsos_platform_alloc(4096, 4096);
      if (!t) all = 0;
      else *large = ((uint64_t)t - jsos_boot.hhdm) | PTE_PRESENT | PTE_WRITE;
    }
    if (!all) break;
    // As many as aren't there yet of this large page's, at once if there's a piece that big.
    volatile uint64_t *t = table_at(*large & PTE_ADDR);
    uint64_t n = 1;
    while (virt + n * 4096 < end && (virt >> 12 & 511) + n < 512 && !(t[(virt >> 12 & 511) + n] & PTE_PRESENT)) n++;
    void *pages = jsos_platform_alloc(n * 4096, 4096);
    if (!pages && n > 1) pages = jsos_platform_alloc((n = 1) * 4096, 4096);
    if (!pages) all = 0;
    else
      for (uint64_t i = 0; i < n; i++, virt += 4096) map_page(virt, (uint64_t)pages + i * 4096 - jsos_boot.hhdm, PTE_WRITE | nx);
  }
  jsos_irq_restore(flags);
  return all;
}

void jsos_arch_unmap_tls(void *at) {
  uint64_t flags = jsos_irq_save(), slot = ((uint64_t)at - TLS_BASE) / TLS_SLOT, start = (uint64_t)at % TLS_SLOT;
  volatile uint64_t *large = tls_slot_entries(slot);
  for (uint64_t i = 0; i < TLS_SLOT / LARGE; i++) {
    uint64_t e = large[i];
    large[i] = 0;
    if (!(e & PTE_PRESENT) || (e & PTE_HUGE)) continue;
    uint64_t *t = table_at(e & PTE_ADDR);
    for (uint64_t j = 0; j < 512; j++)
      if ((t[j] & PTE_PRESENT) && i * LARGE + j * 4096 < start) jsos_platform_free(table_at(t[j] & PTE_ADDR), 4096);
    jsos_platform_free(t, 4096);
  }
  uint64_t cr3;
  __asm__ volatile("mov %%cr3, %0; mov %0, %%cr3" : "=r"(cr3)::"memory");
  tls_slots[slot / 64] &= ~(1ull << (slot % 64));
  jsos_irq_restore(flags);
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

// ---------------------------------------------------------------- interrupts

int jsos_arch_deadline_timer(void) { return jsos_lapic_rate != 0; }

// irqController(lapic): the local APIC's registers are at physical `lapic`
// (mapped by TypeScript); interrupts send their EOI there. What its timer
// counts by is measured.
jsval jsos_intrinsic_irqController(jsval vlapic) {
  volatile uint32_t *lapic = (volatile uint32_t *)(jsos_to_phys(vlapic) + jsos_boot.hhdm);
  uint64_t flags = jsos_irq_save();
  lapic[LAPIC_TIMER_DIVIDE] = LAPIC_DIVIDE_BY_1;
  uint64_t ticks = jsos_ticks_at(10) - jsos_ticks_at(0), start = jsos_ticks(), took;
  lapic[LAPIC_TIMER_INITIAL] = 0xffffffff;
  while ((took = jsos_ticks() - start) < ticks) jsos_cpu_relax();
  uint32_t counted = 0xffffffff - lapic[LAPIC_TIMER_CURRENT];
  lapic[LAPIC_TIMER_INITIAL] = 0;
  jsos_lapic = lapic;
  jsos_lapic_rate = ((uint64_t)counted << 32) / took;
  jsos_irq_restore(flags);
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
  if (rdmsr(IA32_PAT) != PAT_VALUE) {
    // Changing it under existing mappings: flush caches and TLB around the write.
    uint64_t cr3;
    __asm__ volatile("wbinvd; mov %%cr3, %0" : "=r"(cr3) : : "memory");
    __asm__ volatile("wrmsr" ::"c"(IA32_PAT), "a"((uint32_t)PAT_VALUE), "d"((uint32_t)(PAT_VALUE >> 32)) : "memory");
    __asm__ volatile("wbinvd; mov %0, %%cr3" ::"r"(cr3) : "memory");
  }
  find_nx();
  uint64_t cr4;
  __asm__ volatile("mov %%cr4, %0" : "=r"(cr4));
  if (cr4 & (1u << 12)) jsos_trap("5-level paging is not supported");
}
