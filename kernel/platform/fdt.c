// A flattened device tree reader (fdt.h), after the Devicetree
// Specification's "Flattened Devicetree (DTB) Format": a header, the
// /memreserve/ block, a structure block of tokens (BEGIN_NODE name, PROP
// len nameoff value, END_NODE, NOP, END; each 4-byte aligned) and the
// property names. A node's properties come before its children.
#include "fdt.h"
#include "bootinfo.h"

#define FDT_MAGIC 0xd00dfeed
#define FDT_BEGIN_NODE 1
#define FDT_END_NODE 2
#define FDT_PROP 3
#define FDT_NOP 4
#define FDT_END 9
#define MAX_DEPTH 32

static int streq(const char *a, const char *b) {
  while (*a && *a == *b) a++, b++;
  return *a == *b;
}

static const uint8_t *align4(const struct jsos_fdt *t, const uint8_t *p) {
  return t->blob + (((uint32_t)(p - t->blob) + 3) & ~3u);
}

uint32_t jsos_fdt_totalsize(const void *blob) {
  const uint8_t *b = blob;
  return jsos_be32(b) == FDT_MAGIC ? jsos_be32(b + 4) : 0;
}

const char *jsos_fdt_init(struct jsos_fdt *t, const void *blob, uint32_t max) {
  const uint8_t *b = blob;
  if (jsos_be32(b) != FDT_MAGIC) return "not a device tree (bad magic)";
  uint32_t size = jsos_be32(b + 4), off_struct = jsos_be32(b + 8), off_strings = jsos_be32(b + 12);
  uint32_t off_rsv = jsos_be32(b + 16), version = jsos_be32(b + 20);
  uint32_t strings_size = jsos_be32(b + 32), struct_size = jsos_be32(b + 36);
  if (size < 40 || size > max) return "the device tree's size is bad";
  if (version < 17) return "the device tree is older than version 17";
  if (off_struct > size || struct_size > size - off_struct || (off_struct & 3) || off_strings > size ||
      strings_size > size - off_strings || off_rsv > size - 16 || (off_rsv & 7))
    return "the device tree's blocks are out of bounds";
  t->blob = b;
  t->size = size;
  t->structs = b + off_struct;
  t->structs_end = b + off_struct + struct_size;
  t->strings = (const char *)b + off_strings;
  t->strings_size = strings_size;
  return 0;
}

int jsos_fdt_boot_tree(struct jsos_fdt *t) {
  if (!jsos_boot.dtb) return 0;
  const void *blob = (const void *)(jsos_boot.dtb + jsos_boot.hhdm);
  return !jsos_fdt_init(t, blob, jsos_fdt_totalsize(blob));
}

// ---------------------------------------------------------------- properties

const uint8_t *jsos_fdt_prop(const struct jsos_fdt_node *n, const char *name, uint32_t *len) {
  const struct jsos_fdt *t = n->fdt;
  for (const uint8_t *p = n->props; p + 4 <= t->structs_end;) {
    uint32_t tok = jsos_be32(p);
    if (tok == FDT_NOP) {
      p += 4;
      continue;
    }
    if (tok != FDT_PROP || p + 12 > t->structs_end) return 0;  // its children, or its end
    uint32_t l = jsos_be32(p + 4), nameoff = jsos_be32(p + 8);
    const uint8_t *v = p + 12;
    if (l > (uint32_t)(t->structs_end - v) || nameoff >= t->strings_size) return 0;
    if (streq(t->strings + nameoff, name)) {
      if (len) *len = l;
      return v;
    }
    p = align4(t, v + l);
  }
  return 0;
}

int jsos_fdt_has(const struct jsos_fdt_node *n, const char *name) { return jsos_fdt_prop(n, name, 0) != 0; }

uint32_t jsos_fdt_u32(const struct jsos_fdt_node *n, const char *name, uint32_t otherwise) {
  uint32_t len;
  const uint8_t *v = jsos_fdt_prop(n, name, &len);
  return v && len == 4 ? jsos_be32(v) : otherwise;
}

uint64_t jsos_fdt_u64(const struct jsos_fdt_node *n, const char *name, uint64_t otherwise) {
  uint32_t len;
  const uint8_t *v = jsos_fdt_prop(n, name, &len);
  return v && len == 8 ? jsos_be64(v) : v && len == 4 ? jsos_be32(v) : otherwise;
}

// Whether the string list `v` (len bytes, NUL-separated) has `s`.
static int list_has(const uint8_t *v, uint32_t len, const char *s) {
  for (uint32_t i = 0; i < len;) {
    const char *a = (const char *)v + i;
    uint32_t n = 0;
    while (i + n < len && a[n]) n++;
    if (i + n < len && streq(a, s)) return 1;
    i += n + 1;
  }
  return 0;
}

int jsos_fdt_compatible(const struct jsos_fdt_node *n, const char *compatible) {
  uint32_t len;
  const uint8_t *v = jsos_fdt_prop(n, "compatible", &len);
  return v && list_has(v, len, compatible);
}

int jsos_fdt_available(const struct jsos_fdt_node *n) {
  uint32_t len;
  const uint8_t *v = jsos_fdt_prop(n, "status", &len);
  return !v || list_has(v, len, "okay") || list_has(v, len, "ok");
}

static uint64_t cells(const uint8_t *p, uint32_t n) { return n == 2 ? jsos_be64(p) : jsos_be32(p); }

int jsos_fdt_reg(const struct jsos_fdt_node *n, uint32_t i, uint64_t *addr, uint64_t *size) {
  uint32_t ac = n->addr_cells, sc = n->size_cells, len;
  if (ac < 1 || ac > 2 || sc > 2) return 0;
  const uint8_t *v = jsos_fdt_prop(n, "reg", &len);
  uint32_t entry = 4 * (ac + sc);
  if (!v || (uint64_t)(i + 1) * entry > len) return 0;
  v += i * entry;
  *addr = cells(v, ac);
  *size = sc ? cells(v + 4 * ac, sc) : 0;
  return 1;
}

int jsos_fdt_memreserve(const struct jsos_fdt *t, uint32_t i, uint64_t *addr, uint64_t *size) {
  const uint8_t *r = t->blob + jsos_be32(t->blob + 16);
  for (uint32_t k = 0; r + 16 <= t->blob + t->size; k++, r += 16) {
    uint64_t a = jsos_be64(r), s = jsos_be64(r + 8);
    if (!a && !s) return 0;
    if (k == i) {
      *addr = a, *size = s;
      return 1;
    }
  }
  return 0;
}

// ---------------------------------------------------------------- the walk

int jsos_fdt_walk(const struct jsos_fdt *t, int (*visit)(const struct jsos_fdt_node *n, void *ctx), void *ctx) {
  // Each open node's own #address-cells/#size-cells, for its children.
  uint32_t ac[MAX_DEPTH], sc[MAX_DEPTH];
  uint32_t depth = 0;
  for (const uint8_t *p = t->structs; p + 4 <= t->structs_end;) {
    uint32_t tok = jsos_be32(p);
    p += 4;
    if (tok == FDT_BEGIN_NODE) {
      if (depth == MAX_DEPTH) return -1;
      const char *name = (const char *)p;
      while (p < t->structs_end && *p) p++;
      if (p >= t->structs_end) return -1;
      p = align4(t, p + 1);
      // The root's reg (it has none) would be in the defaults.
      struct jsos_fdt_node n = {t, p, name, depth, depth ? ac[depth - 1] : 2, depth ? sc[depth - 1] : 1};
      int r = visit(&n, ctx);
      if (r) return r;
      ac[depth] = jsos_fdt_u32(&n, "#address-cells", 2);
      sc[depth] = jsos_fdt_u32(&n, "#size-cells", 1);
      depth++;
    } else if (tok == FDT_END_NODE) {
      if (!depth) return -1;
      depth--;
    } else if (tok == FDT_PROP) {
      if (p + 8 > t->structs_end) return -1;
      uint32_t len = jsos_be32(p);
      if (len > (uint32_t)(t->structs_end - p - 8)) return -1;
      p = align4(t, p + 8 + len);
    } else if (tok == FDT_END) {
      return depth ? -1 : 0;
    } else if (tok != FDT_NOP) {
      return -1;
    }
  }
  return -1;
}

// ---------------------------------------------------------------- lookups

struct path_search {
  const char *comp[MAX_DEPTH];
  uint32_t len[MAX_DEPTH], count, matched;
  struct jsos_fdt_node *out;
};

// "memory" matches "memory@40000000"; "memory@40000000" only itself.
static int component_is(const char *c, uint32_t len, const char *name) {
  for (uint32_t i = 0; i < len; i++)
    if (name[i] != c[i]) return 0;
  if (!name[len]) return 1;
  for (uint32_t i = 0; i < len; i++)
    if (c[i] == '@') return 0;
  return name[len] == '@';
}

static int visit_path(const struct jsos_fdt_node *n, void *ctx) {
  struct path_search *s = ctx;
  if (n->depth == 0) {
    if (s->count) return 0;
    *s->out = *n;
    return 1;
  }
  if (n->depth <= s->matched) return 2;  // out of the subtree that matched so far: not there
  if (n->depth == s->matched + 1 && component_is(s->comp[s->matched], s->len[s->matched], n->name)) {
    if (++s->matched == s->count) {
      *s->out = *n;
      return 1;
    }
  }
  return 0;
}

int jsos_fdt_path(const struct jsos_fdt *t, const char *path, struct jsos_fdt_node *out) {
  struct path_search s = {.count = 0, .matched = 0, .out = out};
  if (*path != '/') return 0;
  for (const char *p = path; *p;) {
    while (*p == '/') p++;
    if (!*p) break;
    if (s.count == MAX_DEPTH) return 0;
    s.comp[s.count] = p;
    while (*p && *p != '/') p++;
    s.len[s.count] = (uint32_t)(p - s.comp[s.count]);
    s.count++;
  }
  return jsos_fdt_walk(t, visit_path, &s) == 1;
}

struct compatible_search {
  const char *compatible;
  struct jsos_fdt_node *out;
};

static int visit_compatible(const struct jsos_fdt_node *n, void *ctx) {
  struct compatible_search *s = ctx;
  if (!jsos_fdt_compatible(n, s->compatible) || !jsos_fdt_available(n)) return 0;
  *s->out = *n;
  return 1;
}

int jsos_fdt_find_compatible(const struct jsos_fdt *t, const char *compatible, struct jsos_fdt_node *out) {
  struct compatible_search s = {compatible, out};
  return jsos_fdt_walk(t, visit_compatible, &s) == 1;
}
