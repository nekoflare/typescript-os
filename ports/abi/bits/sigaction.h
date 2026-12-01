/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_SIGACTION_H
#define _BITS_SIGACTION_H 1

#if !defined _SIGNAL_H
# error "Never include <bits/sigaction.h> directly; use <signal.h> instead."
#endif

struct sigaction
{
#if defined __USE_POSIX199309 || defined __USE_XOPEN_EXTENDED
  union
  {
    __sighandler_t sa_handler;
    void (*sa_sigaction) (int, siginfo_t *, void *);
  } __sigaction_handler;
# define sa_handler __sigaction_handler.sa_handler
# define sa_sigaction __sigaction_handler.sa_sigaction
#else
  __sighandler_t sa_handler;
#endif
  __sigset_t sa_mask;
  int sa_flags;
};

#define SA_NOCLDSTOP 8
#define SA_NOCLDWAIT 32
#define SA_SIGINFO 64
#if defined __USE_XOPEN_EXTENDED || defined __USE_MISC
#define SA_ONSTACK 1
#endif
#if defined __USE_XOPEN_EXTENDED || defined __USE_XOPEN2K8
#define SA_RESTART 2
#define SA_NODEFER 16
#define SA_RESETHAND 4
#endif
#ifdef __USE_MISC
# define SA_INTERRUPT 0
# define SA_NOMASK SA_NODEFER
# define SA_ONESHOT SA_RESETHAND
# define SA_STACK SA_ONSTACK
#endif

#define SIG_BLOCK 1
#define SIG_UNBLOCK 2
#define SIG_SETMASK 3

#endif /* _BITS_SIGACTION_H */
