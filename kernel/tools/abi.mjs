// Makes the C side of the ABI (ports/abi/) from src/posix/abi.ts: the call
// numbers, and glibc's <bits/*.h>. With --check, says whether what's there is
// what it would make.
//
//   node tools/abi.mjs [--check]
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundled = await build({
  entryPoints: [join(root, "src/posix/abi.ts")],
  bundle: true,
  format: "esm",
  write: false,
});
const abi = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString("base64")}`
);

const files = new Map();
const hex = (n) => (n > 255 ? `0x${n.toString(16)}` : String(n));
const octal = (n) => `0${n.toString(8)}`;
const defines = (o, show = hex) =>
  Object.entries(o)
    .map(([name, n]) => `#define ${name} ${n < 0 ? `(${n})` : show(n)}`)
    .join("\n");
/** The fields of a structure, as C declares them; `swap` for those that aren't plain. */
const fields = (layout, swap = {}) =>
  layout.fields
    .map((f) => {
      if (swap[f.name] !== undefined) return swap[f.name];
      const pointer = f.type.endsWith("*");
      return `\t${f.type}${pointer ? "" : " "}${f.name}${f.count ? `[${f.count}]` : ""};`;
    })
    .filter((l) => l !== "")
    .join("\n");
const struct = (layout, swap) =>
  `${layout.cName} {\n${fields(layout, swap)}\n};`;
const typedef = (layout, tag, swap) =>
  `typedef struct ${tag} {\n${fields(layout, swap)}\n} ${layout.cName};`;

/** One of glibc's <bits/NAME.h>, which is there for `users` to include. */
function header(name, users, body) {
  const guard = `_BITS_${name
    .replace(/^types\//, "TYPES_")
    .replace(/[^a-z0-9]/gi, "_")
    .toUpperCase()}_H`;
  const check =
    users.length === 0
      ? ""
      : `#if ${users.map((u) => `!defined ${u[0]}`).join(" && ")}\n# error "Never include <bits/${name}.h> directly; use <${users[0][1]}> instead."\n#endif\n\n`;
  files.set(
    `bits/${name}.h`,
    `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */\n#ifndef ${guard}\n#define ${guard} 1\n\n${check}${body.trim()}\n\n#endif /* ${guard} */\n`,
  );
}
const extern = (body) => `__BEGIN_DECLS\n\n${body}\n\n__END_DECLS`;
const inc = (...names) => names.map((n) => `#include <${n}>`).join("\n");
/** What programs see only if they ask for more than POSIX. */
const more = (body) => `#ifdef __USE_MISC\n${body}\n#endif`;
const when = (macros, body) =>
  `#if ${macros.map((m) => `defined ${m}`).join(" || ")}\n${body}\n#endif`;
const pick = (o, ...names) => Object.fromEntries(names.map((n) => [n, o[n]]));
const but = (o, ...names) =>
  Object.fromEntries(Object.entries(o).filter(([n]) => !names.includes(n)));
/** Constants as an enumeration, which are macros, too. */
const enumerate = (tag, o) =>
  `enum${tag && ` ${tag}`}\n{\n${Object.entries(o)
    .map(([n, v]) => `  ${n} = ${v < 0 ? v : hex(v)},\n#define ${n} ${n}`)
    .join("\n")}\n};`;

// ------------------------------------------------------------ calls

files.set(
  "tsos/calls.h",
  `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */\n#ifndef _TSOS_CALLS_H\n#define _TSOS_CALLS_H\n\n/* By number; ports/ABI.md has the rest. */\n${Object.entries(
    abi.CALL,
  )
    .map(([n, v]) => `#define TSOS_CALL_${n} ${v}`)
    .join(
      "\n",
    )}\n\n/* For the utimens call. */\n#define TSOS_TIME_NOW (${abi.TIME_NOW})\n#define TSOS_TIME_OMIT (${abi.TIME_OMIT})\n\n/* For the get_id call. */\n${Object.entries(
    abi.ID,
  )
    .map(([n, v]) => `#define TSOS_ID_${n} ${v}`)
    .join("\n")}\n\n/* For the power call. */\n${Object.entries(abi.POWER)
    .map(([n, v]) => `#define TSOS_POWER_${n} ${v}`)
    .join(
      "\n",
    )}\n\n/* The signals that are the libc's. */\n#define TSOS_SIGCANCEL ${abi.SIGNAL.SIGCANCEL}\n#define TSOS_SIGSETXID ${abi.SIGNAL.SIGSETXID}\n\n#ifndef __ASSEMBLER__\n/* For the timer_create call. */\n${struct(abi.TIMER_NOTIFY, { value: "\tlong value;", thread: "\tint thread;" })}\n\n/* For the thread_robust call. */\n${struct(abi.ROBUST_LIST)}\n\n/* For the system call. */\n${struct(abi.SYSTEM)}\n\n/* For the interfaces call. */\n${struct(abi.INTERFACE)}\n\n/* For the interface_addresses call. */\n${struct(abi.INTERFACE_ADDRESS)}\n#endif\n\n#endif /* _TSOS_CALLS_H */\n`,
);

// For the library itself, which goes by these names.
files.set(
  "arch-syscall.h",
  `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */\n#ifndef _ARCH_SYSCALL_H\n#define _ARCH_SYSCALL_H 1\n\n${Object.entries(
    abi.CALL,
  )
    .map(([n, v]) => `#define __NR_${n} ${v}`)
    .join("\n")}\n\n#endif /* _ARCH_SYSCALL_H */\n`,
);

// ------------------------------------------------------------ the rest, by header

/** A structure with glibc's types for its fields; two of them where there's one for large files, too. */
const gnuTypes = {
  dev_t: "__dev_t",
  ino_t: "__ino_t",
  mode_t: "__mode_t",
  nlink_t: "__nlink_t",
  uid_t: "__uid_t",
  gid_t: "__gid_t",
  pid_t: "__pid_t",
  off_t: "__off_t",
  blksize_t: "__blksize_t",
  blkcnt_t: "__blkcnt_t",
  fsblkcnt_t: "__fsblkcnt_t",
  fsfilcnt_t: "__fsfilcnt_t",
  socklen_t: "socklen_t",
  sa_family_t: "sa_family_t",
};
const large = {
  __ino_t: "__ino64_t",
  __off_t: "__off64_t",
  __blkcnt_t: "__blkcnt64_t",
  __fsblkcnt_t: "__fsblkcnt64_t",
  __fsfilcnt_t: "__fsfilcnt64_t",
};
const gnu = (layout, name, swap = {}, map = (t) => t) =>
  `struct ${name}\n{\n${layout.fields
    .map((f) => {
      if (swap[f.name] !== undefined) return swap[f.name];
      const t = map(gnuTypes[f.type] ?? f.type);
      return `  ${t}${t.endsWith("*") ? "" : " "}${f.name}${f.count ? `[${f.count}]` : ""};`;
    })
    .filter((l) => l !== "")
    .join("\n")}\n};`;
const both = (layout, name, swap) =>
  `${gnu(layout, name, swap)}\n\n#ifdef __USE_LARGEFILE64\n${gnu(layout, `${name}64`, swap, (t) => large[t] ?? t)}\n#endif`;

header(
  "errno",
  [["_ERRNO_H", "errno.h"]],
  `${defines(abi.ERRNO)}\n#define EWOULDBLOCK EAGAIN\n${more("# define EDEADLOCK EDEADLK")}`,
);

const tmode = Object.entries(abi.MODE);
header(
  "fcntl",
  [["_FCNTL_H", "fcntl.h"]],
  `${inc("bits/types.h")}

${defines(pick(abi.OPEN, "O_RDONLY", "O_WRONLY", "O_RDWR", "O_ACCMODE"))}

${defines(pick(abi.OPEN, "O_CREAT", "O_EXCL", "O_NOCTTY", "O_TRUNC", "O_APPEND", "O_NONBLOCK", "O_SYNC"))}
${when(["__USE_POSIX199309", "__USE_UNIX98"], defines(pick(abi.OPEN, "O_DSYNC", "O_RSYNC")))}
${when(["__USE_XOPEN2K8"], defines(pick(abi.OPEN, "O_DIRECTORY", "O_NOFOLLOW", "O_CLOEXEC", "O_EXEC", "O_SEARCH", "O_TTY_INIT")))}
${when(["__USE_XOPEN2K24", "__USE_MISC"], defines(pick(abi.OPEN, "O_CLOFORK")))}
${when(["__USE_LARGEFILE64"], "# define O_LARGEFILE 0")}
${more("# define O_NDELAY O_NONBLOCK\n# define O_FSYNC O_SYNC\n# define FAPPEND O_APPEND\n# define FFSYNC O_SYNC\n# define FNONBLOCK O_NONBLOCK\n# define FNDELAY O_NONBLOCK")}

${defines(pick(abi.FCNTL, "F_DUPFD", "F_GETFD", "F_SETFD", "F_GETFL", "F_SETFL", "F_GETLK", "F_SETLK", "F_SETLKW"))}
#define F_GETLK64 F_GETLK
#define F_SETLK64 F_SETLK
#define F_SETLKW64 F_SETLKW
${when(["__USE_UNIX98", "__USE_XOPEN2K8"], defines(pick(abi.FCNTL, "F_GETOWN", "F_SETOWN")))}
${when(["__USE_XOPEN2K8"], defines(pick(abi.FCNTL, "F_DUPFD_CLOEXEC")))}
${when(["__USE_XOPEN2K24", "__USE_MISC"], defines(pick(abi.FCNTL, "F_DUPFD_CLOFORK", "F_OFD_GETLK", "F_OFD_SETLK", "F_OFD_SETLKW")))}

${defines(pick(abi.FD, "FD_CLOEXEC"))}
${when(["__USE_XOPEN2K24", "__USE_MISC"], defines(pick(abi.FD, "FD_CLOFORK")))}

${defines(abi.LOCK)}

${gnu(abi.FLOCK, "flock")}
${when(
  ["__USE_LARGEFILE64"],
  gnu(abi.FLOCK, "flock64", {}, (t) => large[t] ?? t),
)}

${more("/* For flock(). */\n# define LOCK_SH 1\n# define LOCK_EX 2\n# define LOCK_NB 4\n# define LOCK_UN 8")}

${when(["__USE_XOPEN2K"], "# define POSIX_FADV_NORMAL 0\n# define POSIX_FADV_RANDOM 1\n# define POSIX_FADV_SEQUENTIAL 2\n# define POSIX_FADV_WILLNEED 3\n# define POSIX_FADV_DONTNEED 4\n# define POSIX_FADV_NOREUSE 5")}`,
);
header(
  "stat",
  [
    ["_SYS_STAT_H", "sys/stat.h"],
    ["_FCNTL_H", "fcntl.h"],
  ],
  `${inc("bits/types.h", "bits/types/struct_timespec.h")}

#ifdef __USE_XOPEN2K8
# define __ST_TIME(name) struct timespec st_##name##tim;
# define st_atime st_atim.tv_sec
# define st_mtime st_mtim.tv_sec
# define st_ctime st_ctim.tv_sec
#else
# define __ST_TIME(name) __time_t st_##name##time; unsigned long int st_##name##timensec;
#endif

${both(abi.STAT, "stat", { st_atim: "  __ST_TIME (a)", st_mtim: "  __ST_TIME (m)", st_ctim: "  __ST_TIME (c)" })}
#undef __ST_TIME

#define _STATBUF_ST_BLKSIZE
#define _STATBUF_ST_RDEV
#define _STATBUF_ST_NSEC

${tmode
  .filter(([n]) => n.startsWith("S_IF"))
  .map(([n, v]) => `#define __${n} ${octal(v)}`)
  .join("\n")}
${tmode
  .filter(([n]) => /^S_IS(UID|GID|VTX)$/.test(n))
  .map(([n, v]) => `#define __${n} ${octal(v)}`)
  .join("\n")}
#define __S_IREAD ${octal(abi.MODE.S_IRUSR)}
#define __S_IWRITE ${octal(abi.MODE.S_IWUSR)}
#define __S_IEXEC ${octal(abi.MODE.S_IXUSR)}

/* There are no files of these types. */
#define __S_TYPEISMQ(buf) ((buf)->st_mode - (buf)->st_mode)
#define __S_TYPEISSEM(buf) ((buf)->st_mode - (buf)->st_mode)
#define __S_TYPEISSHM(buf) ((buf)->st_mode - (buf)->st_mode)

${when(["__USE_ATFILE"], "/* What's in tv_nsec. */\n# define UTIME_NOW (-1L)\n# define UTIME_OMIT (-2L)")}`,
);
header(
  "statvfs",
  [["_SYS_STATVFS_H", "sys/statvfs.h"]],
  `${inc("bits/types.h")}\n\n${both(abi.STATVFS, "statvfs")}\n\n/* For f_flag. */\n${enumerate("", abi.ST)}`,
);
header(
  "mman",
  [["_SYS_MMAN_H", "sys/mman.h"]],
  `${defines(abi.PROT)}

${defines(abi.MAP)}
${more("# define MAP_FILE 0\n# define MAP_ANON MAP_ANONYMOUS")}
#define MAP_FAILED ((void *) -1)

${defines(abi.MS)}

/* For mlockall(). */
#define MCL_CURRENT 1
#define MCL_FUTURE 2

${when(["__USE_XOPEN2K"], "# define POSIX_MADV_NORMAL 0\n# define POSIX_MADV_RANDOM 1\n# define POSIX_MADV_SEQUENTIAL 2\n# define POSIX_MADV_WILLNEED 3\n# define POSIX_MADV_DONTNEED 4")}
${more("# define MADV_NORMAL 0\n# define MADV_RANDOM 1\n# define MADV_SEQUENTIAL 2\n# define MADV_WILLNEED 3\n# define MADV_DONTNEED 4")}`,
);
header(
  "poll",
  [["_SYS_POLL_H", "sys/poll.h"]],
  `${defines(pick(abi.POLL, "POLLIN", "POLLPRI", "POLLOUT", "POLLERR", "POLLHUP", "POLLNVAL"))}\n${when(["__USE_XOPEN", "__USE_XOPEN2K8"], defines(pick(abi.POLL, "POLLRDNORM", "POLLRDBAND", "POLLWRNORM", "POLLWRBAND")))}`,
);
header(
  "waitflags",
  [
    ["_SYS_WAIT_H", "sys/wait.h"],
    ["_STDLIB_H", "stdlib.h"],
  ],
  `${defines(pick(abi.WAIT, "WNOHANG", "WUNTRACED"))}\n${when(["__USE_XOPEN_EXTENDED", "__USE_XOPEN2K8"], defines(pick(abi.WAIT, "WSTOPPED", "WCONTINUED", "WNOWAIT", "WEXITED")))}`,
);
header(
  "resource",
  [["_SYS_RESOURCE_H", "sys/resource.h"]],
  `${inc("bits/types.h")}

${enumerate("__rlimit_resource", abi.RLIMIT)}
${more("# define RLIMIT_OFILE RLIMIT_NOFILE\n# define RLIMIT_NLIMITS " + (Math.max(...Object.values(abi.RLIMIT)) + 1) + "\n# define RLIM_NLIMITS RLIMIT_NLIMITS")}

#ifndef __USE_FILE_OFFSET64
# define RLIM_INFINITY ((__rlim_t) -1)
typedef __rlim_t rlim_t;
#else
# define RLIM_INFINITY 0xffffffffffffffffuLL
typedef __rlim64_t rlim_t;
#endif
#ifdef __USE_LARGEFILE64
# define RLIM64_INFINITY 0xffffffffffffffffuLL
typedef __rlim64_t rlim64_t;
#endif
#define RLIM_SAVED_MAX RLIM_INFINITY
#define RLIM_SAVED_CUR RLIM_INFINITY

${gnu(abi.RLIMIT_STRUCT, "rlimit")}
${when(
  ["__USE_LARGEFILE64"],
  gnu(abi.RLIMIT_STRUCT, "rlimit64", {}, () => "rlim64_t"),
)}

${enumerate("__rusage_who", abi.RUSAGE)}

${inc("bits/types/struct_timeval.h", "bits/types/struct_rusage.h")}

#define PRIO_MIN (-20)
#define PRIO_MAX 20

${enumerate("__priority_which", abi.PRIO)}`,
);
header(
  "time",
  [],
  `${inc("bits/types.h")}

#define CLOCKS_PER_SEC ((__clock_t) 1000000)
#if (!defined __STRICT_ANSI__ || defined __USE_POSIX) && !defined __USE_XOPEN2K
extern long int __sysconf (int);
# define CLK_TCK ((__clock_t) __sysconf (2))
#endif

${when(["__USE_POSIX199309"], `${defines(abi.CLOCK)}\n# define TIMER_ABSTIME ${abi.TIMER_ABSTIME}`)}`,
);

// What a thread was doing: each architecture's.
const mcontext = (tag) =>
  Object.entries(abi.MCONTEXT)
    .map(
      ([arch, l], i) =>
        `#${i === 0 ? "if" : "elif"} defined __${arch}__\n${typedef(l, tag)}`,
    )
    .join("\n") + "\n#endif";
const ucontext = (tag) =>
  `typedef struct ${tag} {\n${fields(abi.UCONTEXT, { uc_link: `\tstruct ${tag} *uc_link;` })}\n\tmcontext_t uc_mcontext;\n} ucontext_t;`;
files.set(
  "sys/ucontext.h",
  `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _SYS_UCONTEXT_H
#define _SYS_UCONTEXT_H 1

${inc("features.h", "bits/types/sigset_t.h", "bits/types/stack_t.h")}

${mcontext("__mcontext")}

${ucontext("__ucontext")}

#endif /* _SYS_UCONTEXT_H */
`,
);

// Signals. (Those any system has are glibc's, with the same numbers.)
const { SIGNAL } = abi;
const ours = [
  "SIGBUS",
  "SIGSYS",
  "SIGURG",
  "SIGSTOP",
  "SIGTSTP",
  "SIGCONT",
  "SIGCHLD",
  "SIGTTIN",
  "SIGTTOU",
  "SIGPOLL",
  "SIGXCPU",
  "SIGXFSZ",
  "SIGVTALRM",
  "SIGPROF",
  "SIGWINCH",
  "SIGUSR1",
  "SIGUSR2",
];
header(
  "signum-arch",
  [["_SIGNAL_H", "signal.h"]],
  `${defines(pick(SIGNAL, ...ours))}\n\n#define __SIGRTMIN ${SIGNAL.SIGCANCEL}\n#define __SIGRTMAX ${SIGNAL.SIGRTMAX}`,
);
header(
  "sigaction",
  [["_SIGNAL_H", "signal.h"]],
  `struct sigaction
{
${abi.SIGACTION.fields.map((f) => (f.name === "sa_handler" ? `#if defined __USE_POSIX199309 || defined __USE_XOPEN_EXTENDED\n  union\n  {\n    __sighandler_t sa_handler;\n    void (*sa_sigaction) (int, siginfo_t *, void *);\n  } __sigaction_handler;\n# define sa_handler __sigaction_handler.sa_handler\n# define sa_sigaction __sigaction_handler.sa_sigaction\n#else\n  __sighandler_t sa_handler;\n#endif` : `  ${f.type === "sigset_t" ? "__sigset_t" : f.type} ${f.name};`)).join("\n")}
};

${defines(pick(abi.SA, "SA_NOCLDSTOP", "SA_NOCLDWAIT", "SA_SIGINFO"))}
${when(["__USE_XOPEN_EXTENDED", "__USE_MISC"], defines(pick(abi.SA, "SA_ONSTACK")))}
${when(["__USE_XOPEN_EXTENDED", "__USE_XOPEN2K8"], defines(pick(abi.SA, "SA_RESTART", "SA_NODEFER", "SA_RESETHAND")))}
${more("# define SA_INTERRUPT 0\n# define SA_NOMASK SA_NODEFER\n# define SA_ONESHOT SA_RESETHAND\n# define SA_STACK SA_ONSTACK")}

${defines(abi.SIG_HOW)}`,
);
const codes = (prefix) =>
  Object.fromEntries(
    Object.entries(abi.SI_CODES).filter(([n]) => n.startsWith(prefix)),
  );
header(
  "siginfo-consts",
  [],
  `${enumerate("", but(abi.SI, "SI_TKILL"))}
${more(`/* pthread_kill's. */\n# define SI_TKILL (${abi.SI.SI_TKILL})`)}

${when(["__USE_XOPEN_EXTENDED", "__USE_XOPEN2K8"], ["ILL_", "FPE_", "SEGV_", "BUS_", "CLD_", "POLL_"].map((c) => enumerate("", codes(c))).join("\n\n"))}
${when(["__USE_XOPEN_EXTENDED"], enumerate("", codes("TRAP_")))}`,
);
header(
  "sigevent-consts",
  [
    ["_SIGNAL_H", "signal.h"],
    ["_AIO_H", "aio.h"],
  ],
  enumerate("", abi.SIGEV),
);
header(
  "ss_flags",
  [
    ["_SIGNAL_H", "signal.h"],
    ["_SYS_UCONTEXT_H", "sys/ucontext.h"],
  ],
  enumerate("", abi.SS),
);
header(
  "types/siginfo_t",
  [],
  `${inc("bits/types.h", "bits/types/__sigval_t.h")}\n\ntypedef ${gnu(abi.SIGINFO, "__siginfo", {}, (t) => (t === "union sigval" ? "__sigval_t" : t)).replace(/;$/, "")} siginfo_t;`,
);

files.set(
  "bits/types/idtype_t.h",
  `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */\n#ifndef __idtype_t_defined\n#define __idtype_t_defined\n\ntypedef enum\n{\n${Object.entries(
    abi.ID_TYPE,
  )
    .map(([n, v]) => `  ${n} = ${v},\n#define ${n} ${n}`)
    .join("\n")}\n} idtype_t;\n\n#endif\n`,
);

// Terminals.
header(
  "termios",
  [["_TERMIOS_H", "termios.h"]],
  `${inc("bits/termios-baud.h")}

typedef unsigned int tcflag_t;
typedef unsigned char cc_t;
typedef unsigned int speed_t;

#define NCCS ${abi.NCCS}
${struct(abi.TERMIOS, { c_ispeed: "\t__extension__ union {\n\t\tspeed_t __ispeed;\n\t\tspeed_t c_ispeed;\n\t};", c_ospeed: "\t__extension__ union {\n\t\tspeed_t __ospeed;\n\t\tspeed_t c_ospeed;\n\t};" }).replace("cc_t c_cc[20]", "cc_t c_cc[NCCS]")}
#define _HAVE_STRUCT_TERMIOS_C_ISPEED 1
#define _HAVE_STRUCT_TERMIOS_C_OSPEED 1

${defines(abi.CC)}

${defines(abi.IFLAG)}

${defines(abi.OFLAG)}
${more("# define OXTABS TAB3\n# define XTABS TAB3")}

${defines(abi.CFLAG)}

${defines(abi.LFLAG)}

${defines(abi.TC)}`,
);
files.set(
  "bits/ioctls.h",
  `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */\n#ifndef _SYS_IOCTL_H\n# error "Never use <bits/ioctls.h> directly; include <sys/ioctl.h> instead."\n#endif\n\n#include <sys/ioccom.h>\n\n/* Of terminals and files. */\n${defines(abi.TTY, (n) => `0x${n.toString(16)}UL`)}\n#define TIOCINQ FIONREAD\n\n/* A terminal's modem lines (TIOCMGET, TIOCMSET, TIOCMBIS and TIOCMBIC). */\n${defines(abi.TIOCM, octal)}\n`,
);

// What devices are asked, and mounting: as the BSDs have them.
const bsd = (name, body) =>
  files.set(
    `sys/${name}.h`,
    `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */\n#ifndef _SYS_${name.toUpperCase()}_H\n#define _SYS_${name.toUpperCase()}_H 1\n\n${body.trim()}\n\n#endif /* _SYS_${name.toUpperCase()}_H */\n`,
  );
bsd(
  "ioccom",
  `/* A request: which way its argument goes, how big that is, a group and a number. */
#define IOCPARM_SHIFT 13
#define IOCPARM_MASK ((1 << IOCPARM_SHIFT) - 1)
#define IOCPARM_MAX (1 << IOCPARM_SHIFT)
#define IOCPARM_LEN(x) (((x) >> 16) & IOCPARM_MASK)
#define IOCBASECMD(x) ((x) & ~(IOCPARM_MASK << 16))
#define IOCGROUP(x) (((x) >> 8) & 0xff)

${Object.entries(abi.IOC)
  .map(([n, v]) => `#define ${n} 0x${v.toString(16)}UL`)
  .join("\n")}
#define IOC_INOUT (IOC_IN | IOC_OUT)
#define IOC_DIRMASK (IOC_VOID | IOC_OUT | IOC_IN)

#define _IOC(inout, group, num, len) ((unsigned long) ((inout) | (((len) & IOCPARM_MASK) << 16) | ((group) << 8) | (num)))
#define _IO(g, n) _IOC (IOC_VOID, (g), (n), 0)
#define _IOR(g, n, t) _IOC (IOC_OUT, (g), (n), sizeof (t))
#define _IOW(g, n, t) _IOC (IOC_IN, (g), (n), sizeof (t))
#define _IOWR(g, n, t) _IOC (IOC_INOUT, (g), (n), sizeof (t))`,
);
bsd(
  "disk",
  `#include <sys/ioctl.h>\n#include <sys/types.h>\n\n/* How big a sector is (unsigned int); how many bytes there are (off_t); what it keeps in a cache is written. */\n${Object.entries(
    abi.DISK,
  )
    .map(([n, v]) => `#define ${n} 0x${v.toString(16)}UL`)
    .join("\n")}`,
);
bsd(
  "mount",
  `#include <features.h>\n\n${extern(`${defines(abi.MNT)}\n#define MOUNT_EXT2FS "ext2"\n#define MOUNT_MSDOSFS "vfat"\n#define MOUNT_TMPFS "tmpfs"\n\n/* mount()'s data: the device, or what it's to be called (NULL: the type), and the type's own options, as "name=value,name" (NULL: none). */\n${struct(abi.MOUNT_ARGS, { fspec: "\tconst char *fspec;", options: "\tconst char *options;" })}\n\nextern int mount (const char *__type, const char *__dir, int __flags, void *__data) __THROW;\nextern int unmount (const char *__dir, int __flags) __THROW;`)}`,
);

// Files in directories.
const { DIRENT } = abi;
const dirent = (name, ino, off) =>
  `struct ${name}\n{\n  ${ino} d_ino;\n  ${off} d_off;\n  unsigned short int d_reclen;\n  unsigned char d_type;\n  char d_name[256];\n};`;
if (
  DIRENT.d_ino !== 0 ||
  DIRENT.d_off !== 8 ||
  DIRENT.d_reclen !== 16 ||
  DIRENT.d_type !== 18 ||
  DIRENT.d_name !== 19
)
  throw new Error("struct dirent has changed");
files.set(
  "bits/dirent.h",
  `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */\n#ifndef _DIRENT_H\n# error "Never use <bits/dirent.h> directly; include <dirent.h> instead."\n#endif\n\n${dirent("dirent", "__ino_t", "__off_t")}\n\n#ifdef __USE_LARGEFILE64\n${dirent("dirent64", "__ino64_t", "__off64_t")}\n#endif\n\n#define d_fileno d_ino\n\n#undef _DIRENT_HAVE_D_NAMLEN\n#define _DIRENT_HAVE_D_RECLEN\n#define _DIRENT_HAVE_D_OFF\n#define _DIRENT_HAVE_D_TYPE\n#define _DIRENT_MATCHES_DIRENT64 1\n`,
);

// Sockets.
header(
  "socket",
  [["_SYS_SOCKET_H", "sys/socket.h"]],
  `#define __need_size_t
#include <stddef.h>
#include <sys/types.h>

#ifndef __socklen_t_defined
typedef __socklen_t socklen_t;
# define __socklen_t_defined
#endif

${enumerate("__socket_type", { ...Object.fromEntries(Object.entries(abi.SOCKET).filter(([n]) => n.startsWith("SOCK_"))), ...abi.SOCK_FLAGS })}

${Object.entries(abi.SOCKET)
  .filter(([n]) => n.startsWith("AF_"))
  .map(([n, v]) => `#define ${n} ${v}\n#define ${n.replace("AF_", "PF_")} ${n}`)
  .join("\n")}
#define AF_LOCAL AF_UNIX
#define PF_LOCAL AF_UNIX
#define AF_MAX ${abi.SOCKET.AF_INET6 + 1}
#define PF_MAX AF_MAX

#define SOMAXCONN 4096

#include <bits/sockaddr.h>

struct __attribute_struct_may_alias__ sockaddr
{
  __SOCKADDR_COMMON (sa_);
  char sa_data[14];
};

#define __ss_aligntype unsigned long int
#define _SS_PADSIZE (_SS_SIZE - __SOCKADDR_COMMON_SIZE - sizeof (__ss_aligntype))
struct __attribute_struct_may_alias__ sockaddr_storage
{
  __SOCKADDR_COMMON (ss_);
  char __ss_padding[_SS_PADSIZE];
  __ss_aligntype __ss_align;
};

${enumerate("", abi.MSG)}

${gnu(abi.MSGHDR, "msghdr", { msg_iov: "  struct iovec *msg_iov;" })}

${gnu(abi.CMSGHDR, "cmsghdr")}

#define CMSG_DATA(cmsg) ((unsigned char *) (cmsg) + CMSG_ALIGN (sizeof (struct cmsghdr)))
#define CMSG_NXTHDR(mhdr, cmsg) __cmsg_nxthdr (mhdr, cmsg)
#define CMSG_FIRSTHDR(mhdr) \\
  ((size_t) (mhdr)->msg_controllen >= sizeof (struct cmsghdr) ? (struct cmsghdr *) (mhdr)->msg_control : (struct cmsghdr *) 0)
#define CMSG_ALIGN(len) (((len) + sizeof (size_t) - 1) & (size_t) ~(sizeof (size_t) - 1))
#define CMSG_SPACE(len) (CMSG_ALIGN (len) + CMSG_ALIGN (sizeof (struct cmsghdr)))
#define CMSG_LEN(len) (CMSG_ALIGN (sizeof (struct cmsghdr)) + (len))
#define __CMSG_PADDING(len) ((sizeof (size_t) - ((len) & (sizeof (size_t) - 1))) & (sizeof (size_t) - 1))

extern struct cmsghdr *__cmsg_nxthdr (struct msghdr *__mhdr, struct cmsghdr *__cmsg) __THROW;

${enumerate("", pick(abi.SOCKET, "SCM_RIGHTS"))}

#define SOL_SOCKET ${hex(abi.SOL_SOCKET)}
${enumerate("", abi.SO)}

${struct(abi.LINGER)}`,
);
header(
  "in",
  [["_NETINET_IN_H", "netinet/in.h"]],
  `#define __USE_KERNEL_IPV6_DEFS 0

#define SOL_IP 0
#define SOL_IPV6 41
#define SOL_ICMPV6 58

${defines(abi.IP)}

${defines(abi.IPV6)}
${more(`${defines(abi.IPV6_MORE)}\n# define IPV6_ADD_MEMBERSHIP IPV6_JOIN_GROUP\n# define IPV6_DROP_MEMBERSHIP IPV6_LEAVE_GROUP`)}`,
);
files.set(
  "tsos/net.h",
  `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts: for <netinet/tcp.h> and <net/if.h>. */\n#ifndef _TSOS_NET_H\n#define _TSOS_NET_H 1\n\n${defines(abi.TCP).replace(/ TCP_/g, " __TCP_")}\n\n${defines(abi.IFF).replace(/ IFF_/g, " __IFF_")}\n\n#endif /* _TSOS_NET_H */\n`,
);

// The system.
const utsname = Object.fromEntries(
  abi.UTSNAME.fields.map((f) => [f.name, f.count]),
);
header(
  "utsname",
  [["_SYS_UTSNAME_H", "sys/utsname.h"]],
  `#define _UTSNAME_LENGTH ${utsname.sysname}\n#define _UTSNAME_NODENAME_LENGTH ${utsname.nodename}\n#define _UTSNAME_DOMAIN_LENGTH 0`,
);

// Everything at once, for programs without a libc.
const basic = {
  dev_t: "unsigned long",
  ino_t: "unsigned long",
  mode_t: "unsigned int",
  nlink_t: "unsigned int",
  uid_t: "unsigned int",
  gid_t: "unsigned int",
  pid_t: "int",
  off_t: "long",
  blksize_t: "long",
  blkcnt_t: "long",
  fsblkcnt_t: "unsigned long",
  fsfilcnt_t: "unsigned long",
  socklen_t: "unsigned int",
  rlim_t: "unsigned long",
  tcflag_t: "unsigned int",
  speed_t: "unsigned int",
  cc_t: "unsigned char",
  sa_family_t: "unsigned short",
  sigset_t: "unsigned long",
  size_t: "unsigned long",
};
files.set(
  "tsos/abi.h",
  `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts: all of it, for programs without a libc. */
#ifndef _TSOS_ABI_H
#define _TSOS_ABI_H

${Object.entries(basic)
  .map(([n, c]) => `typedef ${c} ${n};`)
  .join("\n")}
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

${[abi.ERRNO, abi.OPEN, abi.FD, abi.FCNTL, abi.LOCK, abi.AT, abi.ACCESS, abi.SEEK, abi.PROT, abi.MAP, abi.MS, abi.POLL, abi.SIGNAL, abi.SA, abi.SIG_HOW, abi.SS, abi.SI, abi.SI_CODES, abi.SIGEV, abi.WAIT, abi.ID_TYPE, abi.PRIO, abi.RLIMIT, abi.RUSAGE, abi.CLOCK, { TIMER_ABSTIME: abi.TIMER_ABSTIME }, abi.SOCKET, abi.SOCK_FLAGS, abi.MSG, { SOL_SOCKET: abi.SOL_SOCKET }, abi.SO, abi.IPPROTO, abi.IP, abi.IPV6, abi.TCP, { NCCS: abi.NCCS }, abi.CC, abi.IFLAG, abi.OFLAG, abi.CFLAG, abi.LFLAG, abi.TC, abi.TIOCM, abi.MNT, abi.SYSARCH, abi.GDT_SEL].map((o) => defines(o)).join("\n\n")}

${[abi.IOC, abi.TTY, abi.DISK].map((o) => defines(o, (n) => `0x${n.toString(16)}UL`)).join("\n\n")}

${defines(abi.MODE, octal)}

${[abi.STAT, abi.STATVFS, abi.FLOCK, abi.POLLFD, abi.IOVEC, abi.RUSAGE_STRUCT, abi.RLIMIT_STRUCT, abi.TERMIOS, abi.WINSIZE, abi.LINGER, abi.UTSNAME].map((l) => struct(l)).join("\n")}
${struct(abi.MSGHDR, { msg_iov: "\tstruct iovec *msg_iov;" })}
${struct(abi.CMSGHDR)}
${typedef(abi.SIGINFO, "siginfo")}
${struct(abi.SIGACTION)}
${struct(abi.MOUNT_ARGS)}
${struct(abi.I386_LDT_ARGS)}
${typedef(abi.STACK, "stack")}
${mcontext("mcontext")}
${ucontext("ucontext")}

#endif /* _TSOS_ABI_H */
`,
);

// x86-64's segments, for programs that run 32-bit code too: sysarch, as
// FreeBSD has it. (The library has them on x86-64 only.)
files.set(
  "x86_64/machine/segments.h",
  `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _MACHINE_SEGMENTS_H
#define _MACHINE_SEGMENTS_H 1

/* A selector: a descriptor's index, whether it's the LDT's, and the
   privilege level it asks for (a program's).  */
#define SEL_UPL 3
#define SEL_LDT 4
#define GSEL(s, r) (((s) << 3) | (r))
#define LSEL(s, r) (((s) << 3) | SEL_LDT | (r))

/* Programs' segments in the GDT.  */
${defines(abi.GDT_SEL)}

/* A descriptor of an LDT's, as the CPU has it.  */
struct user_segment_descriptor {
	unsigned long sd_lolimit:16;
	unsigned long sd_lobase:24;
	unsigned long sd_type:5;
	unsigned long sd_dpl:2;
	unsigned long sd_p:1;
	unsigned long sd_hilimit:4;
	unsigned long sd_xx:1;
	unsigned long sd_long:1;
	unsigned long sd_def32:1;
	unsigned long sd_gran:1;
	unsigned long sd_hibase:8;
} __attribute__ ((__packed__));

#endif /* _MACHINE_SEGMENTS_H */
`,
);
files.set(
  "x86_64/machine/sysarch.h",
  `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _MACHINE_SYSARCH_H
#define _MACHINE_SYSARCH_H 1

${inc("features.h", "machine/segments.h")}

${defines(abi.SYSARCH)}

${struct(abi.I386_LDT_ARGS, { descs: "\tstruct user_segment_descriptor *descs;" })}

${extern(`extern int sysarch (int __op, void *__parms) __THROW;
extern int amd64_get_fsbase (void **__base) __THROW;
extern int amd64_set_fsbase (void *__base) __THROW;
extern int amd64_get_gsbase (void **__base) __THROW;
extern int amd64_set_gsbase (void *__base) __THROW;`)}

#endif /* _MACHINE_SYSARCH_H */
`,
);

// ------------------------------------------------------------ writing

const out = join(root, "../ports/abi");
if (process.argv.includes("--check")) {
  const read = (p) => {
    try {
      return readFileSync(join(out, p), "utf8");
    } catch {
      return null;
    }
  };
  const wrong = [...files]
    .filter(([p, text]) => read(p) !== text)
    .map(([p]) => p);
  for (const d of ["bits", "bits/types", "tsos", "sys", "x86_64/machine"])
    for (const f of readdirSync(join(out, d)).filter((n) => n.endsWith(".h")))
      if (!files.has(`${d}/${f}`)) wrong.push(`${d}/${f}`);
  if (wrong.length > 0) {
    console.error(
      `ports/abi isn't what kernel/src/posix/abi.ts says (run node tools/abi.mjs in kernel/): ${wrong.join(", ")}`,
    );
    process.exit(1);
  }
} else {
  for (const [p, text] of files) {
    mkdirSync(dirname(join(out, p)), { recursive: true });
    writeFileSync(join(out, p), text);
  }
  console.log(`${files.size} files in ports/abi`);
}
