/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_WAITFLAGS_H
#define _BITS_WAITFLAGS_H 1

#if !defined _SYS_WAIT_H && !defined _STDLIB_H
# error "Never include <bits/waitflags.h> directly; use <sys/wait.h> instead."
#endif

#define WNOHANG 1
#define WUNTRACED 2
#if defined __USE_XOPEN_EXTENDED || defined __USE_XOPEN2K8
#define WSTOPPED 2
#define WCONTINUED 4
#define WNOWAIT 8
#define WEXITED 16
#endif

#endif /* _BITS_WAITFLAGS_H */
