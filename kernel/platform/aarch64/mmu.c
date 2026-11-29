// The aarch64 Linux boot protocol's C half (entry.S is the rest): page
// tables, and the memory map from the device tree into jsos_boot.
//
// It runs in two stages:
//   jsos_boot_map_early, with the MMU off, where the bootloader put the
//     Image: maps the kernel at its link address (TTBR1) and the page that
//     turns the MMU on at its own physical address (TTBR0), and works out
//     MAIR and TCR from what the CPU supports.
//   jsos_boot_map_hhdm, in the higher half with the caches on: maps the
//     device tree, reads RAM and what's reserved in it, maps that RAM at
//     JSOS_HHDM_BASE + its physical address and fills jsos_boot.
// Nothing here knows the machine: it's all from ID registers and the device
// tree, so a Raspberry Pi 5 (entered at EL2) or a Qualcomm SoC (entered at
// EL1 under its hypervisor) take the same path as QEMU's virt.
//
// With the MMU off, code runs at an address it wasn't linked at and memory
// is Device memory, so this file is built so as not to care (kernel/Makefile
// checks it): no absolute addresses (globals are reached PC-relatively),
// no unaligned accesses (-mstrict-align), no FP/SIMD (-mgeneral-regs-only)
// and no calls out (-fno-builtin: loops stay loops). Variables both stages
// use are in .boot.bss (zeroed by entry.S before stage one; .bss is zeroed
// between the stages).
#include <stddef.h>
#include <stdint.h>
#include "../bootinfo.h"
#include "mmu.h"

#define PAGE 4096ull
#define SZ_2M 0x200000ull

#define PTE_VALID (1ull << 0)
#define PTE_TABLE (1ull << 1)  // levels 0-2: a table; level 3: a page (blocks have it clear)
#define PTE_ATTR(i) ((uint64_t)(i) << 2)
#define PTE_RO (1ull << 7)  // AP[2]; AP[1] clear: EL0 has no access
#define PTE_ISH (3ull << 8)
#define PTE_AF (1ull << 10)
#define PTE_PXN (1ull << 53)
#define PTE_UXN (1ull << 54)
#define PTE_ADDR 0x0000fffffffff000ull

#define KERNEL_TEXT (PTE_ATTR(JSOS_MAP_NORMAL) | PTE_ISH | PTE_AF | PTE_RO | PTE_UXN)
#define KERNEL_RODATA (PTE_ATTR(JSOS_MAP_NORMAL) | PTE_ISH | PTE_AF | PTE_RO | PTE_PXN | PTE_UXN)
#define KERNEL_DATA (PTE_ATTR(JSOS_MAP_NORMAL) | PTE_ISH | PTE_AF | PTE_PXN | PTE_UXN)

// MAIR_EL1, by JSOS_MAP_*: Normal write-back read/write-allocate (0xff),
// Device-nGnRE (0x04), Normal non-cacheable (0x44), Device-nGnRnE (0x00).
#define MAIR 0x00000000004404ffull

// TCR_EL1: 48-bit halves (T0SZ = T1SZ = 16), 4 KiB granules, walks
// write-back cacheable and inner shareable; IPS is added from the CPU's
// physical address size.
#define TCR_HALF(x) ((16ull | 1ull << 8 | 1ull << 10 | 3ull << 12) << (x))
#define TCR_BASE (TCR_HALF(0) | TCR_HALF(16) | 2ull << 30)  // TG1 = 4 KiB (TG0's 4 KiB is 0)

#define BOOT __attribute__((section(".boot.bss")))

// What entry.S loads into the MMU's registers before turning it on.
struct boot_regs {
  uint64_t mair, tcr, ttbr0, ttbr1;
};
BOOT __attribute__((aligned(16))) struct boot_regs jsos_boot_regs;  // entry.S: ldp, 16-aligned

static BOOT uint64_t kernel_phys, kernel_virt, kernel_size;
static BOOT int mmu_on;           // stage two: tables are reached through virtual addresses
static BOOT uint64_t pool_used;   // pages of the pool handed out
static BOOT uint32_t pa_bits;

// linker-image.ld. With the MMU off these come out as physical addresses
// (adrp is PC-relative), with it on as virtual ones.
extern uint64_t __boot_tables[], __boot_tables_end[];
extern char __image_start[], __rodata_start[], __data_start[], __boot_end[];
extern char jsos_idmap_start[], jsos_idmap_end[];  // entry.S

void *(*jsos_aarch64_table_alloc)(void);  // .bss: read only in stage two

// ---------------------------------------------------------------- page tables

// A table's physical address, and back. Tables are the pool's (in the
// kernel image) or the platform allocator's (in the direct map).
static uint64_t table_phys(uint64_t *t) {
  uint64_t a = (uint64_t)t;
  if (!mmu_on) return a;
  return a >= kernel_virt ? a - kernel_virt + kernel_phys : a - JSOS_HHDM_BASE;
}

static uint64_t *table_virt(uint64_t pa) {
  if (!mmu_on) return (uint64_t *)pa;
  return (uint64_t *)(pa - kernel_phys < kernel_size ? pa - kernel_phys + kernel_virt : pa + JSOS_HHDM_BASE);
}

// A zeroed table: the pool's (zeroed by entry.S), then the port's allocator's.
static uint64_t *new_table(void) {
  uint64_t pages = (uint64_t)(__boot_tables_end - __boot_tables) / 512;
  if (pool_used < pages) return __boot_tables + 512 * pool_used++;
  if (mmu_on && jsos_aarch64_table_alloc) return jsos_aarch64_table_alloc();
  return 0;
}

// Maps [va, va + len) to pa with `attrs` under `root`, in the biggest
// pieces alignment allows (1 GiB and 2 MiB blocks, 4 KiB pages). What's
// mapped already stays: a valid entry is never changed, so live tables
// need no break-before-make.
static int map(uint64_t *root, uint64_t va, uint64_t pa, uint64_t len, uint64_t attrs) {
  uint64_t end = va + len;
  while (va < end) {
    uint64_t *t = root;
    for (int level = 0;; level++) {
      int shift = 39 - 9 * level;
      uint64_t size = 1ull << shift;
      volatile uint64_t *e = &t[(va >> shift) & 511];
      uint64_t old = *e;
      if (level == 3 || (level > 0 && !(old & PTE_VALID) && !((va | pa) & (size - 1)) && end - va >= size)) {
        if (!(old & PTE_VALID)) *e = pa | attrs | PTE_VALID | (level == 3 ? PTE_TABLE : 0);
        va += size, pa += size;
        break;
      }
      if ((old & PTE_VALID) && !(old & PTE_TABLE)) {  // a block maps all of this already
        uint64_t rest = size - (va & (size - 1));
        va += rest, pa += rest;
        break;
      }
      if (!(old & PTE_VALID)) {
        uint64_t *n = new_table();
        if (!n) return -1;
        __asm__ volatile("dsb ishst" ::: "memory");  // its zeros before the entry pointing at it
        old = table_phys(n) | PTE_TABLE | PTE_VALID;
        *e = old;
      }
      t = table_virt(old & PTE_ADDR);
    }
  }
  return 0;
}

static uint64_t mem_attrs(int mem) {
  uint64_t a = PTE_ATTR(mem) | PTE_AF | PTE_PXN | PTE_UXN;
  return mem == JSOS_MAP_NORMAL || mem == JSOS_MAP_NONCACHED ? a | PTE_ISH : a;
}

int jsos_aarch64_map(uint64_t va, uint64_t pa, uint64_t len, int mem) {
  if (pa >> pa_bits) return -1;
  return map(table_virt(jsos_boot_regs.ttbr1), va, pa, len, mem_attrs(mem));
}

void jsos_aarch64_flush_tlb(void) { __asm__ volatile("dsb ishst; tlbi vmalle1; dsb ish; isb" ::: "memory"); }

// ---------------------------------------------------------------- stage one

// The MMU is off: `phys` is where the Image is, `virt` where it's linked.
// 0, or what's wrong (entry.S stops: nothing can print yet): 1 no 4 KiB
// granule, 2 the Image is beyond a 48-bit identity map, 3 out of tables.
uint64_t jsos_boot_map_early(uint64_t phys, uint64_t virt) {
  kernel_phys = phys;
  kernel_virt = virt;
  kernel_size = (uint64_t)(__boot_end - __image_start);
  uint64_t mmfr0;
  __asm__("mrs %0, id_aa64mmfr0_el1" : "=r"(mmfr0));
  if (((mmfr0 >> 28) & 0xf) == 0xf) return 1;  // TGran4: not implemented
  // PARange: 32, 36, 40, 42, 44, 48 or 52 bits; 4 KiB pages without LPA2 reach 48.
  uint64_t parange = mmfr0 & 0xf;
  if (parange > 5) parange = 5;
  pa_bits = parange == 0 ? 32 : parange == 1 ? 36 : parange == 2 ? 40 : parange == 3 ? 42 : parange == 4 ? 44 : 48;
  if ((phys + kernel_size) >> pa_bits) return 2;

  uint64_t *root1 = new_table(), *root0 = new_table();
  if (!root0) return 3;
  // The kernel, one permission per segment: code (the header too), read-only data, the rest.
  uint64_t text = (uint64_t)(__rodata_start - __image_start), rodata = (uint64_t)(__data_start - __rodata_start);
  if (map(root1, virt, phys, text, KERNEL_TEXT) || map(root1, virt + text, phys + text, rodata, KERNEL_RODATA) ||
      map(root1, virt + text + rodata, phys + text + rodata, kernel_size - text - rodata, KERNEL_DATA))
    return 3;
  // The code that turns the MMU on, where it runs now (TTBR0's half).
  uint64_t lo = (uint64_t)jsos_idmap_start & ~(PAGE - 1), hi = ((uint64_t)jsos_idmap_end + PAGE - 1) & ~(PAGE - 1);
  if (map(root0, lo, lo, hi - lo, KERNEL_TEXT)) return 3;

  jsos_boot_regs.mair = MAIR;
  jsos_boot_regs.tcr = TCR_BASE | parange << 32;
  jsos_boot_regs.ttbr0 = table_phys(root0);
  jsos_boot_regs.ttbr1 = table_phys(root1);
  return 0;
}

// ---------------------------------------------------------------- the device tree

#define FDT_MAGIC 0xd00dfeed
#define FDT_BEGIN_NODE 1
#define FDT_END_NODE 2
#define FDT_PROP 3
#define FDT_NOP 4
#define FDT_END 9

static uint32_t be32(const uint8_t *p) {
  return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}
static uint64_t be64(const uint8_t *p) { return (uint64_t)be32(p) << 32 | be32(p + 4); }
static uint64_t read_cells(const uint8_t *p, uint32_t n) { return n == 2 ? be64(p) : be32(p); }

static int streq(const char *a, const char *b) {
  while (*a && *a == *b) a++, b++;
  return *a == *b;
}
// "memory" or "memory@...": a node name without or with a unit address.
static int named(const char *name, const char *base) {
  while (*base && *name == *base) name++, base++;
  return !*base && (!*name || *name == '@');
}
// A status property's value: "okay" (or "ok") means the device is there.
static int okay(const uint8_t *v, uint32_t len) {
  return len && v[len - 1] == 0 && (streq((const char *)v, "okay") || streq((const char *)v, "ok"));
}

// What's reserved in RAM, applied once all RAM is known. Ranks: what wins
// where two overlap (higher), and the order they're applied in.
enum { RANK_USABLE, RANK_RESERVED, RANK_DTB, RANK_KERNEL, RANK_NOMAP, RANKS };
static const uint32_t rank_type[RANKS] = {JSOS_MEM_USABLE, JSOS_MEM_RESERVED, JSOS_MEM_BOOTLOADER_RECLAIMABLE,
                                          JSOS_MEM_KERNEL, JSOS_MEM_RESERVED};
#define CARVES_MAX 128
static struct {
  uint64_t base, end;
  int rank;
} carves[CARVES_MAX];
static uint32_t carve_count;
// The memory map as it's built: ranks, not types, so no-map stays apart.
static struct {
  uint64_t base, end;
  int rank;
} ranges[JSOS_BOOT_MEMMAP_MAX];
static uint32_t range_count;

static void warn(const char *w) {
  if (!jsos_boot.warning) jsos_boot.warning = w;
}

static void add_ram(uint64_t base, uint64_t size) {
  uint64_t b = (base + PAGE - 1) & ~(PAGE - 1), e = (base + size) & ~(PAGE - 1);
  if (base + size < base || e <= b) return;
  if (range_count == JSOS_BOOT_MEMMAP_MAX) {
    warn("more RAM ranges in the device tree than fit (JSOS_BOOT_MEMMAP_MAX)");
    jsos_boot.memmap_dropped++;
    return;
  }
  ranges[range_count].base = b, ranges[range_count].end = e, ranges[range_count].rank = RANK_USABLE;
  range_count++;
}

static void add_carve(uint64_t base, uint64_t size, int rank) {
  if (!size) return;
  if (carve_count == CARVES_MAX) {
    warn("more reserved ranges in the device tree than fit (CARVES_MAX): some are treated as RAM");
    return;
  }
  uint64_t end = base + size < base ? ~0ull : base + size;
  carves[carve_count].base = base & ~(PAGE - 1);
  carves[carve_count].end = end > ~0ull - PAGE ? ~0ull & ~(PAGE - 1) : (end + PAGE - 1) & ~(PAGE - 1);
  carves[carve_count].rank = rank;
  carve_count++;
}

// Each (address, size) of a `reg` with these cell counts.
static void each_reg(const uint8_t *reg, uint32_t len, uint32_t ac, uint32_t sc, int rank) {
  if (!reg || ac < 1 || ac > 2 || sc < 1 || sc > 2) return;
  for (uint32_t at = 0; at + 4 * (ac + sc) <= len; at += 4 * (ac + sc)) {
    uint64_t base = read_cells(reg + at, ac), size = read_cells(reg + at + 4 * ac, sc);
    if (rank == RANK_USABLE)
      add_ram(base, size);
    else
      add_carve(base, size, rank);
  }
}

// /memory nodes (device_type "memory"), /reserved-memory's children (with
// no-map: not to be mapped at all, speculation included), /memreserve/,
// and the initrd /chosen names.
static void read_fdt(const uint8_t *fdt) {
  uint32_t size = be32(fdt + 4), off_struct = be32(fdt + 8), off_strings = be32(fdt + 12);
  uint32_t off_rsv = be32(fdt + 16), struct_size = be32(fdt + 36);
  if (be32(fdt + 20) < 17 || off_struct >= size || struct_size > size - off_struct || off_strings >= size) {
    warn("the device tree's header is bad (or older than version 17)");
    return;
  }
  for (const uint8_t *r = fdt + off_rsv; r + 16 <= fdt + size; r += 16) {
    uint64_t a = be64(r), n = be64(r + 8);
    if (!a && !n) break;
    add_carve(a, n, RANK_RESERVED);
  }

  const char *strings = (const char *)fdt + off_strings;
  const uint8_t *p = fdt + off_struct, *end = p + struct_size;
  uint32_t depth = 0, root_ac = 2, root_sc = 1, rm_ac = 2, rm_sc = 1, rm_cells_set = 0;
  enum { OTHER, RESERVED_MEMORY, CHOSEN } top = OTHER;
  // The current node's (depth 2: under the root; 3: under /reserved-memory).
  int is_memory = 0, no_map = 0, available = 1;
  const uint8_t *reg = 0;
  uint32_t reg_len = 0;
  uint64_t initrd_start = 0, initrd_end = 0;
  while (p + 4 <= end) {
    uint32_t tok = be32(p);
    p += 4;
    if (tok == FDT_BEGIN_NODE) {
      const char *name = (const char *)p;
      while (p < end && *p) p++;
      p = fdt + ((p + 1 - fdt + 3) & ~3u);
      depth++;
      if (depth == 2) top = streq(name, "reserved-memory") ? RESERVED_MEMORY : named(name, "chosen") ? CHOSEN : OTHER;
      // Only nodes whose properties are read start afresh: deeper ones
      // (their properties all come after their parent's) leave it alone.
      if (depth == 2 || (depth == 3 && top == RESERVED_MEMORY)) is_memory = 0, no_map = 0, available = 1, reg = 0, reg_len = 0;
    } else if (tok == FDT_END_NODE) {
      if (depth == 2 && top == OTHER && is_memory && available) each_reg(reg, reg_len, root_ac, root_sc, RANK_USABLE);
      if (depth == 3 && top == RESERVED_MEMORY && available)
        each_reg(reg, reg_len, rm_cells_set ? rm_ac : root_ac, rm_cells_set ? rm_sc : root_sc,
                 no_map ? RANK_NOMAP : RANK_RESERVED);
      if (depth == 0) break;
      depth--;
    } else if (tok == FDT_PROP) {
      if (p + 8 > end) break;
      uint32_t len = be32(p), nameoff = be32(p + 4);
      const uint8_t *v = p + 8;
      p = v + ((len + 3) & ~3u);
      if (p > end || off_strings + nameoff >= size) break;
      const char *n = strings + nameoff;
      if (depth == 1) {
        if (streq(n, "#address-cells") && len == 4) root_ac = be32(v);
        if (streq(n, "#size-cells") && len == 4) root_sc = be32(v);
      } else if (depth == 2 || (depth == 3 && top == RESERVED_MEMORY)) {
        if (streq(n, "reg")) reg = v, reg_len = len;
        if (streq(n, "status")) available = okay(v, len);
        if (streq(n, "no-map")) no_map = 1;
        if (depth == 2 && streq(n, "device_type")) is_memory = len >= 7 && streq((const char *)v, "memory");
        if (depth == 2 && top == RESERVED_MEMORY && len == 4) {
          if (streq(n, "#address-cells")) rm_ac = be32(v), rm_cells_set = 1;
          if (streq(n, "#size-cells")) rm_sc = be32(v), rm_cells_set = 1;
        }
        if (depth == 2 && top == CHOSEN && (len == 4 || len == 8)) {
          if (streq(n, "linux,initrd-start")) initrd_start = len == 8 ? be64(v) : be32(v);
          if (streq(n, "linux,initrd-end")) initrd_end = len == 8 ? be64(v) : be32(v);
        }
      }
    } else if (tok == FDT_END) {
      break;
    } else if (tok != FDT_NOP) {
      warn("the device tree has a bad token: its memory map may be incomplete");
      break;
    }
  }
  if (initrd_end > initrd_start) add_carve(initrd_start, initrd_end - initrd_start, RANK_RESERVED);
}

// ---------------------------------------------------------------- the memory map

// RAM sorted and merged where ranges touch or overlap.
static void sort_ram(void) {
  for (uint32_t i = 1; i < range_count; i++)
    for (uint32_t j = i; j > 0 && ranges[j - 1].base > ranges[j].base; j--) {
      uint64_t b = ranges[j].base, e = ranges[j].end;
      ranges[j].base = ranges[j - 1].base, ranges[j].end = ranges[j - 1].end;
      ranges[j - 1].base = b, ranges[j - 1].end = e;
    }
  uint32_t n = 0;
  for (uint32_t i = 0; i < range_count; i++) {
    if (n && ranges[i].base <= ranges[n - 1].end) {
      if (ranges[i].end > ranges[n - 1].end) ranges[n - 1].end = ranges[i].end;
    } else {
      ranges[n].base = ranges[i].base, ranges[n].end = ranges[i].end, ranges[n].rank = RANK_USABLE;
      n++;
    }
  }
  range_count = n;
}

// Room for one more range at index i (the ones from i on move up).
static int make_room(uint32_t i) {
  if (range_count == JSOS_BOOT_MEMMAP_MAX) {
    warn("the memory map has more ranges than fit (JSOS_BOOT_MEMMAP_MAX)");
    jsos_boot.memmap_dropped++;
    return 0;
  }
  for (uint32_t j = range_count; j > i; j--) {
    ranges[j].base = ranges[j - 1].base, ranges[j].end = ranges[j - 1].end, ranges[j].rank = ranges[j - 1].rank;
  }
  range_count++;
  return 1;
}

// [b, e) becomes `rank` wherever it's RAM (outside RAM there's nothing to
// reserve). Applied in increasing rank, so it overrides what's there.
static void carve(uint64_t b, uint64_t e, int rank) {
  for (uint32_t i = 0; i < range_count; i++) {
    uint64_t rb = ranges[i].base, re = ranges[i].end;
    if (re <= b || rb >= e || ranges[i].rank == rank) continue;
    if (rb < b) {  // the part before stays: split, and go on with the rest
      if (!make_room(i + 1)) return;
      ranges[i].end = b;
      ranges[i + 1].base = b, ranges[i + 1].end = re, ranges[i + 1].rank = ranges[i].rank;
      continue;
    }
    if (re > e) {  // the part after stays
      if (!make_room(i + 1)) return;
      ranges[i].end = e;
      ranges[i + 1].base = e, ranges[i + 1].end = re, ranges[i + 1].rank = ranges[i].rank;
    }
    ranges[i].rank = rank;
  }
}

// Into jsos_boot.memmap as types, neighbours of one type merged.
static void publish(void) {
  uint32_t n = 0;
  for (uint32_t i = 0; i < range_count; i++) {
    uint32_t type = rank_type[ranges[i].rank];
    struct jsos_mem_range *last = n ? &jsos_boot.memmap[n - 1] : 0;
    if (last && last->type == type && last->base + last->length == ranges[i].base) {
      last->length += ranges[i].end - ranges[i].base;
      continue;
    }
    jsos_boot.memmap[n].base = ranges[i].base;
    jsos_boot.memmap[n].length = ranges[i].end - ranges[i].base;
    jsos_boot.memmap[n].type = type;
    n++;
  }
  jsos_boot.memmap_count = n;
}

// ---------------------------------------------------------------- stage two

// In the higher half, on the kernel's stack, .bss zeroed: the device tree
// (physical, from x0) and the memory map, and RAM in the direct map.
void jsos_boot_map_hhdm(uint64_t dtb) {
  mmu_on = 1;
  jsos_boot.hhdm = JSOS_HHDM_BASE;
  jsos_boot.kernel_phys = kernel_phys;
  jsos_boot.kernel_virt = kernel_virt;
  // The protocol keeps the device tree's 2 MiB block(s) mappable as cacheable RAM.
  if (!dtb || (dtb & 7) || (dtb >> pa_bits)) {
    warn("no device tree (x0 at entry)");
    return;
  }
  uint64_t block = dtb & ~(SZ_2M - 1);
  if (jsos_aarch64_map(JSOS_HHDM_BASE + block, block, SZ_2M, JSOS_MAP_NORMAL)) goto out_of_tables;
  jsos_aarch64_flush_tlb();
  const uint8_t *fdt = (const uint8_t *)(JSOS_HHDM_BASE + dtb);
  uint32_t size = be32(fdt + 4);
  if (be32(fdt) != FDT_MAGIC || size < 40 || size > SZ_2M) {
    warn("x0 at entry isn't a device tree");
    return;
  }
  if (dtb + size > block + SZ_2M) {
    if (jsos_aarch64_map(JSOS_HHDM_BASE + block + SZ_2M, block + SZ_2M, SZ_2M, JSOS_MAP_NORMAL)) goto out_of_tables;
    jsos_aarch64_flush_tlb();
  }
  jsos_boot.dtb = dtb;

  read_fdt(fdt);
  add_carve(dtb, size, RANK_DTB);
  add_carve(kernel_phys, kernel_size, RANK_KERNEL);
  sort_ram();
  for (int rank = RANK_RESERVED; rank < RANKS; rank++)
    for (uint32_t i = 0; i < carve_count; i++)
      if (carves[i].rank == rank) carve(carves[i].base, carves[i].end, rank);
  if (!range_count) warn("the device tree has no /memory");

  // RAM into the direct map, all but what's no-map.
  for (uint32_t i = 0; i < range_count; i++) {
    if (ranges[i].rank == RANK_NOMAP) continue;
    uint64_t b = ranges[i].base, e = ranges[i].end;
    if (e >> pa_bits) {
      warn("RAM beyond the CPU's physical address size is left out");
      if (b >> pa_bits) continue;
      e = 1ull << pa_bits;
    }
    if (jsos_aarch64_map(JSOS_HHDM_BASE + b, b, e - b, JSOS_MAP_NORMAL)) goto out_of_tables;
  }
  jsos_aarch64_flush_tlb();
  publish();
  return;
out_of_tables:
  jsos_aarch64_flush_tlb();
  publish();
  jsos_boot.warning = "out of boot page tables: the direct map is incomplete";
}
