// loongarch64's page tables (mmu.c): 4 KiB pages, four levels, 48-bit
// virtual addresses; the kernel and the direct map in PGDH's half, nothing
// in PGDL's. The TLB is filled by software (vectors.S's refill handler,
// LDDIR/LDPTE), so every entry of a directory leads somewhere: to the next
// level's table, or to the "invalid" table of that level, whose entries
// lead on to an empty page table. A huge page (2 MiB) is a level-1 entry.
#ifndef JSOS_LOONGARCH64_MMU_H
#define JSOS_LOONGARCH64_MMU_H

#include <stdint.h>

// Where the direct map is (both routes: Limine's is moved here, limine.c).
#define JSOS_HHDM_BASE 0xffff800000000000ull
// Where the Image is loaded (image.S's load_offset): QEMU's -kernel puts it
// there, 2 MiB into RAM, past the boot information and the device tree.
#define JSOS_IMAGE_PHYS 0x200000ull

// Memory access types (a PTE's MAT).
enum {
  JSOS_MAP_DEVICE = 0,  // strongly-ordered uncached: device registers
  JSOS_MAP_NORMAL = 1,  // coherent cached
  JSOS_MAP_WC = 2,      // weakly-ordered uncached: framebuffers
};

// Starts the tables, in a pool at physical [pool, pool_end), which is
// reached at physical + offset (0 before paging is on and while the low half
// is a window onto physical memory: entry.S). Both tops point at invalid
// tables. No other call reaches outside mmu.c: it's what the Image's entry
// runs before paging is on (kernel/GNUmakefile checks).
void jsos_loongarch_mmu_init(uint64_t pool, uint64_t pool_end, uint64_t offset);
// Where tables are reached from now on: physical + offset.
void jsos_loongarch_mmu_offset(uint64_t offset);
// Maps the kernel (the image from __image_start, loaded at physical `phys`)
// at virtual `virt`: code read-only and executable, read-only data, the
// rest read/write. 0, or -1 if out of tables.
int jsos_loongarch_map_kernel(uint64_t phys, uint64_t virt);
// Maps [pa, pa + len) at va (both page-aligned, len whole pages),
// read/write and never executable, as `mat` (JSOS_MAP_*); in 2 MiB pages
// where both are aligned. Pages already mapped are left as they are.
// Tables come from the pool, then from jsos_loongarch_table_alloc once
// that's set. 0, or -1 if out of tables.
int jsos_loongarch_map(uint64_t va, uint64_t pa, uint64_t len, int mat);
// A zeroed page in the direct map (the platform allocator's), for tables
// once the pool is used up. 0 until hw.c sets it.
extern void *(*jsos_loongarch_table_alloc)(void);
// Unmaps the 4 KiB page at `va`, which nobody uses (a 2 MiB page it's in is
// split). 0, or -1 if it can't.
int jsos_loongarch_unmap_page(uint64_t va);
// Loads the tables: the page walker's layout, PGDH and PGDL, the refill and
// machine error handlers (vectors.S's, at physical `phys` + their offsets in
// the image), and flushes the TLB. Paging may be on (on another set of
// tables: Limine's) or not yet.
void jsos_loongarch_mmu_install(uint64_t phys);
// After jsos_loongarch_map calls: drops what the TLB has (it caches entries
// that weren't valid, too).
void jsos_loongarch_flush_tlb(void);
// The Image's entry (entry.S), before paging is on: everything above for
// the kernel loaded at `phys` and linked at `virt` (the boot pool in its boot
// area), the low half left to entry.S's window. 0, or -1 if out of tables.
int jsos_loongarch_boot_tables(uint64_t phys, uint64_t virt);

#endif
