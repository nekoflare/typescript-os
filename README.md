# JSOS

An operating system written in TypeScript/JavaScript and compiled ahead of time
to native code through LLVM IR.

## Layout

- `compiler/` — `jsosc`, the JS → LLVM IR compiler (Rust, parser: oxc)
- `runtime/src/` — the runtime the generated code links against (C for now; `gc.c` is the heap, `jsstring.c` the strings, `object.c` objects, arrays and properties, `function.c` calls and closures, `builtins.c` the built-in objects, `map.c` Map, Set, WeakMap and WeakSet, `exception.c` throw/try and the Error objects, `symbol.c` symbols, `iterator.c` the iterator protocol, `math.c` Math, `regexp.c` RegExp objects and matching, `number.c`/`numparse.c` number-to-string and back)
- `kernel/` — the kernel: `src/*.ts` (TypeScript, the kernel proper; npm packages it imports are bundled in by esbuild, with the host globals they expect from `src/globals.ts`; `src/fb.ts` draws on the framebuffer, and `src/react-fb.ts` renders React on it with a flexbox subset; `src/shell/` is the desktop: windows, a taskbar and apps, in React; `src/input.ts` the keyboard and mouse; `src/hw/` drivers in TypeScript: ACPI tables, PCI over ECAM, the APICs and interrupt routing, PS/2 keyboard and mouse, vmmouse, power off, the e1000 NICs; `src/net/` the network stack over any NIC driver: Ethernet, ARP, IPv4, ICMP, UDP, TCP and a DHCP client, with packets declared through restructure; sockets for apps (`socket.ts`), and a DNS resolver and an HTTP/1.1 client on them, which the terminal's `curl` uses; `src/block/` disks (AHCI, USB), partitions and their cache; `src/fs/` the filesystem, in an agent of its own, and its drivers (tmpfs, ext2, FAT); `src/riscv/` a riscv64 (RVA23U64) emulator, with a JIT for x86-64 and aarch64, and `src/posix/` the POSIX kernel whose programs run on it (with sockets over the same network stack), with `src/term/` the terminal they show; `src/wayland/` a Wayland server and compositor, whose clients' windows are the desktop's), `platform/` (Limine entry, serial, heap memory, framebuffer and shaped TrueType text, time in C, raw port/MSR/physical memory access for the TS drivers (`hw.c`), the IDT and interrupt entry (`irq.c`), with stb_truetype and kb_text_shape in `platform/third_party/`), `fonts/` (DejaVu Sans, Sans Mono and Serif; Noto Sans fallbacks for Arabic, Hebrew, Devanagari and Thai), `linker.ld`, `Makefile`
- `runtime/tests/` — C unit tests for the runtime (each defines `jsos_main`)
- `tests/cases/` — end-to-end test programs (`*.js` + `*.expected`; a line `// expect-trap MESSAGE` means the program must trap with that message, e.g. `Uncaught TypeError: ...` for an uncaught exception). Each runs on the host and, as a kernel of its own, in QEMU, with the same output. `node tests/node.mjs CASE.js` writes the `.expected` node gives it (`--check` compares)
- `tests/test262.py` — runs test262 (or the directories given) through jsosc; what's known to fail is in `tests/test262.known`
- `ports/` — the userland: GNU programs for `riscv64-tsos-mlibc`, built with Jinx (`ports/README.md`; `ports/ABI.md` is the interface to the kernel)
- `tests/posix/` — riscv64 programs (without a libc) for the POSIX kernel, run on the host, interpreted and by the JIT (aarch64's too, under qemu-aarch64); `expected` is what they have to print
- `tests/errors/` — programs jsosc must reject (first line: `// error LINE:COL: MESSAGE`)
- `DESIGN.md` — what's decided about how the system is made; nothing deviates from it
- `TODO.md` — everything missing, known bugs and open decisions

## Usage

    cd compiler
    cargo run -- input.js -o out.ll
    clang -O2 -march=x86-64-v3 out.ll ../runtime/src/ops.c ../runtime/src/jsstring.c ../runtime/src/object.c ../runtime/src/function.c ../runtime/src/builtins.c ../runtime/src/map.c ../runtime/src/exception.c ../runtime/src/symbol.c ../runtime/src/math.c ../runtime/src/regexp.c ../runtime/src/iterator.c ../runtime/src/number.c ../runtime/src/numparse.c ../runtime/src/jsmath.c ../runtime/src/global.c ../runtime/src/typedarray.c ../runtime/src/gc.c ../runtime/src/host.c -o out
    cargo test          # runs tests/cases/*.js (also on aarch64 and riscv64, with qemu-user), tests/errors/*.js, runtime/tests/*.c, tests/posix/ and boots the kernel

The kernel (needs clang, ld.lld, xorriso, curl and QEMU with KVM on an x86-64-v3 host; the first build downloads Limine's binary release into `kernel/build/`):

    cd kernel
    npm install         # tsc, esbuild and the npm packages the kernel uses
    make run            # build build/jsos.iso and boot the desktop (keyboard and mouse), serial on stdio
    make run INITRAMFS= # the same without the userland, if it was built (below)
    make test           # boot headless and compare the serial output with test.expected
    make cases          # boot each tests/cases/*.js as its own kernel (build/cases/NAME.serial)
    make fstest         # random operations on FAT and ext2 images, checked by fsck.fat and e2fsck
    make perf           # profile the scripted session (tools/profile.py)

Options for a boot go in fw_cfg (`QEMUFLAGS`: `-fw_cfg name=opt/jsos/NAME,string=VALUE`): `look` (classic, original, modern), `mode` (WIDTHxHEIGHTxBPP), `scale` (percent), `logon` (who logs on without being asked), `verify` (1: check every repaint).

The userland (bash, coreutils, nano, vim, make, GTK 3, ... as riscv64 programs, which the kernel emulates) is optional and built on its own, with [Jinx](https://github.com/Mintsuki/Jinx). That needs user namespaces and what Jinx needs (`ports/README.md` has the list: the usual Unix tools, curl, wget, git, zstd, perl; no root); it downloads the sources and a Debian image to build in, builds a cross toolchain first (binutils, GCC, mlibc) and takes about half an hour:

    mkdir -p ports/build-riscv64 && cd ports/build-riscv64
    ../build-support/mkinitramfs.sh # makes initramfs.tar (about 175 MB)
    cd ../../kernel && make run     # puts it in the ISO (2560 MB of memory): Ctrl+Alt+B, or the icon, opens Bash
                                    # (gtk3-demo, weston-terminal, ...: in the Start menu, too)

The system starts with a logon screen: `root` and `user`, neither with a password at first. Users (in the Start menu) adds, changes and removes accounts and sets passwords; they're the ones in `/etc/passwd`, `/etc/shadow` and `/etc/group`, so `useradd`, `passwd` and so on do the same. Whoever is logged on is who programs run as; "Bash (Administrator)" is root's, for whoever knows root's password once there is one. `-fw_cfg name=opt/jsos/logon,string=user` logs on without asking.

There's one filesystem (`kernel/src/fs/`), which an agent of its own has, for the desktop's apps (Files, Notepad, Paint, Terminal, ...) and the POSIX programs alike: paths, mounts, owners and permissions are POSIX's. The root is in memory (tmpfs), and gone at power off; FAT volumes on disks are mounted on `/mnt/sda1` and so on. `kernel/src/fs/driver.ts` says how to add other kinds.

The default image has no compiler. One with GCC and binutils (about 350 MB, and some seconds more at boot), beside it:

    cd ports/build-riscv64
    IMAGE=initramfs-gcc.tar PKGS_TO_INSTALL="bc cmatrix fastfetch gcc lua m4 make nyancat tree vim" ../build-support/mkinitramfs.sh
    cd ../../kernel && make run INITRAMFS=../ports/build-riscv64/initramfs-gcc.tar

`ports/README.md` says how to build, change and try single packages.

`make ARCH=aarch64` (or `riscv64`) builds into `build/ARCH/` for UEFI, `make ARCH=aarch64 run` boots it in QEMU's `virt` machine with QEMU's edk2, and `make ARCH=aarch64 image`/`run-image` is the Linux boot protocol route (QEMU's `-kernel`). `QEMUFLAGS=...` changes QEMU's machine and devices. riscv64 doesn't build a working kernel yet (see TODO.md).

Hardware/host functions come from the special module `jsos:intrinsics`
(for the host: `print`, which writes ToString of its argument and a newline, and `gc`, which forces a collection; the kernel's are in `kernel/src/intrinsics.d.ts`).

## License

MIT (see `LICENSE`). Vendored third-party code keeps its own license header
(`runtime/src/jsmath.c`: Arm's pow from musl, MIT).
