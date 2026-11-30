// aarch64's page tables (mmu.c): 4 KiB pages, 48-bit virtual addresses,
// the kernel in TTBR1's half.
#ifndef JSOS_AARCH64_MMU_H
#define JSOS_AARCH64_MMU_H

#include <stdint.h>

// Where the direct map is (both routes: limine.c moves Limine's here).
#define JSOS_HHDM_BASE 0xffff800000000000ull

// MAIR_EL1's attribute indices. 0 and 1 are where Limine has Normal
// write-back and the framebuffer's type, so its mappings keep their meaning.
enum {
  JSOS_MAP_NORMAL = 0,     // write-back, read/write-allocate
  JSOS_MAP_NONCACHED = 1,  // Normal non-cacheable: framebuffers, non-coherent DMA
  JSOS_MAP_DEVICE = 2,     // Device-nGnRE: device registers
  JSOS_MAP_DEVICE_STRICT = 3,  // Device-nGnRnE
};

// Maps [pa, pa + len) at va (both page-aligned, len whole pages), read/write
// and never executable, with memory type `mem` (JSOS_MAP_*). Pages already
// mapped are left as they are. Tables come from the boot pool, then from
// jsos_aarch64_table_alloc once that's set. 0, or -1 if out of tables.
int jsos_aarch64_map(uint64_t va, uint64_t pa, uint64_t len, int mem);
// The same for RAM, read-only and executable.
int jsos_aarch64_map_code(uint64_t va, uint64_t pa, uint64_t len);
// A zeroed, page-aligned page in the direct map (the platform allocator's):
// for page tables once the boot pool is used up. 0 until the port sets it.
extern void *(*jsos_aarch64_table_alloc)(void);
// Unmaps the 4 KiB page at `va`, which nobody uses, whatever it's mapped by
// (interrupts masked). 0, or -1 if it can't.
int jsos_aarch64_unmap_page(uint64_t va);
// After jsos_aarch64_map calls: makes the new entries visible to the
// table walker and drops what the TLB cached.
void jsos_aarch64_flush_tlb(void);

// Once the MMU is on (linux_boot.c, first thing): tables are reached through
// their virtual addresses from then on.
void jsos_aarch64_mmu_on(void);
// Limine's route (limine.c), the MMU on already: maps from here on go into
// Limine's tables (TTBR1_EL1's), whose pages are in the direct map at
// `hhdm`, with new tables from the boot pool; MAIR_EL1 becomes the
// kernel's (JSOS_MAP_*). The kernel was loaded at `phys`, linked at `virt`.
void jsos_aarch64_adopt(uint64_t hhdm, uint64_t phys, uint64_t virt);
// Where the direct map is from now on (where page tables are reached).
void jsos_aarch64_set_hhdm(uint64_t hhdm);
// Where the kernel was loaded, where it's linked, and its size (the boot area included).
void jsos_aarch64_kernel(uint64_t *phys, uint64_t *virt, uint64_t *size);
// The physical address size jsos_aarch64_map works with (at most 48 bits).
uint32_t jsos_aarch64_pa_bits(void);

#endif
