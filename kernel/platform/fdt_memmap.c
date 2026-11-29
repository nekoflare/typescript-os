// The memory map from a device tree (fdt.h's jsos_fdt_memory_map), for the
// Linux boot protocol routes: RAM from /memory, with what's reserved in it
// carved out, page-aligned, sorted, into jsos_boot.memmap.
#include "bootinfo.h"
#include "fdt.h"

#define PAGE 4096ull

// What's reserved in RAM, applied once all RAM is known. Ranks: what wins
// where two overlap (higher), and the order they're applied in.
enum { RANK_USABLE, RANK_RESERVED, RANK_DTB, RANK_KERNEL, RANK_NOMAP, RANKS };
static const uint32_t rank_type[RANKS] = {JSOS_MEM_USABLE, JSOS_MEM_RESERVED, JSOS_MEM_BOOTLOADER_RECLAIMABLE,
                                          JSOS_MEM_KERNEL, JSOS_MEM_RESERVED_NOMAP};
#define CARVES_MAX 128
static struct {
  uint64_t base, end;
  int rank;
} carves[CARVES_MAX];
static uint32_t carve_count;
// The memory map as it's built.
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

// /memory nodes (device_type "memory") and /reserved-memory's children:
// they're the root's children, and the walk sees a child of /reserved-memory
// right after it (or its other children).
static int streq(const char *a, const char *b) {
  while (*a && *a == *b) a++, b++;
  return *a == *b;
}

struct scan {
  int in_reserved_memory;  // the last node under the root was /reserved-memory
};

static void each_reg(const struct jsos_fdt_node *n, int rank) {
  uint64_t a, s;
  for (uint32_t i = 0; jsos_fdt_reg(n, i, &a, &s); i++) {
    if (rank == RANK_USABLE)
      add_ram(a, s);
    else
      add_carve(a, s, rank);
  }
}

static int visit(const struct jsos_fdt_node *n, void *ctx) {
  struct scan *s = ctx;
  if (n->depth == 1) {
    s->in_reserved_memory = streq(n->name, "reserved-memory");
    uint32_t len;
    const uint8_t *type = jsos_fdt_prop(n, "device_type", &len);
    if (type && len && type[len - 1] == 0 && streq((const char *)type, "memory") && jsos_fdt_available(n))
      each_reg(n, RANK_USABLE);
  } else if (n->depth == 2 && s->in_reserved_memory && jsos_fdt_available(n)) {
    each_reg(n, jsos_fdt_has(n, "no-map") ? RANK_NOMAP : RANK_RESERVED);
  }
  return 0;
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

void jsos_fdt_memory_map(const struct jsos_fdt *t, uint64_t kernel_phys, uint64_t kernel_size, uint64_t dtb_phys) {
  range_count = carve_count = 0;
  struct scan s = {0};
  if (jsos_fdt_walk(t, visit, &s) < 0) warn("the device tree is malformed: its memory map may be incomplete");
  uint64_t a, n;
  for (uint32_t i = 0; jsos_fdt_memreserve(t, i, &a, &n); i++) add_carve(a, n, RANK_RESERVED);
  struct jsos_fdt_node chosen;
  if (jsos_fdt_path(t, "/chosen", &chosen)) {
    uint64_t start = jsos_fdt_u64(&chosen, "linux,initrd-start", 0), end = jsos_fdt_u64(&chosen, "linux,initrd-end", 0);
    if (end > start) add_carve(start, end - start, RANK_RESERVED);
  }
  add_carve(dtb_phys, t->size, RANK_DTB);
  add_carve(kernel_phys, kernel_size, RANK_KERNEL);
  sort_ram();
  for (int rank = RANK_RESERVED; rank < RANKS; rank++)
    for (uint32_t i = 0; i < carve_count; i++)
      if (carves[i].rank == rank) carve(carves[i].base, carves[i].end, rank);
  if (!range_count) warn("the device tree has no /memory");
  publish();
}
