/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _ABIBITS_FCNTL_H
#define _ABIBITS_FCNTL_H

#include <abi-bits/pid_t.h>
#include <bits/off_t.h>

#define O_RDONLY 0
#define O_WRONLY 1
#define O_RDWR 2
#define O_EXEC 3
#define O_SEARCH 3
#define O_ACCMODE 3
#define O_CREAT 16
#define O_EXCL 32
#define O_NOCTTY 64
#define O_TRUNC 128
#define O_APPEND 0x100
#define O_NONBLOCK 0x200
#define O_DSYNC 0x400
#define O_RSYNC 0x400
#define O_SYNC 0xc00
#define O_DIRECTORY 0x1000
#define O_NOFOLLOW 0x2000
#define O_CLOEXEC 0x4000
#define O_CLOFORK 0x8000
#define O_TTY_INIT 0

#define FD_CLOEXEC 1
#define FD_CLOFORK 2

#define F_DUPFD 1
#define F_DUPFD_CLOEXEC 2
#define F_DUPFD_CLOFORK 3
#define F_GETFD 4
#define F_SETFD 5
#define F_GETFL 6
#define F_SETFL 7
#define F_GETLK 8
#define F_SETLK 9
#define F_SETLKW 10
#define F_OFD_GETLK 11
#define F_OFD_SETLK 12
#define F_OFD_SETLKW 13
#define F_GETOWN 14
#define F_SETOWN 15

#define F_RDLCK 1
#define F_WRLCK 2
#define F_UNLCK 3

#define AT_FDCWD (-2)
#define AT_EACCESS 1
#define AT_SYMLINK_NOFOLLOW 2
#define AT_SYMLINK_FOLLOW 4
#define AT_REMOVEDIR 8

#define POSIX_FADV_NORMAL 0
#define POSIX_FADV_RANDOM 1
#define POSIX_FADV_SEQUENTIAL 2
#define POSIX_FADV_WILLNEED 3
#define POSIX_FADV_DONTNEED 4
#define POSIX_FADV_NOREUSE 5

#ifndef S_ISUID
#define S_ISUID 04000
#endif
#ifndef S_ISGID
#define S_ISGID 02000
#endif
#ifndef S_ISVTX
#define S_ISVTX 01000
#endif
#ifndef S_IRWXU
#define S_IRWXU 0700
#endif
#ifndef S_IRUSR
#define S_IRUSR 0400
#endif
#ifndef S_IWUSR
#define S_IWUSR 0200
#endif
#ifndef S_IXUSR
#define S_IXUSR 0100
#endif
#ifndef S_IRWXG
#define S_IRWXG 070
#endif
#ifndef S_IRGRP
#define S_IRGRP 040
#endif
#ifndef S_IWGRP
#define S_IWGRP 020
#endif
#ifndef S_IXGRP
#define S_IXGRP 010
#endif
#ifndef S_IRWXO
#define S_IRWXO 07
#endif
#ifndef S_IROTH
#define S_IROTH 04
#endif
#ifndef S_IWOTH
#define S_IWOTH 02
#endif
#ifndef S_IXOTH
#define S_IXOTH 01
#endif

struct flock {
	short l_type;
	short l_whence;
	pid_t l_pid;
	off_t l_start;
	off_t l_len;
};

#endif /* _ABIBITS_FCNTL_H */
