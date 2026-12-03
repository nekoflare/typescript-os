// loongarch64's page tables (mmu.h). The Image's entry calls this before
// paging is on, at the physical address QEMU loaded the kernel at, so it
// refers to everything PC-relatively, calls nothing outside itself and keeps
// physical addresses, not pointers, in its variables (which are in the boot
// area: entry.S zeroes .bss after it ran). kernel/GNUmakefile checks the first
// two.
#include <stdint.h>
#include "loongarch64.h"
#include "mmu.h"

extern char __image_start[], __text_start[], __rodata_start[], __data_start[], __boot_end[];
extern char __boot_tables[], __boot_tables_end[];
extern char jsos_tlb_refill[], jsos_machine_error[];  // vectors.S

#define PAGE 0x1000ull
#define HUGE_PAGE 0x200000ull
#define ENTRIES 512

// A page table entry; a directory's is the next table's physical address,
// or a 2 MiB page's entry (HUGE, with its global bit moved to HGLOBAL).
#define PTE_V (1ull << 0)
#define PTE_D (1ull << 1)  // writable
#define PTE_MAT(m) ((uint64_t)(m) << 4)
#define PTE_G (1ull << 6)
#define PTE_HUGE (1ull << 6)
#define PTE_HGLOBAL (1ull << 12)
#define PTE_NX (1ull << 62)
#define PA_MASK 0x0000fffffffff000ull
#define HUGE_PA_MASK 0x0000ffffffe00000ull

#define BOOT __attribute__((section(".boot.bss")))
void *(*jsos_loongarch_table_alloc)(void) BOOT;
static uint64_t pool_next BOOT, pool_end BOOT, offset BOOT;
// The invalid tables: [0] a page table (no entries), [1] a level-1 directory
// all of whose entries are [0], [2] a level-2 one of [1]s.
static uint64_t invalid[3] BOOT;
static uint64_t root_high BOOT, root_low BOOT;

static uint64_t *at(uint64_t pa) { return (uint64_t *)(pa + offset); }

// A new table at `level` (0: a page table), its entries all invalid: its
// physical address, or 0.
static uint64_t new_table(int level) {
  uint64_t pa;
  if (pool_next + PAGE <= pool_end) {
    pa = pool_next;
    pool_next += PAGE;
  } else if (jsos_loongarch_table_alloc) {
    void *p = jsos_loongarch_table_alloc();
    if (!p) return 0;
    pa = (uint64_t)p - offset;
  } else {
    return 0;
  }
  uint64_t fill = level ? invalid[level - 1] : 0, *t = at(pa);
  for (int i = 0; i < ENTRIES; i++) t[i] = fill;
  return pa;
}

void jsos_loongarch_mmu_init(uint64_t pool, uint64_t end, uint64_t off) {
  pool_next = pool;
  pool_end = end;
  offset = off;
  jsos_loongarch_table_alloc = 0;
  invalid[0] = new_table(0);
  invalid[1] = new_table(1);
  invalid[2] = new_table(2);
  root_high = new_table(3);
  root_low = new_table(3);
}

void jsos_loongarch_mmu_offset(uint64_t off) { offset = off; }

static int index_of(uint64_t va, int level) { return (int)(va >> (12 + 9 * level)) & (ENTRIES - 1); }

// The table under entry `e` of a table at `level`, made if it was the
// invalid one: its physical address, or 0.
static uint64_t under(uint64_t *e, int level) {
  if (*e == invalid[level - 1]) {
    uint64_t t = new_table(level - 1);
    if (!t) return 0;
    *e = t;
  }
  return *e & PA_MASK;
}

// The level-1 entry for va, its tables made as needed: 0 if out of tables.
static uint64_t *level1(uint64_t va) {
  uint64_t root = va >> 47 & 1 ? root_high : root_low;
  uint64_t d2 = under(at(root) + index_of(va, 3), 3);
  if (!d2) return 0;
  uint64_t d1 = under(at(d2) + index_of(va, 2), 2);
  return d1 ? at(d1) + index_of(va, 1) : 0;
}

// flags: V, D, MAT, NX as the pages are to have (G is added).
static int map(uint64_t va, uint64_t pa, uint64_t len, uint64_t flags) {
  for (uint64_t done = 0; done < len;) {
    uint64_t v = va + done, p = pa + done;
    uint64_t *l1 = level1(v);
    if (!l1) return -1;
    if (*l1 & PTE_HUGE) {  // mapped already
      done += HUGE_PAGE - (v & (HUGE_PAGE - 1));
      continue;
    }
    if (*l1 == invalid[0] && !(v & (HUGE_PAGE - 1)) && !(p & (HUGE_PAGE - 1)) && len - done >= HUGE_PAGE) {
      *l1 = p | flags | PTE_HUGE | PTE_HGLOBAL;
      done += HUGE_PAGE;
      continue;
    }
    uint64_t pt = under(l1, 1);
    if (!pt) return -1;
    uint64_t *e = at(pt) + index_of(v, 0);
    if (!*e) *e = p | flags | PTE_G;
    done += PAGE;
  }
  return 0;
}

int jsos_loongarch_map(uint64_t va, uint64_t pa, uint64_t len, int mat) {
  return map(va, pa, len, PTE_V | PTE_D | PTE_MAT(mat) | PTE_NX);
}

int jsos_loongarch_map_kernel(uint64_t phys, uint64_t virt) {
  // Offsets in the image: the same wherever the code runs.
  uint64_t start = (uint64_t)__image_start;
  uint64_t text = (uint64_t)__text_start - start, rodata = (uint64_t)__rodata_start - start;
  uint64_t data = (uint64_t)__data_start - start, end = ((uint64_t)__boot_end - start + PAGE - 1) & ~(PAGE - 1);
  uint64_t rw = PTE_V | PTE_D | PTE_MAT(JSOS_MAP_NORMAL) | PTE_NX;
  if (map(virt, phys, text, rw)) return -1;  // Limine's requests, the Image's header
  if (map(virt + text, phys + text, rodata - text, PTE_V | PTE_MAT(JSOS_MAP_NORMAL))) return -1;
  if (map(virt + rodata, phys + rodata, data - rodata, PTE_V | PTE_MAT(JSOS_MAP_NORMAL) | PTE_NX)) return -1;
  return map(virt + data, phys + data, end - data, rw);
}

int jsos_loongarch_unmap_page(uint64_t va) {
  uint64_t *l1 = level1(va);
  if (!l1) return -1;
  if (*l1 == invalid[0]) return 0;
  if (*l1 & PTE_HUGE) {  // split it
    uint64_t huge = *l1, base = huge & HUGE_PA_MASK;
    uint64_t flags = (huge & ~HUGE_PA_MASK & ~(PTE_HUGE | PTE_HGLOBAL)) | PTE_G;
    uint64_t pt = new_table(0);
    if (!pt) return -1;
    uint64_t *t = at(pt);
    for (int i = 0; i < ENTRIES; i++) t[i] = (base + (uint64_t)i * PAGE) | flags;
    *l1 = pt;
  }
  at(*l1 & PA_MASK)[index_of(va, 0)] = 0;
  jsos_loongarch_flush_tlb();
  return 0;
}

void jsos_loongarch_flush_tlb(void) {
  __asm__ volatile("dbar 0\n\tinvtlb 0x0, $zero, $zero" ::: "memory");
}

void jsos_loongarch_mmu_install(uint64_t phys) {
  // Page tables: 12 bits of offset, then 9 bits a level (PTEs 64 bits).
  csr_write(CSR_PWCL, 12 | 9 << 5 | 21 << 10 | 9 << 15 | 30 << 20 | 9 << 25);
  csr_write(CSR_PWCH, 39 | 9 << 6);
  csr_write(CSR_STLBPS, 12);
  csr_write(CSR_TLBREHI, 12);
  uint64_t start = (uint64_t)__image_start;
  csr_write(CSR_TLBRENTRY, phys + ((uint64_t)jsos_tlb_refill - start));
  csr_write(CSR_MERRENTRY, phys + ((uint64_t)jsos_machine_error - start));
  csr_write(CSR_ASID, 0);
  csr_write(CSR_PGDH, root_high);
  csr_write(CSR_PGDL, root_low);
  jsos_loongarch_flush_tlb();
}

int jsos_loongarch_boot_tables(uint64_t phys, uint64_t virt) {
  jsos_loongarch_mmu_init((uint64_t)__boot_tables, (uint64_t)__boot_tables_end, 0);
  if (jsos_loongarch_map_kernel(phys, virt)) return -1;
  jsos_loongarch_mmu_install(phys);
  return 0;
}
