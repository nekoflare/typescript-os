# JSOS

An operating system written in TypeScript/JavaScript and compiled ahead of time
to native code through LLVM IR.

## Layout

- `compiler/` — `jsosc`, the JS → LLVM IR compiler (Rust, parser: oxc)
- `runtime/src/` — the runtime the generated code links against (C for now; `gc.c` is the heap, `jsstring.c` the strings, `object.c` objects, arrays and properties, `function.c` calls and closures, `builtins.c` the built-in objects, `map.c` Map, Set, WeakMap and WeakSet, `exception.c` throw/try and the Error objects, `symbol.c` symbols, `iterator.c` the iterator protocol, `math.c` Math, `regexp.c` RegExp objects and matching, `number.c`/`numparse.c` number-to-string and back)
- `kernel/` — the kernel: `src/*.ts` (TypeScript, the kernel proper; npm packages it imports are bundled in by esbuild, with the host globals they expect from `src/globals.ts`; `src/fb.ts` draws on the framebuffer, with text from `src/font/` (TrueType fonts read, shaped with OpenType and bidi, and rasterized), and `src/react-fb.ts` renders React on it with a flexbox subset; `src/shell/` is the desktop: windows, a taskbar and apps, in React; `src/input.ts` the keyboard and mouse; `src/hw/` drivers in TypeScript: ACPI tables (and their AML, through `packages/acpi.js`), PCI over ECAM, the APICs and interrupt routing, PS/2 keyboard and mouse, vmmouse, power off, the e1000 NICs; `src/net/` the network stack over any NIC driver: Ethernet, ARP, IPv4, ICMP, UDP, TCP and a DHCP client, with packets declared through restructure; sockets for apps (`socket.ts`), and a DNS resolver and an HTTP/1.1 client on them, which the terminal's `curl` uses; `src/block/` disks (AHCI, USB), partitions and their cache; `src/fs/` the filesystem, in an agent of its own, and its drivers (tmpfs, ext2, FAT); `src/posix/` the POSIX kernel, whose programs run in user mode (with sockets over the same network stack), with `src/term/` the terminal they show; `src/wayland/` a Wayland server and compositor, whose clients' windows are the desktop's), `platform/` (Limine entry, serial, heap memory, the framebuffer's presenting, pointer and panic screen, time in C, raw port/MSR/physical memory access for the TS drivers (`hw.c`), the IDT and interrupt entry (`irq.c`)), `fonts/` (DejaVu Sans, Sans Mono and Serif; Noto Sans fallbacks for Arabic, Hebrew, Devanagari and Thai), `linker.ld`, `Makefile`
- `packages/` — npm packages of our own, which know nothing of the kernel: `acpi.js`, the AML interpreter (`npm test` in it; the kernel's `make` builds it)
- `runtime/tests/` — C unit tests for the runtime (each defines `jsos_main`)
- `tests/cases/` — end-to-end test programs (`*.js` + `*.expected`; a line `// expect-trap MESSAGE` means the program must trap with that message, e.g. `Uncaught TypeError: ...` for an uncaught exception). Each runs on the host and, as a kernel of its own, in QEMU, with the same output. `node tests/node.mjs CASE.js` writes the `.expected` node gives it (`--check` compares)
- `tests/test262.py` — runs test262 (or the directories given) through jsosc; what's known to fail is in `tests/test262.known`
- `ports/` — the userland: GNU programs for `x86_64-tsos-gnu` and `aarch64-tsos-gnu`, built with Jinx (`ports/README.md`; `ports/ABI.md` is the interface to the kernel)
- `tests/posix/` — programs (without a libc) for the POSIX kernel, which run on one of their own that has nothing else in it, in QEMU; `expected` is what they have to print
- `tests/errors/` — programs jsosc must reject (first line: `// error LINE:COL: MESSAGE`)
- `DESIGN.md` — what's decided about how the system is made; nothing deviates from it
- `TODO.md` — everything missing, known bugs and open decisions

## Usage

    cd compiler
    cargo run -- input.js -o out.ll
    clang -O2 out.ll ../runtime/src/ops.c ../runtime/src/jsstring.c ../runtime/src/object.c ../runtime/src/function.c ../runtime/src/builtins.c ../runtime/src/map.c ../runtime/src/exception.c ../runtime/src/symbol.c ../runtime/src/math.c ../runtime/src/regexp.c ../runtime/src/iterator.c ../runtime/src/number.c ../runtime/src/numparse.c ../runtime/src/jsmath.c ../runtime/src/global.c ../runtime/src/typedarray.c ../runtime/src/gc.c ../runtime/src/host.c -o out
    cargo test          # runs tests/cases/*.js (also on aarch64, riscv64 and loongarch64, with qemu-user), tests/errors/*.js, runtime/tests/*.c, tests/posix/ and boots the kernel

The kernel (needs clang, ld.lld, sfdisk, mtools, mke2fs (e2fsprogs 1.47.1 or later, with libarchive), curl and QEMU with KVM on an x86-64 host, and what Jinx needs (`ports/README.md`): the first build has Jinx build Limine, the ports' `host:limine`, in `ports/build-x86_64/`, which takes a few minutes):

    cd kernel
    npm install         # tsc, esbuild and the npm packages the kernel uses
    make run            # build the disk image and boot the desktop (keyboard and mouse), serial on stdio
    make run ROOTFS=    # the same without the userland, if it was built (below)
    make run UEFI=yes   # with UEFI firmware (OVMF) rather than BIOS; DISKS=usb boots from a USB stick
    make new-image      # the image as it was at first: what's done in it stays otherwise
    make test           # boot headless and compare the serial output with test.expected
    make cases          # boot each tests/cases/*.js as its own kernel (build/cases/NAME.serial)
    make fstest         # random operations on FAT and ext2 images, checked by fsck.fat and e2fsck
    make usbtest        # the USB core and class drivers against simulated devices (V=1: all of it)
    make perf           # profile the scripted session (tools/profile.py)

The image (`build/jsos-rootfs.img`; `build/jsos.img` without the userland) is a whole disk: an MBR, a FAT partition with Limine and the kernel, which BIOS and UEFI both boot, and the root, an ext2 one. Written to a disk or a USB stick (`dd if=build/jsos-rootfs.img of=/dev/... bs=4M`) it's a system that runs from there, and keeps what's done in it. `make` puts a new kernel in it, and makes it anew when the userland's archive is another (the old one stays, as `.old`). With the userland, Install TypeScriptOS (on the desktop) puts the system on another disk, or on a partition of one, with its packages: for UEFI a GPT and Limine's EFI loader, for BIOS an MBR and Limine's BIOS side, as the computer started the image.

Options for a boot go in fw_cfg (`QEMUFLAGS`: `-fw_cfg name=opt/jsos/NAME,string=VALUE`) or on the command line (`limine.conf`: `cmdline: NAME=VALUE`): `root` (what the root is on: `PARTUUID=...`, `UUID=...`, `LABEL=...` or `/dev/sda2`), `look` (classic, original, modern), `mode` (WIDTHxHEIGHTxBPP), `scale` (percent), `logon` (who logs on without being asked), `verify` (1: check every repaint), `usbhid.quirks` (USB HID devices that need them: `VID:PID:FLAGS,...`, the flags `boot`, `noidle` and `ignore` joined by `+`).

The userland (bash, coreutils, nano, vim, GCC, make, git, Python, GTK 3, ... on glibc) is optional and built on its own, with [Jinx](https://github.com/Mintsuki/Jinx). That needs user namespaces and what Jinx needs (`ports/README.md` has the list: the usual Unix tools, curl, wget, git, zstd, perl; no root); it downloads the sources and a Debian image to build in, builds a cross toolchain first (binutils, GCC, glibc) and takes about half an hour:

    mkdir -p ports/build-x86_64 && cd ports/build-x86_64      # or build-aarch64
    ../build-support/mkrootfs.sh    # makes rootfs.tar (about 1.2 GB), building the kernel first
    cd ../../kernel && make run     # an image of it (with 2 GB of memory): Ctrl+Alt+B, or the icon, opens Bash
                                    # (gtk3-demo, weston-terminal, ...: in the Start menu, too)

The system starts with a logon screen: `root` and `user`, neither with a password at first. Users (in the Start menu) adds, changes and removes accounts and sets passwords; they're the ones in `/etc/passwd`, `/etc/shadow` and `/etc/group`, so `useradd`, `passwd` and so on do the same. Whoever is logged on is who programs run as; "Bash (Administrator)" is root's, for whoever knows root's password once there is one. `-fw_cfg name=opt/jsos/logon,string=user` logs on without asking.

There's one filesystem (`kernel/src/fs/`), which an agent of its own has, for the desktop's apps (Files, Notepad, Paint, Terminal, ...) and the POSIX programs alike: paths, mounts, owners and permissions are POSIX's. The root is the image's ext2 partition (in memory, without one). Other partitions with a filesystem it knows (ext2, FAT) have icons on the desktop: a double click mounts one, on `/mnt/sda1` and so on, as whoever is logged on, until they log off. `/dev` has the disks as block devices for POSIX programs (`dd if=/dev/sda1`, `mount /dev/sdb1 /mnt`), and they play sound through `/dev/dsp` (OSS 4: `ossplay song.wav`). `kernel/src/fs/driver.ts` says how to add other kinds.

`ports/README.md` says how to build, change and try single packages.

`make ARCH=aarch64` (or `loongarch64`, `riscv64`) builds into `build/ARCH/` for UEFI, `make ARCH=aarch64 run` boots it in QEMU's `virt` machine with QEMU's edk2, and `make ARCH=aarch64 image`/`run-image` is the Linux boot protocol route (QEMU's `-kernel`). loongarch64 has no userland and no POSIX programs; its edk2 isn't QEMU's (`make ARCH=loongarch64 run EDK2_LOONGARCH64=.../ovmf-code-loongarch64.fd`, from edk2-ovmf-nightly), and `make ARCH=loongarch64 run-image` needs none. `QEMUFLAGS=...` changes QEMU's machine and devices. riscv64 doesn't build a working kernel yet (see TODO.md).

Hardware/host functions come from the special module `jsos:intrinsics`
(for the host: `print`, which writes ToString of its argument and a newline, and `gc`, which forces a collection; the kernel's are in `kernel/src/intrinsics.d.ts`).

## License

MIT (see `LICENSE`). Vendored third-party code keeps its own license header
(`runtime/src/jsmath.c`: Arm's pow from musl, MIT).
