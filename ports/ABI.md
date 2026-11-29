# The TypeScriptOS userland ABI

POSIX programs are riscv64 ELF executables, which the kernel emulates
(`kernel/src/riscv/`: an interpreter, and a JIT on x86-64 and aarch64) on every
architecture it runs on. Nothing in userland runs natively, so a program can
reach the kernel only by `ecall`. mlibc (`ports/recipes/mlibc`, sysdeps
`tsos`) and the kernel (`kernel/src/posix/`) are the two sides of what's
below. The target is `riscv64-tsos-mlibc`; the preprocessor defines
`__tsos__`.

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
- At the entry point `sp` points to argc, argv, 0, envp, 0, auxv (AT_PHDR,
  AT_PHENT, AT_PHNUM, AT_PAGESZ, AT_BASE, AT_ENTRY, AT_UID, AT_EUID, AT_GID,
  AT_EGID, AT_SECURE, AT_RANDOM, AT_EXECFN, AT_HWCAP, AT_CLKTCK, AT_PLATFORM),
  as on Linux.

## System calls

`ecall` with the number in a7 and the arguments in a0 to a5; the result, or
`-errno`, is in a0. Every other register is preserved. Numbers, structures
and constants are Linux's for riscv64 (asm-generic) for every call that Linux
has too, so ported programs also run under `qemu-riscv64`; calls of our own,
when there are any, start at 0x1000. A call the kernel doesn't know returns
`-ENOSYS`. `kernel/src/posix/syscalls.ts` has the list of those it does.

What differs from Linux:

- uname: sysname `TypeScriptOS`, machine `riscv64`.
- `mmap`: all there is of a file is its pages in memory, which MAP_SHARED
  mappings share with `read` and `write`; its times change with the first
  write to a page through a mapping only.
- `clone` takes the flags of `fork` and `vfork`, and of a thread (CLONE_VM |
  CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD, with SETTLS,
  PARENT_SETTID, CHILD_SETTID, CHILD_CLEARTID); nothing in between.
- Sockets: AF_UNIX (streams, datagrams, sequenced packets) and AF_INET (TCP
  and UDP: no IPv6, raw sockets, multicast or netlink). 127.0.0.0/8 and the
  machine's own addresses stay in this kernel (but `MSG_OOB` works only
  there); the rest is the desktop's network stack's. Interfaces are asked
  about by `SIOCGIF*` ioctls and `/proc/net` (dev, route, tcp, udp); they, and
  routes, are configured by the desktop's DHCP client only.
- No epoll, inotify, io_uring, rseq, robust futexes, ptrace, namespaces.
- Signal frames are Linux's `rt_sigframe` (siginfo, then ucontext with the
  RISC-V sigcontext), returning through `sa_restorer` or, without one, a
  trampoline the kernel maps.

Changing anything here changes both sides: it comes first here.
