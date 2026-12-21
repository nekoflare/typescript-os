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
#define O_NONBLOCK 4
#define O_APPEND 8
#define O_SYNC 128
#define O_NOFOLLOW 0x100
#define O_CREAT 0x200
#define O_TRUNC 0x400
#define O_EXCL 0x800
#define O_NOCTTY 0x8000
#define O_DIRECTORY 0x20000
#define O_CLOEXEC 0x100000
#define O_DSYNC 0x1000000
#define O_RSYNC 0x1000000
#define O_CLOFORK 0x8000000
#define O_TTY_INIT 0

#define FD_CLOEXEC 1
#define FD_CLOFORK 2

#define F_DUPFD 0
#define F_GETFD 1
#define F_SETFD 2
#define F_GETFL 3
#define F_SETFL 4
#define F_GETOWN 5
#define F_SETOWN 6
#define F_GETLK 7
#define F_SETLK 8
#define F_SETLKW 9
#define F_DUPFD_CLOEXEC 10
#define F_DUPFD_CLOFORK 11
#define F_OFD_GETLK 12
#define F_OFD_SETLK 13
#define F_OFD_SETLKW 14

#define F_RDLCK 1
#define F_UNLCK 2
#define F_WRLCK 3

#define AT_FDCWD (-100)
#define AT_SYMLINK_NOFOLLOW 0x100
#define AT_REMOVEDIR 0x200
#define AT_EACCESS 0x200
#define AT_SYMLINK_FOLLOW 0x400

#define F_OK 0
#define X_OK 1
#define W_OK 2
#define R_OK 4

#define SEEK_SET 0
#define SEEK_CUR 1
#define SEEK_END 2
#define SEEK_DATA 3
#define SEEK_HOLE 4

#define PROT_NONE 0
#define PROT_READ 1
#define PROT_WRITE 2
#define PROT_EXEC 4

#define MAP_SHARED 1
#define MAP_PRIVATE 2
#define MAP_FIXED 16
#define MAP_ANONYMOUS 0x1000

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
#define SIGFPE 8
#define SIGKILL 9
#define SIGBUS 10
#define SIGSEGV 11
#define SIGSYS 12
#define SIGPIPE 13
#define SIGALRM 14
#define SIGTERM 15
#define SIGURG 16
#define SIGSTOP 17
#define SIGTSTP 18
#define SIGCONT 19
#define SIGCHLD 20
#define SIGTTIN 21
#define SIGTTOU 22
#define SIGPOLL 23
#define SIGXCPU 24
#define SIGXFSZ 25
#define SIGVTALRM 26
#define SIGPROF 27
#define SIGWINCH 28
#define SIGUSR1 30
#define SIGUSR2 31
#define SIGCANCEL 32
#define SIGSETXID 33
#define SIGRTMIN 34
#define SIGRTMAX 64

#define SA_ONSTACK 1
#define SA_RESTART 2
#define SA_RESETHAND 4
#define SA_NOCLDSTOP 8
#define SA_NODEFER 16
#define SA_NOCLDWAIT 32
#define SA_SIGINFO 64

#define SIG_BLOCK 1
#define SIG_UNBLOCK 2
#define SIG_SETMASK 3

#define SS_ONSTACK 1
#define SS_DISABLE 4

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
#define POLL_IN 1
#define POLL_OUT 2
#define POLL_MSG 3
#define POLL_ERR 4
#define POLL_PRI 5
#define POLL_HUP 6

#define SIGEV_NONE 0
#define SIGEV_SIGNAL 1
#define SIGEV_THREAD 2

#define WNOHANG 1
#define WUNTRACED 2
#define WSTOPPED 2
#define WCONTINUED 4
#define WNOWAIT 8
#define WEXITED 16

#define P_ALL 0
#define P_PID 1
#define P_PGID 2

#define PRIO_PROCESS 0
#define PRIO_PGRP 1
#define PRIO_USER 2

#define RLIMIT_CPU 0
#define RLIMIT_FSIZE 1
#define RLIMIT_DATA 2
#define RLIMIT_STACK 3
#define RLIMIT_CORE 4
#define RLIMIT_RSS 5
#define RLIMIT_MEMLOCK 6
#define RLIMIT_NPROC 7
#define RLIMIT_NOFILE 8
#define RLIMIT_AS 10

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
#define AF_INET6 24
#define SOCK_STREAM 1
#define SOCK_DGRAM 2
#define SOCK_RAW 3
#define SOCK_SEQPACKET 5
#define SHUT_RD 0
#define SHUT_WR 1
#define SHUT_RDWR 2
#define SCM_RIGHTS 1

#define SOCK_CLOEXEC 0x10000000
#define SOCK_NONBLOCK 0x20000000
#define SOCK_CLOFORK 0x40000000

#define MSG_OOB 1
#define MSG_PEEK 2
#define MSG_DONTROUTE 4
#define MSG_EOR 8
#define MSG_TRUNC 16
#define MSG_CTRUNC 32
#define MSG_WAITALL 64
#define MSG_DONTWAIT 128
#define MSG_NOSIGNAL 0x400
#define MSG_CMSG_CLOEXEC 0x800
#define MSG_CMSG_CLOFORK 0x1000

#define SOL_SOCKET 0xffff

#define SO_DEBUG 1
#define SO_ACCEPTCONN 2
#define SO_REUSEADDR 4
#define SO_KEEPALIVE 8
#define SO_DONTROUTE 16
#define SO_BROADCAST 32
#define SO_LINGER 128
#define SO_OOBINLINE 0x100
#define SO_REUSEPORT 0x200
#define SO_SNDBUF 0x1001
#define SO_RCVBUF 0x1002
#define SO_SNDLOWAT 0x1003
#define SO_RCVLOWAT 0x1004
#define SO_SNDTIMEO 0x1005
#define SO_RCVTIMEO 0x1006
#define SO_ERROR 0x1007
#define SO_TYPE 0x1008
#define SO_PROTOCOL 0x1016
#define SO_DOMAIN 0x1019

#define IPPROTO_IP 0
#define IPPROTO_ICMP 1
#define IPPROTO_TCP 6
#define IPPROTO_UDP 17
#define IPPROTO_IPV6 41
#define IPPROTO_RAW 255

#define IP_TOS 3
#define IP_TTL 4
#define IP_MULTICAST_IF 9
#define IP_MULTICAST_TTL 10
#define IP_MULTICAST_LOOP 11
#define IP_ADD_MEMBERSHIP 12
#define IP_DROP_MEMBERSHIP 13

#define IPV6_UNICAST_HOPS 4
#define IPV6_MULTICAST_IF 9
#define IPV6_MULTICAST_HOPS 10
#define IPV6_MULTICAST_LOOP 11
#define IPV6_JOIN_GROUP 12
#define IPV6_LEAVE_GROUP 13
#define IPV6_V6ONLY 27

#define TCP_NODELAY 1
#define TCP_KEEPIDLE 0x100
#define TCP_KEEPINTVL 0x200
#define TCP_KEEPCNT 0x400

#define NCCS 20

#define VEOF 0
#define VEOL 1
#define VEOL2 2
#define VERASE 3
#define VWERASE 4
#define VKILL 5
#define VREPRINT 6
#define VINTR 8
#define VQUIT 9
#define VSUSP 10
#define VSTART 12
#define VSTOP 13
#define VLNEXT 14
#define VDISCARD 15
#define VMIN 16
#define VTIME 17

#define IGNBRK 1
#define BRKINT 2
#define IGNPAR 4
#define PARMRK 8
#define INPCK 16
#define ISTRIP 32
#define INLCR 64
#define IGNCR 128
#define ICRNL 0x100
#define IXON 0x200
#define IXOFF 0x400
#define IXANY 0x800
#define IMAXBEL 0x2000
#define IUTF8 0x4000

#define OPOST 1
#define ONLCR 2
#define OCRNL 16
#define ONOCR 32
#define ONLRET 64
#define NLDLY 0x300
#define NL0 0
#define NL1 0x100
#define TABDLY 0xc04
#define TAB0 0
#define TAB1 0x400
#define TAB2 0x800
#define TAB3 4
#define CRDLY 0x3000
#define CR0 0
#define CR1 0x1000
#define CR2 0x2000
#define CR3 0x3000
#define FFDLY 0x4000
#define FF0 0
#define FF1 0x4000
#define BSDLY 0x8000
#define BS0 0
#define BS1 0x8000
#define VTDLY 0x10000
#define VT0 0
#define VT1 0x10000
#define OFILL 0x40000
#define OFDEL 0x80000

#define CSIZE 0x300
#define CS5 0
#define CS6 0x100
#define CS7 0x200
#define CS8 0x300
#define CSTOPB 0x400
#define CREAD 0x800
#define PARENB 0x1000
#define PARODD 0x2000
#define HUPCL 0x4000
#define CLOCAL 0x8000
#define CRTSCTS 0x30000

#define ECHOKE 1
#define ECHOE 2
#define ECHOK 4
#define ECHO 8
#define ECHONL 16
#define ECHOCTL 64
#define ISIG 128
#define ICANON 0x100
#define IEXTEN 0x400
#define TOSTOP 0x400000
#define NOFLSH 0x80000000

#define TCSANOW 0
#define TCSADRAIN 1
#define TCSAFLUSH 2
#define TCIFLUSH 1
#define TCOFLUSH 2
#define TCIOFLUSH 3
#define TCOOFF 1
#define TCOON 2
#define TCIOFF 3
#define TCION 4

#define TIOCM_LE 1
#define TIOCM_DTR 2
#define TIOCM_RTS 4
#define TIOCM_ST 8
#define TIOCM_SR 16
#define TIOCM_CTS 32
#define TIOCM_CAR 64
#define TIOCM_CD 64
#define TIOCM_RNG 128
#define TIOCM_RI 128
#define TIOCM_DSR 0x100

#define MNT_RDONLY 1
#define MNT_NOSUID 8
#define MNT_NODEV 16

#define I386_GET_LDT 0
#define I386_SET_LDT 1
#define AMD64_GET_FSBASE 128
#define AMD64_SET_FSBASE 129
#define AMD64_GET_GSBASE 130
#define AMD64_SET_GSBASE 131

#define GUCODE32_SEL 7
#define GUCODE_SEL 9
#define GUDATA_SEL 10

#define IOC_VOID 0x20000000UL
#define IOC_OUT 0x40000000UL
#define IOC_IN 0x80000000UL

#define TIOCGSID 0x40047463UL
#define TIOCSCTTY 0x20007461UL
#define TIOCSWINSZ 0x80087467UL
#define TIOCGWINSZ 0x40087468UL
#define TIOCNOTTY 0x20007471UL
#define TIOCOUTQ 0x40047473UL
#define TIOCSPGRP 0x80047476UL
#define TIOCGPGRP 0x40047477UL
#define TIOCMGET 0x4004746aUL
#define TIOCMBIC 0x8004746bUL
#define TIOCMBIS 0x8004746cUL
#define TIOCMSET 0x8004746dUL
#define TIOCCDTR 0x20007478UL
#define TIOCSDTR 0x20007479UL
#define TIOCCBRK 0x2000747aUL
#define TIOCSBRK 0x2000747bUL
#define FIOCLEX 0x20006601UL
#define FIONCLEX 0x20006602UL
#define FIONBIO 0x8004667eUL
#define FIONREAD 0x4004667fUL
#define SIOCATMARK 0x40047307UL

#define DIOCGSECTORSIZE 0x40046480UL
#define DIOCGMEDIASIZE 0x40086481UL
#define DIOCGFLUSH 0x20006487UL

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
	off_t l_start;
	off_t l_len;
	pid_t l_pid;
	short l_type;
	short l_whence;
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
	cc_t c_cc[20];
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
struct mount_args {
	void *fspec;
	void *options;
};
struct i386_ldt_args {
	unsigned int start;
	unsigned int num;
	void *descs;
};
typedef struct stack {
	void *ss_sp;
	size_t ss_size;
	int ss_flags;
} stack_t;
#if defined __x86_64__
typedef struct mcontext {
	unsigned long __gregs[16];
	unsigned long __pc;
	unsigned long __flags;
	void *__fpregs;
	unsigned long __fpsize;
	unsigned long __trapno;
	unsigned long __err;
	unsigned long __cs;
	unsigned long __ss;
	unsigned long __ds;
	unsigned long __es;
	unsigned long __fs;
	unsigned long __gs;
	unsigned long __fsbase;
	unsigned long __gsbase;
} mcontext_t;
#elif defined __aarch64__
typedef struct mcontext {
	unsigned long __gregs[31];
	unsigned long __sp;
	unsigned long __pc;
	unsigned long __pstate;
	unsigned long __fpregs[64];
	unsigned long __fpcr;
	unsigned long __fpsr;
} mcontext_t;
#endif
typedef struct ucontext {
	struct ucontext *uc_link;
	sigset_t uc_sigmask;
	stack_t uc_stack;
	mcontext_t uc_mcontext;
} ucontext_t;

#endif /* _TSOS_ABI_H */
