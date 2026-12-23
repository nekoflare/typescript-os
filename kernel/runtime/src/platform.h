// What the runtime needs from its platform layer: the kernel's (platform/),
// or on a host, for the compiler's tests, runtime/host/'s.
#ifndef JSOS_PLATFORM_H
#define JSOS_PLATFORM_H

#include <stddef.h>

_Noreturn void jsos_trap(const char *msg);
// Out of memory, `what` saying for what. A trap, unless the platform has
// something better: the kernel ends an agent other than agent 0 (agent.c).
_Noreturn void jsos_out_of_memory(const char *what);

// Zeroed, readable and writable memory. `bytes` is a multiple of 4096 and
// `align` a power of two >= 4096. Returns 0 when out of memory.
void *jsos_platform_alloc(size_t bytes, size_t align);
// Give back exactly a range returned by jsos_platform_alloc.
void jsos_platform_free(void *p, size_t bytes);
// Has memory where a library's thread-local variables are in the current
// agent (library.h: `bytes` from `at`), which is only needed once the agent
// has the library. 0 when out of memory.
int jsos_platform_tls_room(void *at, size_t bytes);
// A monotonic clock in milliseconds (any origin), for the GC's pause stats.
double jsos_platform_time_ms(void);
// The time of day: milliseconds since 1970-01-01 UTC, for Date. The kernel's
// is the real-time clock read at boot plus the monotonic clock since.
double jsos_platform_wall_ms(void);
// Seed material for the random generator (random.c): fills `n` bytes from
// the best sources there are and returns 1, or returns 0 when the run must
// be reproducible (the kernel's scripted test session), leaving buf alone.
int jsos_platform_entropy(void *buf, size_t n);

#endif
