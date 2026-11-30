/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _ABIBITS_WAIT_H
#define _ABIBITS_WAIT_H

#define WNOHANG 1
#define WUNTRACED 2
#define WSTOPPED 2
#define WEXITED 4
#define WCONTINUED 8
#define WNOWAIT 16

/* The libc's own: waitpid makes a status of what the kernel says. */
#define WEXITSTATUS(x) (((x) & 0xff00) >> 8)
#define WTERMSIG(x) ((x) & 0x7f)
#define WSTOPSIG(x) WEXITSTATUS(x)
#define WIFEXITED(x) (WTERMSIG(x) == 0)
#define WIFSIGNALED(x) (((signed char) (((x) & 0x7f) + 1) >> 1) > 0)
#define WIFSTOPPED(x) (((x) & 0xff) == 0x7f)
#define WIFCONTINUED(x) ((x) == 0xffff)
#define WCOREDUMP(x) ((x) & 0x80)
#if defined(_DEFAULT_SOURCE)
#define WCOREFLAG 0x80
#define W_EXITCODE(ret, sig) (((ret) << 8) | (sig))
#endif

#endif /* _ABIBITS_WAIT_H */
