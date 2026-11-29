// A flattened device tree reader for the platform's C (fdt.c): what boot
// code needs before TypeScript runs (kernel/src/hw/fdt.ts is the drivers'):
// memory, reservations, /chosen, and finding the few devices C drives
// itself (the timer, the console, the interrupt controller, the RTC). Read-only, no
// allocation; the blob must be mapped. Big-endian values are converted.
#ifndef JSOS_FDT_H
#define JSOS_FDT_H

#include <stddef.h>
#include <stdint.h>

struct jsos_fdt {
  const uint8_t *blob;
  uint32_t size;                 // totalsize
  const uint8_t *structs, *structs_end;
  const char *strings;
  uint32_t strings_size;
};

// A node, as the walk or a lookup found it. Its own properties are read
// through it; `reg` needs its parent's cell counts, which it carries.
struct jsos_fdt_node {
  const struct jsos_fdt *fdt;
  const uint8_t *props;  // its first property (or child, or end)
  const char *name;      // "memory@40000000"; "" for the root
  uint32_t depth;        // 0: the root
  uint32_t addr_cells, size_cells;  // the parent's #address-cells and #size-cells (its reg's)
};

// Checks the header (magic, version 17, bounds) of the blob at `blob`, of
// at most `max` bytes mapped: 0, or what's wrong.
const char *jsos_fdt_init(struct jsos_fdt *t, const void *blob, uint32_t max);
uint32_t jsos_fdt_totalsize(const void *blob);  // from the header alone (0 if it isn't one)
// The tree the bootloader gave (jsos_boot.dtb, through the direct map): 1
// if there is one and it's sound.
int jsos_fdt_boot_tree(struct jsos_fdt *t);

// Calls visit for every node, parents before children, until it returns
// nonzero (which the walk returns; 0 when it saw them all, -1 if the tree is
// malformed).
int jsos_fdt_walk(const struct jsos_fdt *t, int (*visit)(const struct jsos_fdt_node *n, void *ctx), void *ctx);
// The node at an absolute path ("/chosen", "/reserved-memory"; a component
// without a unit address matches one with it): 1 if found.
int jsos_fdt_path(const struct jsos_fdt *t, const char *path, struct jsos_fdt_node *out);
// The first available node with this compatible string: 1 if found.
int jsos_fdt_find_compatible(const struct jsos_fdt *t, const char *compatible, struct jsos_fdt_node *out);

// A property's value and length, or 0.
const uint8_t *jsos_fdt_prop(const struct jsos_fdt_node *n, const char *name, uint32_t *len);
int jsos_fdt_has(const struct jsos_fdt_node *n, const char *name);
// A one-cell property, or `otherwise` if it's missing or not one cell.
uint32_t jsos_fdt_u32(const struct jsos_fdt_node *n, const char *name, uint32_t otherwise);
// A one- or two-cell property (initrd addresses), or `otherwise`.
uint64_t jsos_fdt_u64(const struct jsos_fdt_node *n, const char *name, uint64_t otherwise);
// Whether `compatible` lists this string.
int jsos_fdt_compatible(const struct jsos_fdt_node *n, const char *compatible);
// Whether `status` is absent, "okay" or "ok".
int jsos_fdt_available(const struct jsos_fdt_node *n);
// `reg`'s i-th (address, size), in the parent's cells (at most two each): 1
// if there is one. Bus addresses: `ranges` aren't applied.
int jsos_fdt_reg(const struct jsos_fdt_node *n, uint32_t i, uint64_t *addr, uint64_t *size);
// The i-th /memreserve/ entry: 1 if there is one.
int jsos_fdt_memreserve(const struct jsos_fdt *t, uint32_t i, uint64_t *addr, uint64_t *size);

// `reg`'s i-th entry as a CPU physical address: translated through each
// ancestor's `ranges` up to the root (an empty `ranges` is identity). 0 if
// there's no such entry or it can't be translated (an ancestor without
// `ranges`, addresses of more than two cells, or outside every range).
int jsos_fdt_reg_phys(const struct jsos_fdt_node *n, uint32_t i, uint64_t *addr, uint64_t *size);
// The node's parent: 1 unless it's the root.
int jsos_fdt_parent(const struct jsos_fdt_node *n, struct jsos_fdt_node *out);
// The node with this phandle (`phandle`, or the older `linux,phandle`): 1 if found.
int jsos_fdt_phandle(const struct jsos_fdt *t, uint32_t phandle, struct jsos_fdt_node *out);
// The node's i-th interrupt: its controller and specifier (the controller's
// #interrupt-cells of them, at most 4), from `interrupts-extended`, or from
// `interrupts` and the interrupt-parent it or its nearest ancestor names.
// 1 if there is one. (interrupt-map, for buses, isn't followed.)
int jsos_fdt_interrupt(const struct jsos_fdt_node *n, uint32_t i, struct jsos_fdt_node *controller, uint32_t cells[4],
                       uint32_t *count);
// The node an /aliases entry ("serial0") names: 1 if found.
int jsos_fdt_alias(const struct jsos_fdt *t, const char *alias, struct jsos_fdt_node *out);
// The console /chosen names (stdout-path, or linux,stdout-path; an alias
// resolved through /aliases, the options after ':' dropped): 1 if found.
int jsos_fdt_stdout(const struct jsos_fdt *t, struct jsos_fdt_node *out);

// Big-endian reads, for property values.
static inline uint32_t jsos_be32(const uint8_t *p) {
  return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}
static inline uint64_t jsos_be64(const uint8_t *p) { return (uint64_t)jsos_be32(p) << 32 | jsos_be32(p + 4); }

// Fills jsos_boot's memory map (bootinfo.h) from the tree: /memory nodes are
// USABLE; /reserved-memory children RESERVED, or RESERVED_NOMAP with
// no-map; /memreserve/ and the initrd RESERVED; then the kernel image
// (KERNEL) and the tree itself (BOOTLOADER_RECLAIMABLE) on top. All of it
// page-aligned: RAM inwards, what's reserved outwards. fdt_memmap.c.
void jsos_fdt_memory_map(const struct jsos_fdt *t, uint64_t kernel_phys, uint64_t kernel_size, uint64_t dtb_phys);

#endif
