// The kernel's libc (libc.c): the heap, for C and C++ code. Blocks are
// 16-byte aligned; malloc returns 0 when out of memory.
#ifndef JSOS_LIBC_H
#define JSOS_LIBC_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

void *malloc(size_t n);
void free(void *p);

#ifdef __cplusplus
}
#endif

#endif
