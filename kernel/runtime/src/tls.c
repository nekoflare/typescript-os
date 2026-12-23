// Thread-local storage blocks (tls.h).
#include "tls.h"

#define ALIGN_UP(x, a) (((x) + (a) - 1) & ~((size_t)(a) - 1))

int jsos_tls_image_from_elf(const void *ehdr, struct jsos_tls_image *out) {
  // Elf64_Ehdr: e_phoff at 32, e_phentsize at 54, e_phnum at 56. Elf64_Phdr:
  // p_type, p_flags, p_offset, p_vaddr, p_paddr, p_filesz, p_memsz, p_align.
  const uint8_t *e = ehdr;
  uint64_t phoff = *(const uint64_t *)(e + 32);
  uint16_t phentsize = *(const uint16_t *)(e + 54), phnum = *(const uint16_t *)(e + 56);
  uintptr_t base = 0;  // the load bias: where the image is minus where its headers say
  int found = 0;
  struct jsos_tls_image img = {0};
  for (uint16_t i = 0; i < phnum; i++) {
    const uint32_t *ph32 = (const uint32_t *)(e + phoff + (size_t)i * phentsize);
    const uint64_t *ph = (const uint64_t *)ph32;
    enum { PT_LOAD = 1, PT_TLS = 7 };
    if (ph32[0] == PT_LOAD && ph[1] == 0) base = (uintptr_t)ehdr - ph[2];  // the segment with the headers
    if (ph32[0] == PT_TLS) {
      img.data = (const void *)(uintptr_t)ph[2];  // p_vaddr, before the bias
      img.data_size = ph[4];
      img.size = ph[5];
      img.align = ph[6] ? ph[6] : 1;
      found = 1;
    }
  }
  if (!found) return 0;
  img.data = (const uint8_t *)img.data + base;
  *out = img;
  return 1;
}

// x86-64 (ELF TLS variant II): the block ends at the thread pointer, which
// points to itself. aarch64 (variant I): the thread pointer is followed by
// 16 bytes of thread control block, then the block. riscv and loongarch: the
// block starts at the thread pointer.
#if defined(__x86_64__)
#define TCB_SIZE 0
#elif defined(__aarch64__)
#define TCB_SIZE 16
#elif defined(__riscv) || defined(__loongarch__)
#define TCB_SIZE 0
#else
#error "tls.c: this architecture's ELF TLS layout"
#endif

size_t jsos_tls_block_align(const struct jsos_tls_image *img) { return img->align > 16 ? img->align : 16; }

// The variables' offset from the thread pointer (x86-64: negative).
static intptr_t data_offset(const struct jsos_tls_image *img) {
#if defined(__x86_64__)
  return -(intptr_t)ALIGN_UP(img->size, img->align);
#else
  return (intptr_t)ALIGN_UP(TCB_SIZE, img->align);
#endif
}

size_t jsos_tls_block_size(const struct jsos_tls_image *img) {
  size_t a = jsos_tls_block_align(img);
#if defined(__x86_64__)
  return ALIGN_UP(img->room + ALIGN_UP(img->size, img->align) + 8, a);  // and the self pointer
#else
  return ALIGN_UP(ALIGN_UP(TCB_SIZE, img->align) + img->size, a);
#endif
}

uintptr_t jsos_tls_block_init(const struct jsos_tls_image *img, void *mem) {
  uint8_t *m = mem;
#if defined(__x86_64__)
  uintptr_t tp = (uintptr_t)m + img->room + ALIGN_UP(img->size, img->align);
  *(uintptr_t *)tp = tp;
#else
  uintptr_t tp = (uintptr_t)m;
#endif
  uint8_t *data = (uint8_t *)(tp + data_offset(img));
  const uint8_t *src = img->data;
  for (size_t i = 0; i < img->data_size; i++) data[i] = src[i];
  for (size_t i = img->data_size; i < img->size; i++) data[i] = 0;
  return tp;
}

void jsos_tls_block_range(const struct jsos_tls_image *img, uintptr_t tp, void **lo, void **hi) {
  *lo = (void *)(tp + data_offset(img));
  *hi = (uint8_t *)*lo + img->size;
}
