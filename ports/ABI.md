# The TypeScriptOS userland ABI

POSIX programs are ELF executables for the CPU the kernel runs on, x86-64 or
aarch64, and run in user mode (ring 3, EL0): they reach the kernel only by its
calls. glibc (`ports/recipes/glibc`, sysdeps `unix/sysv/tsos`) and the kernel
(`kernel/src/posix/`) are the two sides of what's below. The targets are
`x86_64-tsos-gnu` and `aarch64-tsos-gnu`; the preprocessor defines `__tsos__`.

The interface is POSIX's (POSIX.1-2024), not Linux's: a call is a POSIX function
or what one is made of, and what POSIX has no function for isn't there unless
something needs it; then it's as the BSDs have it, where they do. The numbers
are our own. Where programs count on something usual that POSIX doesn't say (that
`SEEK_SET` is 0), it's as they expect; of other values POSIX names but doesn't
give, most are the BSDs'. All are the same on both architectures. All of it is
in one place, with the structures: `kernel/src/posix/abi.ts`, which the kernel
uses as it is. `node tools/abi.mjs` in `kernel/` makes `ports/abi/` from it: the
headers glibc is built with and installs (`bits/`, `sys/`, `tsos/`, and
`arch-syscall.h`, with the calls' numbers), and `tsos/abi.h`, nearly everything
at once for programs without a libc (`kernel/tests/posix/`). Changing anything there
needs glibc rebuilt and, if it's a constant or a structure, everything else
(`jinx revbump glibc`).

## The machine

- The baselines are the kernel's: x86-64 and ARMv8.0-A, little-endian, LP64,
  with 4 KiB pages. On x86-64 a program may use every extension the CPU has,
  as CPUID and XGETBV say (AVX, AVX-512, AMX, APX, and those to come: all
  their state is kept), but MPX; on aarch64 floating point and Advanced SIMD.
- Addresses are below 2^47; the highest page, and the lowest 64 KiB, aren't
  given out. Where things are is another place each time.
- An executable is `ET_EXEC` or `ET_DYN`, with PT_INTERP for the dynamic linker
  (`/lib/ld-tsos-x86-64.so.1`, `/lib/ld-tsos-aarch64.so.1`), or starts with
  `#!`. PT_GNU_STACK is ignored; the stack grows on demand, to 8 MiB.
- At the entry point the stack pointer points to argc, argv, 0, envp, 0, and
  pairs of a kind and a value, up to kind 0 (System V's auxiliary vector):
  where the program headers are, how big one is and how many there are, the page
  size, where the dynamic linker is, the entry point, whether the program was
  given rights its caller hasn't, 16 random bytes, the executable's path, and
  what a signal's frame takes at most (`AT_MINSIGSTKSZ`, which
  `sysconf(_SC_MINSIGSTKSZ)` gives). All other registers are 0, the FPU's and
  the vectors as they start (MXCSR 0x1F80, the x87 control word 0x37F).
- The thread pointer is fs's base, which `thread_pointer` sets, or `tpidr_el0`,
  which programs set themselves.
- On x86-64 a program may run 32-bit code besides (as Wine runs Windows'
  programs), in compatibility mode: in the GDT's 32-bit code segment
  (`GSEL(GUCODE32_SEL, SEL_UPL)`, 0x3b), or in one of its LDT's. 64-bit code
  is `GUCODE_SEL`'s (0x4b), and the stack and data either's `GUDATA_SEL`'s
  (0x53), which is flat (4 GiB) and 32-bit, as 32-bit code wants it (0x43 is
  such data too). `sysarch(op, void *)` (`<machine/sysarch.h>`, the BSDs')
  has FreeBSD's operations: `I386_GET_LDT` and `I386_SET_LDT` read and write
  so many descriptors of its LDT from one on (`struct i386_ldt_args`; 8192 of
  them, empty at first, a fork's copied, gone with exec; setting a null
  pointer's empties them, and with `start` and `num` 0 all of them): each is 0
  or code that isn't conforming or data, of ring 3's (EINVAL, EACCES), present
  or not, whose accessed bit is set. `AMD64_GET_FSBASE` and the like read and
  write FS's and GS's bases where the argument points (below 2^47), and make
  the segment register null; FS's is the thread pointer. Where the CPU has
  FSGSBASE, its instructions are programs' too. Selectors, bases and
  descriptors that can't be are found as they're loaded, as the CPU would:
  the thread hears of it as of the CPU's exception. Calls are made from 64-bit
  code (an AMD CPU has none in 32-bit code; on Intel's they're 64-bit code's
  calls, and go on in it). There are no 32-bit programs.

## Calls

| | x86-64 | aarch64 |
|---|---|---|
| instruction | `sysenter` | `svc #0` |
| number | rax | x8 |
| arguments | rdi, rsi, rdx, rcx, r8, r9 | x0 to x5 |
| the stack pointer, and where to go on | r10, r11 | |
| result | rax | x0 |
| the error's number | r10 | x1 |
| lost | rcx, rdx | |

The error's number is 0 if there's none. If there is one, the result is what
POSIX has the function return then: -1 (which is `MAP_FAILED`, too), but a null
pointer of `getcwd`, and the error's number of `thread_create`, `sleep`,
`thread_kill`, `allocate`, `ttyname` and `ptsname`, which are `pthread_create`,
`clock_nanosleep`, `pthread_kill`, `posix_fallocate`, `ttyname_r` and
`ptsname_r`, and give 0 otherwise. Every other register is kept, the vectors
too. A call the kernel doesn't know gives -1 and ENOSYS.

`sysenter` says neither where it was nor what the stack pointer was, so the
program does: rsp doesn't count after it, r10 does. (rcx and rdx are what
`sysexit` takes for the way back.) An AMD CPU has none of it in 64-bit mode,
where it's an invalid instruction: the kernel sees to that, and a program
needn't know (it takes longer).

`abi.ts` lists the calls with their arguments; throughout,

- a (dirfd, path) is what POSIX's *at() functions mean by it, and the file
  dirfd itself where path is a null pointer;
- times, and how long to wait, are signed 64-bit nanoseconds in a register,
  negative waits having no end;
- signal sets are 64 bits in a register, signal n being bit n - 1;
- flags that aren't known are errors.

So there is one `stat`, `chmod`, `poll` and so on, whatever number of functions
POSIX makes of it. What's behind some of them:

- `atomic_wait` and `atomic_notify` are JavaScript's: a thread sleeps while an
  int has the value expected, until notified, a signal comes, or a time, which
  a clock may say (with `TIMER_ABSTIME`). All of pthreads is made of them.
- `thread_create(entry, argument, sp, tp, number)` starts a thread of the process
  at `entry` with the argument as a function has it, and those two registers; the
  thread's number is at `number` before it runs. `thread_exit(word)` ends the one it's
  called in, and then makes that int 0 and notifies who waits for it.
  `thread_robust` says where a thread keeps the robust mutexes it has: when it
  ends, each one's word gets 0x40000000, if its number is in the low 30 bits, and
  a waiter is notified.
- `mmap`: all there is of a file is its pages in memory, which MAP_SHARED
  mappings share with `read` and `write`; its times change with the first
  write to a page through a mapping only. `shm_open`'s objects have names of
  their own, in no directory.
- `exec` runs the file (dirfd, path).
- `alarm` is what `alarm()` and `setitimer(ITIMER_REAL)` set.
- `chroot` is the BSDs': root's only; `/` is that directory from then on, and
  `..` above it and absolute symbolic links stay in it.
- `getpeereid` is the BSDs': whose a connected UNIX stream's other end was, as it
  connected, or listened (the effective IDs).
- `power`, `sethostname`, `set_groups`, `available` (how much a read would
  give), `tcsetctty`, `interfaces` and `interface_addresses` (the network's,
  and their IPv6 addresses) and `system` (memory, processes) aren't POSIX's.
  `<tsos/system.h>` declares functions for `interfaces`, `system` and `power`.
  `system`'s `memory` is all the machine has, `memory_free` what programs can
  still get, which is less than what isn't used: the kernel keeps a part.

There is no brk, clone, epoll, memfd, netlink or getrandom, and no /proc or
/sys. glibc's `flock()` locks the file as `F_OFD_SETLK` does, and its
`getifaddrs()` asks `interfaces` and `interface_addresses`. Its `malloc` has
`mmap` only; `posix_spawn` is `fork` and `exec`; named semaphores are shared memory objects, with names that
begin with `sem.`.

As the BSDs have them:

- `ioctl(fd, request, argument)` is for devices (below). The request says which
  way the argument goes and how big it is, as `<sys/ioccom.h>` puts it together,
  so the kernel copies it before and after without knowing what it is. What there
  are POSIX functions for (`TIOCGWINSZ` and the like, `FIONREAD`, `FIONBIO`) is
  glibc's `ioctl()` by those, with numbers of their own.
- `mount(type, directory, flags, data)` and `unmount(directory, flags)` are
  `<sys/mount.h>`'s. The flags are `MNT_RDONLY`, `MNT_NOSUID` and `MNT_NODEV`;
  `data` is a `struct mount_args` whatever the type: what's mounted, and the type's
  options as text. Only root mounts, and what's in use isn't unmounted (EBUSY).

## Signals

They're numbered as the BSDs do. 32 and 33 are the libc's, 34 (SIGRTMIN) to 64
(SIGRTMAX) queue.

A libc tells the kernel with `signal_entry` where handlers are to be entered.
There it has, as a function would (rdi, rsi, rdx, rcx; x0 to x3), the signal,
where its `siginfo_t` is, where the `ucontext_t` of what it interrupts is, and
the handler; the stack pointer is where the siginfo_t is, 16-byte aligned, with
the ucontext_t after it. After calling the handler the entry calls
`signal_return` with the ucontext_t, as it left or changed it. `uc_mcontext` has
the registers: on x86-64 in the order instructions number them (rax, rcx, rdx,
rbx, rsp, rbp, rsi, rdi, r8 to r15), then rip, rflags, and where an XSAVE area
is (in its standard format, 64-byte aligned, above the ucontext_t) with
everything of the CPU's (the x87, SSE, AVX, AVX-512, AMX, APX...), and how big
it is: the CPU's size, which `signal_return` wants again (a null pointer: the
FPU and vectors as a program starts); then the exception that raised the
signal (its vector, all ones if none did) and its error code, the segment
registers (cs, ss, ds, es, fs and gs) and fs's and gs's bases, as
`signal_return` puts them back. A handler starts in 64-bit code, ds and es null,
fs's base the thread pointer and fs null, gs as it was. On aarch64 x0 to x30, sp, pc and pstate,
then the vectors, fpcr and fpsr. A stack too small for a frame (an alternate
one included) ends the process with SIGSEGV, and `sigaltstack` refuses one
smaller than `AT_MINSIGSTKSZ` (ENOMEM). An invalid instruction is SIGILL with ILL_ILLOPC on both.

## Files

`/dev` has null, zero, full, random, urandom, console, tty, ptmx (which is
`posix_openpt`), fd (with stdin, stdout and stderr), pts, and:

- the disks, partitions and CD drives there are, as block devices (`sda`, `sda1`,
  `sr0`; root's), as they come and go. They're read, written and mapped at any
  offset, and end where the disk does: a write there is ENOSPC, and O_TRUNC does
  nothing. One that's mounted, or overlaps what is, isn't opened for writing
  (EBUSY), nor mounted while it's open for that. When the last who wrote to one
  has closed it, it's written back, and its partition table read again. `fsync`
  makes sure it's there. The files of a filesystem on one have its number as
  `st_dev`. `<sys/disk.h>` has FreeBSD's `DIOCGSECTORSIZE`,
  `DIOCGMEDIASIZE` and `DIOCGFLUSH`.
- `dsp0`, `dsp1` and so on (`dsp` is the first), an output for sound each, as Open
  Sound System 4 has them (`<sys/soundcard.h>` is the port `oss`'s), for playing
  only. Any number of programs may have one open. Samples may be of any of OSS's
  formats but the compressed ones, 4 to 192 kHz, 1 to 8 channels: they're
  converted. What's written and not played yet is half a second at the most. There
  are no mixer devices: volumes are Volume Control's, which shows each program that
  plays by its name.
- `dri/card0` and so on, and `dri/renderD128` and so on, a GPU each, as DRM has them
  (`<drm.h>` is the port `libdrm`'s; ioctl's numbers are the BSDs'), where there's one
  with a driver, once the POSIX kernel has asked for them: natively a virtio GPU with 3D
  (`virtio_gpu`), on the web what the browser gives with WebGPU (`webgpu`). Both have
  `DRM_IOCTL_VERSION`, `GET_UNIQUE` (`pci:0000:00:01.0`; `webgpu`'s is empty, as no bus is
  known), `GET_CAP`, magic numbers and masters, and buffers' `GEM_CLOSE` and `PRIME`
  calls; `webgpu` has its own `DRM_IOCTL_WEBGPU_INFO` (`<webgpu_drm.h>`) besides, what the
  browser tells of the GPU. Both draw what virgl's commands say, by virtio-gpu's calls
  (`<virtgpu_drm.h>`): `GETPARAM`,
  `GET_CAPS`, `RESOURCE_CREATE`, `RESOURCE_INFO`, `MAP` (and mmap at the offset it
  gives), `TRANSFER_TO_HOST`, `TRANSFER_FROM_HOST`, `WAIT` and `EXECBUFFER`, without
  fences that are files. There are no blobs, and no displays (EOPNOTSUPP).
- the serial ports there are, as they come and go: `ttyACM0`, `ttyACM1` and so on for
  CDC ACM's (modems, boards that speak USB themselves), `ttyUSB0` and so on for USB
  converters' (FTDI, Prolific, WCH, Silicon Labs). They're terminals: termios sets the
  line (the speed is `c_ospeed`; CSIZE, PARENB, PARODD, CSTOPB, CRTSCTS), and what the
  port can't do is put back as it is (CRTSCTS where it has no RTS/CTS flow control). They
  open at 9600 baud, 8N1, CLOCAL and HUPCL, DTR and RTS up; B0 drops DTR and RTS, and so
  does the last close (HUPCL), once what was written is gone. `<sys/ioctl.h>` has the
  BSDs' `TIOCMGET`, `TIOCMSET`, `TIOCMBIS` and `TIOCMBIC` (`TIOCM_DTR`, `TIOCM_RTS`,
  `TIOCM_CTS`, `TIOCM_DSR`, `TIOCM_CAR`, `TIOCM_RNG`), `TIOCSDTR` and `TIOCCDTR`,
  `TIOCSBRK` and `TIOCCBRK`; on a pseudo-terminal the modem lines' are ENOTTY, and a
  break does nothing. A break that comes is as IGNBRK and BRKINT say. A port that's
  unplugged hangs its terminal up.

Sockets are AF_UNIX (streams, datagrams, sequenced packets), AF_INET and AF_INET6
(TCP and UDP: no raw sockets or multicast). An AF_INET6 socket is for IPv4 too, by
IPv4-mapped addresses, unless `IPV6_V6ONLY` is set, which it can be until it's bound.
A link-local address needs its `sin6_scope_id`, unless there's one interface only.
127.0.0.0/8, ::1 and the machine's own addresses stay in this kernel (but `MSG_OOB`
works only there); the rest is the desktop's network stack's, as are interfaces and
routes, which its DHCP client and routers' advertisements configure.
