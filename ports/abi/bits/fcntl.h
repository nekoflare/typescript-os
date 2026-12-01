/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_FCNTL_H
#define _BITS_FCNTL_H 1

#if !defined _FCNTL_H
# error "Never include <bits/fcntl.h> directly; use <fcntl.h> instead."
#endif

#include <bits/types.h>

#define O_RDONLY 0
#define O_WRONLY 1
#define O_RDWR 2
#define O_ACCMODE 3

#define O_CREAT 0x200
#define O_EXCL 0x800
#define O_NOCTTY 0x8000
#define O_TRUNC 0x400
#define O_APPEND 8
#define O_NONBLOCK 4
#define O_SYNC 128
#if defined __USE_POSIX199309 || defined __USE_UNIX98
#define O_DSYNC 0x1000000
#define O_RSYNC 0x1000000
#endif
#if defined __USE_XOPEN2K8
#define O_DIRECTORY 0x20000
#define O_NOFOLLOW 0x100
#define O_CLOEXEC 0x100000
#define O_EXEC 3
#define O_SEARCH 3
#define O_TTY_INIT 0
#endif
#if defined __USE_XOPEN2K24 || defined __USE_MISC
#define O_CLOFORK 0x8000000
#endif
#if defined __USE_LARGEFILE64
# define O_LARGEFILE 0
#endif
#ifdef __USE_MISC
# define O_NDELAY O_NONBLOCK
# define O_FSYNC O_SYNC
# define FAPPEND O_APPEND
# define FFSYNC O_SYNC
# define FNONBLOCK O_NONBLOCK
# define FNDELAY O_NONBLOCK
#endif

#define F_DUPFD 0
#define F_GETFD 1
#define F_SETFD 2
#define F_GETFL 3
#define F_SETFL 4
#define F_GETLK 7
#define F_SETLK 8
#define F_SETLKW 9
#define F_GETLK64 F_GETLK
#define F_SETLK64 F_SETLK
#define F_SETLKW64 F_SETLKW
#if defined __USE_UNIX98 || defined __USE_XOPEN2K8
#define F_GETOWN 5
#define F_SETOWN 6
#endif
#if defined __USE_XOPEN2K8
#define F_DUPFD_CLOEXEC 10
#endif
#if defined __USE_XOPEN2K24 || defined __USE_MISC
#define F_DUPFD_CLOFORK 11
#define F_OFD_GETLK 12
#define F_OFD_SETLK 13
#define F_OFD_SETLKW 14
#endif

#define FD_CLOEXEC 1
#if defined __USE_XOPEN2K24 || defined __USE_MISC
#define FD_CLOFORK 2
#endif

#define F_RDLCK 1
#define F_UNLCK 2
#define F_WRLCK 3

struct flock
{
  __off_t l_start;
  __off_t l_len;
  __pid_t l_pid;
  short l_type;
  short l_whence;
};
#if defined __USE_LARGEFILE64
struct flock64
{
  __off64_t l_start;
  __off64_t l_len;
  __pid_t l_pid;
  short l_type;
  short l_whence;
};
#endif

#ifdef __USE_MISC
/* For flock(). */
# define LOCK_SH 1
# define LOCK_EX 2
# define LOCK_NB 4
# define LOCK_UN 8
#endif

#if defined __USE_XOPEN2K
# define POSIX_FADV_NORMAL 0
# define POSIX_FADV_RANDOM 1
# define POSIX_FADV_SEQUENTIAL 2
# define POSIX_FADV_WILLNEED 3
# define POSIX_FADV_DONTNEED 4
# define POSIX_FADV_NOREUSE 5
#endif

#endif /* _BITS_FCNTL_H */
