/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_TYPES_SIGINFO_T_H
#define _BITS_TYPES_SIGINFO_T_H 1

#include <bits/types.h>
#include <bits/types/__sigval_t.h>

typedef struct __siginfo
{
  int si_signo;
  int si_code;
  int si_errno;
  __pid_t si_pid;
  __uid_t si_uid;
  int si_status;
  void *si_addr;
  __sigval_t si_value;
  long si_band;
} siginfo_t;

#endif /* _BITS_TYPES_SIGINFO_T_H */
