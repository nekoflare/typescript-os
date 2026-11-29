// Qualcomm phones' continuous splash: the bootloader (ABL) leaves the
// display engine (MDSS) scanning out a buffer it drew the boot logo in, and
// tells Android's kernel where with a /reserved-memory node labelled
// "cont_splash_region" (or named so, or "splash_region"). That buffer is
// the screen until there is a display driver. Downstream device trees say
// nothing about its mode, so the width, height and depth come from the
// kernel command line (/chosen/bootargs, which ABL builds from the boot
// image's): fb.width=1080 fb.height=2400 fb.bpp=32, and fb.stride=<bytes>
// if rows are padded. The channels are assumed RGB, red highest (x8r8g8b8,
// r8g8b8, r5g6b5).
//
// Called before the direct map is built: the buffer is mapped
// write-combining (Normal non-cacheable) first, so the RAM mapping, which
// never changes an entry, leaves it so: the display engine doesn't snoop
// the CPU's caches.
#include <stdint.h>
#include "../bootinfo.h"
#include "../fdt.h"
#include "mmu.h"

static void warn(const char *w) {
  if (!jsos_boot.warning) jsos_boot.warning = w;
}

static int streq(const char *a, const char *b) {
  while (*a && *a == *b) a++, b++;
  return *a == *b;
}

// The node name without its unit address is `base`.
static int named(const char *name, const char *base) {
  while (*base && *name == *base) name++, base++;
  return !*base && (!*name || *name == '@');
}

// A string property is exactly `s`.
static int prop_is(const struct jsos_fdt_node *n, const char *prop, const char *s) {
  uint32_t len;
  const uint8_t *v = jsos_fdt_prop(n, prop, &len);
  return v && len && !v[len - 1] && streq((const char *)v, s);
}

struct scan {
  int qcom;             // the root's compatible lists a "qcom," string
  int in_reserved;      // the last node under the root was /reserved-memory
  int found, by_label;  // a splash region; found by its label (which wins over a name)
  uint64_t base, size;
};

static int visit(const struct jsos_fdt_node *n, void *ctx) {
  struct scan *s = ctx;
  if (n->depth == 0) {
    uint32_t len;
    const uint8_t *c = jsos_fdt_prop(n, "compatible", &len);
    for (uint32_t i = 0; c && i + 5 <= len; i++) {
      if ((i == 0 || !c[i - 1]) && c[i] == 'q' && c[i + 1] == 'c' && c[i + 2] == 'o' && c[i + 3] == 'm' && c[i + 4] == ',') {
        s->qcom = 1;
        break;
      }
    }
    return 0;
  }
  if (n->depth == 1) {
    s->in_reserved = named(n->name, "reserved-memory");
    return 0;
  }
  if (n->depth != 2 || !s->in_reserved || !jsos_fdt_available(n)) return 0;
  int label = prop_is(n, "label", "cont_splash_region");
  if (!label && (s->by_label || !(named(n->name, "cont_splash_region") || named(n->name, "splash_region")))) return 0;
  uint64_t a, size;
  if (!jsos_fdt_reg_phys(n, 0, &a, &size) && !jsos_fdt_reg(n, 0, &a, &size)) return 0;
  s->found = 1, s->by_label = label, s->base = a, s->size = size;
  return label;  // a label is as sure as it gets: stop
}

// bootargs' `key=` (key ends with '='): its value as a number (decimal, or
// 0x hex), 1 if it's there and one; the last occurrence wins, as in Linux.
static int arg(const char *args, uint32_t len, const char *key, uint32_t *out) {
  int got = 0;
  for (uint32_t i = 0; i < len && args[i];) {
    while (i < len && args[i] == ' ') i++;
    uint32_t k = 0;
    while (key[k] && i + k < len && args[i + k] == key[k]) k++;
    uint32_t j = i + k;
    if (!key[k]) {
      uint64_t v = 0;
      int base = 10, digits = 0;
      if (j + 1 < len && args[j] == '0' && (args[j + 1] == 'x' || args[j + 1] == 'X')) base = 16, j += 2;
      for (; j < len && args[j] && args[j] != ' '; j++, digits++) {
        char ch = args[j];
        int d = ch >= '0' && ch <= '9' ? ch - '0'
                : base == 16 && ch >= 'a' && ch <= 'f' ? ch - 'a' + 10
                : base == 16 && ch >= 'A' && ch <= 'F' ? ch - 'A' + 10
                                                         : -1;
        v = v * base + d;
        if (d < 0 || v > 0xffffffffull) {
          digits = 0;
          break;
        }
      }
      if (digits) *out = (uint32_t)v, got = 1;
    }
    while (j < len && args[j] && args[j] != ' ') j++;
    i = j;
  }
  return got;
}

void jsos_qcom_splash_fb(const struct jsos_fdt *t, uint64_t pa_limit) {
  struct scan s = {0};
  jsos_fdt_walk(t, visit, &s);
  if (!s.qcom || !s.found) return;
  struct jsos_fdt_node chosen;
  uint32_t len = 0;
  const char *args = 0;
  if (jsos_fdt_path(t, "/chosen", &chosen)) args = (const char *)jsos_fdt_prop(&chosen, "bootargs", &len);
  uint32_t w = 0, h = 0, bpp = 32, stride = 0;
  if (!args || !arg(args, len, "fb.width=", &w) || !arg(args, len, "fb.height=", &h)) {
    warn("qcom: a continuous splash framebuffer, but no fb.width= and fb.height= on the command line");
    return;
  }
  arg(args, len, "fb.bpp=", &bpp);
  if (bpp != 32 && bpp != 24 && bpp != 16) {
    warn("qcom: fb.bpp= is 32, 24 or 16");
    return;
  }
  if (!arg(args, len, "fb.stride=", &stride)) stride = w * (bpp / 8);
  uint64_t bytes = (uint64_t)stride * h;
  if (!w || !h || w > 16384 || h > 16384 || stride < w * (bpp / 8) || bytes > s.size) {
    warn("qcom: fb.width/height/bpp/stride= don't fit the continuous splash region");
    return;
  }
  uint64_t b = s.base & ~0xfffull, e = (s.base + bytes + 0xfff) & ~0xfffull;
  if (e > pa_limit || jsos_aarch64_map(JSOS_HHDM_BASE + b, b, e - b, JSOS_MAP_NONCACHED)) {
    warn("qcom: the continuous splash region can't be mapped");
    return;
  }
  jsos_boot.fb.phys = s.base;
  jsos_boot.fb.width = w, jsos_boot.fb.height = h, jsos_boot.fb.pitch = stride, jsos_boot.fb.bpp = bpp;
  jsos_boot.fb.memory_rgb = 1;
  if (bpp == 16) {
    jsos_boot.fb.red_size = 5, jsos_boot.fb.red_shift = 11;
    jsos_boot.fb.green_size = 6, jsos_boot.fb.green_shift = 5;
    jsos_boot.fb.blue_size = 5, jsos_boot.fb.blue_shift = 0;
  } else {
    jsos_boot.fb.red_size = 8, jsos_boot.fb.red_shift = 16;
    jsos_boot.fb.green_size = 8, jsos_boot.fb.green_shift = 8;
    jsos_boot.fb.blue_size = 8, jsos_boot.fb.blue_shift = 0;
  }
}
