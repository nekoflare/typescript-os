/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_SS_FLAGS_H
#define _BITS_SS_FLAGS_H 1

#if !defined _SIGNAL_H && !defined _SYS_UCONTEXT_H
# error "Never include <bits/ss_flags.h> directly; use <signal.h> instead."
#endif

enum
{
  SS_ONSTACK = 1,
#define SS_ONSTACK SS_ONSTACK
  SS_DISABLE = 4,
#define SS_DISABLE SS_DISABLE
};

#endif /* _BITS_SS_FLAGS_H */
