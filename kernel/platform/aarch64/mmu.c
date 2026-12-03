// aarch64's page tables (mmu.h), and the Linux boot protocol's first C
// (entry.S calls it): jsos_boot_map_early, with the MMU off, where the
// bootloader put the Image, maps the kernel at its link address (TTBR1) and
// the page that turns the MMU on at its own physical address (TTBR0), and
// works out MAIR and TCR from what the CPU supports. linux_boot.c goes on
// once the MMU is on. On Limine's route (limine.c) the MMU is on already,
// and jsos_aarch64_adopt makes Limine's tables the ones mapped into. Nothing here knows the machine: it's all from ID
// registers, so a Raspberry Pi 5 (entered at EL2) or a Qualcomm SoC (at
// EL1 under its hypervisor) take the same path as QEMU's virt.
//
// With the MMU off, code runs at an address it wasn't linked at and memory
// is Device memory, so this file is built so as not to care (kernel/GNUmakefile
// checks it): no absolute addresses (globals are reached PC-relatively),
// no unaligned accesses (-mstrict-align), no FP/SIMD (-mgeneral-regs-only)
// and no calls out (-fno-builtin: loops stay loops). Variables set before
// the MMU is on are in .boot.bss (zeroed by entry.S then; .bss is zeroed
// after). jsos_aarch64_map works either way.
#include <stddef.h>
#include <stdint.h>
#include "mmu.h"

#define PAGE 4096ull

#define PTE_VALID (1ull << 0)
#define PTE_TABLE (1ull << 1)  // levels 0-2: a table; level 3: a page (blocks have it clear)
#define PTE_ATTR(i) ((uint64_t)(i) << 2)
#define PTE_RO (1ull << 7)  // AP[2]; AP[1] clear: EL0 has no access
#define PTE_ISH (3ull << 8)
#define PTE_AF (1ull << 10)
#define PTE_CONTIGUOUS (1ull << 52)
#define PTE_PXN (1ull << 53)
#define PTE_UXN (1ull << 54)
#define PTE_ADDR 0x0000fffffffff000ull

#define KERNEL_TEXT (PTE_ATTR(JSOS_MAP_NORMAL) | PTE_ISH | PTE_AF | PTE_RO | PTE_UXN)
#define KERNEL_RODATA (PTE_ATTR(JSOS_MAP_NORMAL) | PTE_ISH | PTE_AF | PTE_RO | PTE_PXN | PTE_UXN)
#define KERNEL_DATA (PTE_ATTR(JSOS_MAP_NORMAL) | PTE_ISH | PTE_AF | PTE_PXN | PTE_UXN)

// MAIR_EL1, by JSOS_MAP_*: Normal write-back read/write-allocate (0xff),
// Normal non-cacheable (0x44), Device-nGnRE (0x04), Device-nGnRnE (0x00).
#define MAIR 0x00000000000444ffull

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

static BOOT uint64_t kernel_phys, kernel_virt, kernel_size, hhdm;
static BOOT int mmu_on;           // tables are reached through virtual addresses
static BOOT uint64_t pool_used;   // pages of the pool handed out
static BOOT uint32_t pa_bits;

// linker-scripts/image.lds. With the MMU off these come out as physical addresses
// (adrp is PC-relative), with it on as virtual ones.
extern uint64_t __boot_tables[], __boot_tables_end[];
extern char __image_start[], __rodata_start[], __data_start[], __boot_end[];
extern char jsos_idmap_start[], jsos_idmap_end[];  // entry.S
extern char kernel_stack[];                        // boot.c

void *(*jsos_aarch64_table_alloc)(void);  // .bss: read only once the MMU is on

// ---------------------------------------------------------------- page tables

// A table's physical address, and back. Tables are the pool's (in the
// kernel image) or the platform allocator's (in the direct map).
static uint64_t table_phys(uint64_t *t) {
  uint64_t a = (uint64_t)t;
  if (!mmu_on) return a;
  return a >= kernel_virt ? a - kernel_virt + kernel_phys : a - hhdm;
}

static uint64_t *table_virt(uint64_t pa) {
  if (!mmu_on) return (uint64_t *)pa;
  return (uint64_t *)(pa - kernel_phys < kernel_size ? pa - kernel_phys + kernel_virt : pa + hhdm);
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

int jsos_aarch64_map_code(uint64_t va, uint64_t pa, uint64_t len) {
  if (pa >> pa_bits) return -1;
  return map(table_virt(jsos_boot_regs.ttbr1), va, pa, len, KERNEL_TEXT);
}

// A block becomes a table of smaller blocks, or pages, that say the same.
// What's in use can't change in one step (break before make): there's no
// mapping for a moment, in which nothing but these instructions is fetched
// (from another mapping: the kernel's code has permissions of its own) and
// nothing at all is read or written but the entry, which mustn't be in it.
static int split(volatile uint64_t *e, uint64_t va, int level) {
  uint64_t size = 1ull << (39 - 9 * level), step = size >> 9, old = *e;
  if ((uint64_t)e - (va & ~(size - 1)) < size || (uint64_t)(void *)split - (va & ~(size - 1)) < size) return -1;
  uint64_t *n = new_table();
  if (!n) return -1;
  uint64_t pa = old & PTE_ADDR & ~(size - 1), attrs = old & ~PTE_ADDR & ~(PTE_CONTIGUOUS | PTE_TABLE);
  for (uint64_t i = 0; i < 512; i++) ((volatile uint64_t *)n)[i] = (pa + i * step) | attrs | (level + 1 == 3 ? PTE_TABLE : 0);
  uint64_t table = table_phys(n) | PTE_TABLE | PTE_VALID;
  __asm__ volatile(
      "dsb ish\n"
      "str xzr, [%0]\n"
      "dsb ish\n"
      "tlbi vmalle1is\n"
      "dsb ish\n"
      "isb\n"
      "str %1, [%0]\n"
      "dsb ish\n"
      "isb\n" ::"r"(e), "r"(table) : "memory");
  return 0;
}

int jsos_aarch64_unmap_page(uint64_t va) {
  uint64_t *t = table_virt(jsos_boot_regs.ttbr1);
  for (int level = 0; level < 3; level++) {
    volatile uint64_t *e = &t[(va >> (39 - 9 * level)) & 511];
    if (!(*e & PTE_VALID)) return -1;
    if (!(*e & PTE_TABLE) && split(e, va, level)) return -1;
    t = table_virt(*e & PTE_ADDR);
  }
  volatile uint64_t *e = &t[(va >> 12) & 511];
  if (*e & PTE_CONTIGUOUS) return -1;
  *e = 0;
  __asm__ volatile("dsb ish; tlbi vmalle1is; dsb ish; isb" ::: "memory");
  return 0;
}

void jsos_aarch64_flush_tlb(void) { __asm__ volatile("dsb ishst; tlbi vmalle1; dsb ish; isb" ::: "memory"); }

// ---------------------------------------------------------------- stage one

// Sets pa_bits from ID_AA64MMFR0_EL1.PARange (32, 36, 40, 42, 44, 48 or 52
// bits; 4 KiB pages without LPA2 reach 48), and returns PARange so capped.
static uint64_t read_pa_bits(void) {
  uint64_t mmfr0;
  __asm__("mrs %0, id_aa64mmfr0_el1" : "=r"(mmfr0));
  uint64_t parange = mmfr0 & 0xf;
  if (parange > 5) parange = 5;
  pa_bits = parange == 0 ? 32 : parange == 1 ? 36 : parange == 2 ? 40 : parange == 3 ? 42 : parange == 4 ? 44 : 48;
  return parange;
}

// The MMU is off: `phys` is where the Image is, `virt` where it's linked.
// 0, or what's wrong (entry.S stops: nothing can print yet): 1 no 4 KiB
// granule, 2 the Image is beyond a 48-bit identity map, 3 out of tables.
uint64_t jsos_boot_map_early(uint64_t phys, uint64_t virt) {
  kernel_phys = phys;
  kernel_virt = virt;
  kernel_size = (uint64_t)(__boot_end - __image_start);
  hhdm = JSOS_HHDM_BASE;
  uint64_t mmfr0;
  __asm__("mrs %0, id_aa64mmfr0_el1" : "=r"(mmfr0));
  if (((mmfr0 >> 28) & 0xf) == 0xf) return 1;  // TGran4: not implemented
  uint64_t parange = read_pa_bits();
  if ((phys + kernel_size) >> pa_bits) return 2;

  uint64_t *root1 = new_table(), *root0 = new_table();
  if (!root0) return 3;
  // The kernel, one permission per segment: code (the header too), read-only data, the rest.
  uint64_t text = (uint64_t)(__rodata_start - __image_start), rodata = (uint64_t)(__data_start - __rodata_start);
  // (The lowest page of agent 0's stack is one of its own, to be unmapped: jsos_arch_guard_page.)
  uint64_t data = text + rodata, guard = (uint64_t)(kernel_stack - __image_start), rest = guard + PAGE;
  if (map(root1, virt, phys, text, KERNEL_TEXT) || map(root1, virt + text, phys + text, rodata, KERNEL_RODATA) ||
      map(root1, virt + data, phys + data, guard - data, KERNEL_DATA) || map(root1, virt + guard, phys + guard, PAGE, KERNEL_DATA) ||
      map(root1, virt + rest, phys + rest, kernel_size - rest, KERNEL_DATA))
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

// ---------------------------------------------------------------- after

void jsos_aarch64_mmu_on(void) { mmu_on = 1; }

void jsos_aarch64_set_hhdm(uint64_t hhdm_) { hhdm = hhdm_; }

void jsos_aarch64_adopt(uint64_t hhdm_, uint64_t phys, uint64_t virt) {
  kernel_phys = phys;
  kernel_virt = virt;
  kernel_size = (uint64_t)(__boot_end - __image_start);
  hhdm = hhdm_;
  read_pa_bits();
  // The pool: zero already (Limine zeroes it with .bss), but nothing else
  // promises that.
  for (uint64_t *p = __boot_tables; p < __boot_tables_end; p++) *p = 0;
  uint64_t tcr, ttbr0, ttbr1;
  __asm__ volatile("mrs %0, tcr_el1; mrs %1, ttbr0_el1; mrs %2, ttbr1_el1" : "=r"(tcr), "=r"(ttbr0), "=r"(ttbr1));
  jsos_boot_regs.mair = MAIR;
  jsos_boot_regs.tcr = tcr;
  jsos_boot_regs.ttbr0 = ttbr0 & PTE_ADDR;
  jsos_boot_regs.ttbr1 = ttbr1 & PTE_ADDR;
  mmu_on = 1;
  // Attr0 and Attr1 as they were (Normal write-back; the framebuffer's
  // type becomes non-cacheable, right for any framebuffer); 2 and 3 were
  // unused.
  __asm__ volatile("msr mair_el1, %0; isb" ::"r"(MAIR) : "memory");
  jsos_aarch64_flush_tlb();
}

void jsos_aarch64_kernel(uint64_t *phys, uint64_t *virt, uint64_t *size) {
  *phys = kernel_phys, *virt = kernel_virt, *size = kernel_size;
}

uint32_t jsos_aarch64_pa_bits(void) { return pa_bits; }
