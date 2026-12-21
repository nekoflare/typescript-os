// The interface between POSIX programs and the kernel: the calls, the
// constants and the structures, for both sides. What C sees of it (glibc's
// <bits/*.h> and the call numbers: ports/abi/) is made from this file by
// tools/abi.mjs; ports/ABI.md says in words what isn't here.
//
// It's POSIX.1-2024's interface: what a program is given is what POSIX's
// functions need, and little else (what there's no POSIX for is marked so, and
// is the BSDs' where they have something for it). Numbers that every Unix has
// are those, others are the BSDs' where they agree on one (and glibc's own
// where its headers have it in them); the rest is our own. All architectures
// have the same, but for what a thread was doing (MCONTEXT).

// ------------------------------------------------------------ calls

/**
 * The calls, by number. Where that, arguments, the result and the error's number
 * (0 if there's none) are, ABI.md says. What fails gives -1, but for FAILS.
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
  thread_create: 11, // (entry, argument, stack pointer, thread pointer, int *): its number is there (not null) before the thread runs
  thread_exit: 12, // (int *): once it's gone, 0 is there (not null), and who waits for it is told
  thread_self: 13, // () -> thread
  yield: 14,
  atomic_wait: 15, // (int *, expected, clock, flags: TIMER_ABSTIME, time): as JavaScript's Atomics.wait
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
  thread_pointer: 27, // (address): x86-64's; elsewhere it's a register programs set
  thread_robust: 28, // (struct tsos_robust_list *): what robust mutexes it has, for when it ends
  sysarch: 29, // (SYSARCH, void *): x86-64's segments; the BSDs'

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
  thread_kill: 53, // (pid, thread, signal): of another process too, as kill allows; the BSDs' thr_kill2
  sigqueue: 54, // (pid, signal, value, si_code)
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
  getcwd: 98, // (buffer, n) -> buffer
  ioctl: 99, // (fd, request, argument) -> whatever it says; not POSIX's
  mount: 100, // (type, path, flags, struct mount_args *); the BSDs'
  unmount: 101, // (path, flags); the BSDs'
  chroot: 102, // (dirfd, path): where its paths' "/" is from now on, for root; the BSDs'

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
  ttyname: 114, // (fd, buffer, n)
  posix_openpt: 115, // (flags) -> fd
  ptsname: 116, // (fd, buffer, n)
  unlockpt: 117, // (fd)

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
  getpeereid: 137, // (fd, uid_t *, gid_t *): of a connected UNIX stream; the BSDs'
  interface_addresses: 138, // (struct tsos_interface_address *, n) -> how many there are: IPv6's

  // The system.
  getentropy: 140, // (buffer, n)
  uname: 141, // (struct utsname *)
  sethostname: 142, // (name, length); not POSIX's
  system: 143, // (struct tsos_system *); not POSIX's
  power: 144, // (POWER); not POSIX's
} as const;

/**
 * The calls that give something else than -1 when they fail, as POSIX's functions do: a null
 * pointer (getcwd), or the error's number (pthread_create, clock_nanosleep, pthread_kill,
 * posix_fallocate, ttyname_r, ptsname_r).
 */
export const FAILS: { readonly [N in keyof typeof CALL]?: "null" | "error" } = {
  getcwd: "null",
  thread_create: "error",
  sleep: "error",
  thread_kill: "error",
  allocate: "error",
  ttyname: "error",
  ptsname: "error",
};

// ------------------------------------------------------------ constants

/**
 * Errors. Those Unix has had from the start (1 to 34) have its numbers, the
 * rest is POSIX's list, in order, and at its end what networking programs
 * know besides.
 */
export const ERRNO = {
  EPERM: 1,
  ENOENT: 2,
  ESRCH: 3,
  EINTR: 4,
  EIO: 5,
  ENXIO: 6,
  E2BIG: 7,
  ENOEXEC: 8,
  EBADF: 9,
  ECHILD: 10,
  EAGAIN: 11,
  ENOMEM: 12,
  EACCES: 13,
  EFAULT: 14,
  ENOTBLK: 15,
  EBUSY: 16,
  EEXIST: 17,
  EXDEV: 18,
  ENODEV: 19,
  ENOTDIR: 20,
  EISDIR: 21,
  EINVAL: 22,
  ENFILE: 23,
  EMFILE: 24,
  ENOTTY: 25,
  ETXTBSY: 26,
  EFBIG: 27,
  ENOSPC: 28,
  ESPIPE: 29,
  EROFS: 30,
  EMLINK: 31,
  EPIPE: 32,
  EDOM: 33,
  ERANGE: 34,
  EADDRINUSE: 35,
  EADDRNOTAVAIL: 36,
  EAFNOSUPPORT: 37,
  EALREADY: 38,
  EBADMSG: 39,
  ECANCELED: 40,
  ECONNABORTED: 41,
  ECONNREFUSED: 42,
  ECONNRESET: 43,
  EDEADLK: 44,
  EDESTADDRREQ: 45,
  EDQUOT: 46,
  EHOSTUNREACH: 47,
  EIDRM: 48,
  EILSEQ: 49,
  EINPROGRESS: 50,
  EISCONN: 51,
  ELOOP: 52,
  EMSGSIZE: 53,
  EMULTIHOP: 54,
  ENAMETOOLONG: 55,
  ENETDOWN: 56,
  ENETRESET: 57,
  ENETUNREACH: 58,
  ENOBUFS: 59,
  ENOLCK: 60,
  ENOLINK: 61,
  ENOMSG: 62,
  ENOPROTOOPT: 63,
  ENOSYS: 64,
  ENOTCONN: 65,
  ENOTEMPTY: 66,
  ENOTRECOVERABLE: 67,
  ENOTSOCK: 68,
  ENOTSUP: 69,
  EOPNOTSUPP: 70,
  EOVERFLOW: 71,
  EOWNERDEAD: 72,
  EPROTO: 73,
  EPROTONOSUPPORT: 74,
  EPROTOTYPE: 75,
  ESOCKTNOSUPPORT: 76,
  ESTALE: 77,
  ETIMEDOUT: 78,
  EHOSTDOWN: 79,
  EPFNOSUPPORT: 80,
  EREMOTE: 81,
  ESHUTDOWN: 82,
  ETOOMANYREFS: 83,
  EUSERS: 84,
  ENODATA: 85,
  ENOSTR: 86,
  ENOSR: 87,
  ETIME: 88,
} as const;

export const OPEN = {
  O_RDONLY: 0,
  O_WRONLY: 1,
  O_RDWR: 2,
  O_EXEC: 3,
  O_SEARCH: 3,
  O_ACCMODE: 3,
  O_NONBLOCK: 4,
  O_APPEND: 8,
  O_SYNC: 0x80,
  O_NOFOLLOW: 0x100,
  O_CREAT: 0x200,
  O_TRUNC: 0x400,
  O_EXCL: 0x800,
  O_NOCTTY: 0x8000,
  O_DIRECTORY: 0x20000,
  O_CLOEXEC: 0x100000,
  O_DSYNC: 0x1000000,
  O_RSYNC: 0x1000000,
  O_CLOFORK: 0x8000000,
  O_TTY_INIT: 0,
} as const;
export const FD = { FD_CLOEXEC: 1, FD_CLOFORK: 2 } as const;
export const FCNTL = {
  F_DUPFD: 0,
  F_GETFD: 1,
  F_SETFD: 2,
  F_GETFL: 3,
  F_SETFL: 4,
  F_GETOWN: 5,
  F_SETOWN: 6,
  F_GETLK: 7,
  F_SETLK: 8,
  F_SETLKW: 9,
  F_DUPFD_CLOEXEC: 10,
  F_DUPFD_CLOFORK: 11,
  F_OFD_GETLK: 12,
  F_OFD_SETLK: 13,
  F_OFD_SETLKW: 14,
} as const;
export const LOCK = { F_RDLCK: 1, F_UNLCK: 2, F_WRLCK: 3 } as const;
export const AT = {
  AT_FDCWD: -100,
  AT_SYMLINK_NOFOLLOW: 0x100,
  AT_REMOVEDIR: 0x200,
  AT_EACCESS: 0x200,
  AT_SYMLINK_FOLLOW: 0x400,
} as const;
export const ACCESS = { F_OK: 0, X_OK: 1, W_OK: 2, R_OK: 4 } as const;
export const SEEK = {
  SEEK_SET: 0,
  SEEK_CUR: 1,
  SEEK_END: 2,
  SEEK_DATA: 3,
  SEEK_HOLE: 4,
} as const;
/** For utimens. */
export const TIME_NOW = -1;
export const TIME_OMIT = -2;

export const MODE = {
  S_IFMT: 0o170000,
  S_IFIFO: 0o010000,
  S_IFCHR: 0o020000,
  S_IFDIR: 0o040000,
  S_IFBLK: 0o060000,
  S_IFREG: 0o100000,
  S_IFLNK: 0o120000,
  S_IFSOCK: 0o140000,
  S_ISUID: 0o4000,
  S_ISGID: 0o2000,
  S_ISVTX: 0o1000,
  S_IRWXU: 0o700,
  S_IRUSR: 0o400,
  S_IWUSR: 0o200,
  S_IXUSR: 0o100,
  S_IRWXG: 0o070,
  S_IRGRP: 0o040,
  S_IWGRP: 0o020,
  S_IXGRP: 0o010,
  S_IRWXO: 0o007,
  S_IROTH: 0o004,
  S_IWOTH: 0o002,
  S_IXOTH: 0o001,
} as const;
export const ST = { ST_RDONLY: 1, ST_NOSUID: 2 } as const;

export const PROT = {
  PROT_NONE: 0,
  PROT_READ: 1,
  PROT_WRITE: 2,
  PROT_EXEC: 4,
} as const;
export const MAP = {
  MAP_SHARED: 1,
  MAP_PRIVATE: 2,
  MAP_FIXED: 0x10,
  MAP_ANONYMOUS: 0x1000,
} as const;
export const MS = { MS_ASYNC: 1, MS_SYNC: 2, MS_INVALIDATE: 4 } as const;

export const POLL = {
  POLLIN: 1,
  POLLPRI: 2,
  POLLOUT: 4,
  POLLERR: 8,
  POLLHUP: 16,
  POLLNVAL: 32,
  POLLRDNORM: 64,
  POLLRDBAND: 128,
  POLLWRNORM: 4,
  POLLWRBAND: 256,
} as const;

export const SIGNAL = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGBUS: 10,
  SIGSEGV: 11,
  SIGSYS: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
  SIGURG: 16,
  SIGSTOP: 17,
  SIGTSTP: 18,
  SIGCONT: 19,
  SIGCHLD: 20,
  SIGTTIN: 21,
  SIGTTOU: 22,
  SIGPOLL: 23,
  SIGXCPU: 24,
  SIGXFSZ: 25,
  SIGVTALRM: 26,
  SIGPROF: 27,
  SIGWINCH: 28,
  SIGUSR1: 30,
  SIGUSR2: 31,
  /** The libc's: pthread_cancel's and timers' that run a function, and setuid's and the like for all threads. */
  SIGCANCEL: 32,
  SIGSETXID: 33,
  SIGRTMIN: 34,
  SIGRTMAX: 64,
} as const;
export const SA = {
  SA_ONSTACK: 1,
  SA_RESTART: 2,
  SA_RESETHAND: 4,
  SA_NOCLDSTOP: 8,
  SA_NODEFER: 0x10,
  SA_NOCLDWAIT: 0x20,
  SA_SIGINFO: 0x40,
} as const;
export const SIG_HOW = {
  SIG_BLOCK: 1,
  SIG_UNBLOCK: 2,
  SIG_SETMASK: 3,
} as const;
export const SS = { SS_ONSTACK: 1, SS_DISABLE: 4 } as const;
/** si_code, for any signal (SI_TKILL, thread_kill's, isn't POSIX's)... */
export const SI = {
  SI_USER: 0,
  SI_QUEUE: -1,
  SI_TIMER: -2,
  SI_MESGQ: -3,
  SI_ASYNCIO: -4,
  SI_TKILL: -5,
} as const;
/** ...and for the ones that have their own. */
export const SI_CODES = {
  ILL_ILLOPC: 1,
  ILL_ILLOPN: 2,
  ILL_ILLADR: 3,
  ILL_ILLTRP: 4,
  ILL_PRVOPC: 5,
  ILL_PRVREG: 6,
  ILL_COPROC: 7,
  ILL_BADSTK: 8,
  FPE_INTDIV: 1,
  FPE_INTOVF: 2,
  FPE_FLTDIV: 3,
  FPE_FLTOVF: 4,
  FPE_FLTUND: 5,
  FPE_FLTRES: 6,
  FPE_FLTINV: 7,
  FPE_FLTSUB: 8,
  SEGV_MAPERR: 1,
  SEGV_ACCERR: 2,
  BUS_ADRALN: 1,
  BUS_ADRERR: 2,
  BUS_OBJERR: 3,
  TRAP_BRKPT: 1,
  TRAP_TRACE: 2,
  CLD_EXITED: 1,
  CLD_KILLED: 2,
  CLD_DUMPED: 3,
  CLD_TRAPPED: 4,
  CLD_STOPPED: 5,
  CLD_CONTINUED: 6,
  POLL_IN: 1,
  POLL_OUT: 2,
  POLL_MSG: 3,
  POLL_ERR: 4,
  POLL_PRI: 5,
  POLL_HUP: 6,
} as const;
export const SIGEV = {
  SIGEV_NONE: 0,
  SIGEV_SIGNAL: 1,
  SIGEV_THREAD: 2,
} as const;

export const WAIT = {
  WNOHANG: 1,
  WUNTRACED: 2,
  WSTOPPED: 2,
  WCONTINUED: 4,
  WNOWAIT: 8,
  WEXITED: 16,
} as const;
export const ID_TYPE = { P_ALL: 0, P_PID: 1, P_PGID: 2 } as const;
/** For get_id. */
export const ID = {
  ruid: 0,
  euid: 1,
  suid: 2,
  rgid: 3,
  egid: 4,
  sgid: 5,
} as const;
export const PRIO = { PRIO_PROCESS: 0, PRIO_PGRP: 1, PRIO_USER: 2 } as const;
export const RLIMIT = {
  RLIMIT_CPU: 0,
  RLIMIT_FSIZE: 1,
  RLIMIT_DATA: 2,
  RLIMIT_STACK: 3,
  RLIMIT_CORE: 4,
  RLIMIT_RSS: 5,
  RLIMIT_MEMLOCK: 6,
  RLIMIT_NPROC: 7,
  RLIMIT_NOFILE: 8,
  RLIMIT_AS: 10,
} as const;
export const RUSAGE = { RUSAGE_SELF: 0, RUSAGE_CHILDREN: -1 } as const;

export const CLOCK = {
  CLOCK_REALTIME: 0,
  CLOCK_MONOTONIC: 1,
  CLOCK_PROCESS_CPUTIME_ID: 2,
  CLOCK_THREAD_CPUTIME_ID: 3,
} as const;
export const TIMER_ABSTIME = 1;

export const SOCKET = {
  AF_UNSPEC: 0,
  AF_UNIX: 1,
  AF_INET: 2,
  AF_INET6: 24,
  SOCK_STREAM: 1,
  SOCK_DGRAM: 2,
  SOCK_RAW: 3,
  SOCK_SEQPACKET: 5,
  SHUT_RD: 0,
  SHUT_WR: 1,
  SHUT_RDWR: 2,
  SCM_RIGHTS: 1,
} as const;
/** In a socket's type, and accept's flags. */
export const SOCK_FLAGS = {
  SOCK_CLOEXEC: 0x10000000,
  SOCK_NONBLOCK: 0x20000000,
  SOCK_CLOFORK: 0x40000000,
} as const;
/** MSG_DONTWAIT isn't POSIX's. */
export const MSG = {
  MSG_OOB: 1,
  MSG_PEEK: 2,
  MSG_DONTROUTE: 4,
  MSG_EOR: 8,
  MSG_TRUNC: 0x10,
  MSG_CTRUNC: 0x20,
  MSG_WAITALL: 0x40,
  MSG_DONTWAIT: 0x80,
  MSG_NOSIGNAL: 0x400,
  MSG_CMSG_CLOEXEC: 0x800,
  MSG_CMSG_CLOFORK: 0x1000,
} as const;
export const SOL_SOCKET = 0xffff;
/** SO_REUSEPORT isn't POSIX's. */
export const SO = {
  SO_DEBUG: 1,
  SO_ACCEPTCONN: 2,
  SO_REUSEADDR: 4,
  SO_KEEPALIVE: 8,
  SO_DONTROUTE: 0x10,
  SO_BROADCAST: 0x20,
  SO_LINGER: 0x80,
  SO_OOBINLINE: 0x100,
  SO_REUSEPORT: 0x200,
  SO_SNDBUF: 0x1001,
  SO_RCVBUF: 0x1002,
  SO_SNDLOWAT: 0x1003,
  SO_RCVLOWAT: 0x1004,
  SO_SNDTIMEO: 0x1005,
  SO_RCVTIMEO: 0x1006,
  SO_ERROR: 0x1007,
  SO_TYPE: 0x1008,
  SO_PROTOCOL: 0x1016,
  SO_DOMAIN: 0x1019,
} as const;
export const IPPROTO = {
  IPPROTO_IP: 0,
  IPPROTO_ICMP: 1,
  IPPROTO_TCP: 6,
  IPPROTO_UDP: 17,
  IPPROTO_IPV6: 41,
  IPPROTO_RAW: 255,
} as const;
/** (The multicast ones are refused.) */
export const IP = {
  IP_TOS: 3,
  IP_TTL: 4,
  IP_MULTICAST_IF: 9,
  IP_MULTICAST_TTL: 10,
  IP_MULTICAST_LOOP: 11,
  IP_ADD_MEMBERSHIP: 12,
  IP_DROP_MEMBERSHIP: 13,
} as const;
export const IPV6 = {
  IPV6_UNICAST_HOPS: 4,
  IPV6_MULTICAST_IF: 9,
  IPV6_MULTICAST_HOPS: 10,
  IPV6_MULTICAST_LOOP: 11,
  IPV6_JOIN_GROUP: 12,
  IPV6_LEAVE_GROUP: 13,
  IPV6_V6ONLY: 27,
} as const;
/** RFC 3542's, which the libc has functions for (and which are refused, too, but for IPV6_TCLASS). */
export const IPV6_MORE = {
  IPV6_RECVPKTINFO: 36,
  IPV6_RECVHOPLIMIT: 37,
  IPV6_RECVRTHDR: 38,
  IPV6_RECVHOPOPTS: 39,
  IPV6_RECVDSTOPTS: 40,
  IPV6_PKTINFO: 46,
  IPV6_HOPLIMIT: 47,
  IPV6_NEXTHOP: 48,
  IPV6_HOPOPTS: 49,
  IPV6_DSTOPTS: 50,
  IPV6_RTHDR: 51,
  IPV6_RECVTCLASS: 57,
  IPV6_TCLASS: 61,
  IPV6_DONTFRAG: 62,
  IPV6_RTHDR_TYPE_0: 0,
  IPV6_RTHDR_LOOSE: 0,
  IPV6_RTHDR_STRICT: 1,
} as const;
export const TCP = {
  TCP_NODELAY: 1,
  TCP_KEEPIDLE: 0x100,
  TCP_KEEPINTVL: 0x200,
  TCP_KEEPCNT: 0x400,
} as const;
/** An interface's flags. */
export const IFF = {
  IFF_UP: 1,
  IFF_BROADCAST: 2,
  IFF_DEBUG: 4,
  IFF_LOOPBACK: 8,
  IFF_POINTOPOINT: 0x10,
  IFF_RUNNING: 0x40,
  IFF_NOARP: 0x80,
  IFF_PROMISC: 0x100,
  IFF_ALLMULTI: 0x200,
  IFF_MULTICAST: 0x8000,
} as const;

export const NCCS = 20;
export const CC = {
  VEOF: 0,
  VEOL: 1,
  VEOL2: 2,
  VERASE: 3,
  VWERASE: 4,
  VKILL: 5,
  VREPRINT: 6,
  VINTR: 8,
  VQUIT: 9,
  VSUSP: 10,
  VSTART: 12,
  VSTOP: 13,
  VLNEXT: 14,
  VDISCARD: 15,
  VMIN: 16,
  VTIME: 17,
} as const;
export const IFLAG = {
  IGNBRK: 1,
  BRKINT: 2,
  IGNPAR: 4,
  PARMRK: 8,
  INPCK: 0x10,
  ISTRIP: 0x20,
  INLCR: 0x40,
  IGNCR: 0x80,
  ICRNL: 0x100,
  IXON: 0x200,
  IXOFF: 0x400,
  IXANY: 0x800,
  IMAXBEL: 0x2000,
  IUTF8: 0x4000,
} as const;
export const OFLAG = {
  OPOST: 1,
  ONLCR: 2,
  OCRNL: 0x10,
  ONOCR: 0x20,
  ONLRET: 0x40,
  NLDLY: 0x300,
  NL0: 0,
  NL1: 0x100,
  TABDLY: 0xc04,
  TAB0: 0,
  TAB1: 0x400,
  TAB2: 0x800,
  TAB3: 4,
  CRDLY: 0x3000,
  CR0: 0,
  CR1: 0x1000,
  CR2: 0x2000,
  CR3: 0x3000,
  FFDLY: 0x4000,
  FF0: 0,
  FF1: 0x4000,
  BSDLY: 0x8000,
  BS0: 0,
  BS1: 0x8000,
  VTDLY: 0x10000,
  VT0: 0,
  VT1: 0x10000,
  OFILL: 0x40000,
  OFDEL: 0x80000,
} as const;
export const CFLAG = {
  CSIZE: 0x300,
  CS5: 0,
  CS6: 0x100,
  CS7: 0x200,
  CS8: 0x300,
  CSTOPB: 0x400,
  CREAD: 0x800,
  PARENB: 0x1000,
  PARODD: 0x2000,
  HUPCL: 0x4000,
  CLOCAL: 0x8000,
  CRTSCTS: 0x30000,
} as const;
export const LFLAG = {
  ECHOKE: 1,
  ECHOE: 2,
  ECHOK: 4,
  ECHO: 8,
  ECHONL: 0x10,
  ECHOCTL: 0x40,
  ISIG: 0x80,
  ICANON: 0x100,
  IEXTEN: 0x400,
  TOSTOP: 0x400000,
  NOFLSH: 0x80000000,
} as const;
export const TC = {
  TCSANOW: 0,
  TCSADRAIN: 1,
  TCSAFLUSH: 2,
  TCIFLUSH: 1,
  TCOFLUSH: 2,
  TCIOFLUSH: 3,
  TCOOFF: 1,
  TCOON: 2,
  TCIOFF: 3,
  TCION: 4,
} as const;
/** A speed is its number. */
export const BAUD = [
  0, 50, 75, 110, 134, 150, 200, 300, 600, 1200, 1800, 2400, 4800, 9600, 19200,
  38400, 57600, 115200, 230400, 460800, 921600,
] as const;

export const POWER = { off: 0, restart: 1 } as const;

/**
 * sysarch's operations, x86-64's (FreeBSD's): an LDT's descriptors (struct
 * i386_ldt_args), and FS's and GS's bases (what the argument points to; FS's
 * is the thread pointer). Setting a base makes the segment register null.
 */
export const SYSARCH = {
  I386_GET_LDT: 0,
  I386_SET_LDT: 1,
  AMD64_GET_FSBASE: 128,
  AMD64_SET_FSBASE: 129,
  AMD64_GET_GSBASE: 130,
  AMD64_SET_GSBASE: 131,
} as const;
/** Descriptors in a process's LDT: all a selector can name. */
export const LDT_ENTRIES = 8192;
/**
 * x86-64's segments for programs, in the GDT, by their index: 32-bit code,
 * 64-bit code, and data, flat (4 GiB), for either. (Index 8 is such data, too.)
 */
export const GDT_SEL = {
  GUCODE32_SEL: 7,
  GUCODE_SEL: 9,
  GUDATA_SEL: 10,
} as const;

/**
 * What's asked of a device with ioctl is as the BSDs number it: which way the
 * argument goes, how big it is, a letter and a number.
 */
export const IOC = {
  IOC_VOID: 0x20000000,
  IOC_OUT: 0x40000000,
  IOC_IN: 0x80000000,
} as const;
export const IOCPARM_MASK = 0x1fff;
const request = (way: number, group: string, n: number, size: number): number =>
  (way | (size << 16) | (group.charCodeAt(0) << 8) | n) >>> 0;
export const io = (group: string, n: number): number =>
  request(IOC.IOC_VOID, group, n, 0);
export const ior = (group: string, n: number, size: number): number =>
  request(IOC.IOC_OUT, group, n, size);
export const iow = (group: string, n: number, size: number): number =>
  request(IOC.IOC_IN, group, n, size);
export const iowr = (group: string, n: number, size: number): number =>
  request(IOC.IOC_IN | IOC.IOC_OUT, group, n, size);
/** Of terminals and the like (the BSDs' <sys/ttycom.h> and <sys/filio.h>), besides POSIX's functions for the same. */
export const TTY = {
  TIOCGSID: ior("t", 99, 4),
  TIOCSCTTY: io("t", 97),
  TIOCSWINSZ: iow("t", 103, 8),
  TIOCGWINSZ: ior("t", 104, 8),
  TIOCNOTTY: io("t", 113),
  TIOCOUTQ: ior("t", 115, 4),
  TIOCSPGRP: iow("t", 118, 4),
  TIOCGPGRP: ior("t", 119, 4),
  TIOCMGET: ior("t", 106, 4),
  TIOCMBIC: iow("t", 107, 4),
  TIOCMBIS: iow("t", 108, 4),
  TIOCMSET: iow("t", 109, 4),
  TIOCCDTR: io("t", 120),
  TIOCSDTR: io("t", 121),
  TIOCCBRK: io("t", 122),
  TIOCSBRK: io("t", 123),
  FIOCLEX: io("f", 1),
  FIONCLEX: io("f", 2),
  FIONBIO: iow("f", 126, 4),
  FIONREAD: ior("f", 127, 4),
  SIOCATMARK: ior("s", 7, 4),
} as const;
/** A terminal's modem lines, as TIOCMGET and TIOCMSET have them (the BSDs'): what goes out (DTR, RTS) and what comes in. */
export const TIOCM = {
  TIOCM_LE: 0x001,
  TIOCM_DTR: 0x002,
  TIOCM_RTS: 0x004,
  TIOCM_ST: 0x008,
  TIOCM_SR: 0x010,
  TIOCM_CTS: 0x020,
  TIOCM_CAR: 0x040,
  TIOCM_CD: 0x040,
  TIOCM_RNG: 0x080,
  TIOCM_RI: 0x080,
  TIOCM_DSR: 0x100,
} as const;
/** Of disks (FreeBSD's <sys/disk.h>): the size of a sector, how many bytes there are, and what it keeps in a cache written. */
export const DISK = {
  DIOCGSECTORSIZE: ior("d", 128, 4),
  DIOCGMEDIASIZE: ior("d", 129, 8),
  DIOCGFLUSH: io("d", 135),
} as const;

/** How a filesystem is mounted. */
export const MNT = { MNT_RDONLY: 1, MNT_NOSUID: 8, MNT_NODEV: 16 } as const;

// ------------------------------------------------------------ structures

/** How C's types are kept: so many bytes, as what. */
const TYPES = {
  char: [1, "u"],
  "unsigned char": [1, "u"],
  short: [2, "i"],
  "unsigned short": [2, "u"],
  int: [4, "i"],
  "unsigned int": [4, "u"],
  long: [8, "i"],
  "unsigned long": [8, "u"],
  "void *": [8, "u"],
  size_t: [8, "u"],
  dev_t: [8, "u"],
  ino_t: [8, "u"],
  mode_t: [4, "u"],
  nlink_t: [4, "u"],
  uid_t: [4, "u"],
  gid_t: [4, "u"],
  pid_t: [4, "i"],
  off_t: [8, "i"],
  blksize_t: [8, "i"],
  blkcnt_t: [8, "i"],
  fsblkcnt_t: [8, "u"],
  fsfilcnt_t: [8, "u"],
  socklen_t: [4, "u"],
  rlim_t: [8, "u"],
  tcflag_t: [4, "u"],
  speed_t: [4, "u"],
  cc_t: [1, "u"],
  sa_family_t: [2, "u"],
  /** 64 signals: a bigint. */
  sigset_t: [8, "set"],
  /** Milliseconds. */
  "struct timespec": [16, "ns"],
  "struct timeval": [16, "us"],
  /** A pointer, or an int: a number. */
  "union sigval": [8, "u"],
  stack_t: [24, "raw"],
} as const;
export type CType = keyof typeof TYPES;
type Field = CType | `${CType}[${number}]`;
type Value = number | bigint | string | Uint8Array;

/** A C structure: its fields' types by name, laid out as C does. */
export class Layout<F extends Record<string, Field>> {
  readonly size: number;
  readonly fields: {
    name: string;
    type: CType;
    count: number;
    offset: number;
    size: number;
  }[] = [];
  private readonly byName = new Map<
    string,
    { type: CType; count: number; offset: number; size: number }
  >();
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
      put(
        b,
        d,
        f.offset,
        f.type,
        f.size * Math.max(1, f.count),
        values[name as keyof F & string] as Value,
      );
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
        return signed
          ? d.getInt16(f.offset, true)
          : d.getUint16(f.offset, true);
      case 4:
        return signed
          ? d.getInt32(f.offset, true)
          : d.getUint32(f.offset, true);
      default:
        return (
          (signed
            ? d.getInt32(f.offset + 4, true)
            : d.getUint32(f.offset + 4, true)) *
            4294967296 +
          d.getUint32(f.offset, true)
        );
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
function put(
  b: Uint8Array,
  d: DataView,
  at: number,
  type: CType,
  room: number,
  v: Value,
): void {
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
    word(
      at + 8,
      kind === "ns"
        ? Math.min(999999999, Math.round((v - s * 1000) * 1e6))
        : Math.floor((v - s * 1000) * 1000),
    );
  } else if (size === 1) b[at] = v;
  else if (size === 2) d.setUint16(at, v & 0xffff, true);
  else if (size === 4) d.setUint32(at, v >>> 0, true);
  // (What has no end, a limit's, is all ones.)
  else if (v === Infinity) word(at, -1);
  else word(at, v);
}

export const STAT = new Layout("struct stat", {
  st_dev: "dev_t",
  st_ino: "ino_t",
  st_mode: "mode_t",
  st_nlink: "nlink_t",
  st_uid: "uid_t",
  st_gid: "gid_t",
  st_rdev: "dev_t",
  st_size: "off_t",
  st_atim: "struct timespec",
  st_mtim: "struct timespec",
  st_ctim: "struct timespec",
  st_blksize: "blksize_t",
  st_blocks: "blkcnt_t",
});
export const STATVFS = new Layout("struct statvfs", {
  f_bsize: "unsigned long",
  f_frsize: "unsigned long",
  f_blocks: "fsblkcnt_t",
  f_bfree: "fsblkcnt_t",
  f_bavail: "fsblkcnt_t",
  f_files: "fsfilcnt_t",
  f_ffree: "fsfilcnt_t",
  f_favail: "fsfilcnt_t",
  f_fsid: "unsigned long",
  f_flag: "unsigned long",
  f_namemax: "unsigned long",
  f_basetype: "char[16]",
});
export const FLOCK = new Layout("struct flock", {
  l_start: "off_t",
  l_len: "off_t",
  l_pid: "pid_t",
  l_type: "short",
  l_whence: "short",
});
/** (What follows is the name, up to a NUL.) */
export const DIRENT = {
  d_ino: 0,
  d_off: 8,
  d_reclen: 16,
  d_type: 18,
  d_name: 19,
};
export const POLLFD = new Layout("struct pollfd", {
  fd: "int",
  events: "short",
  revents: "short",
});
export const IOVEC = new Layout("struct iovec", {
  iov_base: "void *",
  iov_len: "size_t",
});

export const RUSAGE_STRUCT = new Layout("struct rusage", {
  ru_utime: "struct timeval",
  ru_stime: "struct timeval",
  ru_maxrss: "long",
  ru_ixrss: "long",
  ru_idrss: "long",
  ru_isrss: "long",
  ru_minflt: "long",
  ru_majflt: "long",
  ru_nswap: "long",
  ru_inblock: "long",
  ru_oublock: "long",
  ru_msgsnd: "long",
  ru_msgrcv: "long",
  ru_nsignals: "long",
  ru_nvcsw: "long",
  ru_nivcsw: "long",
});
export const RLIMIT_STRUCT = new Layout("struct rlimit", {
  rlim_cur: "rlim_t",
  rlim_max: "rlim_t",
});

export const SIGINFO = new Layout("siginfo_t", {
  si_signo: "int",
  si_code: "int",
  si_errno: "int",
  si_pid: "pid_t",
  si_uid: "uid_t",
  si_status: "int",
  si_addr: "void *",
  si_value: "union sigval",
  si_band: "long",
});
/** (sa_handler and sa_sigaction are one.) */
export const SIGACTION = new Layout("struct sigaction", {
  sa_handler: "void *",
  sa_mask: "sigset_t",
  sa_flags: "int",
});
export const STACK = new Layout("stack_t", {
  ss_sp: "void *",
  ss_size: "size_t",
  ss_flags: "int",
});
/** What a thread was doing: its registers, the program counter and the flags, and the FPU's (x86-64: as XSAVE has them). */
export const MCONTEXT = {
  x86_64: new Layout("mcontext_t", {
    __gregs: "unsigned long[16]",
    __pc: "unsigned long",
    __flags: "unsigned long",
    /** An XSAVE area, in its standard format, and how big it is: the CPU's. */
    __fpregs: "void *",
    __fpsize: "unsigned long",
    /** The exception that raised the signal (its vector; all ones: none), and its error code. */
    __trapno: "unsigned long",
    __err: "unsigned long",
    /** The segment registers, and FS's and GS's bases. */
    __cs: "unsigned long",
    __ss: "unsigned long",
    __ds: "unsigned long",
    __es: "unsigned long",
    __fs: "unsigned long",
    __gs: "unsigned long",
    __fsbase: "unsigned long",
    __gsbase: "unsigned long",
  }),
  aarch64: new Layout("mcontext_t", {
    __gregs: "unsigned long[31]",
    __sp: "unsigned long",
    __pc: "unsigned long",
    __pstate: "unsigned long",
    __fpregs: "unsigned long[64]",
    __fpcr: "unsigned long",
    __fpsr: "unsigned long",
  }),
};
/** (Its mcontext_t follows.) */
export const UCONTEXT = new Layout("ucontext_t", {
  uc_link: "void *",
  uc_sigmask: "sigset_t",
  uc_stack: "stack_t",
});
/** For timer_create: a signal to the process, or (thread not 0) to a thread. */
export const TIMER_NOTIFY = new Layout("struct timer_notify", {
  notify: "int",
  signo: "int",
  thread: "pid_t",
  value: "union sigval",
});

export const TERMIOS = new Layout("struct termios", {
  c_iflag: "tcflag_t",
  c_oflag: "tcflag_t",
  c_cflag: "tcflag_t",
  c_lflag: "tcflag_t",
  c_cc: "cc_t[20]",
  c_ispeed: "speed_t",
  c_ospeed: "speed_t",
});
export const WINSIZE = new Layout("struct winsize", {
  ws_row: "unsigned short",
  ws_col: "unsigned short",
  ws_xpixel: "unsigned short",
  ws_ypixel: "unsigned short",
});

export const MSGHDR = new Layout("struct msghdr", {
  msg_name: "void *",
  msg_namelen: "socklen_t",
  msg_iovlen: "int",
  msg_iov: "void *",
  msg_control: "void *",
  msg_controllen: "socklen_t",
  msg_flags: "int",
});
/** (The data follows at the next multiple of 8.) */
export const CMSGHDR = new Layout("struct cmsghdr", {
  cmsg_len: "socklen_t",
  cmsg_level: "int",
  cmsg_type: "int",
});
export const LINGER = new Layout("struct linger", {
  l_onoff: "int",
  l_linger: "int",
});
/** Addresses are in the host's byte order. */
export const INTERFACE = new Layout("struct tsos_interface", {
  name: "char[16]",
  index: "unsigned int",
  flags: "unsigned int",
  mtu: "unsigned int",
  address: "unsigned int",
  prefix: "unsigned int",
  gateway: "unsigned int",
  mac: "unsigned char[8]",
  rx_bytes: "unsigned long",
  rx_packets: "unsigned long",
  tx_bytes: "unsigned long",
  tx_packets: "unsigned long",
});

/** An IPv6 address of an interface's; its bytes are in the network's order. */
export const INTERFACE_ADDRESS = new Layout("struct tsos_interface_address", {
  index: "unsigned int",
  prefix: "unsigned int",
  scope_id: "unsigned int",
  address: "unsigned char[16]",
});

/**
 * For thread_robust: a list of pointers, each to the next, at whose end is the list itself;
 * `offset` bytes from where one is, there's the mutex's word: its owner, whether anybody
 * waits, and whether its owner ended without giving it back. `pending` is one that's
 * being locked or unlocked. (It's what glibc keeps.)
 */
export const ROBUST_LIST = new Layout("struct tsos_robust_list", {
  list: "void *",
  offset: "long",
  pending: "void *",
});
export const ROBUST = {
  TID: 0x3fffffff,
  OWNER_DIED: 0x40000000,
  WAITERS: 0x80000000,
} as const;

/** For sysarch's I386_GET_LDT and I386_SET_LDT: so many descriptors (struct user_segment_descriptor) from that one on. */
export const I386_LDT_ARGS = new Layout("struct i386_ldt_args", {
  start: "unsigned int",
  num: "unsigned int",
  descs: "void *",
});

/** What mount()'s data is: the device, or what it's to be called (NULL: the type), and the type's own options, as "name=value,name" (NULL: none). */
export const MOUNT_ARGS = new Layout("struct mount_args", {
  fspec: "void *",
  options: "void *",
});

export const UTSNAME = new Layout("struct utsname", {
  sysname: "char[65]",
  nodename: "char[256]",
  release: "char[65]",
  version: "char[65]",
  machine: "char[65]",
});
export const SYSTEM = new Layout("struct tsos_system", {
  memory: "unsigned long",
  memory_free: "unsigned long",
  processes: "unsigned int",
  runnable: "unsigned int",
  cpus: "unsigned int",
});
