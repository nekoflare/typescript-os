/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_TIME_H
#define _BITS_TIME_H 1

#include <bits/types.h>

#define CLOCKS_PER_SEC ((__clock_t) 1000000)
#if (!defined __STRICT_ANSI__ || defined __USE_POSIX) && !defined __USE_XOPEN2K
extern long int __sysconf (int);
# define CLK_TCK ((__clock_t) __sysconf (2))
#endif

#if defined __USE_POSIX199309
#define CLOCK_REALTIME 0
#define CLOCK_MONOTONIC 1
#define CLOCK_PROCESS_CPUTIME_ID 2
#define CLOCK_THREAD_CPUTIME_ID 3
# define TIMER_ABSTIME 1
#endif

#endif /* _BITS_TIME_H */
