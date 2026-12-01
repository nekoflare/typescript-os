// The interface between POSIX programs and the kernel: the calls, the
// constants and the structures, for both sides. What C sees of it (mlibc's
// <abi-bits/*.h> and the call numbers: ports/abi/) is made from this file by
// tools/abi.mjs; ports/ABI.md says in words what isn't here.
//
// It's POSIX.1-2024's interface: what a program is given is what POSIX's
// functions need, and little else (what there's no POSIX for is marked so, and
// is the BSDs' where they have something for it). Numbers are our own where
// POSIX and Unix leave them open.

// ------------------------------------------------------------ calls

/**
 * The calls, by number (a7). Arguments are in a0 to a5; the result comes back
 * in a0 and an error number, or 0, in a1. Every other register is kept.
 *
 * - A (dirfd, path) names a file as POSIX's *at() functions do, and the file
 *   dirfd itself where the path is a null pointer.
 * - Times, and how long to wait, are signed 64-bit nanoseconds in a register;
 *   negative waits have no end.
 * - Signal sets are 64 bits in a register, signal n being bit n - 1.
 */
export const CALL = {
  // Processes and threads.
  exit: 1, // (status)
  fork: 2, // () -> pid
  exec: 3, // (dirfd, path, argv, envp)
  wait: 4, // (idtype, id, siginfo_t *, options, struct rusage *)
  get_pid: 5,
  get_ppid: 6,
  get_pgid: 7, // (pid) -> pgid
  set_pgid: 8, // (pid, pgid)
  get_sid: 9, // (pid) -> sid
  set_sid: 10, // () -> sid
  thread_create: 11, // (entry, argument, stack pointer, thread pointer) -> thread
  thread_exit: 12,
  thread_self: 13, // () -> thread
  yield: 14,
  atomic_wait: 15, // (int *, expected, how long): as JavaScript's Atomics.wait
  atomic_notify: 16, // (int *, count) -> woken
  get_id: 17, // (which: ID) -> id
  set_ids: 18, // (which: 0 user, 1 group; real, effective, saved; -1: as it is)
  get_groups: 19, // (n, gid_t *) -> how many there are
  set_groups: 20, // (n, gid_t *); not POSIX's
  get_priority: 21, // (which, who) -> nice value
  set_priority: 22, // (which, who, nice value)
  get_rlimit: 23, // (resource, struct rlimit *)
  set_rlimit: 24,
  get_rusage: 25, // (who, struct rusage *)
  umask: 26, // (mode) -> the old one

  // Memory.
  mmap: 32, // (address, length, protection, flags, fd, offset) -> address
  munmap: 33, // (address, length)
  mprotect: 34, // (address, length, protection)
  msync: 35, // (address, length, flags)
  shm_open: 36, // (name, flags, mode) -> fd
  shm_unlink: 37, // (name)

  // Time.
  clock_get: 40, // (clock) -> time
  clock_set: 41, // (clock, time)
  clock_resolution: 42, // (clock) -> time
  sleep: 43, // (clock, flags, time, remaining *)
  timer_create: 44, // (clock, struct timer_notify *) -> timer
  timer_delete: 45, // (timer)
  timer_set: 46, // (timer, flags, value, interval, old[2]): old: value, interval
  timer_get: 47, // (timer, now[2])
  timer_overrun: 48, // (timer) -> count
  alarm: 49, // (value, interval, old[2]): what sends SIGALRM; a negative value changes nothing

  // Signals.
  kill: 52, // (pid, signal)
  thread_kill: 53, // (thread, signal)
  sigqueue: 54, // (pid, signal, value)
  sigaction: 55, // (signal, const struct sigaction *, struct sigaction *)
  sigmask: 56, // (how, set) -> the old one; how 0 changes nothing
  sigpending: 57, // () -> set
  sigsuspend: 58, // (set)
  sigwait: 59, // (set, siginfo_t *, how long) -> signal
  sigaltstack: 60, // (const stack_t *, stack_t *)
  signal_entry: 61, // (address): where handlers are entered, see ABI.md
  signal_return: 62, // (ucontext_t *): goes on from there

  // Files.
  open: 64, // (dirfd, path, flags, mode) -> fd
  close: 65,
  read: 66, // (fd, buffer, n) -> n
  write: 67,
  pread: 68, // (fd, buffer, n, offset) -> n
  pwrite: 69,
  readv: 70, // (fd, struct iovec *, n) -> n
  writev: 71,
  preadv: 72, // (fd, struct iovec *, n, offset) -> n
  pwritev: 73,
  seek: 74, // (fd, offset, whence) -> offset
  truncate: 75, // (dirfd, path, length)
  allocate: 76, // (fd, offset, length)
  stat: 77, // (dirfd, path, struct stat *, flags)
  access: 78, // (dirfd, path, mode, flags)
  chmod: 79, // (dirfd, path, mode, flags)
  chown: 80, // (dirfd, path, uid, gid, flags)
  utimens: 81, // (dirfd, path, access time, modification time, flags): TIME_NOW, TIME_OMIT
  link: 82, // (dirfd, path, dirfd, path, flags)
  unlink: 83, // (dirfd, path, flags)
  rename: 84, // (dirfd, path, dirfd, path)
  symlink: 85, // (target, dirfd, path)
  readlink: 86, // (dirfd, path, buffer, n) -> length
  mkdir: 87, // (dirfd, path, mode)
  mknod: 88, // (dirfd, path, mode): a FIFO, or a regular file
  getdents: 89, // (fd, buffer, n) -> n
  statvfs: 90, // (dirfd, path, struct statvfs *)
  sync: 91, // (fd; -1: everything)
  dup: 92, // (fd, from, flags) -> fd
  dup2: 93, // (fd, fd, flags)
  fcntl: 94, // (fd, command, argument)
  pipe: 95, // (int[2], flags)
  poll: 96, // (struct pollfd *, n, how long, const sigset_t *) -> n
  chdir: 97, // (dirfd, path)
  getcwd: 98, // (buffer, n) -> length
  available: 99, // (fd) -> bytes that can be read; not POSIX's
  ioctl: 100, // (fd, request, argument) -> whatever it says; not POSIX's
  mount: 101, // (type, path, flags, struct mount_args *); the BSDs'
  unmount: 102, // (path, flags); the BSDs'

  // Terminals.
  tcgetattr: 104, // (fd, struct termios *)
  tcsetattr: 105, // (fd, when, const struct termios *)
  tcflow: 106, // (fd, action)
  tcflush: 107, // (fd, queue)
  tcdrain: 108, // (fd)
  tcgetpgrp: 109, // (fd) -> pgid
  tcsetpgrp: 110, // (fd, pgid)
  tcgetsid: 111, // (fd) -> sid
  tcgetwinsize: 112, // (fd, struct winsize *)
  tcsetwinsize: 113,
  ttyname: 114, // (fd, buffer, n) -> length
  posix_openpt: 115, // (flags) -> fd
  ptsname: 116, // (fd, buffer, n) -> length
  unlockpt: 117, // (fd)
  tcsetctty: 118, // (fd): it's the session's terminal; -1: it has none. Not POSIX's

  // Sockets.
  socket: 120, // (domain, type, protocol) -> fd
  socketpair: 121, // (domain, type, protocol, int[2])
  bind: 122, // (fd, address, length)
  listen: 123, // (fd, backlog)
  accept: 124, // (fd, address, length *, flags) -> fd
  connect: 125, // (fd, address, length)
  getsockname: 126, // (fd, address, length *)
  getpeername: 127,
  sendto: 128, // (fd, buffer, n, flags, address, length) -> n
  recvfrom: 129, // (fd, buffer, n, flags, address, length *) -> n
  sendmsg: 130, // (fd, struct msghdr *, flags) -> n
  recvmsg: 131,
  getsockopt: 132, // (fd, level, option, buffer, length *)
  setsockopt: 133, // (fd, level, option, buffer, length)
  shutdown: 134, // (fd, how)
  sockatmark: 135, // (fd) -> 0 or 1
  interfaces: 136, // (struct tsos_interface *, n) -> how many there are; not POSIX's

  // The system.
  getentropy: 140, // (buffer, n)
  uname: 141, // (struct utsname *)
  sethostname: 142, // (name, length); not POSIX's
  system: 143, // (struct tsos_system *); not POSIX's
  power: 144, // (POWER); not POSIX's
} as const;

// ------------------------------------------------------------ constants

/**
 * Errors. Those Unix has had from the start (1 to 34) have its numbers, the
 * rest is POSIX's list, in order, and at its end what networking programs
 * know besides.
 */
export const ERRNO = {
  EPERM: 1, ENOENT: 2, ESRCH: 3, EINTR: 4, EIO: 5, ENXIO: 6, E2BIG: 7, ENOEXEC: 8, EBADF: 9, ECHILD: 10, EAGAIN: 11, ENOMEM: 12, EACCES: 13, EFAULT: 14, ENOTBLK: 15, EBUSY: 16,
  EEXIST: 17, EXDEV: 18, ENODEV: 19, ENOTDIR: 20, EISDIR: 21, EINVAL: 22, ENFILE: 23, EMFILE: 24, ENOTTY: 25, ETXTBSY: 26, EFBIG: 27, ENOSPC: 28, ESPIPE: 29, EROFS: 30,
  EMLINK: 31, EPIPE: 32, EDOM: 33, ERANGE: 34,
  EADDRINUSE: 35, EADDRNOTAVAIL: 36, EAFNOSUPPORT: 37, EALREADY: 38, EBADMSG: 39, ECANCELED: 40, ECONNABORTED: 41, ECONNREFUSED: 42, ECONNRESET: 43, EDEADLK: 44,
  EDESTADDRREQ: 45, EDQUOT: 46, EHOSTUNREACH: 47, EIDRM: 48, EILSEQ: 49, EINPROGRESS: 50, EISCONN: 51, ELOOP: 52, EMSGSIZE: 53, EMULTIHOP: 54, ENAMETOOLONG: 55, ENETDOWN: 56,
  ENETRESET: 57, ENETUNREACH: 58, ENOBUFS: 59, ENOLCK: 60, ENOLINK: 61, ENOMSG: 62, ENOPROTOOPT: 63, ENOSYS: 64, ENOTCONN: 65, ENOTEMPTY: 66, ENOTRECOVERABLE: 67, ENOTSOCK: 68,
  ENOTSUP: 69, EOPNOTSUPP: 70, EOVERFLOW: 71, EOWNERDEAD: 72, EPROTO: 73, EPROTONOSUPPORT: 74, EPROTOTYPE: 75, ESOCKTNOSUPPORT: 76, ESTALE: 77, ETIMEDOUT: 78,
  EHOSTDOWN: 79, EPFNOSUPPORT: 80, EREMOTE: 81, ESHUTDOWN: 82, ETOOMANYREFS: 83, EUSERS: 84, ENODATA: 85, ENOSTR: 86, ENOSR: 87, ETIME: 88,
} as const;

export const OPEN = {
  O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_EXEC: 3, O_SEARCH: 3, O_ACCMODE: 3,
  O_CREAT: 0x10, O_EXCL: 0x20, O_NOCTTY: 0x40, O_TRUNC: 0x80, O_APPEND: 0x100, O_NONBLOCK: 0x200, O_DSYNC: 0x400, O_RSYNC: 0x400, O_SYNC: 0xc00,
  O_DIRECTORY: 0x1000, O_NOFOLLOW: 0x2000, O_CLOEXEC: 0x4000, O_CLOFORK: 0x8000, O_TTY_INIT: 0,
} as const;
export const FD = { FD_CLOEXEC: 1, FD_CLOFORK: 2 } as const;
export const FCNTL = {
  F_DUPFD: 1, F_DUPFD_CLOEXEC: 2, F_DUPFD_CLOFORK: 3, F_GETFD: 4, F_SETFD: 5, F_GETFL: 6, F_SETFL: 7, F_GETLK: 8, F_SETLK: 9, F_SETLKW: 10,
  F_OFD_GETLK: 11, F_OFD_SETLK: 12, F_OFD_SETLKW: 13, F_GETOWN: 14, F_SETOWN: 15,
} as const;
export const LOCK = { F_RDLCK: 1, F_WRLCK: 2, F_UNLCK: 3 } as const;
export const AT = { AT_FDCWD: -2, AT_EACCESS: 1, AT_SYMLINK_NOFOLLOW: 2, AT_SYMLINK_FOLLOW: 4, AT_REMOVEDIR: 8 } as const;
export const ACCESS = { F_OK: 0, X_OK: 1, W_OK: 2, R_OK: 4 } as const;
export const SEEK = { SEEK_SET: 0, SEEK_CUR: 1, SEEK_END: 2, SEEK_HOLE: 3, SEEK_DATA: 4 } as const;
/** For utimens. */
export const TIME_NOW = -1;
export const TIME_OMIT = -2;

export const MODE = {
  S_IFMT: 0o170000, S_IFIFO: 0o010000, S_IFCHR: 0o020000, S_IFDIR: 0o040000, S_IFBLK: 0o060000, S_IFREG: 0o100000, S_IFLNK: 0o120000, S_IFSOCK: 0o140000,
  S_ISUID: 0o4000, S_ISGID: 0o2000, S_ISVTX: 0o1000,
  S_IRWXU: 0o700, S_IRUSR: 0o400, S_IWUSR: 0o200, S_IXUSR: 0o100, S_IRWXG: 0o070, S_IRGRP: 0o040, S_IWGRP: 0o020, S_IXGRP: 0o010, S_IRWXO: 0o007, S_IROTH: 0o004, S_IWOTH: 0o002, S_IXOTH: 0o001,
} as const;
export const ST = { ST_RDONLY: 1, ST_NOSUID: 2 } as const;

export const PROT = { PROT_NONE: 0, PROT_READ: 1, PROT_WRITE: 2, PROT_EXEC: 4 } as const;
export const MAP = { MAP_SHARED: 1, MAP_PRIVATE: 2, MAP_FIXED: 4, MAP_ANONYMOUS: 8 } as const;
export const MS = { MS_ASYNC: 1, MS_SYNC: 2, MS_INVALIDATE: 4 } as const;

export const POLL = { POLLIN: 1, POLLPRI: 2, POLLOUT: 4, POLLERR: 8, POLLHUP: 16, POLLNVAL: 32, POLLRDNORM: 64, POLLRDBAND: 128, POLLWRNORM: 4, POLLWRBAND: 256 } as const;

/** The first fifteen are Unix's. */
export const SIGNAL = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGBUS: 10, SIGFPE: 8, SIGKILL: 9, SIGSEGV: 11, SIGSYS: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15,
  SIGUSR1: 16, SIGUSR2: 17, SIGCHLD: 18, SIGCONT: 19, SIGSTOP: 20, SIGTSTP: 21, SIGTTIN: 22, SIGTTOU: 23, SIGURG: 24, SIGXCPU: 25, SIGXFSZ: 26, SIGVTALRM: 27, SIGPROF: 28,
  SIGWINCH: 29, SIGIO: 30,
  /** The libc's: pthread_cancel's, and timers' that run a function. */
  SIGCANCEL: 32, SIGTIMER: 33,
  SIGRTMIN: 34, SIGRTMAX: 64,
} as const;
export const SA = { SA_NOCLDSTOP: 1, SA_NOCLDWAIT: 2, SA_SIGINFO: 4, SA_ONSTACK: 8, SA_RESTART: 16, SA_NODEFER: 32, SA_RESETHAND: 64 } as const;
export const SIG_HOW = { SIG_BLOCK: 1, SIG_UNBLOCK: 2, SIG_SETMASK: 3 } as const;
export const SS = { SS_ONSTACK: 1, SS_DISABLE: 2 } as const;
/** si_code, for any signal (SI_TKILL, thread_kill's, isn't POSIX's)... */
export const SI = { SI_USER: 0, SI_QUEUE: -1, SI_TIMER: -2, SI_MESGQ: -3, SI_ASYNCIO: -4, SI_TKILL: -5 } as const;
/** ...and for the ones that have their own. */
export const SI_CODES = {
  ILL_ILLOPC: 1, ILL_ILLOPN: 2, ILL_ILLADR: 3, ILL_ILLTRP: 4, ILL_PRVOPC: 5, ILL_PRVREG: 6, ILL_COPROC: 7, ILL_BADSTK: 8,
  FPE_INTDIV: 1, FPE_INTOVF: 2, FPE_FLTDIV: 3, FPE_FLTOVF: 4, FPE_FLTUND: 5, FPE_FLTRES: 6, FPE_FLTINV: 7, FPE_FLTSUB: 8,
  SEGV_MAPERR: 1, SEGV_ACCERR: 2, BUS_ADRALN: 1, BUS_ADRERR: 2, BUS_OBJERR: 3, TRAP_BRKPT: 1, TRAP_TRACE: 2,
  CLD_EXITED: 1, CLD_KILLED: 2, CLD_DUMPED: 3, CLD_TRAPPED: 4, CLD_STOPPED: 5, CLD_CONTINUED: 6,
} as const;
export const SIGEV = { SIGEV_SIGNAL: 0, SIGEV_NONE: 1, SIGEV_THREAD: 2 } as const;

export const WAIT = { WNOHANG: 1, WUNTRACED: 2, WSTOPPED: 2, WEXITED: 4, WCONTINUED: 8, WNOWAIT: 16 } as const;
export const ID_TYPE = { P_ALL: 0, P_PID: 1, P_PGID: 2 } as const;
/** For get_id. */
export const ID = { ruid: 0, euid: 1, suid: 2, rgid: 3, egid: 4, sgid: 5 } as const;
export const PRIO = { PRIO_PROCESS: 0, PRIO_PGRP: 1, PRIO_USER: 2 } as const;
export const RLIMIT = { RLIMIT_CORE: 0, RLIMIT_CPU: 1, RLIMIT_DATA: 2, RLIMIT_FSIZE: 3, RLIMIT_NOFILE: 4, RLIMIT_STACK: 5, RLIMIT_AS: 6, RLIMIT_NPROC: 7, RLIMIT_RSS: 8, RLIMIT_MEMLOCK: 9 } as const;
export const RUSAGE = { RUSAGE_SELF: 0, RUSAGE_CHILDREN: -1 } as const;

export const CLOCK = { CLOCK_REALTIME: 0, CLOCK_MONOTONIC: 1, CLOCK_PROCESS_CPUTIME_ID: 2, CLOCK_THREAD_CPUTIME_ID: 3 } as const;
export const TIMER_ABSTIME = 1;

export const SOCKET = {
  AF_UNSPEC: 0, AF_UNIX: 1, AF_INET: 2, AF_INET6: 3,
  SOCK_STREAM: 1, SOCK_DGRAM: 2, SOCK_RAW: 3, SOCK_SEQPACKET: 4,
  SHUT_RD: 0, SHUT_WR: 1, SHUT_RDWR: 2, SCM_RIGHTS: 1,
} as const;
/** In a socket's type, and accept's flags: they're open's. */
export const SOCK_FLAGS = { SOCK_NONBLOCK: OPEN.O_NONBLOCK, SOCK_CLOEXEC: OPEN.O_CLOEXEC, SOCK_CLOFORK: OPEN.O_CLOFORK } as const;
/** MSG_DONTWAIT isn't POSIX's. */
export const MSG = {
  MSG_OOB: 1, MSG_PEEK: 2, MSG_DONTROUTE: 4, MSG_CTRUNC: 8, MSG_TRUNC: 16, MSG_EOR: 32, MSG_WAITALL: 64, MSG_NOSIGNAL: 128, MSG_CMSG_CLOEXEC: 256, MSG_CMSG_CLOFORK: 512, MSG_DONTWAIT: 1024,
} as const;
export const SOL_SOCKET = 0xffff;
/** SO_REUSEPORT isn't POSIX's. */
export const SO = {
  SO_ACCEPTCONN: 1, SO_BROADCAST: 2, SO_DEBUG: 3, SO_DOMAIN: 4, SO_DONTROUTE: 5, SO_ERROR: 6, SO_KEEPALIVE: 7, SO_LINGER: 8, SO_OOBINLINE: 9, SO_PROTOCOL: 10, SO_RCVBUF: 11, SO_RCVLOWAT: 12,
  SO_RCVTIMEO: 13, SO_REUSEADDR: 14, SO_SNDBUF: 15, SO_SNDLOWAT: 16, SO_SNDTIMEO: 17, SO_TYPE: 18, SO_REUSEPORT: 19,
} as const;
export const IPPROTO = { IPPROTO_IP: 0, IPPROTO_ICMP: 1, IPPROTO_TCP: 6, IPPROTO_UDP: 17, IPPROTO_IPV6: 41, IPPROTO_RAW: 255 } as const;
/** (The multicast ones are refused.) */
export const IP = { IP_TOS: 1, IP_TTL: 2, IP_MULTICAST_IF: 3, IP_MULTICAST_TTL: 4, IP_MULTICAST_LOOP: 5, IP_ADD_MEMBERSHIP: 6, IP_DROP_MEMBERSHIP: 7 } as const;
export const IPV6 = { IPV6_UNICAST_HOPS: 1, IPV6_MULTICAST_IF: 2, IPV6_MULTICAST_HOPS: 3, IPV6_MULTICAST_LOOP: 4, IPV6_JOIN_GROUP: 5, IPV6_LEAVE_GROUP: 6, IPV6_V6ONLY: 7 } as const;
export const TCP = { TCP_NODELAY: 1, TCP_KEEPIDLE: 2, TCP_KEEPINTVL: 3, TCP_KEEPCNT: 4 } as const;
/** An interface's flags. */
export const IFF = { IFF_UP: 1, IFF_BROADCAST: 2, IFF_LOOPBACK: 4, IFF_POINTOPOINT: 8, IFF_RUNNING: 16, IFF_MULTICAST: 32 } as const;

export const NCCS = 16;
export const CC = { VINTR: 0, VQUIT: 1, VERASE: 2, VKILL: 3, VEOF: 4, VEOL: 5, VEOL2: 6, VSTART: 7, VSTOP: 8, VSUSP: 9, VMIN: 10, VTIME: 11, VREPRINT: 12, VWERASE: 13, VLNEXT: 14, VDISCARD: 15 } as const;
export const IFLAG = { BRKINT: 1, ICRNL: 2, IGNBRK: 4, IGNCR: 8, IGNPAR: 16, INLCR: 32, INPCK: 64, ISTRIP: 128, IXANY: 256, IXOFF: 512, IXON: 1024, PARMRK: 2048, IMAXBEL: 4096, IUTF8: 8192 } as const;
export const OFLAG = {
  OPOST: 1, ONLCR: 2, OCRNL: 4, ONOCR: 8, ONLRET: 16, OFILL: 32, OFDEL: 64, NLDLY: 0x100, NL0: 0, NL1: 0x100, CRDLY: 0x600, CR0: 0, CR1: 0x200, CR2: 0x400, CR3: 0x600,
  TABDLY: 0x1800, TAB0: 0, TAB1: 0x800, TAB2: 0x1000, TAB3: 0x1800, BSDLY: 0x2000, BS0: 0, BS1: 0x2000, VTDLY: 0x4000, VT0: 0, VT1: 0x4000, FFDLY: 0x8000, FF0: 0, FF1: 0x8000,
} as const;
export const CFLAG = { CSIZE: 3, CS5: 0, CS6: 1, CS7: 2, CS8: 3, CSTOPB: 4, CREAD: 8, PARENB: 16, PARODD: 32, HUPCL: 64, CLOCAL: 128, CRTSCTS: 256 } as const;
export const LFLAG = { ECHO: 1, ECHOE: 2, ECHOK: 4, ECHONL: 8, ICANON: 16, IEXTEN: 32, ISIG: 64, NOFLSH: 128, TOSTOP: 256, ECHOCTL: 512, ECHOKE: 1024 } as const;
export const TC = { TCSANOW: 0, TCSADRAIN: 1, TCSAFLUSH: 2, TCIFLUSH: 0, TCOFLUSH: 1, TCIOFLUSH: 2, TCOOFF: 0, TCOON: 1, TCIOFF: 2, TCION: 3 } as const;
/** A speed is its number. */
export const BAUD = [0, 50, 75, 110, 134, 150, 200, 300, 600, 1200, 1800, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600] as const;

export const POWER = { off: 0, restart: 1 } as const;

/**
 * What's asked of a device with ioctl is as the BSDs number it: which way the
 * argument goes, how big it is, a letter and a number.
 */
export const IOC = { IOC_VOID: 0x20000000, IOC_OUT: 0x40000000, IOC_IN: 0x80000000 } as const;
export const IOCPARM_MASK = 0x1fff;
const request = (way: number, group: string, n: number, size: number): number => (way | (size << 16) | (group.charCodeAt(0) << 8) | n) >>> 0;
export const io = (group: string, n: number): number => request(IOC.IOC_VOID, group, n, 0);
export const ior = (group: string, n: number, size: number): number => request(IOC.IOC_OUT, group, n, size);
export const iow = (group: string, n: number, size: number): number => request(IOC.IOC_IN, group, n, size);
export const iowr = (group: string, n: number, size: number): number => request(IOC.IOC_IN | IOC.IOC_OUT, group, n, size);
/** Of disks (FreeBSD's <sys/disk.h>): the size of a sector, how many bytes there are, and what it keeps in a cache written. */
export const DISK = { DIOCGSECTORSIZE: ior("d", 128, 4), DIOCGMEDIASIZE: ior("d", 129, 8), DIOCGFLUSH: io("d", 135) } as const;

/** How a filesystem is mounted. */
export const MNT = { MNT_RDONLY: 1, MNT_NOSUID: 8, MNT_NODEV: 16 } as const;

// ------------------------------------------------------------ structures

/** How C's types are kept: so many bytes, as what. */
const TYPES = {
  char: [1, "u"], "unsigned char": [1, "u"], short: [2, "i"], "unsigned short": [2, "u"], int: [4, "i"], "unsigned int": [4, "u"], long: [8, "i"], "unsigned long": [8, "u"],
  "void *": [8, "u"], size_t: [8, "u"], dev_t: [8, "u"], ino_t: [8, "u"], mode_t: [4, "u"], nlink_t: [4, "u"], uid_t: [4, "u"], gid_t: [4, "u"], pid_t: [4, "i"], off_t: [8, "i"],
  blksize_t: [8, "i"], blkcnt_t: [8, "i"], fsblkcnt_t: [8, "u"], fsfilcnt_t: [8, "u"], socklen_t: [4, "u"], rlim_t: [8, "u"], tcflag_t: [4, "u"], speed_t: [4, "u"], cc_t: [1, "u"],
  sa_family_t: [2, "u"],
  /** 64 signals: a bigint. */
  sigset_t: [8, "set"],
  /** Milliseconds. */
  "struct timespec": [16, "ns"],
  "struct timeval": [16, "us"],
  /** A pointer, or an int: a number. */
  "union sigval": [8, "u"],
  stack_t: [24, "raw"],
  mcontext_t: [1056, "raw"],
} as const;
export type CType = keyof typeof TYPES;
type Field = CType | `${CType}[${number}]`;
type Value = number | bigint | string | Uint8Array;

/** A C structure: its fields' types by name, laid out as C does. */
export class Layout<F extends Record<string, Field>> {
  readonly size: number;
  readonly fields: { name: string; type: CType; count: number; offset: number; size: number }[] = [];
  private readonly byName = new Map<string, { type: CType; count: number; offset: number; size: number }>();
  constructor(
    /** What C calls it. */
    readonly cName: string,
    def: F,
  ) {
    let at = 0;
    let align = 1;
    for (const [name, t] of Object.entries(def)) {
      const bracket = t.indexOf("[");
      const type = (bracket < 0 ? t : t.slice(0, bracket)) as CType;
      const count = bracket < 0 ? 0 : Number(t.slice(bracket + 1, -1));
      const size = TYPES[type][0];
      const a = Math.min(size, 8);
      at = Math.ceil(at / a) * a;
      align = Math.max(align, a);
      const f = { name, type, count, offset: at, size };
      this.fields.push(f);
      this.byName.set(name, f);
      at += size * Math.max(1, count);
    }
    this.size = Math.ceil(at / align) * align;
  }
  offset(name: keyof F & string): number {
    return this.byName.get(name)!.offset;
  }
  /** Its bytes: the fields given, zeros elsewhere. */
  encode(values: Partial<Record<keyof F & string, Value>>): Uint8Array {
    const b = new Uint8Array(this.size);
    const d = new DataView(b.buffer);
    for (const name of Object.keys(values)) {
      const f = this.byName.get(name)!;
      put(b, d, f.offset, f.type, f.size * Math.max(1, f.count), values[name as keyof F & string] as Value);
    }
    return b;
  }
  /** A number field of what's in memory. */
  get(b: Uint8Array, name: keyof F & string): number {
    const f = this.byName.get(name)!;
    const d = new DataView(b.buffer, b.byteOffset);
    const signed = TYPES[f.type][1] === "i";
    switch (f.size) {
      case 1:
        return b[f.offset];
      case 2:
        return signed ? d.getInt16(f.offset, true) : d.getUint16(f.offset, true);
      case 4:
        return signed ? d.getInt32(f.offset, true) : d.getUint32(f.offset, true);
      default:
        return (signed ? d.getInt32(f.offset + 4, true) : d.getUint32(f.offset + 4, true)) * 4294967296 + d.getUint32(f.offset, true);
    }
  }
  /** The bytes of one, of an array, or of a nested structure. */
  bytes(b: Uint8Array, name: keyof F & string): Uint8Array {
    const f = this.byName.get(name)!;
    return b.subarray(f.offset, f.offset + f.size * Math.max(1, f.count));
  }
  /** All 64 bits of a field. */
  set(b: Uint8Array, name: keyof F & string): bigint {
    const f = this.byName.get(name)!;
    let v = 0n;
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[f.offset + i]);
    return v;
  }
}
function put(b: Uint8Array, d: DataView, at: number, type: CType, room: number, v: Value): void {
  if (typeof v === "string") {
    for (let i = 0; i < v.length && i < room; i++) b[at + i] = v.charCodeAt(i);
    return;
  }
  if (typeof v === "bigint") {
    for (let i = 0; i < 8; i++) b[at + i] = Number((v >> BigInt(8 * i)) & 255n);
    return;
  }
  if (typeof v !== "number") return b.set(v.subarray(0, room), at);
  const word = (o: number, x: number): void => {
    const hi = Math.floor(x / 4294967296);
    d.setUint32(o, x - hi * 4294967296, true);
    d.setUint32(o + 4, hi >>> 0, true);
  };
  const [size, kind] = TYPES[type];
  if (kind === "ns" || kind === "us") {
    const s = Math.floor(v / 1000);
    word(at, s);
    word(at + 8, kind === "ns" ? Math.min(999999999, Math.round((v - s * 1000) * 1e6)) : Math.floor((v - s * 1000) * 1000));
  } else if (size === 1) b[at] = v;
  else if (size === 2) d.setUint16(at, v & 0xffff, true);
  else if (size === 4) d.setUint32(at, v >>> 0, true);
  // (What has no end, a limit's, is all ones.)
  else if (v === Infinity) word(at, -1);
  else word(at, v);
}

export const STAT = new Layout("struct stat", {
  st_dev: "dev_t", st_ino: "ino_t", st_mode: "mode_t", st_nlink: "nlink_t", st_uid: "uid_t", st_gid: "gid_t", st_rdev: "dev_t", st_size: "off_t",
  st_atim: "struct timespec", st_mtim: "struct timespec", st_ctim: "struct timespec", st_blksize: "blksize_t", st_blocks: "blkcnt_t",
});
export const STATVFS = new Layout("struct statvfs", {
  f_bsize: "unsigned long", f_frsize: "unsigned long", f_blocks: "fsblkcnt_t", f_bfree: "fsblkcnt_t", f_bavail: "fsblkcnt_t", f_files: "fsfilcnt_t", f_ffree: "fsfilcnt_t",
  f_favail: "fsfilcnt_t", f_fsid: "unsigned long", f_flag: "unsigned long", f_namemax: "unsigned long", f_basetype: "char[16]",
});
export const FLOCK = new Layout("struct flock", { l_type: "short", l_whence: "short", l_pid: "pid_t", l_start: "off_t", l_len: "off_t" });
/** (What follows is the name, up to a NUL.) */
export const DIRENT = { d_ino: 0, d_off: 8, d_reclen: 16, d_type: 18, d_name: 19 };
export const POLLFD = new Layout("struct pollfd", { fd: "int", events: "short", revents: "short" });
export const IOVEC = new Layout("struct iovec", { iov_base: "void *", iov_len: "size_t" });

export const RUSAGE_STRUCT = new Layout("struct rusage", {
  ru_utime: "struct timeval", ru_stime: "struct timeval", ru_maxrss: "long", ru_ixrss: "long", ru_idrss: "long", ru_isrss: "long", ru_minflt: "long", ru_majflt: "long", ru_nswap: "long",
  ru_inblock: "long", ru_oublock: "long", ru_msgsnd: "long", ru_msgrcv: "long", ru_nsignals: "long", ru_nvcsw: "long", ru_nivcsw: "long",
});
export const RLIMIT_STRUCT = new Layout("struct rlimit", { rlim_cur: "rlim_t", rlim_max: "rlim_t" });

export const SIGINFO = new Layout("siginfo_t", {
  si_signo: "int", si_code: "int", si_errno: "int", si_pid: "pid_t", si_uid: "uid_t", si_status: "int", si_addr: "void *", si_value: "union sigval", si_band: "long",
});
/** (sa_handler and sa_sigaction are one.) */
export const SIGACTION = new Layout("struct sigaction", { sa_handler: "void *", sa_mask: "sigset_t", sa_flags: "int" });
export const STACK = new Layout("stack_t", { ss_sp: "void *", ss_size: "size_t", ss_flags: "int" });
/** What a thread was doing: x0's place is the program counter's. */
export const MCONTEXT = new Layout("mcontext_t", {
  __gregs: "unsigned long[32]", __fpregs: "unsigned long[32]", __fcsr: "unsigned int", __vcsr: "unsigned int", __vstart: "unsigned long", __vl: "unsigned long", __vtype: "unsigned long",
  __v: "unsigned char[512]",
});
export const UCONTEXT = new Layout("ucontext_t", { uc_link: "void *", uc_sigmask: "sigset_t", uc_stack: "stack_t", uc_mcontext: "mcontext_t" });
/** For timer_create: a signal to the process, or (thread not 0) to a thread. */
export const TIMER_NOTIFY = new Layout("struct timer_notify", { notify: "int", signo: "int", thread: "pid_t", value: "union sigval" });

export const TERMIOS = new Layout("struct termios", {
  c_iflag: "tcflag_t", c_oflag: "tcflag_t", c_cflag: "tcflag_t", c_lflag: "tcflag_t", c_cc: "cc_t[16]", c_ispeed: "speed_t", c_ospeed: "speed_t",
});
export const WINSIZE = new Layout("struct winsize", { ws_row: "unsigned short", ws_col: "unsigned short", ws_xpixel: "unsigned short", ws_ypixel: "unsigned short" });

export const MSGHDR = new Layout("struct msghdr", {
  msg_name: "void *", msg_namelen: "socklen_t", msg_iovlen: "int", msg_iov: "void *", msg_control: "void *", msg_controllen: "socklen_t", msg_flags: "int",
});
/** (The data follows at the next multiple of 8.) */
export const CMSGHDR = new Layout("struct cmsghdr", { cmsg_len: "socklen_t", cmsg_level: "int", cmsg_type: "int" });
export const LINGER = new Layout("struct linger", { l_onoff: "int", l_linger: "int" });
/** Addresses are in the host's byte order. */
export const INTERFACE = new Layout("struct tsos_interface", {
  name: "char[16]", index: "unsigned int", flags: "unsigned int", mtu: "unsigned int", address: "unsigned int", prefix: "unsigned int", gateway: "unsigned int", mac: "unsigned char[8]",
  rx_bytes: "unsigned long", rx_packets: "unsigned long", tx_bytes: "unsigned long", tx_packets: "unsigned long",
});

/** What mount()'s data is: the device, or what it's to be called (NULL: the type), and the type's own options, as "name=value,name" (NULL: none). */
export const MOUNT_ARGS = new Layout("struct mount_args", { fspec: "void *", options: "void *" });

export const UTSNAME = new Layout("struct utsname", { sysname: "char[65]", nodename: "char[256]", release: "char[65]", version: "char[65]", machine: "char[65]" });
export const SYSTEM = new Layout("struct tsos_system", { memory: "unsigned long", memory_free: "unsigned long", processes: "unsigned int", runnable: "unsigned int", cpus: "unsigned int" });
