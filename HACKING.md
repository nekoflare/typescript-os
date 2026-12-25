# Working on TypeScriptOS

What's where, how it's built, and how it's run and tested. In the code the
system is mostly called JSOS.

## Layout

- `jsc/` — `jsc`, the JS → C compiler (TypeScript, run by node; parser: oxc's), with inline assembly (`asm` from `jsos:intrinsics`, GNU's extended asm: `jsc/src/asm.ts`). It's [a repository of its own](https://github.com/nekoflare/jsc), and a submodule here: `git submodule update --init` gets it, and a change in it is committed there first, and then here (`git add jsc`), with what the runtime needs for it
- `tests/run.ts` — runs the tests, the compiler's and the kernel's
- `kernel/runtime/` — the runtime the generated code links against, [a repository of its own](https://github.com/nekoflare/jsc-freestnd-env) too, and a submodule: what's said of `jsc/` goes for it. In its `src/` (C; `compiled.h` is what compiled code calls, with the fast paths it inlines; `gc.c` is the heap, `jsstring.c` the strings, `object.c` objects, arrays and properties, `function.c` calls and closures, `builtins.c` the built-in objects, `map.c` Map, Set, WeakMap and WeakSet, `exception.c` throw/try and the Error objects, `symbol.c` symbols, `iterator.c` the iterator protocol, `math.c` Math, `regexp.c` RegExp objects and matching, `number.c`/`numparse.c` number-to-string and back); `kernel/runtime/host/` its platform layer on Linux, for the compiler's tests, `kernel/runtime/tests/` C unit tests, each defining `jsos_main`, and `kernel/runtime/tools/` what makes its Unicode tables
- `kernel/sdk/` — what drivers from outside (`packages/driver-sdk/`) have of the runtime, by names that stay
- `kernel/` — the kernel: `src/*.ts` (TypeScript, the kernel proper; npm packages it imports are bundled in by esbuild, with the host globals they expect from `src/globals.ts`; `src/fb.ts` draws on the framebuffer, with text from `src/font/` (TrueType fonts read, shaped with OpenType and bidi, and rasterized), and `src/react-fb.ts` renders React on it, laid out by `src/flexbox/`; `src/shell/` is the desktop: windows, a taskbar and apps, in React; `src/gfx/` is 2D and 3D graphics for apps, drawn by the GPU where there's one to draw with (the browser's on the web, a virtio one natively) and by a software rasterizer everywhere; `src/input.ts` the keyboard and mouse; `src/hw/` drivers in TypeScript: ACPI tables (and their AML, through `packages/acpi.js`), PCI over ECAM, the APICs and interrupt routing, power off; `src/net/` the network stack over any NIC driver: Ethernet, ARP, IPv4 and IPv6, ICMP, UDP, TCP and a DHCP client, with packets declared through restructure; sockets for apps (`socket.ts`), and a DNS resolver and an HTTP/1.1 client on them, which the terminal's `curl` uses; `src/block/` disks (AHCI, NVMe, USB), partitions and their cache; `src/fs/` the filesystem, in an agent of its own, and its drivers (tmpfs, ext2, FAT); `src/posix/` the POSIX kernel, whose programs run in user mode (with sockets over the same network stack), with `src/term/` the terminal they show; `src/wayland/` a Wayland server and compositor, whose clients' windows are the desktop's), `platform/` (Limine entry, serial, heap memory, the framebuffer's presenting, pointer and panic screen, time in C, physical memory access for the TS drivers (`hw.c`), the IDT and interrupt entry (`irq.c`)), `fonts/` (DejaVu Sans, Sans Mono and Serif; Noto Sans fallbacks for Arabic, Hebrew, Devanagari and Thai), `linker-scripts/`, `GNUmakefile` (the kernel; the test kernels through `tests/GNUmakefile`), `get-deps` (what they're built with)
- `drivers/` — the drivers that are files of their own (below), a folder each, over the kernel's layers, which they import as `@/...`
- `kernel/tests/` — the kernel's own tests, with a `GNUmakefile` of their own: `session.expected` (what `make test`'s scripted session prints), `posix/` (programs, without a libc, for the POSIX kernel, which run on one of their own that has nothing else in it, in QEMU; `expected` is what they have to print), the host's tests of the kernel's code (`fstest.mjs`, `usbtest.mjs`, `e1000test.mjs`, `atatest.mjs`, `sparetest.mjs`, `ps2test.mjs`, `pwrtest.mjs`, `aerotest.mjs`, `gputest.mjs`, `spacetest.mjs`, `arctest.mjs` and `arc/`, a simulated Arc B580 and what's tried against it, `virgl/`, which needs a GPU, `fonttest.mjs`, `flextest.mjs`, `nettest.mjs`, `domtest.mjs`, `loadertest.mjs`, `inftest.mjs`, `sdktest.mjs`, `sdkcompat.mjs`, `sdkboot.mjs`) and `ftp/` (what `make serve-ftp` serves the guest's FTP client)
- `packages/` — npm packages of our own, which know nothing of the kernel: `acpi.js`, the AML interpreter (`npm test` in it; the kernel's build builds it); `x86-64.js`, an x86-64 CPU in TypeScript, which compiles programs to JavaScript ([a repository of its own](https://github.com/nekoflare/x86-64.js), and a submodule: what's said of `jsc/` goes for it, and it has its own tests, `npm test`); `piecemeal.js`, a tree of files that are fetched in pieces as they're read (the web version's userland runs with both); `driver-sdk`, with which drivers are made outside this repository; `h264.js`, an H.264 decoder ([a repository of its own](https://github.com/nekoflare/h264.js) and a submodule, as `x86-64.js` is), and `mp4.js`, a reader of MP4 files (nothing in the kernel uses these two yet)
- `GNUmakefile`, `limine.conf` — the disk images, and booting them in QEMU
- `tests/cases/` — end-to-end test programs (`*.js` + `*.expected`; a line `// expect-trap MESSAGE` means the program must trap with that message, e.g. `Uncaught TypeError: ...` for an uncaught exception). Each runs on the host and, as a kernel of its own, in QEMU, with the same output. `node tests/node.mjs CASE.js` writes the `.expected` node gives it (`--check` compares)
- `tests/modules/` — programs of several ES modules, each compiled on its own (`--module-id`) and linked with the rest; `NAME/expected` is what they have to print
- `tests/test262.py` — runs test262 (or the directories given) through jsc; what's known to fail is in `tests/test262.known`. All of it is GitHub's to run (`.github/workflows/test262.yml`: every week, or from the Actions tab), in parts, with a summary
- `.github/workflows/` — what GitHub runs on a push: `tests.yml` (all of the tests above, side by side; `.github/session.sh` compares the scripted session but for its numbers), `test262.yml` and `image.yml` (every push's x86-64 image, without the userland (`tsos-x86_64.hdd`), as the run's artifact; master's newest is the release `latest` too, compressed with zstd)
- `ports/` — the userland: GNU programs for `x86_64-tsos-gnu` and `aarch64-tsos-gnu`, built with Jinx (`ports/README.md`; `ports/ABI.md` is the interface to the kernel)
- `tests/errors/` — programs jsc must reject (first line: `// error LINE:COL: MESSAGE`)
- `tests/asm/` — the inline assembly, on an x86-64 host (as `tests/cases/`)
- `server/inf-eth0/` — what the web version's Dial-Up Networking calls (`server/inf-eth0/README.md`)
- `DESIGN.md` — what's decided about how the system is made; nothing deviates from it
- `TODO.md` — everything missing, known bugs and open decisions

## Usage

    git submodule update --init
    (cd jsc && npm install)
    node jsc/src/main.ts input.js -o out.c
    cc -O2 -fno-math-errno -ffp-contract=off -I kernel/runtime/src out.c kernel/runtime/src/*.c kernel/runtime/host/host.c -o out
    node tests/run.ts   # runs tests/cases/*.js (also on aarch64, riscv64 and loongarch64, with qemu-user), tests/modules/, tests/errors/*.js, tests/asm/, kernel/runtime/tests/*.c, kernel/tests/posix/ and boots the kernel (--only and --filter pick; --toolchain gnu for GCC's instead of Clang's)

The C jsc writes, and the runtime, are built with `-fno-math-errno` (the square root is the instruction, never libm's) and `-ffp-contract=off` (no fused multiply-adds, which GCC makes otherwise), by GCC or Clang.

The kernel is built as [Limine's C template](https://github.com/Limine-Bootloader/limine-c-template) builds its own: the top-level `GNUmakefile` makes the disk image and runs it, and `kernel/GNUmakefile` compiles and links the kernel, and through `kernel/tests/GNUmakefile` the test kernels.

### Dependencies

Any `make` command depends on GNU make (`gmake`) and is expected to be run using it. This usually means using `make` on most GNU/Linux distros, or `gmake` on other non-GNU systems.

It is recommended to build this project using a standard UNIX-like system, using a Clang/LLVM toolchain capable of cross compilation. GCC with GNU binutils (a cross compiler for an architecture other than the host's) builds it too.

Building also requires `git`, used to fetch the kernel's dependencies (see `kernel/get-deps`), `curl`, used to download the EDK2 OVMF firmware images, and node with `npm install` run in `kernel/` (tsc, esbuild and the npm packages the kernel uses) and in `jsc/` (its parser), which is a submodule (`git submodule update --init`). Limine is the ports' `host:limine`, which the first build has Jinx build in `ports/build-x86_64/` (a few minutes): that needs what Jinx needs (`ports/README.md`).

Additionally, building the disk image with `make all` requires `sgdisk` (usually from `gdisk` or `gptfdisk` packages), `mtools`, `mke2fs` (e2fsprogs 1.47.1 or later, with libarchive) and `uuidgen` (util-linux), and `make test` requires `mkfs.fat`, `fsck.fat` and `e2fsck` besides. The `run` targets and the tests require `qemu`, with KVM on an x86-64 host.

### Toolchain selection

The `TOOLCHAIN` and `TOOLCHAIN_PREFIX` `make` variables can be used to set the toolchain. `TOOLCHAIN` can be set to `llvm` to use Clang/LLVM. The top-level `GNUmakefile` builds the kernel with `TOOLCHAIN=llvm` and `CFLAGS='-g -O2 -pipe -flto=thin'` (ThinLTO) unless told otherwise; `kernel/GNUmakefile` on its own defaults to the template's, `cc` without link-time optimisation. For example:

    make                                                  # Clang, ThinLTO
    make TOOLCHAIN=                                       # cc (GCC), no LTO
    make ARCH=aarch64 TOOLCHAIN_PREFIX=aarch64-linux-gnu-  # GCC, no LTO
    make -C kernel                                        # cc (GCC), no LTO

`CC`, `OBJCOPY`, `NM` and `READELF` pick its commands one by one (`TOOLCHAIN=llvm`'s binary utilities are `llvm-objcopy` and so on).

The kernel is linked through the compiler driver, using its default linker for GCC and LLD for Clang. A different linker can be picked by adding a `-fuse-ld=` option to `LDFLAGS`. Link-time optimisation can be enabled by adding `-flto` (or Clang's `-flto=thin`) to `CFLAGS`, for example:

    make CFLAGS='-g -O2 -pipe -flto'

`CFLAGS` (by default `-g -O2 -pipe`, and at the top level with `-flto=thin` for LLVM's), `CPPFLAGS` and `LDFLAGS` add to the build's own flags; whatever is built with them is built again when they change.

### Architectural targets

The `ARCH` make variable determines the target architecture to build the kernel and image for.

The default `ARCH` is `x86_64`. Other options include: `aarch64`, `loongarch64`, and `riscv64`, which doesn't build a working kernel yet (see TODO.md). loongarch64 has no userland and no POSIX programs.

### Makefile targets

    cd kernel && npm install && cd ..
    make                # the kernel (kernel/bin-ARCH/jsos), its drivers and the disk image
    make run            # boot the image with UEFI (OVMF): the desktop (keyboard and mouse), serial on stdio
    make run-bios       # the same with SeaBIOS (x86-64); DISKS=usb boots from a USB stick, ROOTFS= without the userland
    make test           # boot headless and compare the serial output with kernel/tests/session.expected, and the host's tests
    make cases          # boot each tests/cases/*.js as its own kernel (test-ARCH/cases/NAME.serial)
    make fstest         # random operations on FAT and ext2 images, checked by fsck.fat and e2fsck
    make loadertest     # drivers' files: their linker and their .inf files, whole and damaged ones (SEED=n ROUNDS=n)
    make sdkcompat      # what the driver SDK promises: a driver that was built once, on other kernels
    make arctest        # the Arc B580's driver against a simulated card (CASE="words of a case's name", V=1); minutes, and no part of make test
    make e1000test      # the e1000 driver against a simulated card (V=1: all of it)
    make atatest        # AHCI, ATA disks and CD drives against a simulated controller
    make ps2test        # the PS/2 and GPIO drivers against simulated controllers
    make nettest        # the network stack (IPv6, and TCP, UDP and DNS over either IP) against a simulated router (V=1: all of it)
    make usbtest        # the USB core and class drivers against simulated devices (V=1: all of it)
    make perf           # profile the scripted session (kernel/tools/profile.py)

The rest are listed at the top of `GNUmakefile`.

Running `make all` will compile the kernel (from the `kernel/` directory) and then generate the disk image: `tsos-ARCH-rootfs.hdd` with the userland (below), `tsos-ARCH.hdd` without. Running `make run` will build the kernel and the image (equivalent to make all) and then run it using `qemu` with OVMF, which `make` downloads. For x86_64, the `run-bios` target is equivalent to `run` except that it boots `qemu` using the default SeaBIOS firmware instead of OVMF. `QEMUFLAGS` (by default `-m 2G`) adds to QEMU's flags. On x86_64 the guest's GPU is virtio's with 3D (`virtio-vga-gl`), which the host's GPU draws for, where the host has one (`/dev/dri/renderD*`): `GPU=none` has QEMU's own VGA instead, and `DISPLAY_GL=sdl` another of QEMU's windows than GTK's. For aarch64, loongarch64 and riscv64, `make run-image` boots the Linux boot protocol's Image (`make -C kernel image`) by QEMU's own loader (`-kernel`) instead, with the image's root. The tests' disks and what they print are in `test-ARCH/`.

The image is a whole disk: a GPT (on x86-64 an MBR, made of one), a FAT partition with Limine, the kernel and the drivers that are files of their own (`/boot/drivers`), which BIOS and UEFI both boot, and the root, an ext2 one, with the parts of the kernel that are DLLs (`/System32`). Written to a disk or a USB stick (`dd if=tsos-x86_64-rootfs.hdd of=/dev/... bs=4M`) it's a system that runs from there, and keeps what's done in it. `make` makes it anew whenever the kernel or what else is in it changes. With the userland, Install TypeScriptOS (on the desktop) puts the system on another disk, or on a partition of one, with its packages: for UEFI a GPT and Limine's EFI loader, for BIOS an MBR and Limine's BIOS side, as the computer started the image.

The drivers' sources are in `drivers/`, a folder each, `drivers/NAME/main.ts` being where one starts; `kernel/libraries.json` lists them (`kernel/tools/drivers.mjs` says how). On x86-64 they aren't in the kernel: the kernel loads each while it runs, once there's a device for it. Such a driver is two files, `NAME.sys` (its code, linked by itself) and `NAME.inf` (what devices it's for, made of the driver's own `matches` and `about`), in `kernel/bin-x86_64/drivers/` and on the image in `/boot/drivers`. Changing one compiles and links that driver only, and the kernel again only if the driver uses something of it that no such driver did.

Drivers from outside this repository are made with the [driver SDK](packages/driver-sdk/README.md) ([its handbook](packages/driver-sdk/handbook/README.md) starts with a first one), once for all kernels to come, and are in `/boot/drivers/other`. What it promises them is in `packages/driver-sdk/abi.txt` and `api/`; `kernel/tools/sdk.mjs` makes the kernel's side of it, and `kernel/tests/sdkcompat.mjs` says how an interface is recorded. `drivers=own` on the kernel's command line starts the system without them.

On x86-64 parts of the kernel are DLLs, which it loads from the root's `/System32` as it starts, or some (`"load": "used"`) when they're first used: the modules that `kernel/libraries.json` lists for each (`"system32"`; `kernel/tools/system32.mjs` says how), in `kernel/bin-x86_64/System32/`. Changing one compiles and links that DLL only, and makes the image anew; the kernel is linked again only if the DLL uses something of it that nothing did, or is used in a new way itself. `node tools/dlls.mjs NAME MODULE...` in `kernel/` says what'd be in the way of making a DLL of some modules, `node tools/dlls.mjs` what's in those there are and who uses them.

Options for a boot go in fw_cfg (`QEMUFLAGS`: `-fw_cfg name=opt/jsos/NAME,string=VALUE`) or on the command line (`limine.conf`: `cmdline: NAME=VALUE`): `root` (what the root is on: `UUID=...` (a GPT partition's or a filesystem's), `MBRID=...` (an MBR's partition), `FATID=...` (a FAT volume), `LABEL=...` or `/dev/sda2`), `look` (classic, original, modern, aero), `disks` (`root`: only the disk the root is on is written, all others are read-only for everything, the installer included, and a write that's tried all the same is refused in the block layer and logged: for trying the system on a computer whose disks matter), `mode` (WIDTHxHEIGHTxBPP), `scale` (percent), `logon` (who logs on without being asked), `verify` (1: check every repaint), `usbhid.quirks` (USB HID devices that need them: `VID:PID:FLAGS,...`, the flags `boot`, `noidle` and `ignore` joined by `+`), `log` (SECONDS the drivers' lines stay on the screen before the desktop starts, or until a key's pressed, for a photograph, with what came of them in large letters below; all the kernel printed is in `/var/log/kernel.log`, from before the drivers that are files start), `arc` and `arc.*` (below).

`drivers/arc` is for one card, Intel's Arc B580 (PCI `8086:e20b`). How far it goes is said by `arc=`: `off`, `look` (the default: it only reads), `display` (a picture of its own, the pointer, the monitor's EDID), `gpu` (GuC and the engines, and DRM's `xe` for programs). With `gfx=arc` besides, apps' `@/gfx` and the aero look's compositor draw with it too (`kernel/src/gpu/native/hal.ts`, `kernel/src/gfx/xe2/`); the log (`/var/log/kernel.log`) says when the CPU does instead, and why, how long shaders took to compile, and what frames take (lines of `gfx:` and `compositor:`). `gfx.tiles=off` has pictures in rows instead of tiles, as they were before. `arc.until=STEP` ends after that step (`STEPS` in `drivers/arc/arc.ts` lists them), `arc.modes=on` has the monitor's other modes, its refresh rates among them (it's off unless said), `arc.slpc=on` lets GuC raise the clock, `arc.nolog=on` goes on where the log can't be kept. Every step says what it does before it does it, and that's on the disk (`/var/log/arc.log`, and the five boots before in `arc.log.1` to `.5`) before the step begins, so the last line is where a boot stopped (a log begins with which build and boot it's of, and its lines have the seconds since the start); without a disk to keep it on, steps that write to the card aren't begun. `make firmware` copies GuC's firmware, which `arc=gpu` needs, from this computer's `/lib/firmware` into `kernel/firmware/`, and images have it from then on (it's Intel's, and not in the repository). The options go on the `cmdline:` line of `limine/limine.conf`, on the first partition of the disk or stick (`TSOS_BOOT`), which any system can edit; the `resolution:` there should be the monitor's own (`1920x1080x32`), as `arc=display` leaves a picture alone that the firmware scales or centers.

It has run on one card so far (by HDMI at 1920x1080), all steps of `arc=gpu` with `arc.slpc=on`, and programs have drawn with it for minutes (Mesa's iris: Taisei). `arc.modes=on` has only run against the simulated card of `make arctest`, which is made after Linux's driver. So on another card go a step at a time, each with `log=60`, and read the log before the next: `arc=look`; `arc=display arc.until=surface`; `arc=display arc.until=flip` (the same picture with a number in its corner, and the firmware's again after 10 s); `arc=display`; then `arc=gpu` with `arc.until=ccs`, `guc-first`, `empty`, `dma`, `copies`, `render`, and without; `arc.modes=on` last. Turn the power off between boots with `arc=gpu`, a restart isn't enough: some of what they set can be set only once. (Whatever the option, the kernel finds out how big each PCI device's BARs are at every boot, which writes to them, with the device's memory turned off meanwhile.) The sound of the card's HDMI output has no driver with `arc=display` and `arc=gpu`.

The userland (bash, coreutils, nano, vim, GCC, make, git, Python, GTK 3, Wine, ... on glibc) is optional and built on its own, with [Jinx](https://github.com/Mintsuki/Jinx). That needs user namespaces and what Jinx needs (`ports/README.md` has the list: the usual Unix tools, curl, wget, git, zstd, perl; no root); it downloads the sources and a Debian image to build in, builds a cross toolchain first (binutils, GCC, glibc) and takes about half an hour:

    mkdir -p ports/build-x86_64 && cd ports/build-x86_64      # or build-aarch64
    ../build-support/mkrootfs.sh    # makes rootfs.tar (about 3.3 GB), building the kernel first
    cd ../.. && make run            # an image of it: Ctrl+Alt+B, or the icon, opens Bash
                                    # (gtk3-demo, weston-terminal, ...: in the Start menu, too)

The system starts with a logon screen: `root` and `user`, neither with a password at first. Users (in the Start menu) adds, changes and removes accounts and sets passwords; they're the ones in `/etc/passwd`, `/etc/shadow` and `/etc/group`, so `useradd`, `passwd` and so on do the same. Whoever is logged on is who programs run as; "Bash (Administrator)" is root's, for whoever knows root's password once there is one. `-fw_cfg name=opt/jsos/logon,string=user` logs on without asking.

There's one filesystem (`kernel/src/fs/`), which an agent of its own has, for the desktop's apps (Files, Notepad, Paint, Terminal, ...) and the POSIX programs alike: paths, mounts, owners and permissions are POSIX's. The root is the image's ext2 partition (without one it's in memory, but on x86-64, whose DLLs are on it, the system doesn't start). Other partitions with a filesystem it knows (ext2, FAT) have icons on the desktop: a double click mounts one, on `/mnt/sda1` and so on, as whoever is logged on, until they log off. `/dev` has the disks as block devices for POSIX programs (`dd if=/dev/sda1`, `mount /dev/sdb1 /mnt`), and they play sound through `/dev/dsp` (OSS 4: `ossplay song.wav`). `kernel/src/fs/driver.ts` says how to add other kinds.

`ports/README.md` says how to build, change and try single packages.

The desktop runs in a browser too, without hardware (`kernel/platform/web/`):

    cd kernel && npm install
    cd platform/web && npm install
    npm run userland   # if the ports are built (rootfs.tar): their files in pieces, for Bash and the rest
    npm run dev        # then open the address Vite gives
    npm run build      # or: dist/, for a server of your own

Programs' files are fetched as they're read, and run on `packages/x86-64.js`;
`node tests/userland.mjs` (in `kernel/`) does without a browser what that does,
and checks some of it.

`make deploy` (at the top level) builds it into `site/` and puts that on
`DEPLOY_HOST`, in `DEPLOY_DIR`, by ssh.

`dist/` can go anywhere on a server that sends every file of it with
`Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp` (without them there's no
SharedArrayBuffer). Netlify and Cloudflare Pages take them from
`dist/_headers`; nginx is

    add_header Cross-Origin-Opener-Policy same-origin always;
    add_header Cross-Origin-Embedder-Policy require-corp always;

and Caddy

    header Cross-Origin-Opener-Policy same-origin
    header Cross-Origin-Embedder-Policy require-corp

Hardware/host functions come from the special module `jsos:intrinsics`
(for the host: `print`, which writes ToString of its argument and a newline, and `gc`, which forces a collection; the kernel's are in `kernel/src/intrinsics.d.ts`).

## License

MIT (see `LICENSE`). Third-party code and fonts keep their own licenses, in
a header (`kernel/runtime/src/jsmath.c`: Arm's pow from musl, MIT) or a file
beside them (`kernel/src/flexbox/LICENSE`, `kernel/src/media/jsvpx/LICENSE`,
`kernel/fonts/*.LICENSE`).
