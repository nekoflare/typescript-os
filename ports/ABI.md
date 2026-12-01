# The TypeScriptOS userland ABI

POSIX programs are riscv64 ELF executables, which the kernel emulates
(`kernel/src/riscv/`: an interpreter, and a JIT on x86-64 and aarch64) on every
architecture it runs on. Nothing in userland runs natively, so a program can
reach the kernel only by `ecall`. mlibc (`ports/recipes/mlibc`, sysdeps
`tsos`) and the kernel (`kernel/src/posix/`) are the two sides of what's
below. The target is `riscv64-tsos-mlibc`; the preprocessor defines
`__tsos__`.

The interface is POSIX's (POSIX.1-2024), not Linux's: a call is a POSIX function
or what one is made of, and what POSIX has no function for isn't there unless
something needs it; then it's as the BSDs have it, where they do. The numbers
are our own, and all of them, with the structures, are in one place,
`kernel/src/posix/abi.ts`, which the kernel uses as it is. `node tools/abi.mjs`
in `kernel/` makes `ports/abi/` from it: the headers mlibc is built with and
installs (`abi-bits/`, `asm/`, `sys/`, `tsos/calls.h`), and `tsos/abi.h`, nearly
everything at once for programs without a libc (`tests/posix/`). Changing anything there needs mlibc rebuilt and, if it's
a constant or a structure, everything else (`jinx revbump mlibc`).

## The machine

- The RVA23U64 profile (with Zifencei), lp64d, little-endian, 4 KiB pages:
  RV64GC, the B extensions (Zba, Zbb, Zbs), vectors (V 1.0, VLEN 128, with
  Zvfhmin, Zvbb and Zvkt), Zfhmin, Zfa, Zicond, Zcb, Zimop and Zcmop, Zawrs,
  Zicntr and Zihpm, the cache block operations (64-byte blocks), pointer
  masking (Supm). Ports are built with GCC for `-march=rva23u64`: this
  machine is the only one they run on, so there is no lower baseline to keep.
  Misaligned loads and stores work, slowly. `rdtime` ticks at 10 MHz;
  `rdcycle` and `rdinstret` count time too.
- Addresses are below 4 GiB: anything above is never mapped.
- An executable is `ET_EXEC` or `ET_DYN`, with PT_INTERP for the dynamic
  linker (`/usr/lib/ld.so`), or starts with `#!`. PT_GNU_STACK is ignored
  but for its size; the stack is 8 MiB and grows on demand.
- At the entry point `sp` points to argc, argv, 0, envp, 0, and pairs of a kind
  (`<abi-bits/auxv.h>`) and a value, up to kind 0: where the program headers
  are, how big one is and how many there are, the page size, where the dynamic
  linker is, the entry point, whether the program was given rights its caller
  hasn't, 16 random bytes, and the executable's path.

## Calls

`ecall` with the number in a7 and the arguments in a0 to a5. The result comes
back in a0 and an error number, or 0, in a1; every other register is kept. A
call the kernel doesn't know gives ENOSYS. `abi.ts` lists them with their
arguments; throughout,

- a (dirfd, path) is what POSIX's *at() functions mean by it, and the file
  dirfd itself where path is a null pointer;
- times, and how long to wait, are signed 64-bit nanoseconds in a register,
  negative waits having no end;
- signal sets are 64 bits in a register, signal n being bit n - 1;
- flags that aren't known are errors.

So there is one `stat`, `chmod`, `poll` and so on, whatever number of functions
POSIX makes of it. What's behind some of them:

- `atomic_wait` and `atomic_notify` are JavaScript's: a thread sleeps while an
  int has the value expected, until notified. All of pthreads is made of them.
- `thread_create(entry, argument, sp, tp)` starts a thread of the process at
  `entry` with the argument in a0 and those two registers; `thread_exit` ends
  the one it's called in.
- `mmap`: all there is of a file is its pages in memory, which MAP_SHARED
  mappings share with `read` and `write`; its times change with the first
  write to a page through a mapping only. `shm_open`'s objects have names of
  their own, in no directory.
- `exec` runs the file (dirfd, path).
- `alarm` is what `alarm()` and `setitimer(ITIMER_REAL)` set.
- `power`, `sethostname`, `set_groups`, `available` (how much a read would
  give), `tcsetctty`, `interfaces` (the network's) and `system` (memory,
  processes) aren't POSIX's. `<tsos/system.h>` declares functions for the last
  two and `power`.

There is no brk, clone, futex, epoll, memfd, netlink or getrandom, and no /proc or
/sys. mlibc's `flock()` locks the file as `F_OFD_SETLK` does, and its
`getifaddrs()` asks `interfaces`.

As the BSDs have them:

- `ioctl(fd, request, argument)` is for devices (below). The request says which
  way the argument goes and how big it is, as `<sys/ioccom.h>` puts it together,
  so the kernel copies it before and after without knowing what it is. What there
  are POSIX functions for (`TIOCGWINSZ` and the like, `FIONREAD`, `FIONBIO`) is
  mlibc's `ioctl()` by those, with numbers of their own.
- `mount(type, directory, flags, data)` and `unmount(directory, flags)` are
  `<sys/mount.h>`'s. The flags are `MNT_RDONLY`, `MNT_NOSUID` and `MNT_NODEV`;
  `data` is a `struct mount_args` whatever the type: what's mounted, and the type's
  options as text. Only root mounts, and what's in use isn't unmounted (EBUSY).

## Signals

1 to 15 are what they've always been; SIGUSR1 and the others POSIX has follow.
32 and 33 are the libc's, 34 (SIGRTMIN) to 64 (SIGRTMAX) queue.

A libc tells the kernel with `signal_entry` where handlers are to be entered.
There, `a0` has the signal, `a1` points to its `siginfo_t`, `a2` to the
`ucontext_t` of what it interrupts, and `a3` is the handler; `sp` is where the
siginfo_t is, 16-byte aligned, with the ucontext_t after it. After calling the
handler the entry calls `signal_return` with the ucontext_t, as it left or
changed it. In `uc_mcontext`, the program counter has x0's place.

## Files

`/dev` has null, zero, full, random, urandom, console, tty, ptmx (which is
`posix_openpt`), fd (with stdin, stdout and stderr), pts, and:

- the disks, partitions and CD drives there are, as block devices (`sda`, `sda1`,
  `sr0`; root's), as they come and go. They're read, written and mapped at any
  offset, and end where the disk does: a write there is ENOSPC, and O_TRUNC does
  nothing. One that's mounted, or overlaps what is, isn't opened for writing
  (EBUSY), nor mounted while it's open for that. When the last who wrote to one
  has closed it, it's written back, and its partition table read again. `fsync`
  makes sure it's there. `<sys/disk.h>` has FreeBSD's `DIOCGSECTORSIZE`,
  `DIOCGMEDIASIZE` and `DIOCGFLUSH`.
- `dsp0`, `dsp1` and so on (`dsp` is the first), an output for sound each, as Open
  Sound System 4 has them (`<sys/soundcard.h>` is the port `oss`'s), for playing
  only. Any number of programs may have one open. Samples may be of any of OSS's
  formats but the compressed ones, 4 to 192 kHz, 1 to 8 channels: they're
  converted. What's written and not played yet is half a second at the most. There
  are no mixer devices: volumes are Volume Control's, which shows each program that
  plays by its name.

Sockets are AF_UNIX (streams, datagrams, sequenced packets) and AF_INET (TCP and
UDP: no IPv6, raw sockets or multicast). 127.0.0.0/8 and the machine's own
addresses stay in this kernel (but `MSG_OOB` works only there); the rest is the
desktop's network stack's, as are interfaces and routes, which its DHCP client
configures.
