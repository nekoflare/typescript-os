/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts: all of it, for programs without a libc. */
#ifndef _TSOS_ABI_H
#define _TSOS_ABI_H

typedef unsigned long dev_t;
typedef unsigned long ino_t;
typedef unsigned int mode_t;
typedef unsigned int nlink_t;
typedef unsigned int uid_t;
typedef unsigned int gid_t;
typedef int pid_t;
typedef long off_t;
typedef long blksize_t;
typedef long blkcnt_t;
typedef unsigned long fsblkcnt_t;
typedef unsigned long fsfilcnt_t;
typedef unsigned int socklen_t;
typedef unsigned long rlim_t;
typedef unsigned int tcflag_t;
typedef unsigned int speed_t;
typedef unsigned char cc_t;
typedef unsigned short sa_family_t;
typedef unsigned long sigset_t;
typedef unsigned long size_t;
struct timespec {
	long tv_sec, tv_nsec;
};
struct timeval {
	long tv_sec, tv_usec;
};
union sigval {
	int sival_int;
	void *sival_ptr;
};

#include "calls.h"

#define EPERM 1
#define ENOENT 2
#define ESRCH 3
#define EINTR 4
#define EIO 5
#define ENXIO 6
#define E2BIG 7
#define ENOEXEC 8
#define EBADF 9
#define ECHILD 10
#define EAGAIN 11
#define ENOMEM 12
#define EACCES 13
#define EFAULT 14
#define ENOTBLK 15
#define EBUSY 16
#define EEXIST 17
#define EXDEV 18
#define ENODEV 19
#define ENOTDIR 20
#define EISDIR 21
#define EINVAL 22
#define ENFILE 23
#define EMFILE 24
#define ENOTTY 25
#define ETXTBSY 26
#define EFBIG 27
#define ENOSPC 28
#define ESPIPE 29
#define EROFS 30
#define EMLINK 31
#define EPIPE 32
#define EDOM 33
#define ERANGE 34
#define EADDRINUSE 35
#define EADDRNOTAVAIL 36
#define EAFNOSUPPORT 37
#define EALREADY 38
#define EBADMSG 39
#define ECANCELED 40
#define ECONNABORTED 41
#define ECONNREFUSED 42
#define ECONNRESET 43
#define EDEADLK 44
#define EDESTADDRREQ 45
#define EDQUOT 46
#define EHOSTUNREACH 47
#define EIDRM 48
#define EILSEQ 49
#define EINPROGRESS 50
#define EISCONN 51
#define ELOOP 52
#define EMSGSIZE 53
#define EMULTIHOP 54
#define ENAMETOOLONG 55
#define ENETDOWN 56
#define ENETRESET 57
#define ENETUNREACH 58
#define ENOBUFS 59
#define ENOLCK 60
#define ENOLINK 61
#define ENOMSG 62
#define ENOPROTOOPT 63
#define ENOSYS 64
#define ENOTCONN 65
#define ENOTEMPTY 66
#define ENOTRECOVERABLE 67
#define ENOTSOCK 68
#define ENOTSUP 69
#define EOPNOTSUPP 70
#define EOVERFLOW 71
#define EOWNERDEAD 72
#define EPROTO 73
#define EPROTONOSUPPORT 74
#define EPROTOTYPE 75
#define ESOCKTNOSUPPORT 76
#define ESTALE 77
#define ETIMEDOUT 78
#define EHOSTDOWN 79
#define EPFNOSUPPORT 80
#define EREMOTE 81
#define ESHUTDOWN 82
#define ETOOMANYREFS 83
#define EUSERS 84
#define ENODATA 85
#define ENOSTR 86
#define ENOSR 87
#define ETIME 88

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

#define F_OK 0
#define X_OK 1
#define W_OK 2
#define R_OK 4

#define SEEK_SET 0
#define SEEK_CUR 1
#define SEEK_END 2
#define SEEK_HOLE 3
#define SEEK_DATA 4

#define PROT_NONE 0
#define PROT_READ 1
#define PROT_WRITE 2
#define PROT_EXEC 4

#define MAP_SHARED 1
#define MAP_PRIVATE 2
#define MAP_FIXED 4
#define MAP_ANONYMOUS 8

#define MS_ASYNC 1
#define MS_SYNC 2
#define MS_INVALIDATE 4

#define POLLIN 1
#define POLLPRI 2
#define POLLOUT 4
#define POLLERR 8
#define POLLHUP 16
#define POLLNVAL 32
#define POLLRDNORM 64
#define POLLRDBAND 128
#define POLLWRNORM 4
#define POLLWRBAND 0x100

#define SIGHUP 1
#define SIGINT 2
#define SIGQUIT 3
#define SIGILL 4
#define SIGTRAP 5
#define SIGABRT 6
#define SIGBUS 10
#define SIGFPE 8
#define SIGKILL 9
#define SIGSEGV 11
#define SIGSYS 12
#define SIGPIPE 13
#define SIGALRM 14
#define SIGTERM 15
#define SIGUSR1 16
#define SIGUSR2 17
#define SIGCHLD 18
#define SIGCONT 19
#define SIGSTOP 20
#define SIGTSTP 21
#define SIGTTIN 22
#define SIGTTOU 23
#define SIGURG 24
#define SIGXCPU 25
#define SIGXFSZ 26
#define SIGVTALRM 27
#define SIGPROF 28
#define SIGWINCH 29
#define SIGIO 30
#define SIGCANCEL 32
#define SIGTIMER 33
#define SIGRTMIN 34
#define SIGRTMAX 64

#define SA_NOCLDSTOP 1
#define SA_NOCLDWAIT 2
#define SA_SIGINFO 4
#define SA_ONSTACK 8
#define SA_RESTART 16
#define SA_NODEFER 32
#define SA_RESETHAND 64

#define SIG_BLOCK 1
#define SIG_UNBLOCK 2
#define SIG_SETMASK 3

#define SS_ONSTACK 1
#define SS_DISABLE 2

#define SI_USER 0
#define SI_QUEUE (-1)
#define SI_TIMER (-2)
#define SI_MESGQ (-3)
#define SI_ASYNCIO (-4)
#define SI_TKILL (-5)

#define ILL_ILLOPC 1
#define ILL_ILLOPN 2
#define ILL_ILLADR 3
#define ILL_ILLTRP 4
#define ILL_PRVOPC 5
#define ILL_PRVREG 6
#define ILL_COPROC 7
#define ILL_BADSTK 8
#define FPE_INTDIV 1
#define FPE_INTOVF 2
#define FPE_FLTDIV 3
#define FPE_FLTOVF 4
#define FPE_FLTUND 5
#define FPE_FLTRES 6
#define FPE_FLTINV 7
#define FPE_FLTSUB 8
#define SEGV_MAPERR 1
#define SEGV_ACCERR 2
#define BUS_ADRALN 1
#define BUS_ADRERR 2
#define BUS_OBJERR 3
#define TRAP_BRKPT 1
#define TRAP_TRACE 2
#define CLD_EXITED 1
#define CLD_KILLED 2
#define CLD_DUMPED 3
#define CLD_TRAPPED 4
#define CLD_STOPPED 5
#define CLD_CONTINUED 6

#define SIGEV_SIGNAL 0
#define SIGEV_NONE 1
#define SIGEV_THREAD 2

#define WNOHANG 1
#define WUNTRACED 2
#define WSTOPPED 2
#define WEXITED 4
#define WCONTINUED 8
#define WNOWAIT 16

#define P_ALL 0
#define P_PID 1
#define P_PGID 2

#define PRIO_PROCESS 0
#define PRIO_PGRP 1
#define PRIO_USER 2

#define RLIMIT_CORE 0
#define RLIMIT_CPU 1
#define RLIMIT_DATA 2
#define RLIMIT_FSIZE 3
#define RLIMIT_NOFILE 4
#define RLIMIT_STACK 5
#define RLIMIT_AS 6
#define RLIMIT_NPROC 7
#define RLIMIT_RSS 8
#define RLIMIT_MEMLOCK 9

#define RUSAGE_SELF 0
#define RUSAGE_CHILDREN (-1)

#define CLOCK_REALTIME 0
#define CLOCK_MONOTONIC 1
#define CLOCK_PROCESS_CPUTIME_ID 2
#define CLOCK_THREAD_CPUTIME_ID 3

#define TIMER_ABSTIME 1

#define AF_UNSPEC 0
#define AF_UNIX 1
#define AF_INET 2
#define AF_INET6 3
#define SOCK_STREAM 1
#define SOCK_DGRAM 2
#define SOCK_RAW 3
#define SOCK_SEQPACKET 4
#define SHUT_RD 0
#define SHUT_WR 1
#define SHUT_RDWR 2
#define SCM_RIGHTS 1

#define SOCK_NONBLOCK 0x200
#define SOCK_CLOEXEC 0x4000
#define SOCK_CLOFORK 0x8000

#define MSG_OOB 1
#define MSG_PEEK 2
#define MSG_DONTROUTE 4
#define MSG_CTRUNC 8
#define MSG_TRUNC 16
#define MSG_EOR 32
#define MSG_WAITALL 64
#define MSG_NOSIGNAL 128
#define MSG_CMSG_CLOEXEC 0x100
#define MSG_CMSG_CLOFORK 0x200
#define MSG_DONTWAIT 0x400

#define SOL_SOCKET 0xffff

#define SO_ACCEPTCONN 1
#define SO_BROADCAST 2
#define SO_DEBUG 3
#define SO_DOMAIN 4
#define SO_DONTROUTE 5
#define SO_ERROR 6
#define SO_KEEPALIVE 7
#define SO_LINGER 8
#define SO_OOBINLINE 9
#define SO_PROTOCOL 10
#define SO_RCVBUF 11
#define SO_RCVLOWAT 12
#define SO_RCVTIMEO 13
#define SO_REUSEADDR 14
#define SO_SNDBUF 15
#define SO_SNDLOWAT 16
#define SO_SNDTIMEO 17
#define SO_TYPE 18
#define SO_REUSEPORT 19

#define IPPROTO_IP 0
#define IPPROTO_ICMP 1
#define IPPROTO_TCP 6
#define IPPROTO_UDP 17
#define IPPROTO_IPV6 41
#define IPPROTO_RAW 255

#define IP_TOS 1
#define IP_TTL 2
#define IP_MULTICAST_IF 3
#define IP_MULTICAST_TTL 4
#define IP_MULTICAST_LOOP 5
#define IP_ADD_MEMBERSHIP 6
#define IP_DROP_MEMBERSHIP 7

#define TCP_NODELAY 1
#define TCP_KEEPIDLE 2
#define TCP_KEEPINTVL 3
#define TCP_KEEPCNT 4

#define NCCS 16

#define VINTR 0
#define VQUIT 1
#define VERASE 2
#define VKILL 3
#define VEOF 4
#define VEOL 5
#define VEOL2 6
#define VSTART 7
#define VSTOP 8
#define VSUSP 9
#define VMIN 10
#define VTIME 11
#define VREPRINT 12
#define VWERASE 13
#define VLNEXT 14
#define VDISCARD 15

#define BRKINT 1
#define ICRNL 2
#define IGNBRK 4
#define IGNCR 8
#define IGNPAR 16
#define INLCR 32
#define INPCK 64
#define ISTRIP 128
#define IXANY 0x100
#define IXOFF 0x200
#define IXON 0x400
#define PARMRK 0x800
#define IMAXBEL 0x1000
#define IUTF8 0x2000

#define OPOST 1
#define ONLCR 2
#define OCRNL 4
#define ONOCR 8
#define ONLRET 16
#define OFILL 32
#define OFDEL 64
#define NLDLY 0x100
#define NL0 0
#define NL1 0x100
#define CRDLY 0x600
#define CR0 0
#define CR1 0x200
#define CR2 0x400
#define CR3 0x600
#define TABDLY 0x1800
#define TAB0 0
#define TAB1 0x800
#define TAB2 0x1000
#define TAB3 0x1800
#define BSDLY 0x2000
#define BS0 0
#define BS1 0x2000
#define VTDLY 0x4000
#define VT0 0
#define VT1 0x4000
#define FFDLY 0x8000
#define FF0 0
#define FF1 0x8000

#define CSIZE 3
#define CS5 0
#define CS6 1
#define CS7 2
#define CS8 3
#define CSTOPB 4
#define CREAD 8
#define PARENB 16
#define PARODD 32
#define HUPCL 64
#define CLOCAL 128
#define CRTSCTS 0x100

#define ECHO 1
#define ECHOE 2
#define ECHOK 4
#define ECHONL 8
#define ICANON 16
#define IEXTEN 32
#define ISIG 64
#define NOFLSH 128
#define TOSTOP 0x100
#define ECHOCTL 0x200
#define ECHOKE 0x400

#define TCSANOW 0
#define TCSADRAIN 1
#define TCSAFLUSH 2
#define TCIFLUSH 0
#define TCOFLUSH 1
#define TCIOFLUSH 2
#define TCOOFF 0
#define TCOON 1
#define TCIOFF 2
#define TCION 3

#define S_IFMT 0170000
#define S_IFIFO 010000
#define S_IFCHR 020000
#define S_IFDIR 040000
#define S_IFBLK 060000
#define S_IFREG 0100000
#define S_IFLNK 0120000
#define S_IFSOCK 0140000
#define S_ISUID 04000
#define S_ISGID 02000
#define S_ISVTX 01000
#define S_IRWXU 0700
#define S_IRUSR 0400
#define S_IWUSR 0200
#define S_IXUSR 0100
#define S_IRWXG 070
#define S_IRGRP 040
#define S_IWGRP 020
#define S_IXGRP 010
#define S_IRWXO 07
#define S_IROTH 04
#define S_IWOTH 02
#define S_IXOTH 01

struct stat {
	dev_t st_dev;
	ino_t st_ino;
	mode_t st_mode;
	nlink_t st_nlink;
	uid_t st_uid;
	gid_t st_gid;
	dev_t st_rdev;
	off_t st_size;
	struct timespec st_atim;
	struct timespec st_mtim;
	struct timespec st_ctim;
	blksize_t st_blksize;
	blkcnt_t st_blocks;
};
struct statvfs {
	unsigned long f_bsize;
	unsigned long f_frsize;
	fsblkcnt_t f_blocks;
	fsblkcnt_t f_bfree;
	fsblkcnt_t f_bavail;
	fsfilcnt_t f_files;
	fsfilcnt_t f_ffree;
	fsfilcnt_t f_favail;
	unsigned long f_fsid;
	unsigned long f_flag;
	unsigned long f_namemax;
	char f_basetype[16];
};
struct flock {
	short l_type;
	short l_whence;
	pid_t l_pid;
	off_t l_start;
	off_t l_len;
};
struct pollfd {
	int fd;
	short events;
	short revents;
};
struct iovec {
	void *iov_base;
	size_t iov_len;
};
struct rusage {
	struct timeval ru_utime;
	struct timeval ru_stime;
	long ru_maxrss;
	long ru_ixrss;
	long ru_idrss;
	long ru_isrss;
	long ru_minflt;
	long ru_majflt;
	long ru_nswap;
	long ru_inblock;
	long ru_oublock;
	long ru_msgsnd;
	long ru_msgrcv;
	long ru_nsignals;
	long ru_nvcsw;
	long ru_nivcsw;
};
struct rlimit {
	rlim_t rlim_cur;
	rlim_t rlim_max;
};
struct termios {
	tcflag_t c_iflag;
	tcflag_t c_oflag;
	tcflag_t c_cflag;
	tcflag_t c_lflag;
	cc_t c_cc[16];
	speed_t c_ispeed;
	speed_t c_ospeed;
};
struct winsize {
	unsigned short ws_row;
	unsigned short ws_col;
	unsigned short ws_xpixel;
	unsigned short ws_ypixel;
};
struct linger {
	int l_onoff;
	int l_linger;
};
struct utsname {
	char sysname[65];
	char nodename[256];
	char release[65];
	char version[65];
	char machine[65];
};
struct msghdr {
	void *msg_name;
	socklen_t msg_namelen;
	int msg_iovlen;
	struct iovec *msg_iov;
	void *msg_control;
	socklen_t msg_controllen;
	int msg_flags;
};
struct cmsghdr {
	socklen_t cmsg_len;
	int cmsg_level;
	int cmsg_type;
};
typedef struct siginfo {
	int si_signo;
	int si_code;
	int si_errno;
	pid_t si_pid;
	uid_t si_uid;
	int si_status;
	void *si_addr;
	union sigval si_value;
	long si_band;
} siginfo_t;
struct sigaction {
	void *sa_handler;
	sigset_t sa_mask;
	int sa_flags;
};
typedef struct stack {
	void *ss_sp;
	size_t ss_size;
	int ss_flags;
} stack_t;
typedef struct mcontext {
	unsigned long __gregs[32];
	unsigned long __fpregs[32];
	unsigned int __fcsr;
	unsigned int __vcsr;
	unsigned long __vstart;
	unsigned long __vl;
	unsigned long __vtype;
	unsigned char __v[512];
} mcontext_t;
typedef struct ucontext {
	void *uc_link;
	sigset_t uc_sigmask;
	stack_t uc_stack;
	mcontext_t uc_mcontext;
} ucontext_t;

#endif /* _TSOS_ABI_H */
