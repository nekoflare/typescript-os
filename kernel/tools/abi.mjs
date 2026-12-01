// Makes the C side of the ABI (ports/abi/) from src/posix/abi.ts: the call
// numbers, and mlibc's <abi-bits/*.h>. With --check, says whether what's
// there is what it would make.
//
//   node tools/abi.mjs [--check]
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundled = await build({ entryPoints: [join(root, "src/posix/abi.ts")], bundle: true, format: "esm", write: false });
const abi = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString("base64")}`);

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
const struct = (layout, swap) => `${layout.cName} {\n${fields(layout, swap)}\n};`;
const typedef = (layout, tag, swap) => `typedef struct ${tag} {\n${fields(layout, swap)}\n} ${layout.cName};`;

function header(name, body) {
  const guard = `_ABIBITS_${name.replace(/[^a-z0-9]/gi, "_").toUpperCase()}_H`;
  files.set(`abi-bits/${name}.h`, `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */\n#ifndef ${guard}\n#define ${guard}\n\n${body.trim()}\n\n#endif /* ${guard} */\n`);
}
const type = (name, c, include = "") => header(name, `${include}${include && "\n\n"}typedef ${c} ${name};`);
const pod = "#include <bits/types.h>";
const extern = (body) => `#ifdef __cplusplus\nextern "C" {\n#endif\n\n${body}\n\n#ifdef __cplusplus\n}\n#endif`;
const inc = (...names) => names.map((n) => `#include <${n}>`).join("\n");
/** What programs see only if they ask for more than POSIX. */
const more = (body) => `#if defined(_DEFAULT_SOURCE)\n${body}\n#endif`;

// ------------------------------------------------------------ calls

files.set(
  "tsos/calls.h",
  `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */\n#ifndef _TSOS_CALLS_H\n#define _TSOS_CALLS_H\n\n/* What goes in a7; ports/ABI.md has the rest. */\n${Object.entries(abi.CALL).map(([n, v]) => `#define TSOS_CALL_${n} ${v}`).join("\n")}\n\n/* For the utimens call. */\n#define TSOS_TIME_NOW (${abi.TIME_NOW})\n#define TSOS_TIME_OMIT (${abi.TIME_OMIT})\n\n/* For the get_id call. */\n${Object.entries(abi.ID).map(([n, v]) => `#define TSOS_ID_${n} ${v}`).join("\n")}\n\n/* For the power call. */\n${Object.entries(abi.POWER).map(([n, v]) => `#define TSOS_POWER_${n} ${v}`).join("\n")}\n\n/* For the interfaces call. */\n${defines(abi.IFF).replace(/IFF_/g, "TSOS_IFF_")}\n\n#ifndef __ASSEMBLER__\n/* For the timer_create call. */\n${struct(abi.TIMER_NOTIFY, { value: "\tlong value;", thread: "\tint thread;" })}\n\n/* For the system call. */\n${struct(abi.SYSTEM)}\n\n/* For the interfaces call. */\n${struct(abi.INTERFACE)}\n#endif\n\n#endif /* _TSOS_CALLS_H */\n`,
);

// ------------------------------------------------------------ types

type("pid_t", "int");
type("uid_t", "unsigned int");
type("gid_t", "unsigned int");
type("mode_t", "unsigned int");
type("nlink_t", "unsigned int");
type("clockid_t", "int");
type("socklen_t", "unsigned int");
type("sa_family_t", "unsigned short");
type("rlim_t", "unsigned long");
type("suseconds_t", "long");
type("dev_t", "__mlibc_uint64", pod);
type("blkcnt_t", "__mlibc_int64", pod);
type("blksize_t", "long");
type("fsblkcnt_t", "__mlibc_uint64", pod);
type("fsfilcnt_t", "__mlibc_uint64", pod);
header("ino_t", `${pod}\n\ntypedef __mlibc_uint64 ino_t;\ntypedef ino_t ino64_t;`);
header("sigset_t", "typedef struct {\n\tunsigned long __sig[1];\n} sigset_t;");
header("sigval", extern("union sigval {\n\tint sival_int;\n\tvoid *sival_ptr;\n};"));

// ------------------------------------------------------------ the rest, by header

header("errno", `${defines(abi.ERRNO)}\n#define EWOULDBLOCK EAGAIN\n#define EDEADLOCK EDEADLK\n\n/* mlibc's own. */\n#define EIEIO 4095`);
header("access", defines(abi.ACCESS));
header("seek-whence", defines(abi.SEEK));
header("auxv", "#define AT_SECURE 23\n#define AT_RANDOM 25\n#define AT_EXECFN 31\n/* (Never there.) */\n#define AT_PLATFORM 15\n#define AT_HWCAP 16\n#define AT_CLKTCK 17\n#define AT_HWCAP2 26\n#define AT_SYSINFO_EHDR 33");
header("limits", "#define __MLIBC_IOV_MAX 1024\n#define __MLIBC_LOGIN_NAME_MAX 256\n#define __MLIBC_HOST_NAME_MAX 255\n#define __MLIBC_NAME_MAX 255\n#define __MLIBC_OPEN_MAX 256\n#define __MLIBC_TTY_NAME_MAX 32");
header("fd_set", `${inc("mlibc-config.h", "bits/types.h")}\n\n#define FD_SETSIZE 1024\n\ntypedef long int __fd_mask;\n#define __NFDBITS (8 * (int) sizeof(__fd_mask))\n\ntypedef struct {\n#if __MLIBC_XOPEN\n\t__fd_mask fds_bits[FD_SETSIZE / __NFDBITS];\n#else\n\t__fd_mask __fds_bits[FD_SETSIZE / __NFDBITS];\n#endif\n} fd_set;`);
header("poll", defines(abi.POLL));

const permissions = Object.fromEntries(Object.entries(abi.MODE).filter(([n]) => /^S_I(RWX|[RWX](USR|GRP|OTH)|S[UGV])/.test(n)));
const guarded = (o, show) => Object.entries(o).map(([n, v]) => `#ifndef ${n}\n#define ${n} ${show(v)}\n#endif`).join("\n");
header("fcntl", `${inc("abi-bits/pid_t.h", "bits/off_t.h")}\n\n${defines(abi.OPEN)}\n\n${defines(abi.FD)}\n\n${defines(abi.FCNTL)}\n\n${defines(abi.LOCK)}\n\n${defines(abi.AT)}\n\n#define POSIX_FADV_NORMAL 0\n#define POSIX_FADV_RANDOM 1\n#define POSIX_FADV_SEQUENTIAL 2\n#define POSIX_FADV_WILLNEED 3\n#define POSIX_FADV_DONTNEED 4\n#define POSIX_FADV_NOREUSE 5\n\n${guarded(permissions, octal)}\n\n${struct(abi.FLOCK)}`);
header("stat", `${inc("abi-bits/uid_t.h", "abi-bits/gid_t.h", "bits/off_t.h", "abi-bits/mode_t.h", "abi-bits/dev_t.h", "abi-bits/ino_t.h", "abi-bits/blksize_t.h", "abi-bits/blkcnt_t.h", "abi-bits/nlink_t.h", "bits/ansi/time_t.h", "bits/ansi/timespec.h")}\n\n${defines(Object.fromEntries(Object.entries(abi.MODE).filter(([n]) => n.startsWith("S_IF"))), octal)}\n\n${guarded(permissions, octal)}\n\n#define S_IREAD S_IRUSR\n#define S_IWRITE S_IWUSR\n#define S_IEXEC S_IXUSR\n\n${extern(struct(abi.STAT))}\n\n#if defined(_DEFAULT_SOURCE) || defined(_LARGEFILE64_SOURCE)\n#define stat64 stat\n#endif`);
header("statvfs", `${inc("abi-bits/fsblkcnt_t.h", "abi-bits/fsfilcnt_t.h")}\n\n${defines(abi.ST)}\n\n${struct(abi.STATVFS)}`);
header("vm-flags", `${defines(abi.PROT)}\n\n#define MAP_FAILED ((void *)(-1))\n${defines(abi.MAP)}\n#define MAP_ANON MAP_ANONYMOUS\n${more("#define MAP_FILE 0")}\n\n${defines(abi.MS)}\n\n#define MCL_CURRENT 1\n#define MCL_FUTURE 2\n\n#define POSIX_MADV_NORMAL 0\n#define POSIX_MADV_RANDOM 1\n#define POSIX_MADV_SEQUENTIAL 2\n#define POSIX_MADV_WILLNEED 3\n#define POSIX_MADV_DONTNEED 4`);

header("wait", `${defines(abi.WAIT)}\n\n/* The libc's own: waitpid makes a status of what the kernel says. */\n#define WEXITSTATUS(x) (((x) & 0xff00) >> 8)\n#define WTERMSIG(x) ((x) & 0x7f)\n#define WSTOPSIG(x) WEXITSTATUS(x)\n#define WIFEXITED(x) (WTERMSIG(x) == 0)\n#define WIFSIGNALED(x) (((signed char) (((x) & 0x7f) + 1) >> 1) > 0)\n#define WIFSTOPPED(x) (((x) & 0xff) == 0x7f)\n#define WIFCONTINUED(x) ((x) == 0xffff)\n#define WCOREDUMP(x) ((x) & 0x80)\n${more("#define WCOREFLAG 0x80\n#define W_EXITCODE(ret, sig) (((ret) << 8) | (sig))")}`);
header("resource", `${inc("mlibc-config.h", "bits/timeval.h")}\n\n${defines(abi.PRIO)}\n${more("#define PRIO_MIN (-20)\n#define PRIO_MAX 20")}\n\n${defines(abi.RUSAGE)}\n\n${defines(abi.RLIMIT)}\n#define RLIMIT_NLIMITS ${Object.keys(abi.RLIMIT).length}\n\n${extern(struct(abi.RUSAGE_STRUCT))}`);
header("time", `${inc("bits/timeval.h")}\n\nstruct itimerval {\n\tstruct timeval it_interval;\n\tstruct timeval it_value;\n};\n\n#define ITIMER_REAL 0\n#define ITIMER_VIRTUAL 1\n#define ITIMER_PROF 2`);
header("sched_param", `#define SCHED_OTHER 0\n#define SCHED_FIFO 1\n#define SCHED_RR 2\n\n${extern("struct sched_param {\n\tint sched_priority;\n};")}`);

// Signals.
header("sig-limits", "#define NSIG_MAX 65\n#define NZERO 20");
header("sigevent", `${inc("abi-bits/sigval.h", "abi-bits/pid_t.h", "bits/pthread_attr_t.h")}\n\n${extern("struct sigevent {\n\tunion sigval sigev_value;\n\tint sigev_notify;\n\tint sigev_signo;\n\tvoid (*sigev_notify_function)(union sigval);\n\tpthread_attr_t *sigev_notify_attributes;\n};")}`);
const handler = "\tunion {\n\t\tvoid (*sa_handler)(int);\n\t\tvoid (*sa_sigaction)(int, siginfo_t *, void *);\n\t} __sa_handler;";
header(
  "signal",
  `${inc("mlibc-config.h", "abi-bits/pid_t.h", "abi-bits/sigval.h", "abi-bits/sigset_t.h", "abi-bits/uid_t.h", "bits/size_t.h", "bits/types.h")}
#if __MLIBC_POSIX_OPTION
#include <abi-bits/sigevent.h>
#endif

${extern(`${defines(Object.fromEntries(Object.entries(abi.SIGNAL)))}
#define SIGIOT SIGABRT
#define SIGPOLL SIGIO
#define _NSIG 65
#if defined(_DEFAULT_SOURCE) || __MLIBC_POSIX2024
#define NSIG _NSIG
#endif

${defines(abi.SA)}

${defines(abi.SIG_HOW)}

typedef void (*__sighandler)(int);
#define SIG_ERR ((__sighandler)(void *)(-1))
#define SIG_DFL ((__sighandler)(void *)(0))
#define SIG_IGN ((__sighandler)(void *)(1))

${defines(abi.SI)}
${defines(abi.SI_CODES)}

${defines(abi.SIGEV)}

${typedef(abi.SIGINFO, "__siginfo")}
#define si_int si_value.sival_int
#define si_ptr si_value.sival_ptr

${struct(abi.SIGACTION, { sa_handler: handler })}
#define sa_handler __sa_handler.sa_handler
#define sa_sigaction __sa_handler.sa_sigaction

#define MINSIGSTKSZ 2048
#define SIGSTKSZ 8192
${defines(abi.SS)}
${typedef(abi.STACK, "__stack")}

/* Which of __gregs: the program counter is in x0's place. */
#define REG_PC 0
#define REG_RA 1
#define REG_SP 2
#define REG_TP 4
#define REG_S0 8
#define REG_A0 10
typedef struct __mcontext {
${fields(abi.MCONTEXT)}
} mcontext_t;

${typedef(abi.UCONTEXT, "__ucontext", { uc_link: "\tstruct __ucontext *uc_link;" })}`)}`,
);

// Terminals.
const termios = more("#define EXTA 19200\n#define EXTB 38400\n#define XTABS TAB3");
header("termios", `typedef unsigned char cc_t;\ntypedef unsigned int speed_t;\ntypedef unsigned int tcflag_t;\n\n#define NCCS ${abi.NCCS}\n${defines(abi.CC)}\n\n${defines(abi.IFLAG)}\n\n${defines(abi.OFLAG)}\n\n${defines(abi.CFLAG)}\n\n${defines(abi.LFLAG)}\n\n${defines(abi.TC)}\n\n${abi.BAUD.map((b) => `#define B${b} ${b}`).join("\n")}\n${termios}\n\n${struct(abi.TERMIOS)}`);
header("ioctls", "#include <sys/ioccom.h>\n#include <asm/ioctls.h>\n#include <bits/winsize.h>");
files.set(
  "asm/ioctls.h",
  `/* Made by kernel/tools/abi.mjs. These the libc knows, for programs that use no POSIX function for them. */\n#ifndef _ASM_IOCTLS_H\n#define _ASM_IOCTLS_H\n\n${["TIOCGWINSZ", "TIOCSWINSZ", "TIOCGPGRP", "TIOCSPGRP", "TIOCGSID", "TIOCSCTTY", "TIOCNOTTY", "TIOCOUTQ", "FIONREAD", "FIONBIO", "FIOCLEX", "FIONCLEX", "SIOCATMARK"].map((n, i) => `#define ${n} ${i + 1}`).join("\n")}\n#define TIOCINQ FIONREAD\n\n#endif /* _ASM_IOCTLS_H */\n`,
);

// What devices are asked, and mounting: as the BSDs have them.
const bsd = (name, body) => files.set(`sys/${name}.h`, `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */\n#ifndef _SYS_${name.toUpperCase()}_H\n#define _SYS_${name.toUpperCase()}_H\n\n${body.trim()}\n\n#endif /* _SYS_${name.toUpperCase()}_H */\n`);
bsd(
  "ioccom",
  `/* A request: which way its argument goes, how big that is, a group and a number. */
#define IOCPARM_SHIFT 13
#define IOCPARM_MASK ((1 << IOCPARM_SHIFT) - 1)
#define IOCPARM_MAX (1 << IOCPARM_SHIFT)
#define IOCPARM_LEN(x) (((x) >> 16) & IOCPARM_MASK)
#define IOCBASECMD(x) ((x) & ~(IOCPARM_MASK << 16))
#define IOCGROUP(x) (((x) >> 8) & 0xff)

${Object.entries(abi.IOC).map(([n, v]) => `#define ${n} 0x${v.toString(16)}UL`).join("\n")}
#define IOC_INOUT (IOC_IN | IOC_OUT)
#define IOC_DIRMASK (IOC_VOID | IOC_OUT | IOC_IN)

#define _IOC(inout, group, num, len) ((unsigned long)((inout) | (((len) & IOCPARM_MASK) << 16) | ((group) << 8) | (num)))
#define _IO(g, n) _IOC(IOC_VOID, (g), (n), 0)
#define _IOR(g, n, t) _IOC(IOC_OUT, (g), (n), sizeof(t))
#define _IOW(g, n, t) _IOC(IOC_IN, (g), (n), sizeof(t))
#define _IOWR(g, n, t) _IOC(IOC_INOUT, (g), (n), sizeof(t))`,
);
bsd(
  "disk",
  `#include <sys/ioccom.h>\n#include <sys/types.h>\n\n/* How big a sector is (unsigned int); how many bytes there are (off_t); what it keeps in a cache is written. */\n${Object.entries(abi.DISK).map(([n, v]) => `#define ${n} 0x${v.toString(16)}UL`).join("\n")}`,
);
bsd(
  "mount",
  `${extern(`${defines(abi.MNT)}\n#define MOUNT_EXT2FS "ext2"\n#define MOUNT_MSDOSFS "vfat"\n#define MOUNT_TMPFS "tmpfs"\n\n/* mount()'s data: the device, or what it's to be called (NULL: the type), and the type's own options, as "name=value,name" (NULL: none). */\n${struct(abi.MOUNT_ARGS, { fspec: "\tconst char *fspec;", options: "\tconst char *options;" })}\n\nint mount(const char *__type, const char *__dir, int __flags, void *__data);\nint unmount(const char *__dir, int __flags);`)}`,
);

// Sockets.
header(
  "socket",
  `${inc("abi-bits/sa_family_t.h", "abi-bits/socklen_t.h", "abi-bits/sockaddr_storage.h", "bits/size_t.h", "bits/ssize_t.h", "bits/posix/iovec.h")}

${defines(abi.SOCKET)}
${defines(abi.SOCK_FLAGS)}
#define AF_LOCAL AF_UNIX
#define PF_UNSPEC AF_UNSPEC
#define PF_UNIX AF_UNIX
#define PF_LOCAL AF_UNIX
#define PF_INET AF_INET
#define PF_INET6 AF_INET6

${defines(abi.MSG)}

#define SOL_SOCKET ${hex(abi.SOL_SOCKET)}
${defines(abi.SO)}
#define SOMAXCONN 4096

${extern(`${struct(abi.MSGHDR, { msg_iov: "\tstruct iovec *msg_iov;" })}\n\n${struct(abi.CMSGHDR)}`)}`,
);
header("sockaddr_storage", `${inc("abi-bits/sa_family_t.h")}\n\nstruct sockaddr_storage {\n\tsa_family_t ss_family;\n\tchar __padding[128 - sizeof(sa_family_t) - sizeof(long)];\n\tlong __force_alignment;\n};`);
header(
  "in",
  `${inc("mlibc-config.h", "abi-bits/sa_family_t.h", "abi-bits/sockaddr_storage.h", "bits/posix/in_addr_t.h", "bits/posix/in_port_t.h", "stdint.h")}

${extern(`struct in_addr {
	in_addr_t s_addr;
};

struct sockaddr_in {
	sa_family_t sin_family;
	in_port_t sin_port;
	struct in_addr sin_addr;
	uint8_t sin_zero[8];
};

struct in6_addr {
	union {
		uint8_t __s6_addr[16];
		uint16_t __s6_addr16[8];
		uint32_t __s6_addr32[4];
	} __in6_union;
};
#define s6_addr __in6_union.__s6_addr
#define s6_addr16 __in6_union.__s6_addr16
#define s6_addr32 __in6_union.__s6_addr32

struct sockaddr_in6 {
	sa_family_t sin6_family;
	in_port_t sin6_port;
	uint32_t sin6_flowinfo;
	struct in6_addr sin6_addr;
	uint32_t sin6_scope_id;
};

struct ipv6_mreq {
	struct in6_addr ipv6mr_multiaddr;
	unsigned ipv6mr_interface;
};

${more(`struct ip_mreq {
	struct in_addr imr_multiaddr;
	struct in_addr imr_interface;
};`)}`)}

#define INADDR_ANY ((in_addr_t) 0x00000000)
#define INADDR_BROADCAST ((in_addr_t) 0xffffffff)
#define INADDR_NONE ((in_addr_t) 0xffffffff)
#define INADDR_LOOPBACK ((in_addr_t) 0x7f000001)
#define INADDR_UNSPEC_GROUP ((in_addr_t) 0xe0000000)
#define INADDR_ALLHOSTS_GROUP ((in_addr_t) 0xe0000001)

#define IN6ADDR_ANY_INIT { { { 0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0 } } }
#define IN6ADDR_LOOPBACK_INIT { { { 0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1 } } }

#define INET_ADDRSTRLEN 16
#define INET6_ADDRSTRLEN 46
#define IPPORT_RESERVED 1024

${defines(abi.IPPROTO)}
#define IPPROTO_ICMPV6 58
#define IPPROTO_IGMP 2
${defines(abi.IP)}
${defines(abi.IPV6)}`,
);
files.set("tsos/tcp.h", `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */\n#ifndef _TSOS_TCP_H\n#define _TSOS_TCP_H\n\n${defines(abi.TCP)}\n\n#endif /* _TSOS_TCP_H */\n`);

// The system.
header("utsname", `${struct(abi.UTSNAME)}`);

// What the kernel has no part in (yet).
header("aio", `${inc("abi-bits/sigevent.h", "bits/off_t.h", "bits/size_t.h", "bits/ssize_t.h")}\n\n#define AIO_CANCELED 0\n#define AIO_NOTCANCELED 1\n#define AIO_ALLDONE 2\n\n#define LIO_READ 0\n#define LIO_WRITE 1\n#define LIO_NOP 2\n\n#define LIO_WAIT 0\n#define LIO_NOWAIT 1\n\nstruct aiocb {\n\tint aio_fildes;\n\toff_t aio_offset;\n\tvolatile void *aio_buf;\n\tsize_t aio_nbytes;\n\tint aio_reqprio;\n\tstruct sigevent aio_sigevent;\n\tint aio_lio_opcode;\n\tint __state;\n\tssize_t __res;\n\tint __err;\n\tvoid *__ctx;\n};`);
header("mqueue", extern("struct mq_attr {\n\tlong mq_flags;\n\tlong mq_maxmsg;\n\tlong mq_msgsize;\n\tlong mq_curmsgs;\n};"));
header("ipc", `${inc("abi-bits/uid_t.h", "abi-bits/gid_t.h", "abi-bits/mode_t.h")}\n\n#define IPC_CREAT 01000\n#define IPC_EXCL 02000\n#define IPC_NOWAIT 04000\n\n#define IPC_RMID 0\n#define IPC_SET 1\n#define IPC_STAT 2\n\n#define IPC_PRIVATE ((key_t) 0)\n\n${extern("typedef int key_t;\n\nstruct ipc_perm {\n\tuid_t uid;\n\tgid_t gid;\n\tuid_t cuid;\n\tgid_t cgid;\n\tmode_t mode;\n};")}`);
header("msg", `${inc("sys/ipc.h", "bits/ansi/time_t.h", "bits/types.h", "abi-bits/pid_t.h")}\n\n${extern("typedef unsigned long msglen_t;\ntypedef unsigned long msgqnum_t;\n\nstruct msqid_ds {\n\tstruct ipc_perm msg_perm;\n\ttime_t msg_stime;\n\ttime_t msg_rtime;\n\ttime_t msg_ctime;\n\tmsgqnum_t msg_qnum;\n\tmsglen_t msg_qbytes;\n\tpid_t msg_lspid;\n\tpid_t msg_lrpid;\n};")}`);
header("sem", `${inc("abi-bits/time.h", "abi-bits/ipc.h")}\n\n#define GETPID 1\n#define GETVAL 2\n#define GETALL 3\n#define GETNCNT 4\n#define GETZCNT 5\n#define SETVAL 6\n#define SETALL 7\n\n#define SEM_UNDO 0x1000\n\nstruct sembuf {\n\tunsigned short int sem_num;\n\tshort int sem_op;\n\tshort int sem_flg;\n};\n\nstruct semid_ds {\n\tstruct ipc_perm sem_perm;\n\ttime_t sem_otime;\n\ttime_t sem_ctime;\n\tunsigned long sem_nsems;\n};`);
header("shm", `${inc("bits/ansi/time_t.h", "abi-bits/pid_t.h", "unistd.h", "sys/ipc.h")}\n\n#define SHM_RDONLY 010000\n#define SHM_RND 020000\n#define SHM_R 0400\n#define SHM_W 0200\n#define SHMLBA (getpagesize())\n\n${extern("typedef unsigned long shmatt_t;\n\nstruct shmid_ds {\n\tstruct ipc_perm shm_perm;\n\tsize_t shm_segsz;\n\ttime_t shm_atime;\n\ttime_t shm_dtime;\n\ttime_t shm_ctime;\n\tpid_t shm_cpid;\n\tpid_t shm_lpid;\n\tshmatt_t shm_nattch;\n};")}`);
header("utmp-defines", "#define EMPTY 0\n#define RUN_LVL 1\n#define BOOT_TIME 2\n#define NEW_TIME 3\n#define OLD_TIME 4\n#define INIT_PROCESS 5\n#define LOGIN_PROCESS 6\n#define USER_PROCESS 7\n#define DEAD_PROCESS 8");
header("utmpx", `${inc("abi-bits/pid_t.h", "bits/timeval.h")}\n\n#define __UT_HOSTSIZE 256\n#define __UT_NAMESIZE 32\n#define __UT_LINESIZE 32\n\nstruct utmpx {\n\tshort ut_type;\n\tpid_t ut_pid;\n\tchar ut_line[__UT_LINESIZE];\n\tchar ut_id[4];\n\tchar ut_user[__UT_NAMESIZE];\n\tchar ut_host[__UT_HOSTSIZE];\n\tint ut_session;\n\tstruct timeval ut_tv;\n};\n\n#define ut_name ut_user\n\n#define UTMPX_FILE "/var/run/utmp"\n#define WTMPX_FILE "/var/log/wtmp"`);

// Everything at once, for programs without a libc.
const basic = {
  dev_t: "unsigned long", ino_t: "unsigned long", mode_t: "unsigned int", nlink_t: "unsigned int", uid_t: "unsigned int", gid_t: "unsigned int", pid_t: "int", off_t: "long", blksize_t: "long",
  blkcnt_t: "long", fsblkcnt_t: "unsigned long", fsfilcnt_t: "unsigned long", socklen_t: "unsigned int", rlim_t: "unsigned long", tcflag_t: "unsigned int", speed_t: "unsigned int", cc_t: "unsigned char",
  sa_family_t: "unsigned short", sigset_t: "unsigned long", size_t: "unsigned long",
};
files.set(
  "tsos/abi.h",
  `/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts: all of it, for programs without a libc. */
#ifndef _TSOS_ABI_H
#define _TSOS_ABI_H

${Object.entries(basic).map(([n, c]) => `typedef ${c} ${n};`).join("\n")}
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

${[abi.ERRNO, abi.OPEN, abi.FD, abi.FCNTL, abi.LOCK, abi.AT, abi.ACCESS, abi.SEEK, abi.PROT, abi.MAP, abi.MS, abi.POLL, abi.SIGNAL, abi.SA, abi.SIG_HOW, abi.SS, abi.SI, abi.SI_CODES, abi.SIGEV, abi.WAIT, abi.ID_TYPE, abi.PRIO, abi.RLIMIT, abi.RUSAGE, abi.CLOCK, { TIMER_ABSTIME: abi.TIMER_ABSTIME }, abi.SOCKET, abi.SOCK_FLAGS, abi.MSG, { SOL_SOCKET: abi.SOL_SOCKET }, abi.SO, abi.IPPROTO, abi.IP, abi.TCP, { NCCS: abi.NCCS }, abi.CC, abi.IFLAG, abi.OFLAG, abi.CFLAG, abi.LFLAG, abi.TC].map((o) => defines(o)).join("\n\n")}

${defines(abi.MODE, octal)}

${[abi.STAT, abi.STATVFS, abi.FLOCK, abi.POLLFD, abi.IOVEC, abi.RUSAGE_STRUCT, abi.RLIMIT_STRUCT, abi.TERMIOS, abi.WINSIZE, abi.LINGER, abi.UTSNAME].map((l) => struct(l)).join("\n")}
${struct(abi.MSGHDR, { msg_iov: "\tstruct iovec *msg_iov;" })}
${struct(abi.CMSGHDR)}
${typedef(abi.SIGINFO, "siginfo")}
${struct(abi.SIGACTION)}
${typedef(abi.STACK, "stack")}
typedef struct mcontext {
${fields(abi.MCONTEXT)}
} mcontext_t;
${typedef(abi.UCONTEXT, "ucontext")}

#endif /* _TSOS_ABI_H */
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
  const wrong = [...files].filter(([p, text]) => read(p) !== text).map(([p]) => p);
  for (const d of ["abi-bits", "tsos", "asm"]) for (const f of readdirSync(join(out, d))) if (!files.has(`${d}/${f}`)) wrong.push(`${d}/${f}`);
  if (wrong.length > 0) {
    console.error(`ports/abi isn't what kernel/src/posix/abi.ts says (run node tools/abi.mjs in kernel/): ${wrong.join(", ")}`);
    process.exit(1);
  }
} else {
  for (const [p, text] of files) {
    mkdirSync(dirname(join(out, p)), { recursive: true });
    writeFileSync(join(out, p), text);
  }
  console.log(`${files.size} files in ports/abi`);
}
