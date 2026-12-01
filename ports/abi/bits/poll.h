/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_POLL_H
#define _BITS_POLL_H 1

#if !defined _SYS_POLL_H
# error "Never include <bits/poll.h> directly; use <sys/poll.h> instead."
#endif

#define POLLIN 1
#define POLLPRI 2
#define POLLOUT 4
#define POLLERR 8
#define POLLHUP 16
#define POLLNVAL 32
#if defined __USE_XOPEN || defined __USE_XOPEN2K8
#define POLLRDNORM 64
#define POLLRDBAND 128
#define POLLWRNORM 4
#define POLLWRBAND 0x100
#endif

#endif /* _BITS_POLL_H */
