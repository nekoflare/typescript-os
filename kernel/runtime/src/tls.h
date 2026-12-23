// Thread-local storage, which holds an agent's state (JSOS_AGENT, value.h).
// The linker gathers every thread-local variable into one image (ELF's
// PT_TLS: initialized bytes, then zeros); each agent has a block that
// starts as a copy of it, and code reaches the current agent's through the
// thread pointer, a register (x86-64 FS base, aarch64 TPIDR_EL0, riscv tp)
// switched with the agent, at offsets the linker fixed (the local-exec
// model). Where the block sits relative to the thread pointer is the
// architecture's ELF TLS ABI. Freestanding.
#ifndef JSOS_TLS_H
#define JSOS_TLS_H

#include <stddef.h>
#include <stdint.h>

struct jsos_tls_image {
  const void *data;  // the initialized part
  size_t data_size;
  size_t size;       // data_size plus the zeros
  size_t align;      // a power of two
  // Bytes every block has besides, before the variables: for those of
  // libraries that are loaded later (library.h). A multiple of the
  // alignment; x86-64 only (elsewhere the variables don't end the block at
  // the thread pointer, and there are no libraries yet).
  size_t room;
};

// The image as the program headers describe it (PT_TLS), from the ELF
// header the program is loaded with (__ehdr_start). 0 if there is none.
int jsos_tls_image_from_elf(const void *ehdr, struct jsos_tls_image *out);

// Bytes (and alignment) a block needs, the ABI's thread control block included.
size_t jsos_tls_block_size(const struct jsos_tls_image *img);
size_t jsos_tls_block_align(const struct jsos_tls_image *img);
// Makes a fresh block in `mem` (block_size bytes, block_align aligned) and
// returns the thread pointer for it.
uintptr_t jsos_tls_block_init(const struct jsos_tls_image *img, void *mem);
// Where the variables are (the room isn't among them) in the block whose thread pointer is `tp`.
void jsos_tls_block_range(const struct jsos_tls_image *img, uintptr_t tp, void **lo, void **hi);

static inline uintptr_t jsos_thread_pointer(void) {
#if defined(__x86_64__)
  uintptr_t tp;  // the ABI keeps the thread pointer's own value at its address
  __asm__("mov %%fs:0, %0" : "=r"(tp));
  return tp;
#else
  return (uintptr_t)__builtin_thread_pointer();
#endif
}

#endif
