/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_MMAN_H
#define _BITS_MMAN_H 1

#if !defined _SYS_MMAN_H
# error "Never include <bits/mman.h> directly; use <sys/mman.h> instead."
#endif

#define PROT_NONE 0
#define PROT_READ 1
#define PROT_WRITE 2
#define PROT_EXEC 4

#define MAP_SHARED 1
#define MAP_PRIVATE 2
#define MAP_FIXED 16
#define MAP_ANONYMOUS 0x1000
#ifdef __USE_MISC
# define MAP_FILE 0
# define MAP_ANON MAP_ANONYMOUS
#endif
#define MAP_FAILED ((void *) -1)

#define MS_ASYNC 1
#define MS_SYNC 2
#define MS_INVALIDATE 4

/* For mlockall(). */
#define MCL_CURRENT 1
#define MCL_FUTURE 2

#if defined __USE_XOPEN2K
# define POSIX_MADV_NORMAL 0
# define POSIX_MADV_RANDOM 1
# define POSIX_MADV_SEQUENTIAL 2
# define POSIX_MADV_WILLNEED 3
# define POSIX_MADV_DONTNEED 4
#endif
#ifdef __USE_MISC
# define MADV_NORMAL 0
# define MADV_RANDOM 1
# define MADV_SEQUENTIAL 2
# define MADV_WILLNEED 3
# define MADV_DONTNEED 4
#endif

#endif /* _BITS_MMAN_H */
