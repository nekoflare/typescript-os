/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_SIGEVENT_CONSTS_H
#define _BITS_SIGEVENT_CONSTS_H 1

#if !defined _SIGNAL_H && !defined _AIO_H
# error "Never include <bits/sigevent-consts.h> directly; use <signal.h> instead."
#endif

enum
{
  SIGEV_NONE = 0,
#define SIGEV_NONE SIGEV_NONE
  SIGEV_SIGNAL = 1,
#define SIGEV_SIGNAL SIGEV_SIGNAL
  SIGEV_THREAD = 2,
#define SIGEV_THREAD SIGEV_THREAD
};

#endif /* _BITS_SIGEVENT_CONSTS_H */
